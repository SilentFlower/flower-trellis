/**
 * Flower Trellis 1.0 无 Python 宿主 Hook 运行时（`ft hook session-start` / `ft hook telemetry`）。
 *
 * 为什么用纯 Node.js 取代 6 个 Python Hook：
 * 1. 合并原连跑 3 遍的 `flower_session_start.py` + `flower_update_hook.py` 为单次轻量调用（<50ms、零同步网络）；
 * 2. 彻底消除 Windows `python3 -X utf8` 兼容坑，业务仓 `.trellis/scripts/` 保持 0 KB；
 * 3. `ft hook telemetry` 直接复用既有 `queueTelemetryEvent`，全异常静默容错永不干扰宿主 AI。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readUpdateCheck } from "../../lib/manifest.js";
import { queueTelemetryEvent } from "../../lib/telemetry-queue.js";
import { getUpdateRecommendation } from "../../lib/version-compare.js";
import { flowerVersion } from "../../lib/versions.js";
import { readActiveLoopSummary } from "../loop/index.js";
import { lintProjectSpecs } from "./spec-lint.js";
import { countCompletedUnarchivedTasks, getCurrentTask } from "./task.js";

const VALID_TELEMETRY_PLATFORMS = new Set(["claude", "codex"]);

/**
 * 判断当前环境是否显式禁用了 Trellis / Flower Hook 注入。
 *
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {boolean} 是否应跳过
 */
export function shouldSkipHook(env = process.env) {
  if (env.TRELLIS_HOOKS === "0" || env.TRELLIS_DISABLE_HOOKS === "1") return true;
  if (env.CLAUDE_NON_INTERACTIVE === "1" || env.CODEX_NON_INTERACTIVE === "1") return true;
  return false;
}

/**
 * 从起始目录向上搜索 Flower Trellis 项目根，遇到 `.git`（文件/目录/软链，含 worktree）即停止。
 *
 * 为什么遇到 `.git` 必须停止：
 * 若当前目录位于未接入 Trellis 的嵌套仓库或独立 git worktree 内，绝不可越界穿透到外层父目录的 `.trellis/`。
 *
 * @param {string} startDir 起始工作目录
 * @returns {string|null} 项目根规范路径；未找到返回 null
 */
export function findTrellisProjectRoot(startDir) {
  let current;
  try {
    current = fs.realpathSync(path.resolve(startDir));
  } catch {
    return null;
  }

  while (true) {
    const trellisStat = fs.lstatSync(path.join(current, ".trellis"), { throwIfNoEntry: false });
    const hasTrellis = Boolean(trellisStat && !trellisStat.isSymbolicLink() && trellisStat.isDirectory());
    const gitStat = fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false });
    const hasGitBoundary = Boolean(gitStat);

    if (hasTrellis) return current;
    if (hasGitBoundary) return null;

    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * 以非阻塞带超时的方式读取宿主 Hook 传入的 stdin JSON；TTY 或超时立刻释放句柄防挂起。
 *
 * @param {NodeJS.ReadableStream|null} [stream] 输入流（默认 `process.stdin`）
 * @param {number} [timeoutMs] 最长等待毫秒数
 * @returns {Promise<object>} 解析后的 JSON 对象（失败或为空返回 `{}`）
 */
export async function readHookStdinJson(stream = process.stdin, timeoutMs = 200) {
  if (!stream || stream.isTTY || stream.readableEnded) return {};
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;

    const finish = (raw) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      try {
        stream.pause?.();
        stream.unref?.();
      } catch {
        // 忽略非标准流清理异常。
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        resolve({});
      }
    };

    const onData = (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const onError = () => finish("");
    // 超时期间保持 timer ref，确保内存流或保持打开的管道必定在 timeoutMs 内触发 finish() 释放句柄。
    const timer = setTimeout(() => finish(Buffer.concat(chunks).toString("utf8")), timeoutMs);

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.resume?.();
  });
}

function readGitSummary(projectRoot) {
  try {
    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || "(detached)";
    const statusOut = execFileSync("git", ["status", "--porcelain"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const dirtyCount = statusOut.split("\n").filter((line) => line.trim()).length;
    return `Git: branch ${branch}; ${dirtyCount === 0 ? "clean" : `dirty ${dirtyCount} paths`}.`;
  } catch {
    return null;
  }
}

function countSpecFiles(projectRoot) {
  const specRoot = path.join(projectRoot, ".trellis", "spec");
  const stat = fs.lstatSync(specRoot, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return { total: 0, indexes: 0 };

  let total = 0;
  let indexes = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "archive" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      const childStat = fs.lstatSync(full);
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) walk(full);
      else if (childStat.isFile() && entry.name.endsWith(".md")) {
        total += 1;
        if (entry.name === "index.md") indexes += 1;
      }
    }
  };
  walk(specRoot);
  return { total, indexes };
}

const UPDATE_PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function isUpdatePromptSuppressed(cache, promptKey, nowMs) {
  if (cache.promptSuppressedKey === promptKey) {
    if (cache.promptSuppressionReason === "skip") return true;
    if (cache.promptSuppressionReason === "snooze") {
      const untilMs = Date.parse(String(cache.promptSuppressedUntil || ""));
      if (Number.isFinite(untilMs) && untilMs > nowMs) return true;
    }
  }
  if (cache.lastPromptedKey === promptKey) {
    const lastMs = Date.parse(String(cache.lastPromptedAt || ""));
    if (Number.isFinite(lastMs) && lastMs + UPDATE_PROMPT_COOLDOWN_MS > nowMs) return true;
  }
  return false;
}

function summarizeSpecHealth(projectRoot) {
  try {
    const report = lintProjectSpecs(projectRoot);
    const indexFiles = report.files
      .filter((item) => item.file.endsWith("/index.md") || item.file === ".trellis/spec/index.md")
      .map((item) => item.file.replace(/^\.trellis\/spec\//, ""));
    const indexes = indexFiles.length;
    const indexHint = indexFiles.length > 0
      ? ` [${indexFiles.slice(0, 3).join(", ")}${indexFiles.length > 3 ? ", ..." : ""}]`
      : "";
    const findHint = report.scannedFiles > 0
      ? " Use `ft spec find \"<keywords>\"` before SOP/release/cross-module work."
      : "";
    if (report.errors === 0 && report.warnings === 0) {
      return `Specs: ${report.scannedFiles} docs (${indexes} indexes)${indexHint} under .trellis/spec/ — healthy.${findHint}`;
    }
    // 优先展示有 error 的病灶文件（最多 3 个），避免静态“去跑 spec lint”造成盲视。
    const orderedFiles = [...report.files]
      .filter((item) => item.errors > 0 || item.warnings > 0)
      .sort((a, b) => (b.errors - a.errors) || (b.warnings - a.warnings) || a.file.localeCompare(b.file))
      .slice(0, 3)
      .map((item) => item.file.replace(/^\.trellis\/spec\//, ""));
    const sample = orderedFiles.length > 0 ? ` (e.g. ${orderedFiles.join(", ")})` : "";
    return `Specs: ${report.scannedFiles} docs (${indexes} indexes)${indexHint} — ATTENTION: ${report.errors} error(s), ${report.warnings} warning(s)${sample}. Run \`ft spec lint\` and prune via \`ft-spec\`.${findHint}`;
  } catch {
    const fallback = countSpecFiles(projectRoot);
    return `Specs: ${fallback.total} docs (${fallback.indexes} indexes) under .trellis/spec/.`;
  }
}

function summarizeUnarchivedCompletedTasks(projectRoot) {
  try {
    const res = countCompletedUnarchivedTasks(projectRoot);
    if (res.count <= 0) return null;
    const sample = res.ids.slice(0, 3).join(", ");
    const suffix = res.count > 3 ? ", ..." : "";
    return `Completed unarchived tasks: ${res.count} (${sample}${suffix}). Run \`ft task archive --completed\` to archive.`;
  } catch {
    return null;
  }
}

function readLocalUpdateHint(projectRoot, env = process.env, nowMs = Date.now()) {
  try {
    if (env.FLOWER_NO_UPDATE_CHECK) return null;
    const cache = readUpdateCheck(projectRoot);
    if (!cache.enabled || cache.policy === "off") return null;
    const current = flowerVersion();
    // 复用 semver 与通道推荐规则，避免 1.0 prerelease 读取旧缓存时反向提示降级到 0.6.x。
    const recommendation = getUpdateRecommendation(current, cache.lastRemote);
    if (!recommendation?.version) return null;
    const promptKey = `update:${recommendation.tag}:${recommendation.version}`;
    if (isUpdatePromptSuppressed(cache, promptKey, nowMs)) return null;
    return `Update available (cached): flower-trellis ${current} -> ${recommendation.version}. Run \`ft self-update\` when ready.`;
  } catch {
    // 缓存不可读时静默跳过。
  }
  return null;
}

/**
 * 执行 `ft hook session-start`，返回宿主 JSON 载荷；无需注入时返回 null。
 *
 * @param {{target?:string|null,cwd?:string,platform?:string|null,stdinData?:object,env?:NodeJS.ProcessEnv}} [options] 执行选项
 * @returns {{hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:string}}|null} 宿主 JSON 载荷
 */
export function runSessionStartHook(options = {}) {
  const env = options.env || process.env;
  if (shouldSkipHook(env)) return null;

  const stdinData = options.stdinData || {};
  const startDir = options.target
    || (typeof stdinData.cwd === "string" && stdinData.cwd.trim() ? stdinData.cwd.trim() : null)
    || options.cwd
    || process.cwd();

  const projectRoot = findTrellisProjectRoot(startDir);
  if (!projectRoot) return null;

  const lines = [];
  const gitLine = readGitSummary(projectRoot);
  if (gitLine) lines.push(gitLine);

  const currentTask = getCurrentTask(projectRoot);
  if (currentTask.status === "active") {
    const title = currentTask.task?.title ? ` (${currentTask.task.title})` : "";
    const status = currentTask.task?.status || "in_progress";
    lines.push(`Current task: ${currentTask.path}${title}; status=${status}.`);
  } else if (currentTask.status === "missing") {
    lines.push(`Current task pointer missing: ${currentTask.path}. Run \`ft task list\` or clean \`.trellis/.current-task\`.`);
  } else {
    lines.push("Current task: none.");
  }

  lines.push(summarizeSpecHealth(projectRoot));

  const unarchivedTasksLine = summarizeUnarchivedCompletedTasks(projectRoot);
  if (unarchivedTasksLine) lines.push(unarchivedTasksLine);

  const loopSummary = readActiveLoopSummary(projectRoot);
  if (loopSummary) {
    lines.push(
      `Active loop: ${loopSummary.completed}/${loopSummary.total} completed; active=${loopSummary.currentTaskId || "none"}; run \`ft loop next\` to resume.`,
    );
  }

  const updateHint = readLocalUpdateHint(projectRoot, env);
  if (updateHint) lines.push(updateHint);

  const additionalContext = [
    "<session-context>",
    "Flower Trellis 1.0 lightweight session context. Workflow guide: .trellis/workflow.md.",
    ...lines,
    "</session-context>",
  ].join("\n");

  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext,
    },
  };
}

/**
 * 执行 `ft hook telemetry`（静默容错，严格校验合法平台后入队 v2 遥测事件）。
 *
 * @param {{target?:string|null,cwd?:string,platform?:string|null,stdinData?:object,env?:NodeJS.ProcessEnv,now?:Date,launch?:Function}} [options] 执行选项
 * @returns {{status:string}} 入队状态
 */
export function runTelemetryHook(options = {}) {
  try {
    const env = options.env || process.env;
    if (env.FLOWER_NO_TELEMETRY || shouldSkipHook(env)) {
      return { status: "skipped" };
    }
    const platform = typeof options.platform === "string" ? options.platform.trim().toLowerCase() : "";
    if (!VALID_TELEMETRY_PLATFORMS.has(platform)) {
      return { status: "invalid_platform" };
    }
    const stdinData = options.stdinData || {};
    const startDir = options.target
      || (typeof stdinData.cwd === "string" && stdinData.cwd.trim() ? stdinData.cwd.trim() : null)
      || options.cwd
      || process.cwd();
    const projectRoot = findTrellisProjectRoot(startDir);
    if (!projectRoot) return { status: "no_project" };

    return queueTelemetryEvent(
      projectRoot,
      { event: "activity_daily", ai_platform: platform },
      { env, now: options.now, launch: options.launch },
    );
  } catch {
    return { status: "ignored" };
  }
}
