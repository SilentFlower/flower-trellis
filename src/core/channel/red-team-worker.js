/**
 * 异步红队后台 Worker 入口（由 `startRedTeamJob` 以 detached 方式独立拉起）。
 *
 * 职责单一：读取 `<jobDir>/spec.json`，执行 `runRedTeam`，把全量流式进度实时原子写入
 * `<jobDir>/job.json` 与 `<jobDir>/events.jsonl`，并在结束时收口终态，不污染宿主终端。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runRedTeam } from "./red-team.js";
import { appendRedTeamJobEvent, writeRedTeamJobRecord } from "./red-team-jobs.js";
import { summarizeToolAction } from "./tool-summary.js";

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "superseded"]);
const MAX_RECENT_TOOLS = 8;
const MAX_NOTICES = 12;

function readJsonSafe(absPath) {
  try {
    return JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 运行单个异步红队作业（导出以便离线单测直接注入运行器验证状态机）。
 *
 * @param {string} jobDir 作业目录绝对路径
 * @param {{runRedTeamImpl?:Function}} [options] 测试注入项
 * @returns {Promise<object>} 最终作业状态
 */
export async function executeRedTeamWorkerJob(jobDir, options = {}) {
  const specFile = path.join(jobDir, "spec.json");
  const jobFile = path.join(jobDir, "job.json");
  const eventsFile = path.join(jobDir, "events.jsonl");

  const spec = readJsonSafe(specFile);
  if (!spec || !spec.projectRoot) {
    throw new Error(`无效的红队作业规格文件:${specFile}`);
  }

  const runner = options.runRedTeamImpl || runRedTeam;

  const updateJob = (mutator) => {
    const cur = readJsonSafe(jobFile);
    if (!cur || TERMINAL_STATUSES.has(cur.status)) return cur;
    const next = mutator(cur);
    if (!next) return cur;
    return writeRedTeamJobRecord(jobFile, next);
  };

  updateJob((cur) => ({
    ...cur,
    pid: process.pid,
    status: "running",
    lastActivityAt: new Date().toISOString(),
  }));

  const onEvent = (ev) => {
    if (!ev || typeof ev !== "object") return;
    appendRedTeamJobEvent(eventsFile, ev);
    const nowIso = new Date().toISOString();

    if (ev.type === "tui_started") {
      updateJob((cur) => ({
        ...cur,
        status: "running",
        provider: ev.provider || cur.provider,
        model: ev.model ?? cur.model,
        effort: ev.effort !== undefined ? ev.effort : cur.effort,
        transport: "hc",
        terminalName: ev.terminalName || cur.terminalName,
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "worker_started") {
      updateJob((cur) => ({
        ...cur,
        status: "running",
        provider: ev.provider || cur.provider,
        model: ev.model ?? cur.model,
        effort: ev.effort !== undefined ? ev.effort : cur.effort,
        transport: ev.transport || "headless",
        terminalName: ev.transport === "headless" ? null : cur.terminalName,
        intervention: null,
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "session_observed" && ev.sessionId) {
      updateJob((cur) => ({
        ...cur,
        sessionId: ev.sessionId,
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "tool_use") {
      const info = summarizeToolAction(ev.tool, ev.detail, { projectRoot: spec.projectRoot, maxLen: 96 });
      updateJob((cur) => ({
        ...cur,
        status: cur.status === "waiting_intervention" ? "running" : cur.status,
        intervention: cur.status === "waiting_intervention" ? null : cur.intervention,
        toolCount: (cur.toolCount || 0) + 1,
        currentTool: info.label,
        recentTools: [
          ...(Array.isArray(cur.recentTools) ? cur.recentTools : []),
          { at: nowIso, icon: info.icon, label: info.label, summary: info.summary },
        ].slice(-MAX_RECENT_TOOLS),
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "commentary" && ev.text) {
      updateJob((cur) => ({
        ...cur,
        lastMessage: String(ev.text).trim().slice(0, 500),
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "transport_fallback" || ev.type === "provider_fallback" || ev.type === "trust_warning") {
      updateJob((cur) => ({
        ...cur,
        fallbackUsed: ev.type === "provider_fallback" ? true : cur.fallbackUsed,
        provider: ev.toProvider || cur.provider,
        model: ev.toModel !== undefined ? ev.toModel : cur.model,
        effort: ev.toEffort !== undefined ? ev.toEffort : cur.effort,
        transport: ev.to || cur.transport,
        notices: [
          ...(Array.isArray(cur.notices) ? cur.notices : []),
          ev.reason || ev.type,
        ].slice(-MAX_NOTICES),
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "waiting_intervention") {
      updateJob((cur) => ({
        ...cur,
        status: "waiting_intervention",
        terminalName: ev.terminalName || cur.terminalName,
        intervention: {
          kind: ev.kind || "trust_prompt",
          message: ev.message || "原版 TUI 等待交互确认",
          screenTail: ev.screenTail || "",
          detectedAt: nowIso,
        },
        recoveryHint: ev.recoveryHint || cur.recoveryHint,
        lastAlertedAttentionKey: null,
        lastActivityAt: nowIso,
      }));
    } else if (ev.type === "intervention_resolved") {
      updateJob((cur) => ({
        ...cur,
        status: "running",
        intervention: null,
        lastAlertedAttentionKey: null,
        notices: [
          ...(Array.isArray(cur.notices) ? cur.notices : []),
          ev.reason || "交互确认已完成，恢复运行",
        ].slice(-MAX_NOTICES),
        lastActivityAt: nowIso,
      }));
    }
  };

  try {
    const result = await runner(spec.projectRoot, {
      mode: spec.mode,
      host: spec.host,
      provider: spec.provider || undefined,
      model: spec.model || undefined,
      effort: spec.effort || undefined,
      resumeSessionId: spec.resumeSessionId || undefined,
      roleFile: spec.roleFile || undefined,
      context: spec.context || undefined,
      files: spec.files || [],
      jsonlFiles: spec.jsonlFiles || [],
      prompt: spec.prompt || "",
      transport: spec.transport || undefined,
      open: Boolean(spec.open),
      allowRevise: Boolean(spec.allowRevise),
      stallTimeoutSec: spec.stallTimeoutSec,
      hardTimeoutSec: spec.hardTimeoutSec,
      keepAliveOnBlocker: spec.keepAliveOnBlocker !== false,
      onEvent,
    });

    const isSuccessVerdict = result.exitCode === 0 || result.exitCode === 2;
    const finalStatus = isSuccessVerdict ? "completed" : "failed";
    appendRedTeamJobEvent(eventsFile, {
      type: "job_finished",
      status: finalStatus,
      exitCode: result.exitCode,
      verdict: result.verdict || null,
    });

    return updateJob((cur) => ({
      ...cur,
      status: finalStatus,
      provider: result.provider || cur.provider,
      model: result.model ?? cur.model,
      effort: result.effort !== undefined ? result.effort : cur.effort,
      transport: result.transport || cur.transport,
      fallbackUsed: Boolean(result.fallbackUsed || cur.fallbackUsed),
      sessionId: result.sessionId || cur.sessionId,
      terminalName: result.terminalName ?? null,
      intervention: null,
      finishedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      recoveryHint: result.recoveryHint || cur.recoveryHint || null,
      result,
    }));
  } catch (error) {
    const message = error?.message || String(error);
    appendRedTeamJobEvent(eventsFile, { type: "job_error", error: message });
    return updateJob((cur) => ({
      ...cur,
      status: "failed",
      intervention: null,
      finishedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      result: {
        ok: false,
        exitCode: 11,
        verdict: null,
        transport: cur.transport,
        mode: cur.mode,
        host: cur.host,
        provider: cur.provider,
        model: cur.model,
        effort: cur.effort ?? null,
        fallbackUsed: Boolean(cur.fallbackUsed),
        sessionId: cur.sessionId,
        terminalName: null,
        output: cur.lastMessage || "",
        error: message,
        durationMs: Math.max(0, Date.now() - (Date.parse(cur.startedAt || "") || Date.now())),
      },
    }));
  }
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  const jobDir = process.argv[2];
  if (!jobDir) process.exit(1);
  try {
    await executeRedTeamWorkerJob(jobDir);
  } catch {
    // 后台 worker 错误已落盘，不污染宿主终端。
  }
  process.exit(0);
}
