/**
 * Flower Trellis 1.0 无 Python 宿主 Hook 运行时（`ftl hook session-start` / `ftl hook telemetry`）。
 *
 * 为什么用纯 Node.js 取代 6 个 Python Hook：
 * 1. 合并原连跑 3 遍的 `flower_session_start.py` + `flower_update_hook.py` 为单次轻量调用（<50ms、零同步网络）；
 * 2. 彻底消除 Windows `python3 -X utf8` 兼容坑，业务仓 `.trellis/scripts/` 保持 0 KB；
 * 3. `ftl hook telemetry` 直接复用既有 `queueTelemetryEvent`，全异常静默容错永不干扰宿主 AI。
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_SKILL_GARDEN_PLUGIN_ID } from "../../constants.js";
import { readManifest, readUpdateCheck } from "../../lib/manifest.js";
import { queueTelemetryEvent } from "../../lib/telemetry-queue.js";
import { isRemoteCacheFresh } from "../../lib/update-check-cache.js";
import { classifyVersionRelation, getUpdateRecommendation } from "../../lib/version-compare.js";
import { flowerVersion, trellisVersion } from "../../lib/versions.js";
import { resolveWorkspacePackages } from "../../lib/workspace-packages.js";
import { ProjectStore } from "../../plugin/state/project-store.js";
import { readActiveLoopSummary } from "../loop/index.js";
import { canonicalRealpath, isWithinRoot } from "../sync/hash.js";
import { lintProjectSpecs } from "./spec-lint.js";
import { countCompletedUnarchivedTasks, getCurrentTask, listTasks } from "./task.js";

const VALID_TELEMETRY_PLATFORMS = new Set(["claude", "codex"]);
// 单次 SessionStart 注入 workflow.md 的安全字符上限：既覆盖 1.0 模板（~1.9K 字符，预算 ≤6 KB），
// 又确保即使遇到魔改大文件也绝不撞穿 Claude Code 10K 落盘线与 Codex 单 handler 限额。
const MAX_WORKFLOW_INJECT_CHARS = 6000;
const MAX_WORKFLOW_READ_BYTES = 32 * 1024;
const FALLBACK_PLAN_MODE_BAN_LINE =
  "内置 Plan Mode 禁令：严禁主动调用宿主自带的内置 Plan Mode（EnterPlanMode/ExitPlanMode）替代本框架工作流（仅用户显式要求时例外）；普通改动在对话做 3~5 行意图预告，复杂技术方案与实现计划走 ftl-design，有原始需求文档/整版本拆包走 ftl-prd。";
// 宿主在 compact 后回灌历史 `invoked_skills` 时会附带 `Do NOT re-execute these skills`，
// 易导致模型误把 ftl-check / ftl-spec / ftl-push 当作“本轮已完成”而跳过；
// 仅在 SessionStart(compact) 时按是否处于活跃 `ftl loop` 分流注入极短对冲提示，既零侵入日常会话，也绝不打断循环自动续跑。
const COMPACT_WORKFLOW_NOTICE_INTERACTIVE =
  "> **压缩续跑提示**：宿主压缩回灌的 `invoked_skills`（`Do NOT re-execute...`）仅约束压缩前的一次性动作，不代表当前工作区已核验或已获提交确认；自上次核验或展示提交计划以来（无论压缩前还是压缩后）若有新增实质改动，须重新执行 `ftl-check` / `ftl-spec` 与 `ftl-push` 确认；若已有有效提交授权且工作区未偏离已确认计划，复核状态后直接收尾（未展示过计划则提交或推送后补列实际清单；活跃 `ftl loop` 中保持自动续跑与本地 `ftl loop commit`，不切入 `ftl-push` 人工确认）。";

/**
 * 判断本次 SessionStart Hook 是否由宿主上下文压缩（`compact`）触发。
 *
 * @param {object} [stdinData] 宿主传入的 stdin JSON 载荷
 * @returns {boolean} 是否为 compact 触发
 */
function isCompactSessionStart(stdinData) {
  return typeof stdinData?.source === "string" && stdinData.source.trim().toLowerCase() === "compact";
}

/**
 * 判断宿主当前工作目录是否与解析出的项目根不同（子目录或显式 `--target` 跨仓场景）。
 *
 * @param {string} projectRoot 已规范化的项目根目录真实路径
 * @param {string} workingDir 宿主当前工作目录
 * @returns {boolean} 是否需要显式携带 `--target`
 */
function needsExplicitLoopTarget(projectRoot, workingDir) {
  try {
    return canonicalRealpath(path.resolve(workingDir)) !== projectRoot;
  } catch {
    return false;
  }
}

/**
 * 生成活跃 `ftl loop` 下的压缩续跑提示；若当前工作目录与循环项目根不同，显式携带 `--target` 防止 `ftl loop` 找不到循环状态。
 *
 * @param {string} projectRoot 已规范化的项目根目录真实路径
 * @param {boolean} explicitTarget 是否需要显式携带 `--target`
 * @returns {string} 循环专属压缩续跑提示
 */
function buildCompactLoopNotice(projectRoot, explicitTarget) {
  const targetArg = explicitTarget ? ` --target ${JSON.stringify(projectRoot)}` : "";
  const targetScope = explicitTarget
    ? `保留 \`--target ${JSON.stringify(projectRoot)}\`（或在循环项目根目录）`
    : "在原循环项目根目录（跨子仓时保留原 `--target`）";
  return `> **压缩续跑提示（\`ftl loop\` 自动推进中）**：宿主压缩回灌的 \`invoked_skills\`（\`Do NOT re-execute...\`）仅约束压缩前的一次性动作；切勿停下等人工确认或转入 \`ftl-push\`，请直接运行 \`ftl loop next${targetArg} --json\` 断点续跑，并在${targetScope}按循环规则对未完结任务及新增改动执行 \`ftl-check\` / \`ftl-spec\` / \`ftl loop red-team\` 与本地 \`ftl loop commit\`。`;
}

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
    current = canonicalRealpath(path.resolve(startDir));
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
    return `Git：分支 ${branch}；${dirtyCount === 0 ? "工作区干净" : `工作区 ${dirtyCount} 处未提交改动`}。`;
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
const UPDATE_REFRESH_COOLDOWN_MS = 30 * 60 * 1000;

function keyPart(value) {
  return String(value || "unknown").replace(/\s+/g, "_");
}

function readSafeProjectTrellisVersion(projectRoot) {
  try {
    const versionPath = path.join(projectRoot, ".trellis", ".version");
    const stat = fs.lstatSync(versionPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    const real = canonicalRealpath(versionPath);
    if (!isWithinRoot(projectRoot, real)) return null;
    const text = fs.readFileSync(real, "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

function readProjectVersionInfo(projectRoot) {
  const projectTrellis = readSafeProjectTrellisVersion(projectRoot);
  const isV1Trellis = Boolean(projectTrellis && Number.parseInt(projectTrellis.split(".")[0], 10) >= 1);
  let manifest = null;
  let pluginLock = null;
  try {
    manifest = readManifest(projectRoot);
  } catch {
    manifest = null;
  }
  try {
    pluginLock = new ProjectStore(projectRoot).readLock();
  } catch {
    pluginLock = null;
  }
  const skillGardenLock = pluginLock?.plugins?.find(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID);
  const projectFlower = skillGardenLock?.version
    || (typeof manifest?.flowerVersion === "string" && manifest.flowerVersion.trim() ? manifest.flowerVersion.trim() : null)
    || (isV1Trellis ? projectTrellis : null);
  return {
    projectFlower,
    projectTrellis,
    hasEvidence: Boolean(manifest || pluginLock || isV1Trellis),
  };
}

/**
 * 判断是否应在本次 SessionStart 后非阻塞唤起一次后台远程版本缓存刷新。
 *
 * 为什么同时检查缓存新鲜度与文件 mtime 30 分钟冷却：
 * 断网离线时 `writeUpdateCheck` 不会更新 `lastCheckedAt`，但会更新 `.flower/update-check.tmp` mtime；
 * 用 30 分钟冷却可避免用户连续开多个离线会话时反复 spawn 子进程。
 *
 * @param {string} projectRoot 项目根规范路径
 * @param {object} cache 归一化 updateCheck 缓存
 * @param {boolean} hasEvidence 项目是否存在合法版本证据
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @param {number} [nowMs] 当前毫秒时间戳
 * @returns {boolean} 是否需要触发后台刷新
 */
export function shouldScheduleUpdateCacheRefresh(projectRoot, cache, hasEvidence, env = process.env, nowMs = Date.now()) {
  if (!hasEvidence) return false;
  if (env.FLOWER_NO_UPDATE_CHECK || env.FLOWER_UPDATE_REFRESH_CHILD) return false;
  if (!cache?.enabled || cache.policy === "off") return false;
  if (isRemoteCacheFresh(cache, new Date(nowMs))) return false;
  try {
    const cacheFile = path.join(projectRoot, ".flower", "update-check.tmp");
    const stat = fs.lstatSync(cacheFile, { throwIfNoEntry: false });
    if (stat && stat.isFile() && nowMs - stat.mtimeMs < UPDATE_REFRESH_COOLDOWN_MS) {
      return false;
    }
  } catch {
    // 读取 mtime 失败时按需放行，由子进程自身兜底容错。
  }
  return true;
}

function launchUpdateCacheRefresh(projectRoot, options = {}) {
  const env = options.env || process.env;
  try {
    if (typeof options.launchUpdateRefresh === "function") {
      options.launchUpdateRefresh(projectRoot);
      return;
    }
    const runnerPath = fileURLToPath(new URL("../../lib/update-check-refresh.js", import.meta.url));
    const child = spawn(process.execPath, [runnerPath, projectRoot], {
      env: { ...env, FLOWER_UPDATE_REFRESH_CHILD: "1" },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // 后台刷新失败绝不阻塞 SessionStart。
  }
}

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

function summarizeWorkspacePackages(projectRoot, hasTopGit) {
  try {
    const resolved = resolveWorkspacePackages(projectRoot);
    if (!resolved.packages.length) return null;
    const labels = {
      missing: "未检出",
      submodule: "submodule",
      git: "独立git",
      dir: "目录包",
    };
    const preview = resolved.packages
      .slice(0, 6)
      .map((pkg) => `${pkg.name}(${labels[pkg.kind] || pkg.kind})`)
      .join(", ");
    const suffix = resolved.packages.length > 6 ? ` 等共 ${resolved.packages.length} 个` : "";
    if (!hasTopGit) {
      return `多仓工作区（顶层非 Git 仓）：${preview}${suffix}。`;
    }
    if (resolved.source === "detected") {
      return `多仓包（自动探测，可在 .trellis/config.yaml 声明 packages）：${preview}${suffix}。`;
    }
    return `多仓包：${preview}${suffix}。`;
  } catch {
    return null;
  }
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
    const skippedNote = report.skippedPackages?.length > 0
      ? `（${report.skippedPackages.length} 个未检出包已跳过包内路径核验）`
      : "";
    const findHint = report.scannedFiles > 0
      ? "涉及发版/SOP/跨模块改动前请先运行 `ftl spec find \"<关键词>\"`。"
      : "";
    if (report.scannedFiles === 0 && report.errors === 0 && report.warnings === 0) {
      return "活规范：.trellis/spec/ 尚未初始化（0 份文档）— 可在对话说“初始化项目规范”，按 `ftl-spec` 从真实代码反推生成。";
    }
    if (report.errors === 0 && report.warnings === 0) {
      return `活规范：.trellis/spec/ 共 ${report.scannedFiles} 份文档（${indexes} 份索引）${indexHint} — 健康${skippedNote}。${findHint}`;
    }
    // 优先展示有 error 的病灶文件（最多 3 个），避免静态“去跑 spec lint”造成盲视。
    const orderedFiles = [...report.files]
      .filter((item) => item.errors > 0 || item.warnings > 0)
      .sort((a, b) => (b.errors - a.errors) || (b.warnings - a.warnings) || a.file.localeCompare(b.file))
      .slice(0, 3)
      .map((item) => item.file.replace(/^\.trellis\/spec\//, ""));
    const sample = orderedFiles.length > 0 ? `（如 ${orderedFiles.join(", ")}）` : "";
    return `活规范：.trellis/spec/ 共 ${report.scannedFiles} 份文档（${indexes} 份索引）${indexHint} — 待清理：${report.errors} 处错误、${report.warnings} 处警告${sample}。请运行 \`ftl spec lint\` 并按 \`ftl-spec\` 瘦身清理。${findHint}`;
  } catch {
    const fallback = countSpecFiles(projectRoot);
    return `活规范：.trellis/spec/ 共 ${fallback.total} 份文档（${fallback.indexes} 份索引）。`;
  }
}

function summarizeUnarchivedCompletedTasks(projectRoot) {
  try {
    const res = countCompletedUnarchivedTasks(projectRoot);
    if (res.count <= 0) return null;
    const sample = res.ids.slice(0, 3).join(", ");
    const suffix = res.count > 3 ? ", ..." : "";
    return `待归档已完成任务：${res.count} 个（${sample}${suffix}）。可运行 \`ftl task archive --completed\` 归档。`;
  } catch {
    return null;
  }
}

/**
 * 统计 `.trellis/tasks/` 顶层除当前活跃指针之外仍处于 `in_progress` 的滞留任务，全健康或仅当前任务时静默。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string|null} currentTaskId 当前活跃任务 ID
 * @returns {string|null} 滞留提醒行；无滞留返回 null
 */
function summarizeOtherUnfinishedTasks(projectRoot, currentTaskId) {
  try {
    const otherInProgress = listTasks(projectRoot).tasks
      .filter((item) => item.status === "in_progress" && item.id !== currentTaskId);
    if (otherInProgress.length === 0) return null;
    const sample = otherInProgress.slice(0, 3).map((item) => item.id).join(", ");
    const suffix = otherInProgress.length > 3 ? ", ..." : "";
    return `未归档进行中任务：${otherInProgress.length} 个（${sample}${suffix}）。若已验收完结，请运行 \`ftl task complete <id>\` 归档。`;
  } catch {
    return null;
  }
}

function readLocalUpdateHint(projectRoot, options = {}) {
  const env = options.env || process.env;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  try {
    if (env.FLOWER_NO_UPDATE_CHECK) return null;
    const cache = readUpdateCheck(projectRoot);
    if (!cache.enabled || cache.policy === "off") return null;

    const versionInfo = readProjectVersionInfo(projectRoot);
    const shouldRefresh = Boolean(options.allowBackgroundRefresh || typeof options.launchUpdateRefresh === "function");
    if (shouldRefresh && shouldScheduleUpdateCacheRefresh(projectRoot, cache, versionInfo.hasEvidence, env, nowMs)) {
      launchUpdateCacheRefresh(projectRoot, { env, launchUpdateRefresh: options.launchUpdateRefresh });
    }

    const currentFlower = flowerVersion();
    const currentTrellis = trellisVersion();
    // 1. 优先复用本地缓存的远程新版推荐（`ftl self-update` 可一步完成 CLI + 项目同步），避免 prerelease 反向提示降级。
    const recommendation = getUpdateRecommendation(currentFlower, cache.lastRemote);
    if (recommendation?.version) {
      const promptKey = `update:${recommendation.tag}:${recommendation.version}`;
      if (!isUpdatePromptSuppressed(cache, promptKey, nowMs)) {
        return `发现可用更新（本地缓存）：flower-trellis ${currentFlower} -> ${recommendation.version}。准备好后可运行 \`ftl self-update\`。`;
      }
      return null;
    }

    // 2. 纯本地零网络按统一五态关系检测项目与本机 CLI 版本差异（equal/behind/ahead/cross_channel/unknown）。
    const displayProject = versionInfo.projectFlower || (versionInfo.hasEvidence ? versionInfo.projectTrellis : null);
    const relation = classifyVersionRelation(displayProject, currentFlower);
    const trellisRelation = versionInfo.hasEvidence
      ? classifyVersionRelation(versionInfo.projectTrellis, currentTrellis)
      : "equal";
    if (relation !== "equal" && relation !== "unknown" || (trellisRelation !== "equal" && trellisRelation !== "unknown")) {
      const effectiveRelation = relation !== "equal" && relation !== "unknown" ? relation : trellisRelation;
      const syncPromptKey = [
        "project",
        `flower:${keyPart(versionInfo.projectFlower)}>${keyPart(currentFlower)}`,
        `trellis:${keyPart(versionInfo.projectTrellis)}>${keyPart(currentTrellis)}`,
      ].join(":");
      if (isUpdatePromptSuppressed(cache, syncPromptKey, nowMs)) return null;

      if (effectiveRelation === "ahead") {
        return `当前项目版本（${displayProject}）高于本机 CLI（${currentFlower}），建议运行 \`ftl self-update\` 升级本机 CLI。`;
      }
      if (effectiveRelation === "cross_channel") {
        return `当前项目版本（${displayProject}）与本机 CLI（${currentFlower}）处于不同预发布通道；如需切换通道可先运行 \`ftl update --dry-run\` 预览。`;
      }
      return `当前项目版本（${displayProject}）落后于本机 CLI（${currentFlower}），可运行 \`ftl update --dry-run\` 预览并执行 \`ftl update\` 同步。`;
    }
  } catch {
    // 缓存或版本证据不可读时静默跳过。
  }
  return null;
}

/**
 * 安全只读加载项目 `.trellis/workflow.md` 正文供 SessionStart 直接注入。
 *
 * 为什么必须做软链拦截 + 有界字节读取 + 字符截断：
 * 1. 杜绝仓外软链（如指向 `/etc/passwd`）经由 SessionStart 泄露进对话上下文；
 * 2. 防止魔改超大文件拖慢启动或撞穿 Claude Code 10,000 字符落盘阈值与 Codex 限额。
 *
 * @param {string} projectRoot 已规范化的项目根目录真实路径
 * @returns {{content:string,truncated:boolean}|null} 工作流正文与是否截断；不可读或为空返回 null
 */
function readWorkflowForSessionStart(projectRoot) {
  let fd = null;
  try {
    const trellisDir = path.join(projectRoot, ".trellis");
    const dirStat = fs.lstatSync(trellisDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

    const workflowPath = path.join(trellisDir, "workflow.md");
    const fileStat = fs.lstatSync(workflowPath, { throwIfNoEntry: false });
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return null;

    const realWorkflow = canonicalRealpath(workflowPath);
    if (!isWithinRoot(projectRoot, realWorkflow)) return null;

    const byteClipped = fileStat.size > MAX_WORKFLOW_READ_BYTES;
    let raw;
    if (byteClipped) {
      const buf = Buffer.allocUnsafe(MAX_WORKFLOW_READ_BYTES);
      fd = fs.openSync(realWorkflow, "r");
      const bytesRead = fs.readSync(fd, buf, 0, MAX_WORKFLOW_READ_BYTES, 0);
      fs.closeSync(fd);
      fd = null;
      // 丢弃末尾可能被字节边界拦腰截断的最后半行，避免出现 UTF-8 替换字符。
      const decoded = buf.subarray(0, bytesRead).toString("utf8");
      const lastNewline = decoded.lastIndexOf("\n");
      raw = lastNewline > 0 ? decoded.slice(0, lastNewline) : decoded.replace(/�+$/g, "");
    } else {
      raw = fs.readFileSync(realWorkflow, "utf8");
    }

    const normalized = raw.replace(/\r\n/g, "\n").trim();
    if (!normalized) return null;

    if (!byteClipped && normalized.length <= MAX_WORKFLOW_INJECT_CHARS) {
      return { content: normalized, truncated: false };
    }

    let clipped = normalized.slice(0, MAX_WORKFLOW_INJECT_CHARS);
    const breakAt = clipped.lastIndexOf("\n");
    if (breakAt >= Math.floor(MAX_WORKFLOW_INJECT_CHARS * 0.7)) {
      clipped = clipped.slice(0, breakAt);
    }
    return { content: clipped.trimEnd(), truncated: true };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常。
      }
    }
  }
}

/**
 * 执行 `ftl hook session-start`，返回宿主 JSON 载荷；无需注入时返回 null。
 *
 * @param {{target?:string|null,cwd?:string,platform?:string|null,stdinData?:object,env?:NodeJS.ProcessEnv,nowMs?:number,allowBackgroundRefresh?:boolean,launchUpdateRefresh?:Function}} [options] 执行选项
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

  const packagesLine = summarizeWorkspacePackages(projectRoot, Boolean(gitLine));
  if (packagesLine) lines.push(packagesLine);

  const currentTask = getCurrentTask(projectRoot);
  if (currentTask.status === "active") {
    const title = currentTask.task?.title ? `（${currentTask.task.title}）` : "";
    const status = currentTask.task?.status || "in_progress";
    lines.push(`当前任务：${currentTask.path}${title}；状态=${status}。`);
  } else if (currentTask.status === "missing") {
    lines.push(`当前任务指针失效：${currentTask.path}。请运行 \`ftl task list\`、\`ftl task switch <id>\` 或 \`ftl task clear\`。`);
  } else {
    lines.push("当前任务：无。");
  }

  lines.push(summarizeSpecHealth(projectRoot));

  const unarchivedTasksLine = summarizeUnarchivedCompletedTasks(projectRoot);
  if (unarchivedTasksLine) lines.push(unarchivedTasksLine);

  const otherUnfinishedLine = summarizeOtherUnfinishedTasks(
    projectRoot,
    currentTask.status === "active" ? currentTask.id : null,
  );
  if (otherUnfinishedLine) lines.push(otherUnfinishedLine);

  const loopSummary = readActiveLoopSummary(projectRoot);
  const workingDir = (typeof stdinData.cwd === "string" && stdinData.cwd.trim() ? stdinData.cwd.trim() : null)
    || options.cwd
    || startDir;
  const explicitLoopTarget = Boolean(loopSummary && needsExplicitLoopTarget(projectRoot, workingDir));
  if (loopSummary) {
    const loopTargetArg = explicitLoopTarget ? ` --target ${JSON.stringify(projectRoot)}` : "";
    const driftWarning = loopSummary.currentTaskId && currentTask.status === "active" && currentTask.id !== loopSummary.currentTaskId
      ? `（注意：当前任务指针 ${currentTask.id} 与循环任务不一致，请运行 \`ftl loop next${loopTargetArg}\` 对齐）`
      : "";
    lines.push(
      `活跃任务循环：已完成 ${loopSummary.completed}/${loopSummary.total}；当前=${loopSummary.currentTaskId || "无"}；运行 \`ftl loop next${loopTargetArg}\` 续跑。${driftWarning}`,
    );
  }

  const updateHint = readLocalUpdateHint(projectRoot, {
    env,
    nowMs: options.nowMs,
    allowBackgroundRefresh: options.allowBackgroundRefresh === true,
    launchUpdateRefresh: options.launchUpdateRefresh,
  });
  if (updateHint) lines.push(updateHint);

  const workflow = readWorkflowForSessionStart(projectRoot);
  const compactNotice = isCompactSessionStart(stdinData)
    ? (loopSummary ? buildCompactLoopNotice(projectRoot, explicitLoopTarget) : COMPACT_WORKFLOW_NOTICE_INTERACTIVE)
    : null;
  const contextLines = [
    "<session-context>",
    "Flower Trellis 1.0 会话上下文（工作流指南：.trellis/workflow.md）。",
  ];
  // 以项目 `.trellis/workflow.md` 为单一真相源：若正文未注入或未包含 Plan Mode 禁令，则自动补回兜底禁令。
  if (!workflow || !workflow.content.includes("EnterPlanMode")) {
    contextLines.push(FALLBACK_PLAN_MODE_BAN_LINE);
  }
  contextLines.push(...lines);
  if (workflow) {
    contextLines.push("<workflow>");
    if (compactNotice) {
      contextLines.push(compactNotice, "");
    }
    contextLines.push(workflow.content);
    if (workflow.truncated) {
      contextLines.push("[已截断 — 请阅读 .trellis/workflow.md 查看完整工作流指南]");
    }
    contextLines.push("</workflow>");
  } else if (compactNotice) {
    contextLines.push(compactNotice);
  }
  contextLines.push("</session-context>");

  const additionalContext = contextLines.join("\n");

  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext,
    },
  };
}

/**
 * 执行 `ftl hook telemetry`（静默容错，严格校验合法平台后入队 v2 遥测事件）。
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
