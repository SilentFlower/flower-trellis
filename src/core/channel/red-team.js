/**
 * 一等公民只读红队审查编排器（`ft red-team`）。
 *
 * 确定性退出码契约（严格 fail-closed，绝不静默跳过或误放行）：
 * - `0`：`VERDICT: PASS`（或传 `--allow-revise` 时正常产出 `REVISE`）
 * - `2`：`VERDICT: REVISE`
 * - `10`：双端 Provider 均不可用或鉴权失败
 * - `11`：worker 崩溃 / 幽灵 PID
 * - `12`：空回复或缺失/非法 `VERDICT`（自动追问 1 次后仍无效）
 * - `13`：只读越界 / 工作区内容指纹漂移
 * - `124`：`hard_timeout`
 * - `125`：`stall_timeout`
 */
import fs from "node:fs";
import path from "node:path";
import { PKG_ROOT } from "../../lib/paths.js";
import { assertOrdinaryProjectRoot, resolveSafeProjectPath } from "../sync/hash.js";
import { probeProviderAvailability, SUPPORTED_PROVIDERS } from "./adapters.js";
import {
  createChannel,
  killChannel,
  sendToWorker,
  spawnWorker,
  waitChannel,
} from "./runner.js";
import { readChannelAndRedTeamConfig } from "./store.js";

const VERDICT_LINE_RE = /^VERDICT:\s*(PASS|REVISE)\s*$/;

/**
 * 从红队输出文本的最后非空行严格解析 `VERDICT: PASS` 或 `VERDICT: REVISE`。
 *
 * @param {string} text 红队输出文本
 * @returns {"PASS"|"REVISE"|null} 解析出的结论；无效返回 null
 */
export function parseRedTeamVerdict(text) {
  if (typeof text !== "string") return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  const match = lines[lines.length - 1].match(VERDICT_LINE_RE);
  return match ? match[1] : null;
}

/**
 * 推导当前发起红队的宿主名称（用于按 `red_team.by_host.<host>` 选择异构主选与降级端）。
 *
 * @param {string|null|undefined} explicitHost 显式 `--host`
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {"claude"|"codex"} 当前宿主
 */
export function detectCurrentHost(explicitHost, env = process.env) {
  if (explicitHost === "claude" || explicitHost === "codex") return explicitHost;
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_HOME) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  return "claude";
}

function loadRedTeamRolePrompt(realRoot) {
  const projectRole = path.join(realRoot, ".trellis", "agents", "red-team.md");
  if (fs.existsSync(projectRole)) return fs.readFileSync(projectRole, "utf8").trim();
  const bundledRole = path.join(PKG_ROOT, "templates", "agents", "red-team.md");
  if (fs.existsSync(bundledRole)) return fs.readFileSync(bundledRole, "utf8").trim();
  return "# Technical Red-Team Role\n\nStrictly read-only reviewer. End the final line with VERDICT: PASS or VERDICT: REVISE.";
}

function resolveContextText(realRoot, contextArg) {
  if (!contextArg) return "";
  // 若传入路径指向项目内已存在文件则读取，否则直接作为内联文本（供第 2 轮透传上轮驳回摘要）。
  try {
    const abs = resolveSafeProjectPath(realRoot, contextArg, { expectKind: "file" });
    if (fs.existsSync(abs)) return fs.readFileSync(abs, "utf8").trim();
  } catch {
    // 非路径文本按内联说明处理。
  }
  return String(contextArg).trim();
}

function buildRedTeamPrompt(realRoot, options) {
  const roleText = loadRedTeamRolePrompt(realRoot);
  const mode = options.mode === "design" ? "design" : "diff";
  const parts = [
    roleText,
    "---",
    mode === "design"
      ? "# Audit Task (`--mode design`)\n\nPerform a Mode 1 pre-code design review. Focus on over-engineering, realistic failure modes, and cross-layer contract alignment."
      : "# Audit Task (`--mode diff`)\n\nPerform a Mode 2 post-code diff review. Verify real behavior, contracts, rollback safety, test authenticity, and proportionality (flag harmful fallbacks and defensive bloat).",
  ];

  const contextText = resolveContextText(realRoot, options.context);
  if (contextText) {
    parts.push(`## Additional Context / Prior Triage Notes\n\n${contextText}`);
  }
  if (options.prompt) {
    parts.push(`## Target Instructions\n\n${String(options.prompt).trim()}`);
  }
  return parts.join("\n\n");
}

/**
 * 解析红队候选 Provider 顺序（优先异构主选，再降级同厂商独立只读上下文）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{host?:string,provider?:string,model?:string,env?:NodeJS.ProcessEnv}} options 选项
 * @returns {{host:string,candidates:Array<{provider:string,model:string|null,isFallback:boolean}>,maxRounds:number}} 路由方案
 */
export function resolveRedTeamCandidates(realRoot, options = {}) {
  const env = options.env || process.env;
  const { redTeam } = readChannelAndRedTeamConfig(realRoot);
  const host = detectCurrentHost(options.host, env);
  const hostCfg = redTeam.byHost[host] || redTeam.byHost.claude;

  if (options.provider) {
    if (!SUPPORTED_PROVIDERS.includes(options.provider)) {
      throw new Error(`不支持的红队 Provider:${options.provider}`);
    }
    return {
      host,
      maxRounds: redTeam.maxRounds,
      candidates: [{ provider: options.provider, model: options.model ?? hostCfg?.model ?? null, isFallback: false }],
    };
  }

  const ordered = [];
  const seen = new Set();
  const pushCandidate = (provider, isFallback) => {
    if (!provider || !SUPPORTED_PROVIDERS.includes(provider) || seen.has(provider)) return;
    seen.add(provider);
    ordered.push({
      provider,
      model: options.model ?? (isFallback ? null : (hostCfg?.model ?? null)),
      isFallback,
    });
  };
  pushCandidate(hostCfg?.primary, false);
  pushCandidate(hostCfg?.fallback, true);
  return { host, maxRounds: redTeam.maxRounds, candidates: ordered };
}

/**
 * 执行一次完整的物理只读红队审查（含自动降级、429 退避重试 1 次、非法 VERDICT 追问 1 次与工作区指纹核对）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{mode?:"design"|"diff",host?:string,provider?:string,model?:string,resumeSessionId?:string,prompt?:string,context?:string,files?:string[],jsonlFiles?:string[],stallTimeoutSec?:number,hardTimeoutSec?:number,retryDelayMs?:number,allowRevise?:boolean,keepChannel?:boolean,env?:NodeJS.ProcessEnv,onEvent?:(event:object)=>void}} [options] 审查选项
 * @returns {Promise<{ok:boolean,exitCode:number,verdict:"PASS"|"REVISE"|null,mode:string,host:string,provider:string|null,model:string|null,fallbackUsed:boolean,sessionId:string|null,channelId:string|null,output:string,error:string|null,currentTool:string|null,stderrTail:string,durationMs:number}>} 审查报告
 */
export async function runRedTeam(projectRoot, options = {}) {
  const startedMs = Date.now();
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const mode = options.mode === "design" ? "design" : "diff";
  const retryDelayMs = options.retryDelayMs ?? 1500;

  const { host, candidates } = resolveRedTeamCandidates(realRoot, { ...options, env });
  const available = candidates.filter((item) => probeProviderAvailability(item.provider, env));

  if (available.length === 0) {
    return {
      ok: false,
      exitCode: 10,
      verdict: null,
      mode,
      host,
      provider: null,
      model: null,
      fallbackUsed: false,
      sessionId: null,
      channelId: null,
      output: "",
      error: `无可用红队 Provider（已探测: ${candidates.map((c) => c.provider).join(", ")}）`,
      currentTool: null,
      stderrTail: "",
      durationMs: Date.now() - startedMs,
    };
  }

  const prompt = buildRedTeamPrompt(realRoot, options);
  let lastResult = null;

  for (let idx = 0; idx < available.length; idx += 1) {
    const candidate = available[idx];
    const hasNextFallback = idx + 1 < available.length;
    const maxAttemptsOnProvider = 2; // 仅在 429/网络抖动时于同端退避重试 1 次。

    for (let attempt = 1; attempt <= maxAttemptsOnProvider; attempt += 1) {
      const channel = createChannel(realRoot, { ephemeral: true });
      const workerName = `redteam-${candidate.provider}`;
      try {
        spawnWorker(realRoot, channel.id, {
          name: workerName,
          provider: candidate.provider,
          model: candidate.model,
          readOnly: true,
          prompt,
          files: options.files,
          jsonlFiles: options.jsonlFiles,
          resumeSessionId: options.resumeSessionId || null,
          stallTimeoutSec: options.stallTimeoutSec,
          hardTimeoutSec: options.hardTimeoutSec,
          env,
        });

        let waitRes = await waitChannel(realRoot, channel.id, {
          worker: workerName,
          killOnParentExit: true,
          onEvent: options.onEvent,
        });
        let worker = waitRes.workers[0];

        // 基础设施错误分类处理：429 退避重试 1 次后切降级端；鉴权失败直接切降级端。
        if (worker.exitCode !== 0) {
          if (worker.errorKind === "rate_limit" && attempt < maxAttemptsOnProvider) {
            await killChannel(realRoot, channel.id, { removeDir: true });
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            continue;
          }
          if ((worker.errorKind === "rate_limit" || worker.errorKind === "auth_failed") && hasNextFallback) {
            lastResult = { candidate, worker, channelId: channel.id };
            await killChannel(realRoot, channel.id, { removeDir: true });
            break;
          }
          const exitCode = worker.errorKind === "auth_failed" ? 10 : (worker.exitCode || 11);
          const result = {
            ok: false,
            exitCode,
            verdict: null,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: worker.sessionId,
            channelId: options.keepChannel ? channel.id : null,
            output: worker.lastOutput || "",
            error: worker.error || `红队执行失败（exit ${exitCode}）`,
            currentTool: worker.currentTool,
            stderrTail: worker.stderrTail || "",
            durationMs: Date.now() - startedMs,
          };
          if (!options.keepChannel) await killChannel(realRoot, channel.id, { removeDir: true });
          return result;
        }

        // 严格 VERDICT 校验：空回复或缺失/非法 VERDICT 自动同会话追问 1 次，仍非法按 exit 12 阻断。
        let output = worker.lastOutput || "";
        let verdict = parseRedTeamVerdict(output);

        if (!verdict && worker.sessionId) {
          sendToWorker(realRoot, channel.id, workerName, {
            prompt: "Your previous response did not end with the mandatory verdict line. Respond strictly with `VERDICT: PASS` or `VERDICT: REVISE` on the final line.",
            resumeSessionId: worker.sessionId,
            stallTimeoutSec: options.stallTimeoutSec,
            hardTimeoutSec: options.hardTimeoutSec,
            env,
          });
          waitRes = await waitChannel(realRoot, channel.id, {
            worker: workerName,
            killOnParentExit: true,
            onEvent: options.onEvent,
          });
          worker = waitRes.workers[0];
          if (worker.exitCode !== 0) {
            const failCode = worker.exitCode || 11;
            if (!options.keepChannel) await killChannel(realRoot, channel.id, { removeDir: true });
            return {
              ok: false,
              exitCode: failCode,
              verdict: null,
              mode,
              host,
              provider: candidate.provider,
              model: candidate.model,
              fallbackUsed: candidate.isFallback || idx > 0,
              sessionId: worker.sessionId,
              channelId: options.keepChannel ? channel.id : null,
              output: worker.lastOutput || output,
              error: worker.error || `追问 VERDICT 时失败（exit ${failCode}）`,
              currentTool: worker.currentTool,
              stderrTail: worker.stderrTail || "",
              durationMs: Date.now() - startedMs,
            };
          }
          const followUp = worker.lastOutput || "";
          verdict = parseRedTeamVerdict(followUp);
          output = output ? `${output}\n\n${followUp}`.trim() : followUp;
        }

        if (!options.keepChannel) await killChannel(realRoot, channel.id, { removeDir: true });

        if (!verdict) {
          return {
            ok: false,
            exitCode: 12,
            verdict: null,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: worker.sessionId,
            channelId: options.keepChannel ? channel.id : null,
            output,
            error: "红队回复为空或缺失合法终行 VERDICT: PASS / VERDICT: REVISE（追问后仍无效）",
            currentTool: null,
            stderrTail: worker.stderrTail || "",
            durationMs: Date.now() - startedMs,
          };
        }

        const exitCode = verdict === "PASS" ? 0 : (options.allowRevise ? 0 : 2);
        return {
          ok: verdict === "PASS" || Boolean(options.allowRevise),
          exitCode,
          verdict,
          mode,
          host,
          provider: candidate.provider,
          model: candidate.model,
          fallbackUsed: candidate.isFallback || idx > 0,
          sessionId: worker.sessionId,
          channelId: options.keepChannel ? channel.id : null,
          output,
          error: null,
          currentTool: null,
          stderrTail: worker.stderrTail || "",
          durationMs: Date.now() - startedMs,
        };
      } catch (error) {
        if (!options.keepChannel) await killChannel(realRoot, channel.id, { removeDir: true });
        throw error;
      }
    }
  }

  return {
    ok: false,
    exitCode: 10,
    verdict: null,
    mode,
    host,
    provider: lastResult?.candidate?.provider || null,
    model: lastResult?.candidate?.model || null,
    fallbackUsed: true,
    sessionId: lastResult?.worker?.sessionId || null,
    channelId: null,
    output: lastResult?.worker?.lastOutput || "",
    error: lastResult?.worker?.error || "所有候选红队 Provider 均不可用或调用失败",
    currentTool: lastResult?.worker?.currentTool || null,
    stderrTail: lastResult?.worker?.stderrTail || "",
    durationMs: Date.now() - startedMs,
  };
}
