/**
 * Flower Trellis 1.0 极简原生自动任务循环核心引擎（`ftl loop`）。
 *
 * 架构定位：
 * 严禁复刻原 4,485 行 `auto_loop.py`；以极简确定性状态机（状态落盘于 `.trellis/.runtime/loop/state.json`）
 * 承接显式 DAG 任务队列、Open Questions 前置门禁、脏基线隔离（含预暂存保护与失败残留晋升保护）、
 * 红队模式/diff 指纹绑定、修复预算上限、本地 `commit-only` 精确提交与上下文压缩幂等续跑。
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isPidAlive, killProcessTreeSync } from "../channel/process-tree.js";
import { runRedTeam } from "../channel/red-team.js";
import {
  getRedTeamJobStatus,
  recoverRedTeamJob,
  sendRedTeamJobMessage,
  startRedTeamJob,
  stopRedTeamJob,
  waitRedTeamJob,
} from "../channel/red-team-jobs.js";
import { readChannelAndRedTeamConfig } from "../channel/config.js";
import { INTERACTIVE_BLOCKER_KINDS } from "../channel/trust-check.js";
import { archiveTask, completeTask, isEmptyPrdSkeleton, normalizeTaskId, resolveSafeTaskDir } from "../runtime/task.js";
import { assertOrdinaryProjectRoot, atomicWriteFile, canonicalRealpath, resolveSafeProjectPath } from "../sync/hash.js";

const LOOP_STATE_REL = ".trellis/.runtime/loop/state.json";
const LOOP_ARCHIVE_LOCK_REL = ".trellis/.runtime/loop/archive.lock";
const CURRENT_TASK_REL = ".trellis/.current-task";
const DEFAULT_MAX_FIX_ROUNDS = 2;
const LOOP_ARCHIVE_COMMIT_MESSAGE = "chore(task): archive completed loop tasks";
const DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS = 10_000;
const DEFAULT_ARCHIVE_COMMIT_TIMEOUT_MS = 30_000;

const OPEN_Q_HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/;
const OPEN_Q_TITLE_RE = /(?:open\s+questions|待确认问题|开放问题|未决问题)/i;
const RESOLVED_ITEM_RE = /^(?:[-*+]\s+\[[xX]\](?:\s|$)|[-*+]?\s*(?:none|n\/a|无|暂无|已全部确认|已确认|（无）|\(none\)|-)\s*[。.!！]?$)/i;

function isPosixGroupAlive(pid) {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * 同步等待刚被强杀的超时进程组彻底退出，防止残留钩子子进程与随后的目录回滚产生竞争。
 *
 * @param {number|null|undefined} pid 进程组根 PID
 * @param {number} [maxWaitMs] 最长等待毫秒数
 * @returns {void}
 */
function waitReapedProcessTreeSync(pid, maxWaitMs = 300) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const deadline = Date.now() + maxWaitMs;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    const alive = process.platform === "win32"
      ? isPidAlive(pid)
      : (isPidAlive(pid) || isPosixGroupAlive(pid));
    if (!alive) return;
    Atomics.wait(sleepBuf, 0, 0, 20);
  }
}

/**
 * 同步执行 Git 命令，支持可选标准输入、超时预算及超时后整树回收钩子子进程。
 *
 * @param {string} cwd 工作目录
 * @param {string[]} args Git 参数列表
 * @param {{input?:string,timeoutMs?:number}} [options] 可选 stdin 输入与超时毫秒数
 * @returns {import("node:child_process").SpawnSyncReturns<string>} 进程执行结果
 */
function runGit(cwd, args, options = {}) {
  const hasInput = options.input !== undefined;
  const hasTimeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0;
  const spawnOpts = {
    cwd,
    encoding: "utf8",
    stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
  };
  if (hasInput) spawnOpts.input = options.input;
  if (hasTimeout) {
    spawnOpts.timeout = options.timeoutMs;
    // POSIX 独立进程组确保超时后 `killProcessTreeSync(pid)` 能连同 pre-commit 派生的孙进程整组回收。
    if (process.platform !== "win32") spawnOpts.detached = true;
  }
  const res = spawnSync("git", args, spawnOpts);
  if (hasTimeout && res.error?.code === "ETIMEDOUT" && res.pid) {
    killProcessTreeSync(res.pid);
    waitReapedProcessTreeSync(res.pid);
  }
  return res;
}

function resolveGitRoot(realRoot) {
  const res = runGit(realRoot, ["rev-parse", "--show-toplevel"]);
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`ftl loop 必须在 Git 仓库中运行:${realRoot}`);
  }
  return canonicalRealpath(res.stdout.trim());
}

function getHeadSha(gitRoot) {
  const res = runGit(gitRoot, ["rev-parse", "--verify", "HEAD"]);
  return res.status === 0 ? res.stdout.trim() : null;
}

function getCommitFiles(gitRoot, sha) {
  const res = runGit(gitRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", sha]);
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replaceAll("\\", "/"))
    .sort((a, b) => a.localeCompare(b));
}

function getCommitSubject(gitRoot, sha) {
  const res = runGit(gitRoot, ["log", "-1", "--format=%s", sha]);
  return res.status === 0 ? res.stdout.trim() : "";
}

function isPathTrackedInHead(gitRoot, relPath) {
  const res = runGit(gitRoot, ["ls-files", "--error-unmatch", "--", relPath]);
  return res.status === 0;
}

function toPosixRel(fromDir, absPath) {
  return path.relative(fromDir, absPath).split(path.sep).join("/");
}

function hashFileContent(absPath) {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      return crypto.createHash("sha256").update(`symlink:${fs.readlinkSync(absPath)}`).digest("hex");
    }
    if (!stat.isFile()) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

function isRuntimeIgnoredPath(gitRelPath, projectPrefix) {
  const prefix = projectPrefix ? `${projectPrefix}/` : "";
  const rel = prefix && gitRelPath.startsWith(prefix) ? gitRelPath.slice(prefix.length) : gitRelPath;
  return rel === ".trellis/.runtime"
    || rel.startsWith(".trellis/.runtime/")
    || rel === ".trellis/.current-task";
}

function isQueuedTaskMetaPath(gitRelPath, projectPrefix, queuedIds) {
  if (!queuedIds || queuedIds.size === 0) return false;
  const prefix = projectPrefix ? `${projectPrefix}/` : "";
  if (prefix && !gitRelPath.startsWith(prefix)) return false;
  const rel = prefix ? gitRelPath.slice(prefix.length) : gitRelPath;
  if (!rel.startsWith(".trellis/tasks/")) return false;
  const parts = rel.slice(".trellis/tasks/".length).split("/");
  // 同时排除队列任务的顶层目录与其归档目录（`.trellis/tasks/archive/<YYYY-MM>/<id>/**`），
  // 防止已完结任务被手工归档或仅磁盘归档后混入后续活跃任务的 ownedFiles、红队指纹或提交范围。
  if (parts[0] === "archive") {
    return parts.length >= 3 && /^\d{4}-\d{2}$/.test(parts[1]) && queuedIds.has(parts[2]);
  }
  return queuedIds.has(parts[0]);
}

/**
 * 抓拍 Git 仓库当前所有脏/未跟踪文件路径、状态码与文件内容 SHA-256。
 *
 * 为什么使用 `git status --porcelain=v1 -z -uall`：
 * `-z` 以 NUL 分隔路径，彻底避开中文、空格引号转义差异，并正确解出重命名（`R`/`C`）的源路径。
 *
 * @param {string} gitRoot Git 仓库根目录
 * @param {string} projectPrefix 项目目录相对 gitRoot 的前缀（同根为空串）
 * @returns {Record<string, {status:string,sha256:string|null}>} 路径快照映射
 */
export function captureGitDirtySnapshot(gitRoot, projectPrefix = "") {
  const res = runGit(gitRoot, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (res.status !== 0) {
    throw new Error(`读取 Git 工作区状态失败:${res.stderr.trim() || "git status 非零退出"}`);
  }
  const snapshot = {};
  const tokens = res.stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    const isRenameOrCopy = status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C";
    const origPath = isRenameOrCopy ? tokens[++i] : null;

    for (const candidate of [filePath, origPath]) {
      if (!candidate || isRuntimeIgnoredPath(candidate, projectPrefix)) continue;
      const abs = path.join(gitRoot, candidate);
      snapshot[candidate] = {
        status,
        sha256: hashFileContent(abs),
      };
    }
  }
  return snapshot;
}

/**
 * 扫描任务 `prd.md` 中未决的 `Open Questions` 条目（忽略围栏代码块、`[x]` 已勾选及“无/None”占位行）。
 *
 * @param {string} prdContent `prd.md` 文本内容
 * @returns {string[]} 未决问题列表
 */
export function scanUnresolvedOpenQuestions(prdContent) {
  if (typeof prdContent !== "string" || !prdContent.trim()) return [];
  const lines = prdContent.replace(/\r\n/g, "\n").split("\n");
  const unresolved = [];
  let inFence = false;
  let inSectionLevel = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = trimmed.match(OPEN_Q_HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2];
      if (OPEN_Q_TITLE_RE.test(title)) {
        inSectionLevel = level;
      } else if (inSectionLevel > 0 && level <= inSectionLevel) {
        inSectionLevel = 0;
      } else if (inSectionLevel > 0 && level > inSectionLevel) {
        // 允许在 `## Open Questions` 下用 `### 具体问题？` 子标题表达未决事项。
        if (!RESOLVED_ITEM_RE.test(title)) {
          unresolved.push(title.trim());
        }
      }
      continue;
    }

    if (inSectionLevel === 0) continue;
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) continue;
    if (RESOLVED_ITEM_RE.test(trimmed)) continue;
    unresolved.push(trimmed.replace(/^[-*+]\s+(?:\[\s\]\s+)?/, "").trim());
  }
  return unresolved;
}

function getLoopStatePath(realRoot) {
  return resolveSafeProjectPath(realRoot, LOOP_STATE_REL, { expectKind: "file" });
}

function saveLoopState(realRoot, state) {
  const statePath = resolveSafeProjectPath(realRoot, LOOP_STATE_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  state.updatedAt = new Date().toISOString();
  atomicWriteFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 0o644);
}

/**
 * 读取当前项目已持久化的循环状态；不存在返回 null，文件损坏则明确报错。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {object|null} 循环状态对象
 */
export function loadLoopState(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const statePath = getLoopStatePath(realRoot);
  if (!fs.existsSync(statePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch (error) {
    throw new Error(`循环状态文件损坏（${LOOP_STATE_REL}）:${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.order) || !parsed.tasks) {
    throw new Error(`循环状态文件格式无效（${LOOP_STATE_REL}）`);
  }
  return parsed;
}

/**
 * 供 `ftl hook session-start` 读取的轻量只读摘要（异常静默返回 null，绝不干扰宿主启动）。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{status:string,total:number,completed:number,blocked:number,failed:number,currentTaskId:string|null}|null} 活跃循环摘要
 */
export function readActiveLoopSummary(projectRoot) {
  try {
    const state = loadLoopState(projectRoot);
    if (!state || state.status !== "running") return null;
    const tasks = state.order.map((id) => state.tasks[id]).filter(Boolean);
    return {
      status: state.status,
      total: tasks.length,
      completed: tasks.filter((t) => t.status === "completed").length,
      blocked: tasks.filter((t) => t.status === "blocked").length,
      failed: tasks.filter((t) => t.status === "failed").length,
      currentTaskId: state.currentTaskId || null,
    };
  } catch {
    return null;
  }
}

function findArchivedTaskJsonRel(realRoot, taskId) {
  const archiveRootAbs = resolveSafeProjectPath(realRoot, ".trellis/tasks/archive", { expectKind: "directory" });
  if (!fs.existsSync(archiveRootAbs)) return null;
  // 按月份倒序查找最新归档记录，跳过软链与非目录项。
  const months = fs.readdirSync(archiveRootAbs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && /^\d{4}-\d{2}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a));
  for (const month of months) {
    const candidateRel = `.trellis/tasks/archive/${month}/${taskId}/task.json`;
    const candidateAbs = resolveSafeProjectPath(realRoot, candidateRel, { expectKind: "file" });
    if (fs.existsSync(candidateAbs)) return candidateRel;
  }
  return null;
}

function readTaskMeta(realRoot, taskId, options = {}) {
  let jsonRel = `.trellis/tasks/${taskId}/task.json`;
  let jsonAbs = resolveSafeProjectPath(realRoot, jsonRel, { expectKind: "file" });
  if (!fs.existsSync(jsonAbs)) {
    if (!options.includeArchive) return null;
    const archivedRel = findArchivedTaskJsonRel(realRoot, taskId);
    if (!archivedRel) return null;
    jsonRel = archivedRel;
    jsonAbs = resolveSafeProjectPath(realRoot, jsonRel, { expectKind: "file" });
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(jsonAbs, "utf8"));
  } catch (error) {
    // 严禁静默吞掉损坏的 task.json，防止手写 depends_on 丢失或被默认对象覆盖。
    throw new Error(`任务元数据 JSON 损坏（${jsonRel}）:${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`任务元数据格式无效（${jsonRel}）`);
  }
  return parsed;
}

function parseDependsOnSpecs(rawSpecs) {
  const map = new Map();
  for (const item of rawSpecs || []) {
    const raw = String(item || "").trim();
    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0 || colonIdx === raw.length - 1) {
      throw new Error(`--depends-on 格式必须为 <child:parent[,parent2]>:${raw}`);
    }
    const child = normalizeTaskId(raw.slice(0, colonIdx));
    const parents = raw.slice(colonIdx + 1).split(",").map((p) => normalizeTaskId(p));
    if (!map.has(child)) map.set(child, []);
    for (const parent of parents) {
      if (!map.get(child).includes(parent)) map.get(child).push(parent);
    }
  }
  return map;
}

function assertAcyclicDag(order, depsById) {
  const inDegree = new Map();
  const children = new Map();
  for (const id of order) {
    inDegree.set(id, 0);
    children.set(id, []);
  }
  for (const id of order) {
    for (const dep of depsById.get(id) || []) {
      if (!inDegree.has(dep)) continue;
      inDegree.set(id, inDegree.get(id) + 1);
      children.get(dep).push(id);
    }
  }
  const queue = order.filter((id) => inDegree.get(id) === 0);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited += 1;
    for (const next of children.get(cur) || []) {
      inDegree.set(next, inDegree.get(next) - 1);
      if (inDegree.get(next) === 0) queue.push(next);
    }
  }
  if (visited !== order.length) {
    const cyclic = order.filter((id) => inDegree.get(id) > 0);
    throw new Error(`任务依赖存在环路（DAG 校验失败）:${cyclic.join(", ")}`);
  }
}

function isWithinProjectPrefix(gitRelPath, projectPrefix) {
  if (!projectPrefix) return true;
  return gitRelPath === projectPrefix || gitRelPath.startsWith(`${projectPrefix}/`);
}

function computeWorkspaceDiffView(state, task, currentSnapshot) {
  const queuedIds = new Set(state.order);
  const protectedBaseline = state.protectedBaseline || {};
  const taskBaseline = task?.taskBaseline || {};
  const protectedConflicts = [];
  const ownedFiles = [];

  for (const [filePath, baselineEntry] of Object.entries(protectedBaseline)) {
    const cur = currentSnapshot[filePath];
    // 既有脏文件被删改导致内容哈希变化时记为冲突，避免静默覆写或混入无关改动。
    if (!cur || cur.sha256 !== baselineEntry.sha256) {
      protectedConflicts.push(filePath);
    }
  }

  for (const [filePath, curEntry] of Object.entries(currentSnapshot)) {
    // Monorepo 子目录模式（--target apps/web）下，绝不自动把兄弟目录改动纳入本任务提交范围。
    if (!isWithinProjectPrefix(filePath, state.projectPrefix)) continue;
    if (Object.prototype.hasOwnProperty.call(protectedBaseline, filePath)) continue;
    if (isQueuedTaskMetaPath(filePath, state.projectPrefix, queuedIds)) continue;
    const baseEntry = taskBaseline[filePath];
    if (!baseEntry || baseEntry.sha256 !== curEntry.sha256 || baseEntry.status !== curEntry.status) {
      ownedFiles.push(filePath);
    }
  }

  ownedFiles.sort();
  protectedConflicts.sort();
  return { ownedFiles, protectedConflicts };
}

function computeOwnedDiffFingerprint(ownedFiles, currentSnapshot) {
  const h = crypto.createHash("sha256");
  for (const filePath of [...ownedFiles].sort()) {
    const entry = currentSnapshot[filePath];
    h.update(`${filePath}\0${entry?.status || ""}\0${entry?.sha256 || "deleted"}\n`);
  }
  return h.digest("hex");
}

function evaluateRedTeamStatus(task, currentDiffFingerprint) {
  // 独立读取最近一次 diff 红队记录，确保后续 design 红队 PASS 绝不消除既有的 diff REVISE 阻断。
  const diffRt = task.lastDiffRedTeam || (task.lastRedTeam?.mode === "diff" ? task.lastRedTeam : null);
  if (!diffRt) {
    return task.lastRedTeam?.mode === "design" ? "design_only" : "none";
  }
  if (!diffRt.verdict) return "failed";
  if (diffRt.verdict !== "PASS") {
    return diffRt.diffFingerprint && currentDiffFingerprint && diffRt.diffFingerprint !== currentDiffFingerprint
      ? "revise_modified"
      : "revise";
  }
  if (diffRt.diffFingerprint !== currentDiffFingerprint) return "stale";
  return "passed";
}

/**
 * 为默认模式（未启用 `--require-red-team`）生成忠于指纹证据的提交风险提示。
 *
 * @param {string} taskId 任务 ID
 * @param {string} rtStatus 提交时的红队状态
 * @returns {string|null} 风险提示文本（无风险时返回 null）
 */
function buildDefaultModeRedTeamNotice(taskId, rtStatus) {
  if (rtStatus === "revise_modified") {
    return `注：任务 ${taskId} 在 diff 红队 REVISE 后任务改动快照已变化且提交前未再次复核，当前未启用 --require-red-team 已按分诊放行`;
  }
  if (rtStatus === "revise") {
    return `注：任务 ${taskId} 最近一次 diff 红队状态为 revise（任务改动快照未变化），当前未启用 --require-red-team 已按分诊放行`;
  }
  if (rtStatus === "stale") {
    return `注：任务 ${taskId} 在 diff 红队 PASS 后任务改动快照已变化（stale），当前未启用 --require-red-team 已按分诊放行`;
  }
  if (rtStatus === "failed") {
    return `注：任务 ${taskId} 最近一次 diff 红队异常未产出合法结论（failed），当前未启用 --require-red-team 已放行`;
  }
  return null;
}

function setCurrentTaskPointer(realRoot, taskRelPath) {
  const currentAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  atomicWriteFile(currentAbs, `${taskRelPath}\n`, 0o644);
}

function clearCurrentTaskPointerIfMatches(realRoot, taskRelPath) {
  const currentAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, { expectKind: "file" });
  if (!fs.existsSync(currentAbs)) return;
  const cur = fs.readFileSync(currentAbs, "utf8").trim();
  if (cur === taskRelPath) fs.unlinkSync(currentAbs);
}

/**
 * 启动新的显式 DAG 任务循环：校验队列、DAG 无环、空 PRD / Open Questions 门禁并抓拍脏基线。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{tasks:string[],dependsOn?:string[],maxFixRounds?:number,requireRedTeam?:boolean,allowOpenQuestions?:boolean,allowEmptyPrd?:boolean}} options 启动选项
 * @returns {{ok:boolean,exitCode:number,state?:object,blockedTasks?:Array<{id:string,questions:string[]}>,emptyPrdTasks?:string[],error?:string}} 启动结果
 */
export function startLoop(projectRoot, options) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const existing = loadLoopState(realRoot);
  if (existing && existing.status === "running") {
    throw new Error(`已有运行中的任务循环（${existing.id}），请先执行 ftl loop status / ftl loop stop --reset`);
  }

  const rawTasks = Array.isArray(options?.tasks) ? options.tasks : [];
  if (rawTasks.length === 0) {
    throw new Error("请至少指定一个任务 ID:ftl loop start <task1> [task2...]");
  }

  const order = [];
  const seen = new Set();
  for (const ref of rawTasks) {
    const id = normalizeTaskId(ref);
    if (seen.has(id)) throw new Error(`任务队列中存在重复任务:${id}`);
    seen.add(id);
    order.push(id);
  }

  const cliDeps = parseDependsOnSpecs(options.dependsOn);
  for (const child of cliDeps.keys()) {
    if (!seen.has(child)) {
      throw new Error(`--depends-on 中的子任务不在本次队列中:${child}`);
    }
  }

  const depsById = new Map();
  const taskRecords = {};
  const blockedOpenQuestions = [];
  const emptyPrdTasks = [];
  const allowEmptyPrd = Boolean(options?.allowEmptyPrd);

  for (const id of order) {
    const info = resolveSafeTaskDir(realRoot, id);
    if (!fs.existsSync(info.absPath)) {
      throw new Error(`任务目录不存在:${info.relPath}`);
    }
    const meta = readTaskMeta(realRoot, id);
    const mergedDeps = [];
    const addDep = (depRef) => {
      const depId = normalizeTaskId(depRef);
      if (depId === id) throw new Error(`任务不能依赖自身:${id}`);
      if (!mergedDeps.includes(depId)) mergedDeps.push(depId);
    };
    if (Array.isArray(meta?.depends_on)) {
      for (const dep of meta.depends_on) addDep(dep);
    }
    for (const dep of cliDeps.get(id) || []) addDep(dep);

    for (const depId of mergedDeps) {
      if (!seen.has(depId)) {
        const depMeta = readTaskMeta(realRoot, depId, { includeArchive: true });
        if (depMeta?.status !== "completed") {
          throw new Error(`任务 ${id} 的依赖 ${depId} 不在本次队列中且尚未完成`);
        }
      }
    }
    depsById.set(id, mergedDeps);

    const isPreCompleted = meta?.status === "completed";
    const prdAbs = resolveSafeProjectPath(realRoot, `${info.relPath}/prd.md`, { expectKind: "file" });
    const prdExists = fs.existsSync(prdAbs);
    const prdRaw = prdExists ? fs.readFileSync(prdAbs, "utf8") : "";
    if (!isPreCompleted && !allowEmptyPrd && (!prdExists || isEmptyPrdSkeleton(prdRaw))) {
      emptyPrdTasks.push(id);
    }
    if (!isPreCompleted && !options.allowOpenQuestions && prdExists) {
      const questions = scanUnresolvedOpenQuestions(prdRaw);
      if (questions.length > 0) {
        blockedOpenQuestions.push({ id, questions });
      }
    }

    taskRecords[id] = {
      id,
      path: info.relPath,
      title: meta?.title || id,
      dependsOn: mergedDeps,
      status: isPreCompleted ? "completed" : "pending",
      fixRounds: 0,
      redTeamRounds: 0,
      taskBaseline: null,
      taskStartHead: null,
      lastRedTeam: null,
      lastDiffRedTeam: null,
      activeRedTeamJob: null,
      lastRedTeamJobId: null,
      commitSha: null,
      committedFiles: [],
      committedRedTeamStatus: null,
      failureReason: null,
      blockedBy: null,
    };
  }

  assertAcyclicDag(order, depsById);

  if (blockedOpenQuestions.length > 0 || emptyPrdTasks.length > 0) {
    let error;
    if (blockedOpenQuestions.length > 0 && emptyPrdTasks.length > 0) {
      error = "检测到任务 prd.md 存在未决 Open Questions 或仍为空骨架，请先补充/确认（或显式传 --allow-open-questions / --allow-empty-prd）";
    } else if (blockedOpenQuestions.length > 0) {
      error = "检测到任务 prd.md 存在未决 Open Questions，请先向用户确认（或显式传 --allow-open-questions）";
    } else {
      error = "检测到任务 prd.md 缺失或为空骨架，请先补充目标与验收标准（或显式传 --allow-empty-prd）";
    }
    return {
      ok: false,
      exitCode: 2,
      blockedTasks: blockedOpenQuestions,
      emptyPrdTasks,
      error,
    };
  }

  const gitRoot = resolveGitRoot(realRoot);
  const projectPrefix = toPosixRel(gitRoot, realRoot);
  const initialSnapshot = captureGitDirtySnapshot(gitRoot, projectPrefix);
  const queuedIds = new Set(order);
  const protectedBaseline = {};
  for (const [filePath, entry] of Object.entries(initialSnapshot)) {
    // 队列内任务自身 `.trellis/tasks/<id>/**` 元数据由循环托管，绝不纳入用户脏基线防自锁。
    if (isQueuedTaskMetaPath(filePath, projectPrefix, queuedIds)) continue;
    protectedBaseline[filePath] = { ...entry, source: "initial" };
  }

  const maxFixRounds = Number.isInteger(options.maxFixRounds) && options.maxFixRounds >= 0
    ? options.maxFixRounds
    : DEFAULT_MAX_FIX_ROUNDS;
  const redTeamCfg = readChannelAndRedTeamConfig(realRoot).redTeam;

  const state = {
    schemaVersion: 1,
    id: `loop-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
    status: "running",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    maxFixRounds,
    maxRedTeamRounds: redTeamCfg.maxRounds || 2,
    requireRedTeam: Boolean(options.requireRedTeam),
    gitRoot,
    projectPrefix,
    startHead: getHeadSha(gitRoot),
    currentTaskId: null,
    protectedBaseline,
    order,
    tasks: taskRecords,
    pendingArchive: null,
    archiveResult: null,
  };

  saveLoopState(realRoot, state);
  return { ok: true, exitCode: 0, state };
}

function isDependencySatisfied(state, depId) {
  if (state.tasks[depId]) return state.tasks[depId].status === "completed";
  return true; // 外部依赖已在 start 阶段验证为 completed。
}

function computeTerminalLoopStatus(state) {
  const allCompleted = state.order.every((id) => state.tasks[id].status === "completed");
  return allCompleted ? "completed" : "finished_with_blocks";
}

function resolveArchiveMonthForLoop(completedAt, now) {
  const match = typeof completedAt === "string" ? completedAt.trim().match(/^(\d{4}-\d{2})\b/) : null;
  if (match) return match[1];
  return now.toISOString().slice(0, 7);
}

function listTrackedFilesInHead(gitRoot, dirGitRel) {
  const res = runGit(
    gitRoot,
    ["--literal-pathspecs", "ls-tree", "-r", "--name-only", "-z", "HEAD", "--", dirGitRel],
    { timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS },
  );
  if (res.error || res.status !== 0) {
    const err = res.error?.message || String(res.stderr || res.stdout || `git ls-tree 退出码 ${res.status}`).trim();
    return { ok: false, files: [], error: err };
  }
  const files = (res.stdout || "")
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replaceAll("\\", "/"))
    .sort((a, b) => a.localeCompare(b));
  return { ok: true, files, error: null };
}

function listIndexFiles(gitRoot, dirGitRel) {
  const res = runGit(
    gitRoot,
    ["--literal-pathspecs", "ls-files", "-z", "--", dirGitRel],
    { timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS },
  );
  if (res.error || res.status !== 0) {
    const err = res.error?.message || String(res.stderr || res.stdout || `git ls-files 退出码 ${res.status}`).trim();
    return { ok: false, files: [], error: err };
  }
  const files = (res.stdout || "")
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replaceAll("\\", "/"))
    .sort((a, b) => a.localeCompare(b));
  return { ok: true, files, error: null };
}

function checkMergeInProgress(gitRoot) {
  const res = runGit(gitRoot, ["rev-parse", "--git-path", "MERGE_HEAD"], {
    timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
  });
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    const err = res.error?.message || String(res.stderr || res.stdout || `git rev-parse MERGE_HEAD 退出码 ${res.status}`).trim();
    return { ok: false, inMerge: false, error: err };
  }
  return { ok: true, inMerge: fs.existsSync(path.resolve(gitRoot, res.stdout.trim())), error: null };
}

function hasProtectedBaselineCollision(protectedBaseline, dirGitRel) {
  const keys = Object.keys(protectedBaseline || {});
  const prefix = `${dirGitRel}/`;
  return keys.some((key) => key === dirGitRel || key.startsWith(prefix) || dirGitRel.startsWith(`${key}/`));
}

function collectRegularFilesRecursive(absDir, gitRoot) {
  const collected = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) collected.push(toPosixRel(gitRoot, full));
    }
  };
  if (fs.existsSync(absDir)) walk(absDir);
  return collected.sort((a, b) => a.localeCompare(b));
}

/**
 * 通过 `git check-ignore --no-index -z --stdin` 精确识别被项目 `.gitignore` 忽略的路径集合。
 *
 * 为什么必须传 `--no-index` 且显式区分退出码 0、1 与其它错误：
 * 1. 不带 `--no-index` 时 Git 会跳过已在索引中的 `A `/`AM` 暂存路径，导致命中原路径规则的敏感文件搬移后泄露入库；
 * 2. Git 约定退出码 0 表示至少命中一条忽略、1 表示全部未忽略、128/超时表示校验异常；
 *    异常时必须 fail-safe 放弃自动提交，绝不误判为未忽略进而触发 `git add -N` 报错。
 *
 * @param {string} gitRoot Git 仓库根
 * @param {string[]} relPaths 待检测的仓库相对路径
 * @returns {{ok:boolean,ignored:Set<string>,error:string|null}} 检测结果
 */
function checkGitIgnoredPaths(gitRoot, relPaths) {
  if (!relPaths || relPaths.length === 0) {
    return { ok: true, ignored: new Set(), error: null };
  }
  const res = runGit(
    gitRoot,
    ["check-ignore", "--no-index", "-z", "--stdin"],
    {
      input: `${relPaths.join("\0")}\0`,
      timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
    },
  );
  if (res.error) {
    return { ok: false, ignored: new Set(), error: res.error.message || "git check-ignore 执行异常" };
  }
  if (res.status === 1) {
    return { ok: true, ignored: new Set(), error: null };
  }
  if (res.status === 0) {
    const ignored = new Set(
      String(res.stdout || "")
        .split("\0")
        .filter(Boolean)
        .map((p) => p.replaceAll("\\", "/")),
    );
    return { ok: true, ignored, error: null };
  }
  return {
    ok: false,
    ignored: new Set(),
    error: String(res.stderr || res.stdout || `git check-ignore 退出码 ${res.status}`).trim(),
  };
}

function matchesPendingArchiveHead(gitRoot, sha, pending) {
  if (!sha || !pending || !Array.isArray(pending.expectedCommitFiles) || pending.expectedCommitFiles.length === 0) {
    return false;
  }
  const headSubject = getCommitSubject(gitRoot, sha);
  if (pending.message && headSubject !== pending.message.split(/\r?\n/)[0].trim()) {
    return false;
  }
  const committedInHead = getCommitFiles(gitRoot, sha);
  const expectedFiles = [...pending.expectedCommitFiles].sort((a, b) => a.localeCompare(b));
  return committedInHead.length === expectedFiles.length
    && committedInHead.every((f, idx) => f === expectedFiles[idx]);
}

function tryRemoveEmptyArchiveParents(realRoot, archivedRelPath) {
  try {
    const monthDirAbs = path.dirname(resolveSafeProjectPath(realRoot, archivedRelPath, { expectKind: "directory" }));
    if (fs.existsSync(monthDirAbs) && fs.readdirSync(monthDirAbs).length === 0) {
      fs.rmdirSync(monthDirAbs);
    }
  } catch {
    // 非空或已移除时静默跳过，绝不影响主流程。
  }
}

/**
 * 清理归档提交成功后已失效的旧路径暂存新增（`A `）索引项，绝不触碰其他无关暂存文件；
 * 清理失败时显式返回受影响路径与错误原因，严禁静默吞错。
 *
 * @param {string} gitRoot Git 仓库根
 * @param {string[]} stagedOnlyPaths 原路径仅在 index 而不在 HEAD 的文件路径
 * @returns {{ok:boolean,failedPaths:string[],error:string|null}} 索引清理结果
 */
function cleanupArchivedStagedOnlyIndex(gitRoot, stagedOnlyPaths) {
  const unique = [...new Set(stagedOnlyPaths || [])];
  if (unique.length === 0) return { ok: true, failedPaths: [], error: null };
  const res = runGit(gitRoot, ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...unique], {
    timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
  });
  if (res.error || res.status !== 0) {
    const err = res.error?.message || String(res.stderr || res.stdout || `git reset HEAD 退出码 ${res.status}`).trim();
    return { ok: false, failedPaths: unique, error: err };
  }
  return { ok: true, failedPaths: [], error: null };
}

const ARCHIVE_LOCK_INIT_GRACE_MS = 2000;
const ARCHIVE_REAP_LOCK_STALE_MS = 5000;

/**
 * 读取指定路径在 Git 索引中的暂存条目（stage 0 的 mode/sha/path），供无 HEAD 仓库提交前崩溃恢复还原原 `AM` 暂存版本；
 * 严格区分“查询成功但索引为空”与“查询失败”，查询失败时返回 `ok: false` 供调用方 fail-closed 中止。
 *
 * @param {string} gitRoot Git 仓库根
 * @param {string[]} relPaths 仓库相对路径列表
 * @returns {{ok:boolean,entries:Array<{mode:string,sha:string,path:string}>,error:string|null}} 查询结果
 */
function readStagedEntries(gitRoot, relPaths) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) {
    return { ok: true, entries: [], error: null };
  }
  const res = runGit(gitRoot, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...relPaths], {
    timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
  });
  if (res.error || res.status !== 0) {
    const error = res.error?.message || String(res.stderr || res.stdout || `git ls-files --stage 退出码 ${res.status}`).trim();
    return { ok: false, entries: [], error };
  }
  const entries = [];
  for (const token of String(res.stdout || "").split("\0")) {
    if (!token) continue;
    const tabIdx = token.indexOf("\t");
    if (tabIdx <= 0) continue;
    const [mode, sha, stage] = token.slice(0, tabIdx).trim().split(/\s+/);
    const entryPath = token.slice(tabIdx + 1).replaceAll("\\", "/");
    if (stage === "0" && mode && sha && entryPath) {
      entries.push({ mode, sha, path: entryPath });
    }
  }
  return { ok: true, entries, error: null };
}

/**
 * 核验指定 Git 提交 SHA 的变动文件集合与提交主题是否与预登记提交锚点完全一致。
 *
 * @param {string} gitRoot Git 仓库根
 * @param {string|null|undefined} sha 待核验提交 SHA
 * @param {string[]} expectedFiles 已排序的预期提交文件集合
 * @param {string|null|undefined} message 预期提交消息
 * @returns {boolean} 是否精确匹配
 */
function matchesCommitEvidence(gitRoot, sha, expectedFiles, message) {
  if (!sha || !Array.isArray(expectedFiles) || expectedFiles.length === 0) return false;
  const committedInHead = getCommitFiles(gitRoot, sha);
  const headSubject = getCommitSubject(gitRoot, sha);
  const filesMatch = committedInHead.length === expectedFiles.length
    && committedInHead.every((f, idx) => f === expectedFiles[idx]);
  const messageMatches = !message || headSubject === message.split(/\r?\n/)[0].trim();
  return filesMatch && messageMatches;
}

/**
 * 通过“写满临时文件 + 原子硬链发布”（不支持硬链时回退 `O_EXCL` + 初始化宽限期）获取 `.trellis/.runtime/loop/archive.lock` 单执行者互斥权；
 * 彻底消除空锁文件发布窗口；若锁文件已存在且持有进程存活（或尚在初始化宽限期内）直接拒绝，若持有进程已死则回收陈旧锁后重试一次。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} [operationLabel] 锁冲突报错中的动作描述
 * @returns {() => void} 释放互斥锁回调
 */
function acquireArchiveLock(realRoot, operationLabel = "终态归档") {
  const lockAbs = resolveSafeProjectPath(realRoot, LOOP_ARCHIVE_LOCK_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;

  const tryPublishLock = () => {
    const tmpAbs = `${lockAbs}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpAbs, payload, { encoding: "utf8", mode: 0o600 });
    try {
      fs.linkSync(tmpAbs, lockAbs);
    } catch (error) {
      if (error?.code === "EPERM" || error?.code === "EXDEV" || error?.code === "ENOTSUP" || error?.code === "ENOSYS") {
        // 少数不支持硬链的文件系统回退 wx，由读取侧 2 秒初始化宽限期防并发误删空锁。
        const fd = fs.openSync(lockAbs, "wx", 0o600);
        try {
          fs.writeFileSync(fd, payload, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        return;
      }
      throw error;
    } finally {
      try {
        fs.unlinkSync(tmpAbs);
      } catch {
        // 临时文件已清理时静默忽略。
      }
    }
  };

  const inspectLockState = () => {
    let holderPid = null;
    let parseFailed = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockAbs, "utf8"));
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0) holderPid = parsed.pid;
      else parseFailed = true;
    } catch (readErr) {
      if (readErr?.code === "ENOENT") return { missing: true, active: false, initializing: false, holderPid: null };
      parseFailed = true;
    }
    if (holderPid && holderPid !== process.pid && isPidAlive(holderPid)) {
      return { missing: false, active: true, initializing: false, holderPid };
    }
    if (parseFailed) {
      try {
        const stat = fs.lstatSync(lockAbs);
        if (Date.now() - stat.mtimeMs < ARCHIVE_LOCK_INIT_GRACE_MS) {
          return { missing: false, active: true, initializing: true, holderPid: null };
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") return { missing: true, active: false, initializing: false, holderPid: null };
        throw statErr;
      }
    }
    return { missing: false, active: false, initializing: false, holderPid };
  };

  /**
   * 仅通过 `archive.lock.reap` 串行化陈旧锁回收，并在持回收锁后二次复核 `archive.lock` 仍为陈旧态才删除，
   * 杜绝两个进程同时看到死 PID 后 B 误删 A 刚发布的新锁。
   */
  const tryReapStaleLockSafely = () => {
    const reapAbs = `${lockAbs}.reap`;
    let reapAcquired = false;
    for (let r = 0; r < 2; r += 1) {
      try {
        const fd = fs.openSync(reapAbs, "wx", 0o600);
        try {
          fs.writeFileSync(fd, payload, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        reapAcquired = true;
        break;
      } catch (reapErr) {
        if (reapErr?.code !== "EEXIST") throw reapErr;
        try {
          const stat = fs.lstatSync(reapAbs);
          if (Date.now() - stat.mtimeMs >= ARCHIVE_REAP_LOCK_STALE_MS) {
            fs.unlinkSync(reapAbs);
            continue;
          }
        } catch {
          continue;
        }
        return false;
      }
    }
    if (!reapAcquired) return false;
    try {
      const latest = inspectLockState();
      if (latest.missing) return true;
      if (latest.active) {
        const detail = latest.initializing ? "锁初始化中" : `pid=${latest.holderPid}`;
        throw new Error(`${operationLabel}正由另一进程执行中（${detail}），请等待完成后再运行 ftl loop next`);
      }
      try {
        fs.unlinkSync(lockAbs);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
      }
      return true;
    } finally {
      try {
        fs.unlinkSync(reapAbs);
      } catch {
        // 回收锁已被清理时静默忽略。
      }
    }
  };

  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      tryPublishLock();
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const status = inspectLockState();
      if (status.missing) continue;
      if (status.active) {
        const detail = status.initializing ? "锁初始化中" : `pid=${status.holderPid}`;
        throw new Error(`${operationLabel}正由另一进程执行中（${detail}），请等待完成后再运行 ftl loop next`);
      }
      // 锁持有进程已退出或锁文件已过初始化宽限期且损坏 → 串行化回收陈旧锁后再竞争一次。
      tryReapStaleLockSafely();
    }
  }
  if (!acquired) {
    throw new Error(`${operationLabel}正由另一进程并发获取执行权，请稍后重试 ftl loop next`);
  }

  return () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockAbs, "utf8"));
      if (parsed?.pid === process.pid) fs.unlinkSync(lockAbs);
    } catch {
      // 锁已被清理时静默忽略。
    }
  };
}

/**
 * 在循环收敛至终态时，自动将本轮已完成任务归档至 `.trellis/tasks/archive/<YYYY-MM>/<id>/`
 * 并执行精确本地提交（支持 `O_EXCL` 单执行者互斥、`state.pendingArchive` 崩溃自愈与 `committedSha` 锚定、
 * 原路径/新路径忽略防护、原 `A `/`AM` 暂存态无损回滚与 POSIX 超时整树回收）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {object} initialState 当前循环状态对象
 * @param {{gitCommitTimeoutMs?:number,onAfterArchiveMove?:Function,onAfterArchiveCommit?:Function}} [options] 可选超时与测试注入点
 * @returns {object} 终态归档摘要
 */
function finalizeLoopArchive(realRoot, initialState, options = {}) {
  const releaseLock = acquireArchiveLock(realRoot);
  try {
    // 获取原子互斥锁后重新读取磁盘最新状态，消除双进程同时越过 `pendingArchive === null` 预检的抢占窗口。
    const freshState = loadLoopState(realRoot);
    const state = freshState || initialState;
    if (state.status !== "running") {
      Object.assign(initialState, state);
      return state.archiveResult || null;
    }

    const finishWithResult = (archiveResult) => {
      delete state.pendingArchive;
      state.pendingArchive = null;
      state.archiveResult = archiveResult;
      state.currentTaskId = null;
      state.status = computeTerminalLoopStatus(state);
      saveLoopState(realRoot, state);
      Object.assign(initialState, state);
      return archiveResult;
    };

    let pending = state.pendingArchive || null;

    // 0. 兼容历史或外部写入的 pendingArchive.ownerPid 存活保护。
    if (pending) {
      if (
        Number.isInteger(pending.ownerPid)
        && pending.ownerPid !== process.pid
        && isPidAlive(pending.ownerPid)
      ) {
        throw new Error(
          `终态归档正由另一进程执行中（pid=${pending.ownerPid}），请等待完成后再运行 ftl loop next`,
        );
      }
      pending.ownerPid = process.pid;
      state.pendingArchive = pending;
      saveLoopState(realRoot, state);
    }

    // 1. 首次进入终态归档：预检冲突、受保护基线与原路径忽略规则，搬迁前抓拍旧路径 Git 索引快照并持久化 pendingArchive。
    if (!pending) {
      const startedAt = new Date().toISOString();
      const now = new Date(startedAt);
      const hasHead = Boolean(getHeadSha(state.gitRoot));
      const plannedTasks = [];
      const skipped = [];

      for (const id of state.order) {
        const taskRecord = state.tasks[id];
        if (!taskRecord || taskRecord.status !== "completed") continue;

        let info;
        try {
          info = resolveSafeTaskDir(realRoot, id);
        } catch (error) {
          skipped.push({ id, reason: error.message });
          continue;
        }
        if (!fs.existsSync(info.absPath)) continue;

        const meta = readTaskMeta(realRoot, id);
        const month = resolveArchiveMonthForLoop(meta?.completedAt, now);
        const destRel = `.trellis/tasks/archive/${month}/${id}`;

        let destAbs;
        try {
          destAbs = resolveSafeProjectPath(realRoot, destRel, { ensureParents: false, expectKind: "directory" });
        } catch (error) {
          skipped.push({ id, reason: error.message });
          continue;
        }
        if (fs.existsSync(destAbs)) {
          skipped.push({ id, reason: `任务归档目标已存在:${destRel}` });
          continue;
        }

        const oldDirGitRel = toPosixRel(state.gitRoot, info.absPath);
        const destDirGitRel = toPosixRel(state.gitRoot, destAbs);
        if (
          hasProtectedBaselineCollision(state.protectedBaseline, oldDirGitRel)
          || hasProtectedBaselineCollision(state.protectedBaseline, destDirGitRel)
        ) {
          skipped.push({ id, reason: "与受保护脏基线路径冲突" });
          continue;
        }

        const trackedRes = hasHead
          ? listTrackedFilesInHead(state.gitRoot, oldDirGitRel)
          : { ok: true, files: [], error: null };
        if (!trackedRes.ok) {
          skipped.push({ id, reason: `查询 HEAD 追踪路径失败:${trackedRes.error}` });
          continue;
        }
        const indexRes = listIndexFiles(state.gitRoot, oldDirGitRel);
        if (!indexRes.ok) {
          skipped.push({ id, reason: `查询 Git 索引失败:${indexRes.error}` });
          continue;
        }
        // 搬迁前记录原路径的 `.gitignore` 命中态，防止诸如 `.trellis/tasks/*/local.secret` 规则在移入 archive/<YYYY-MM>/ 两级目录后失效。
        const oldFiles = collectRegularFilesRecursive(info.absPath, state.gitRoot);
        const oldIgnoreCheck = checkGitIgnoredPaths(state.gitRoot, oldFiles);
        if (!oldIgnoreCheck.ok) {
          skipped.push({ id, reason: `检测原路径忽略规则失败:${oldIgnoreCheck.error}` });
          continue;
        }

        const oldTracked = trackedRes.files;
        const oldTrackedSet = new Set(oldTracked);
        const oldStagedOnly = indexRes.files.filter((p) => !oldTrackedSet.has(p));

        plannedTasks.push({
          id,
          from: info.relPath,
          to: destRel,
          oldTracked,
          oldStagedOnly,
          oldHasIgnored: oldFiles.some((p) => oldIgnoreCheck.ignored.has(p)),
        });
      }

      if (plannedTasks.length === 0) {
        return finishWithResult({
          archived: [],
          committedTaskIds: [],
          rolledBack: [],
          skipped,
          committed: false,
          commitSha: null,
          reason: skipped.length > 0 ? "all_skipped" : "nothing_to_archive",
          error: null,
        });
      }

      pending = {
        ownerPid: process.pid,
        tasks: plannedTasks,
        skipped,
        baseHead: getHeadSha(state.gitRoot),
        committedSha: null,
        message: LOOP_ARCHIVE_COMMIT_MESSAGE,
        expectedCommitFiles: null,
        committableTaskIds: null,
        ignoredTaskIds: [],
        cleanupStagedOnly: null,
        startedAt,
      };
      state.pendingArchive = pending;
      saveLoopState(realRoot, state);
    }

    // 2. 提交后写盘前/索引清理失败崩溃自愈：
    //    优先核验已持久化的 `pending.committedSha`（即使另一终端又推进了 HEAD 也能精准命中，绝不重复提交或误回滚），
    //    否则核验当前 HEAD 是否恰好是本批归档提交；清理时严格按持久化 `pending.cleanupStagedOnly` 操作。
    const currentHeadBeforeMove = getHeadSha(state.gitRoot);
    let recoveredCommitSha = null;
    if (pending.committedSha && matchesPendingArchiveHead(state.gitRoot, pending.committedSha, pending)) {
      recoveredCommitSha = pending.committedSha;
    } else if (
      currentHeadBeforeMove
      && currentHeadBeforeMove !== pending.baseHead
      && matchesPendingArchiveHead(state.gitRoot, currentHeadBeforeMove, pending)
    ) {
      recoveredCommitSha = currentHeadBeforeMove;
    }
    if (recoveredCommitSha) {
      const committedIdSet = new Set(
        Array.isArray(pending.committableTaskIds)
          ? pending.committableTaskIds
          : pending.tasks.map((item) => item.id),
      );
      const cleanupPaths = Array.isArray(pending.cleanupStagedOnly)
        ? pending.cleanupStagedOnly
        : pending.tasks.filter((item) => committedIdSet.has(item.id)).flatMap((item) => item.oldStagedOnly || []);
      const cleanupRes = cleanupArchivedStagedOnlyIndex(state.gitRoot, cleanupPaths);
      if (!cleanupRes.ok) {
        // 索引清理失败时持久化 committedSha 与待清路径，供后续重试只做索引收尾而绝不重复提交。
        pending.ownerPid = null;
        pending.committedSha = recoveredCommitSha;
        pending.cleanupStagedOnly = cleanupRes.failedPaths;
        state.pendingArchive = pending;
        saveLoopState(realRoot, state);
        throw new Error(
          `归档提交 ${recoveredCommitSha.slice(0, 8)} 已落盘，但清理旧暂存索引失败（受影响路径: ${cleanupRes.failedPaths.join(", ")}）:${cleanupRes.error}；请稍后重跑 ftl loop next 完成索引收尾`,
        );
      }
      const recoveredArchived = pending.tasks.map(({ id, from, to }) => ({ id, from, to }));
      const recoveredCommittedIds = pending.tasks.filter((item) => committedIdSet.has(item.id)).map((item) => item.id);
      return finishWithResult({
        archived: recoveredArchived,
        committedTaskIds: recoveredCommittedIds,
        rolledBack: [],
        skipped: pending.skipped || [],
        committed: true,
        commitSha: recoveredCommitSha,
        reason: "recovered_from_head",
        error: null,
      });
    }

    // 3. 幂等目录搬迁（兼容“搬迁后中断重入”场景：原目录消失且目标目录已就绪直接沿用）。
    const moveNow = new Date(pending.startedAt || Date.now());
    const movedTasks = [];
    const skipped = [...(pending.skipped || [])];

    for (const item of pending.tasks) {
      let fromAbs;
      let toAbs;
      try {
        fromAbs = resolveSafeProjectPath(realRoot, item.from, { expectKind: "directory" });
        toAbs = resolveSafeProjectPath(realRoot, item.to, { expectKind: "directory" });
      } catch (error) {
        skipped.push({ id: item.id, reason: error.message });
        continue;
      }

      if (fs.existsSync(fromAbs)) {
        try {
          const res = archiveTask(realRoot, { id: item.id, allowDuringLoop: true, now: moveNow });
          item.to = res.to;
          movedTasks.push(item);
        } catch (error) {
          skipped.push({ id: item.id, reason: error.message });
        }
      } else if (fs.existsSync(toAbs)) {
        movedTasks.push(item);
      } else {
        skipped.push({ id: item.id, reason: `任务目录在归档恢复前已不存在:${item.from}` });
      }
    }

    if (typeof options.onAfterArchiveMove === "function") {
      options.onAfterArchiveMove({ tasks: movedTasks, state });
    }

    if (movedTasks.length === 0) {
      return finishWithResult({
        archived: [],
        committedTaskIds: [],
        rolledBack: [],
        skipped,
        committed: false,
        commitSha: null,
        reason: "all_skipped",
        error: null,
      });
    }

    const archivedSummary = movedTasks.map(({ id, from, to }) => ({ id, from, to }));

    // 4. Git 提交前置安全边界检查（无 HEAD、合并中、.gitignore 忽略均安全降级为仅磁盘归档）。
    if (!getHeadSha(state.gitRoot)) {
      return finishWithResult({
        archived: archivedSummary,
        committedTaskIds: [],
        rolledBack: [],
        skipped,
        committed: false,
        commitSha: null,
        reason: "unborn_head",
        error: null,
      });
    }

    const mergeCheck = checkMergeInProgress(state.gitRoot);
    if (!mergeCheck.ok) {
      return finishWithResult({
        archived: archivedSummary,
        committedTaskIds: [],
        rolledBack: [],
        skipped,
        committed: false,
        commitSha: null,
        reason: "git_state_check_failed",
        error: mergeCheck.error,
      });
    }
    if (mergeCheck.inMerge) {
      return finishWithResult({
        archived: archivedSummary,
        committedTaskIds: [],
        rolledBack: [],
        skipped,
        committed: false,
        commitSha: null,
        reason: "merge_in_progress",
        error: null,
      });
    }

    const newFilesByTask = new Map();
    const allNewFiles = [];
    for (const item of movedTasks) {
      const toAbs = resolveSafeProjectPath(realRoot, item.to, { expectKind: "directory" });
      const files = collectRegularFilesRecursive(toAbs, state.gitRoot);
      newFilesByTask.set(item.id, files);
      allNewFiles.push(...files);
    }

    const ignoreCheck = checkGitIgnoredPaths(state.gitRoot, allNewFiles);
    if (!ignoreCheck.ok) {
      return finishWithResult({
        archived: archivedSummary,
        committedTaskIds: [],
        rolledBack: [],
        skipped,
        committed: false,
        commitSha: null,
        reason: "gitignore_check_failed",
        error: ignoreCheck.error,
      });
    }

    // 原路径或归档后新路径命中任意 `.gitignore` 规则时，按任务整体排除自动提交（既不泄露原忽略文件，也不提交单边删除）。
    const commitOldTracked = [];
    const commitNewFiles = [];
    const cleanupStagedOnly = [];
    const ignoredTaskIds = [];
    const committableTasks = [];

    for (const item of movedTasks) {
      const newFiles = newFilesByTask.get(item.id) || [];
      const hasIgnoredNewFile = newFiles.some((p) => ignoreCheck.ignored.has(p));
      if (item.oldHasIgnored || hasIgnoredNewFile) {
        ignoredTaskIds.push(item.id);
        continue;
      }
      committableTasks.push(item);
      commitOldTracked.push(...(item.oldTracked || []));
      commitNewFiles.push(...newFiles);
      cleanupStagedOnly.push(...(item.oldStagedOnly || []));
    }

    const commitFiles = [...new Set([...commitOldTracked, ...commitNewFiles])].sort((a, b) => a.localeCompare(b));
    if (commitFiles.length === 0) {
      return finishWithResult({
        archived: archivedSummary,
        committedTaskIds: [],
        rolledBack: [],
        skipped,
        committed: false,
        commitSha: null,
        reason: ignoredTaskIds.length > 0 ? "gitignored" : "nothing_to_commit",
        error: null,
      });
    }

    // 提交前持久化实际参与提交的任务 ID、精确清理清单与预期文件清单，确保混合批次崩溃恢复绝不误碰未提交任务暂存区。
    const committableTaskIds = committableTasks.map((t) => t.id);
    const uniqueCleanupStagedOnly = [...new Set(cleanupStagedOnly)];
    pending.baseHead = getHeadSha(state.gitRoot);
    pending.expectedCommitFiles = commitFiles;
    pending.committableTaskIds = committableTaskIds;
    pending.ignoredTaskIds = ignoredTaskIds;
    pending.cleanupStagedOnly = uniqueCleanupStagedOnly;
    state.pendingArchive = pending;
    saveLoopState(realRoot, state);

    const intentAdded = [];
    const rollbackFailedCommit = (reason, errorMessage) => {
      // 仅清理本轮新增的 intent-to-add 痕迹，绝不触碰原 A / AM 暂存条目与用户无关 wip-staged 文件；清理失败显式上报。
      const uncleanedIntentPaths = [];
      let finalError = errorMessage;
      if (intentAdded.length > 0) {
        const resetRes = runGit(state.gitRoot, ["--literal-pathspecs", "reset", "-q", "--", ...intentAdded], {
          timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
        });
        if (resetRes.error || resetRes.status !== 0) {
          const resetErr = resetRes.error?.message || String(resetRes.stderr || resetRes.stdout || `git reset 退出码 ${resetRes.status}`).trim();
          uncleanedIntentPaths.push(...intentAdded);
          finalError = `${finalError}；且清理临时 intent-to-add 索引失败（${intentAdded.join(", ")}）:${resetErr}`;
        }
      }
      // 逆序将已搬迁且待提交的任务目录移回原顶层路径，使原暂存态与工作区 100% 恢复至归档前一致状态。
      const rolledBack = [];
      const remainingArchived = [];
      const committableSet = new Set(committableTaskIds);
      for (const item of [...movedTasks].reverse()) {
        if (!committableSet.has(item.id)) {
          remainingArchived.push({ id: item.id, from: item.from, to: item.to });
          continue;
        }
        try {
          const fromAbs = resolveSafeProjectPath(realRoot, item.from, { expectKind: "directory" });
          const toAbs = resolveSafeProjectPath(realRoot, item.to, { expectKind: "directory" });
          if (fs.existsSync(toAbs) && !fs.existsSync(fromAbs)) {
            fs.renameSync(toAbs, fromAbs);
            tryRemoveEmptyArchiveParents(realRoot, item.to);
            rolledBack.push({ id: item.id, from: item.to, to: item.from });
          } else {
            remainingArchived.push({ id: item.id, from: item.from, to: item.to });
          }
        } catch {
          remainingArchived.push({ id: item.id, from: item.from, to: item.to });
        }
      }
      return finishWithResult({
        archived: remainingArchived.reverse(),
        committedTaskIds: [],
        rolledBack: rolledBack.reverse(),
        skipped,
        committed: false,
        commitSha: null,
        reason,
        error: finalError,
        ...(uncleanedIntentPaths.length > 0 ? { uncleanedIntentPaths } : {}),
      });
    };

    for (const rel of commitNewFiles) {
      const addRes = runGit(state.gitRoot, ["--literal-pathspecs", "add", "-N", "--", rel], {
        timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
      });
      if (addRes.error || addRes.status !== 0) {
        const msg = addRes.error?.message || String(addRes.stderr || addRes.stdout || `git add -N 退出码 ${addRes.status}`).trim();
        return rollbackFailedCommit("commit_failed", `git add -N 失败（${rel}）:${msg}`);
      }
      intentAdded.push(rel);
    }

    const commitTimeoutMs = Number.isFinite(options.gitCommitTimeoutMs) && options.gitCommitTimeoutMs > 0
      ? options.gitCommitTimeoutMs
      : DEFAULT_ARCHIVE_COMMIT_TIMEOUT_MS;
    // 必须将 `--literal-pathspecs` 作为顶层 git 参数放在 `commit` 之前，防止 Git 返回 unknown option。
    const cmRes = runGit(
      state.gitRoot,
      ["--literal-pathspecs", "commit", "--only", "-m", pending.message, "--", ...commitFiles],
      { timeoutMs: commitTimeoutMs },
    );

    const timedOut = cmRes.error?.code === "ETIMEDOUT";
    let commitSucceeded = !cmRes.error && cmRes.status === 0;
    let commitSha = commitSucceeded ? getHeadSha(state.gitRoot) : null;

    if (!commitSucceeded) {
      // 超时或信号中断时二次核验 HEAD 是否已实际落盘，避免提交已成功却误回滚。
      const afterHead = getHeadSha(state.gitRoot);
      if (afterHead && afterHead !== pending.baseHead && matchesPendingArchiveHead(state.gitRoot, afterHead, pending)) {
        commitSucceeded = true;
        commitSha = afterHead;
      } else {
        const reason = timedOut ? "commit_timeout" : "commit_failed";
        const errMsg = timedOut
          ? `归档自动提交超时（>${commitTimeoutMs}ms），已回收钩子进程树并回滚本次归档移动与临时索引，可稍后手动执行 ftl task archive --completed`
          : String(cmRes.error?.message || cmRes.stderr || cmRes.stdout || `git commit 退出码 ${cmRes.status}`).trim();
        return rollbackFailedCommit(reason, errMsg);
      }
    }

    if (typeof options.onAfterArchiveCommit === "function") {
      options.onAfterArchiveCommit({ commitSha, commitFiles, state });
    }

    // 仅在精确提交确认成功后清理本次实际提交任务的旧路径暂存新增（A ）残留；清理失败持久化 committedSha 供后续只做索引收尾。
    const cleanupRes = cleanupArchivedStagedOnlyIndex(state.gitRoot, uniqueCleanupStagedOnly);
    if (!cleanupRes.ok) {
      pending.ownerPid = null;
      pending.committedSha = commitSha;
      pending.cleanupStagedOnly = cleanupRes.failedPaths;
      state.pendingArchive = pending;
      saveLoopState(realRoot, state);
      throw new Error(
        `归档提交 ${commitSha.slice(0, 8)} 已落盘，但清理旧暂存索引失败（受影响路径: ${cleanupRes.failedPaths.join(", ")}）:${cleanupRes.error}；请稍后重跑 ftl loop next 完成索引收尾`,
      );
    }

    return finishWithResult({
      archived: archivedSummary,
      committedTaskIds: committableTaskIds,
      rolledBack: [],
      skipped,
      committed: true,
      commitSha,
      reason: ignoredTaskIds.length > 0 ? "partial_gitignored" : null,
      error: null,
    });
  } finally {
    releaseLock();
  }
}

function isAncestorCommit(gitRoot, ancestorSha) {
  if (!ancestorSha) return false;
  const res = runGit(gitRoot, ["merge-base", "--is-ancestor", ancestorSha, "HEAD"], {
    timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
  });
  return !res.error && res.status === 0;
}

/**
 * 在 `archive.lock` 互斥保护下对活跃任务的 `pendingCommit` 锚点执行三类崩溃自愈：
 * - 窗口 B/C（提交已落盘、状态未刷盘或旧暂存索引清理失败）：校验提交并补清索引后推进任务至 `completed`；
 * - 歧义态（`HEAD` 已前进但未匹配预期提交）：fail-closed 报错，严禁误回滚；
 * - 窗口 A（`HEAD === baseHead`，提交确定未发生）：按持久化索引列表清零临时暂存（无 HEAD 仓同时恢复原 `AM` 暂存条目）、还原已搬移目录与 `task.json` 后续跑。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {object} initialState 当前循环状态对象
 * @returns {void}
 */
function recoverPendingLoopCommit(realRoot, initialState) {
  const releaseLock = acquireArchiveLock(realRoot, "循环提交或归档");
  try {
    const freshState = loadLoopState(realRoot);
    const state = freshState || initialState;
    if (state.status !== "running") {
      Object.assign(initialState, state);
      return;
    }

    const activeTask = state.currentTaskId ? state.tasks[state.currentTaskId] : null;
    if (!activeTask || activeTask.status !== "in_progress") {
      Object.assign(initialState, state);
      return;
    }

    const pending = activeTask.pendingCommit || null;
    if (!pending) {
      Object.assign(initialState, state);
      return;
    }

    if (
      Number.isInteger(pending.ownerPid)
      && pending.ownerPid !== process.pid
      && isPidAlive(pending.ownerPid)
    ) {
      throw new Error(
        `任务 ${activeTask.id} 提交正由另一进程执行中（pid=${pending.ownerPid}），请等待完成后再运行 ftl loop next`,
      );
    }

    const expectedFiles = Array.isArray(pending.commitFiles)
      ? [...pending.commitFiles].sort((a, b) => a.localeCompare(b))
      : [];
    const redTeamValid = !state.requireRedTeam || pending.allowNoRedTeam || pending.redTeamPassed;
    const matchesSha = (sha) => redTeamValid && matchesCommitEvidence(state.gitRoot, sha, expectedFiles, pending.message);

    const currentHead = getHeadSha(state.gitRoot);
    const baseHead = pending.baseHead !== undefined
      ? pending.baseHead
      : (activeTask.taskStartHead ?? state.startHead ?? null);

    let recoverySha = null;
    if (pending.committedSha && isAncestorCommit(state.gitRoot, pending.committedSha) && matchesSha(pending.committedSha)) {
      recoverySha = pending.committedSha;
    } else if (currentHead && currentHead !== baseHead && expectedFiles.length > 0) {
      const rangeArgs = baseHead
        ? ["rev-list", "--max-count=20", `${baseHead}..HEAD`]
        : ["rev-list", "--max-count=20", "HEAD"];
      const revRes = runGit(state.gitRoot, rangeArgs, { timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS });
      if (!revRes.error && revRes.status === 0) {
        const candidates = revRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        for (const candidate of candidates) {
          if (matchesSha(candidate)) {
            recoverySha = candidate;
            break;
          }
        }
      }
    }

    if (recoverySha) {
      const meta = readTaskMeta(realRoot, activeTask.id, { includeArchive: true });
      if (meta?.status !== "completed") {
        throw new Error(
          `检测到任务 ${activeTask.id} 的提交 ${recoverySha.slice(0, 8)} 已落盘，但任务元数据未处于 completed 状态，请人工核查后处理`,
        );
      }

      const cleanupPaths = Array.isArray(pending.cleanupStagedOnly) ? pending.cleanupStagedOnly : [];
      if (cleanupPaths.length > 0) {
        const cleanupRes = cleanupArchivedStagedOnlyIndex(state.gitRoot, cleanupPaths);
        if (!cleanupRes.ok) {
          pending.ownerPid = null;
          pending.committedSha = recoverySha;
          pending.cleanupStagedOnly = cleanupRes.failedPaths;
          activeTask.pendingCommit = pending;
          saveLoopState(realRoot, state);
          Object.assign(initialState, state);
          throw new Error(
            `任务提交 ${recoverySha.slice(0, 8)} 已落盘，但清理旧任务暂存索引失败（受影响路径: ${cleanupRes.failedPaths.join(", ")}）:${cleanupRes.error}；请稍后重跑 ftl loop next 完成索引收尾`,
          );
        }
      }

      // Git 提交与 task.json 已落盘但 state.json 未能更新时自愈；若有部分提交遗留文件则同步晋升保护。
      const afterSnap = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
      const { ownedFiles } = computeWorkspaceDiffView(state, activeTask, afterSnap);
      for (const filePath of ownedFiles) {
        if (afterSnap[filePath]) {
          state.protectedBaseline[filePath] = {
            ...afterSnap[filePath],
            source: `leftover:${activeTask.id}`,
          };
        }
      }
      const recoveredRtStatus = pending.redTeamStatus
        || evaluateRedTeamStatus(activeTask, pending.diffFingerprint);
      delete activeTask.pendingCommit;
      activeTask.status = "completed";
      activeTask.commitSha = recoverySha;
      activeTask.committedFiles = expectedFiles;
      activeTask.committedRedTeamStatus = recoveredRtStatus;
      activeTask.archivedTo = pending.archivedTo || null;
      activeTask.archiveCommitted = Boolean(pending.archiveCommitted);
      activeTask.archiveReason = pending.archiveReason ?? null;
      state.currentTaskId = null;
      saveLoopState(realRoot, state);
      Object.assign(initialState, state);
      return;
    }

    // HEAD 已前进但未找到匹配提交，说明历史存在歧义，严禁误回滚已提交归档目录或清除锚点。
    if (currentHead !== baseHead) {
      throw new Error(
        `任务 ${activeTask.id} 存在未完成提交锚点，但仓库 HEAD 已前进且未匹配到预期提交，拒绝自动回滚，请人工核查 Git 历史后处理`,
      );
    }

    // 确认 HEAD === baseHead（提交尚未发生）：按持久化恢复依据先清索引痕迹，再还原目录与 task.json。
    if (Array.isArray(pending.intentPaths) && pending.intentPaths.length > 0) {
      const resetRes = runGit(
        state.gitRoot,
        ["--literal-pathspecs", "reset", "-q", "--", ...pending.intentPaths],
        { timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS },
      );
      if (resetRes.error || resetRes.status !== 0) {
        const err = resetRes.error?.message || String(resetRes.stderr || resetRes.stdout || `git reset 退出码 ${resetRes.status}`).trim();
        throw new Error(`恢复提交前中断状态时清理临时索引失败:${err}`);
      }
    }
    if (Array.isArray(pending.unbornAddedPaths) && pending.unbornAddedPaths.length > 0) {
      const prevStagedList = Array.isArray(pending.unbornPrevStaged) ? pending.unbornPrevStaged : [];
      const prevStagedPaths = new Set(prevStagedList.map((e) => e?.path).filter(Boolean));
      const newlyAddedPaths = pending.unbornAddedPaths.filter((p) => !prevStagedPaths.has(p));
      if (newlyAddedPaths.length > 0) {
        // 仅清理原本无暂存记录的临时新增路径（使用 -f 兼容工作区变动），避免对原 AM 暂存文件触发 git rm --cached 拒绝。
        const rmRes = runGit(
          state.gitRoot,
          ["--literal-pathspecs", "rm", "--cached", "-f", "-q", "--ignore-unmatch", "--", ...newlyAddedPaths],
          { timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS },
        );
        if (rmRes.error || rmRes.status !== 0) {
          const err = rmRes.error?.message || String(rmRes.stderr || rmRes.stdout || `git rm --cached 退出码 ${rmRes.status}`).trim();
          throw new Error(`恢复无 HEAD 提交前中断状态时清理临时索引失败:${err}`);
        }
      }
      // 无 HEAD 仓库中原有暂存条目（如 AM）直接按原始 mode/sha 幂等写回索引，覆盖 git add 前/后中断或重入窗口。
      for (const entry of prevStagedList) {
        if (!entry?.mode || !entry?.sha || !entry?.path) continue;
        const restoreRes = runGit(
          state.gitRoot,
          ["update-index", "--add", "--cacheinfo", entry.mode, entry.sha, entry.path],
          { timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS },
        );
        if (restoreRes.error || restoreRes.status !== 0) {
          const err = restoreRes.error?.message || String(restoreRes.stderr || restoreRes.stdout || `git update-index 退出码 ${restoreRes.status}`).trim();
          throw new Error(`恢复无 HEAD 业务文件原暂存版本失败（${entry.path}）:${err}`);
        }
      }
    }

    if (pending.archiveFrom && pending.archivedTo) {
      const fromAbs = resolveSafeProjectPath(realRoot, pending.archiveFrom, { expectKind: "directory" });
      const toAbs = resolveSafeProjectPath(realRoot, pending.archivedTo, { expectKind: "directory" });
      if (!fs.existsSync(fromAbs) && fs.existsSync(toAbs)) {
        fs.renameSync(toAbs, fromAbs);
        tryRemoveEmptyArchiveParents(realRoot, pending.archivedTo);
      }
    }

    const taskJsonAbs = resolveSafeProjectPath(realRoot, `${activeTask.path}/task.json`, { expectKind: "file" });
    if (typeof pending.prevTaskJson === "string") {
      atomicWriteFile(taskJsonAbs, pending.prevTaskJson, 0o644);
    } else if (pending.prevTaskJson === null && pending.hadPrevTaskJson === false && fs.existsSync(taskJsonAbs)) {
      fs.unlinkSync(taskJsonAbs);
    }

    delete activeTask.pendingCommit;
    saveLoopState(realRoot, state);
    Object.assign(initialState, state);
  } finally {
    releaseLock();
  }
}

/**
 * 幂等获取下一个可执行任务（若已有 `in_progress` 任务则原样返回以支持上下文压缩断点续跑；
 * 全部任务收敛至终态时兜底归档尚未归档的已完成任务并执行精确本地提交）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object,gitCommitTimeoutMs?:number,onAfterArchiveMove?:Function,onAfterArchiveCommit?:Function}} [options] 可选运行环境与测试注入点
 * @returns {{status:string,resumed:boolean,task:object|null,ownedFiles:string[],protectedConflicts:string[],redTeamStatus:string|null,activeRedTeamJob:object|null,archiveResult:object|null,summary:object}} 推进结果
 */
export function nextLoopTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state) throw new Error("当前没有已启动的任务循环（请先运行 ftl loop start）");
  if (state.status !== "running") {
    return {
      status: state.status,
      resumed: false,
      task: null,
      ownedFiles: [],
      protectedConflicts: [],
      redTeamStatus: null,
      activeRedTeamJob: null,
      archiveResult: state.archiveResult || null,
      summary: buildLoopSummary(state),
    };
  }

  // 0. 若上次终态归档在目录搬迁或提交后、state.json 落盘前中断，直接续跑归档自愈闭环。
  if (state.pendingArchive) {
    const archiveResult = finalizeLoopArchive(realRoot, state, options);
    return {
      status: state.status,
      resumed: false,
      task: null,
      ownedFiles: [],
      protectedConflicts: [],
      redTeamStatus: null,
      activeRedTeamJob: null,
      archiveResult,
      summary: buildLoopSummary(state),
    };
  }

  // 1. 已有进行中任务 → 存在预登记 pendingCommit 时持 archive.lock 精确判定提交已落盘或提交前中断；
  //    外部窗口的无关提交或手工修改 task.json（无 pendingCommit）绝不误认成当前任务完成，避免跳过红队放行下游。
  let activeTask = state.currentTaskId ? state.tasks[state.currentTaskId] : null;
  if (activeTask && activeTask.status === "in_progress" && activeTask.pendingCommit) {
    recoverPendingLoopCommit(realRoot, state);
    if (state.status !== "running") {
      return {
        status: state.status,
        resumed: false,
        task: null,
        ownedFiles: [],
        protectedConflicts: [],
        redTeamStatus: null,
        activeRedTeamJob: null,
        archiveResult: state.archiveResult || null,
        summary: buildLoopSummary(state),
      };
    }
    activeTask = state.currentTaskId ? state.tasks[state.currentTaskId] : null;
  }

  const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);

  if (activeTask && activeTask.status === "in_progress") {
    const { ownedFiles, protectedConflicts } = computeWorkspaceDiffView(state, activeTask, currentSnapshot);
    syncActiveLoopRedTeamJob(realRoot, state, activeTask, options);
    setCurrentTaskPointer(realRoot, activeTask.path);
    const diffFp = computeOwnedDiffFingerprint(ownedFiles, currentSnapshot);
    return {
      status: "in_progress",
      resumed: true,
      task: activeTask,
      ownedFiles,
      protectedConflicts,
      redTeamStatus: evaluateRedTeamStatus(activeTask, diffFp),
      activeRedTeamJob: activeTask.activeRedTeamJob || null,
      summary: buildLoopSummary(state),
    };
  }

  // 2. 按队列序挑选首个所有依赖均已 completed 的 pending 任务。
  let nextTask = null;
  for (const id of state.order) {
    const candidate = state.tasks[id];
    if (candidate.status !== "pending") continue;
    if (candidate.dependsOn.every((depId) => isDependencySatisfied(state, depId))) {
      nextTask = candidate;
      break;
    }
  }

  if (nextTask) {
    nextTask.status = "in_progress";
    nextTask.taskBaseline = currentSnapshot;
    nextTask.taskStartHead = getHeadSha(state.gitRoot);
    state.currentTaskId = nextTask.id;
    setCurrentTaskPointer(realRoot, nextTask.path);
    saveLoopState(realRoot, state);
    return {
      status: "in_progress",
      resumed: false,
      task: nextTask,
      ownedFiles: [],
      protectedConflicts: [],
      redTeamStatus: "none",
      activeRedTeamJob: null,
      summary: buildLoopSummary(state),
    };
  }

  // 3. 无更多就绪任务 → 兜底归档尚未归档的已完成任务并收敛循环终态。
  const archiveResult = finalizeLoopArchive(realRoot, state, options);

  return {
    status: state.status,
    resumed: false,
    task: null,
    ownedFiles: [],
    protectedConflicts: [],
    redTeamStatus: null,
    activeRedTeamJob: null,
    archiveResult,
    summary: buildLoopSummary(state),
  };
}

function buildLoopSummary(state) {
  const items = state.order.map((id) => state.tasks[id]);
  return {
    id: state.id,
    status: state.status,
    total: items.length,
    completed: items.filter((t) => t.status === "completed").length,
    inProgress: items.filter((t) => t.status === "in_progress").length,
    pending: items.filter((t) => t.status === "pending").length,
    failed: items.filter((t) => t.status === "failed").length,
    blocked: items.filter((t) => t.status === "blocked").length,
    protectedCount: Object.keys(state.protectedBaseline || {}).length,
    commits: items.filter((t) => t.commitSha).map((t) => ({
      id: t.id,
      commitSha: t.commitSha,
      redTeamStatus: t.committedRedTeamStatus || null,
      archivedTo: t.archivedTo || null,
      archiveCommitted: Boolean(t.archiveCommitted),
      archiveReason: t.archiveReason ?? null,
    })),
    archiveResult: state.archiveResult || null,
  };
}

/**
 * 查看当前循环状态与工作区自有改动视图（纯只读）。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {object} 循环状态快照
 */
export function getLoopStatus(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state) {
    return { active: false, status: "none", summary: null, tasks: [], protectedPaths: [] };
  }
  const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
  const activeTask = state.currentTaskId ? state.tasks[state.currentTaskId] : null;
  const diffView = activeTask
    ? computeWorkspaceDiffView(state, activeTask, currentSnapshot)
    : { ownedFiles: [], protectedConflicts: [] };
  const diffFp = computeOwnedDiffFingerprint(diffView.ownedFiles, currentSnapshot);

  return {
    active: state.status === "running",
    status: state.status,
    currentTaskId: state.currentTaskId,
    requireRedTeam: Boolean(state.requireRedTeam),
    maxFixRounds: state.maxFixRounds,
    maxRedTeamRounds: state.maxRedTeamRounds,
    summary: buildLoopSummary(state),
    protectedPaths: Object.keys(state.protectedBaseline || {}).sort(),
    ownedFiles: diffView.ownedFiles,
    protectedConflicts: diffView.protectedConflicts,
    redTeamStatus: activeTask ? evaluateRedTeamStatus(activeTask, diffFp) : null,
    activeRedTeamJob: activeTask?.activeRedTeamJob || null,
    tasks: state.order.map((id) => {
      const t = state.tasks[id];
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        dependsOn: t.dependsOn,
        fixRounds: t.fixRounds,
        redTeamRounds: t.redTeamRounds,
        commitSha: t.commitSha,
        committedRedTeamStatus: t.committedRedTeamStatus || null,
        failureReason: t.failureReason,
        blockedBy: t.blockedBy,
        lastRedTeam: t.lastRedTeam,
        activeRedTeamJob: t.activeRedTeamJob || null,
        lastRedTeamJobId: t.lastRedTeamJobId || null,
      };
    }),
  };
}

function resolveActiveLoopTask(state, explicitId) {
  const id = explicitId ? normalizeTaskId(explicitId) : state.currentTaskId;
  if (!id) throw new Error("当前无活跃任务（请先运行 ftl loop next 或显式传入任务 ID）");
  const task = state.tasks[id];
  if (!task) throw new Error(`任务不在当前循环队列中:${id}`);
  if (task.status !== "in_progress") {
    throw new Error(`任务 ${id} 当前状态为 ${task.status}，仅 in_progress 任务可执行此操作`);
  }
  return task;
}

function resolveRedTeamJobsApi(options = {}) {
  const custom = options.redTeamJobsImpl || {};
  return {
    startRedTeamJob: custom.startRedTeamJob || startRedTeamJob,
    getRedTeamJobStatus: custom.getRedTeamJobStatus || getRedTeamJobStatus,
    waitRedTeamJob: custom.waitRedTeamJob || waitRedTeamJob,
    sendRedTeamJobMessage: custom.sendRedTeamJobMessage || sendRedTeamJobMessage,
    recoverRedTeamJob: custom.recoverRedTeamJob || recoverRedTeamJob,
    stopRedTeamJob: custom.stopRedTeamJob || stopRedTeamJob,
  };
}

function buildDefaultLoopRedTeamPrompt(task, ownedFiles) {
  return `Audit task ${task.id} (${task.title}). Focus on files changed for this task: ${ownedFiles.join(", ") || "(check workspace diff)"}.`;
}

function rewriteRecoveryHintForLoop(hint, taskId, realRoot) {
  if (!hint || typeof hint !== "object") return hint;
  const targetFlag = `--target ${JSON.stringify(realRoot)}`;
  const next = { ...hint };
  if (INTERACTIVE_BLOCKER_KINDS.has(hint.action)) {
    const loopRecover = `ftl loop red-team recover ${taskId} --headless ${targetFlag}`;
    if (hint.suggestedCommand && typeof next.summary === "string") {
      next.summary = next.summary.replace(hint.suggestedCommand, loopRecover);
    }
    next.suggestedCommand = loopRecover;
    return next;
  }
  if (hint.action === "resume_and_converge") {
    const loopSend = `ftl loop red-team send ${taskId} "停止调用新工具，立即基于已查证证据输出最终审查结论与 VERDICT" --hard-timeout 180 ${targetFlag}`;
    next.suggestedCommand = loopSend;
    next.resumeCommand = loopSend;
    if (typeof next.summary === "string") {
      next.summary = next.summary.replace(/`ftl red-team start`/g, "`ftl loop red-team start`");
    }
    return next;
  }
  if (hint.action === "fallback_homogenous") {
    const loopRecover = `ftl loop red-team recover ${taskId} --homogenous ${targetFlag}`;
    next.suggestedCommand = loopRecover;
    next.homogenousCommand = loopRecover;
    return next;
  }
  return next;
}

/**
 * 将底层 `red-team-jobs` 返回快照中的自愈/干预命令统一改写为 `ftl loop red-team ...`，
 * 防止主 Agent 在挂机循环中执行裸 `ftl red-team` 导致新作业脱离 `loop/state.json` 追踪。
 *
 * @param {object|null} snap 原始作业快照
 * @param {string} taskId 当前循环任务 ID
 * @param {string} realRoot 项目根规范路径
 * @returns {object|null} 包装后的快照副本
 */
function rewriteSnapshotForLoop(snap, taskId, realRoot) {
  if (!snap || typeof snap !== "object") return snap;
  const targetFlag = `--target ${JSON.stringify(realRoot)}`;
  const cloned = { ...snap };

  if (snap.attention && typeof snap.attention === "object") {
    const att = { ...snap.attention };
    if (INTERACTIVE_BLOCKER_KINDS.has(att.kind) || snap.status === "waiting_intervention") {
      const loopRecover = `ftl loop red-team recover ${taskId} --headless ${targetFlag}`;
      if (att.suggestedCommand && typeof att.suggestedAction === "string") {
        att.suggestedAction = att.suggestedAction.replace(att.suggestedCommand, loopRecover);
      }
      att.suggestedCommand = loopRecover;
    } else if (att.kind === "approaching_timeout" || att.kind === "excessive_tools") {
      att.suggestedCommand = `ftl loop red-team send ${taskId} "时间即将耗尽，请立即停止调用新工具，直接基于已有源码证据输出最终结论与 VERDICT" ${targetFlag}`;
    } else if (att.kind === "stalled") {
      att.suggestedCommand = `ftl loop red-team status ${taskId} --screen ${targetFlag}`;
      if (typeof att.suggestedAction === "string") {
        att.suggestedAction = att.suggestedAction
          .replace(/`ftl red-team send`/g, "`ftl loop red-team send`")
          .replace(/`ftl red-team recover`/g, "`ftl loop red-team recover`");
      }
    }
    cloned.attention = att;
  }

  if (snap.recoveryHint) {
    cloned.recoveryHint = rewriteRecoveryHintForLoop(snap.recoveryHint, taskId, realRoot);
  }
  if (snap.result && typeof snap.result === "object") {
    cloned.result = {
      ...snap.result,
      ...(snap.result.recoveryHint
        ? { recoveryHint: rewriteRecoveryHintForLoop(snap.result.recoveryHint, taskId, realRoot) }
        : {}),
    };
  }
  return cloned;
}

function buildAsyncRedTeamRecord(activeMeta, snap) {
  const verdict = snap?.result?.verdict || null;
  const exitCode = snap?.result?.exitCode ?? (snap?.status === "completed" ? 0 : 11);
  return {
    mode: activeMeta.mode,
    verdict,
    exitCode,
    sessionId: snap?.result?.sessionId || snap?.sessionId || null,
    jobId: activeMeta.jobId,
    diffFingerprint: activeMeta.diffFingerprint,
    recordedAt: snap?.finishedAt || new Date().toISOString(),
  };
}

/**
 * 将已进入终态的异步红队作业原子结算进任务记录：
 * - `stopped`/`superseded` 不消耗轮次、不覆盖既有审查结论；
 * - 故障终态（`verdict == null`）记录 `lastDiffRedTeam`/`lastRedTeam` 保持 fail-closed 阻断但不消耗轮次，
 *   且保留 `lastRedTeamJobId` 供 `send`/`recover` 自愈；
 * - 仅 `mode === "diff"` 且产出真实结论（`PASS`/`REVISE`）时递增 `redTeamRounds`。
 *
 * @param {object} targetTask 目标任务记录对象
 * @param {{jobId:string,mode:"design"|"diff",diffFingerprint:string}} activeMeta 作业绑定元信息
 * @param {object} snap 终态作业快照
 * @returns {void}
 */
function applyTerminalAsyncRedTeamRecord(targetTask, activeMeta, snap) {
  targetTask.activeRedTeamJob = null;
  targetTask.lastRedTeamJobId = activeMeta.jobId;
  if (snap.status === "stopped" || snap.status === "superseded") {
    return;
  }
  const rtRecord = buildAsyncRedTeamRecord(activeMeta, snap);
  targetTask.lastRedTeam = rtRecord;
  if (activeMeta.mode === "diff") {
    targetTask.lastDiffRedTeam = rtRecord;
    if (rtRecord.verdict === "PASS" || rtRecord.verdict === "REVISE") {
      targetTask.redTeamRounds += 1;
    }
  }
}

function bestEffortStopRedTeamJob(realRoot, jobs, jobId, reason, options = {}) {
  if (!jobId) return;
  try {
    jobs.stopRedTeamJob(realRoot, jobId, {
      reason,
      env: options.env,
      platform: options.platform,
    });
  } catch {
    // 回收阶段容错：作业已退出或状态文件缺失时静默跳过，避免中断主状态清理。
  }
}

function cleanupActiveLoopRedTeamJobs(realRoot, state, reason, options = {}) {
  if (!state || !state.tasks || typeof state.tasks !== "object") return;
  const jobs = resolveRedTeamJobsApi(options);
  for (const task of Object.values(state.tasks)) {
    if (task?.activeRedTeamJob?.jobId) {
      bestEffortStopRedTeamJob(realRoot, jobs, task.activeRedTeamJob.jobId, reason, options);
      task.activeRedTeamJob = null;
    }
  }
}

function clearInFlightPidSafe(realRoot, expectedLoopId, taskId) {
  try {
    const errState = loadLoopState(realRoot);
    if (
      errState
      && errState.id === expectedLoopId
      && errState.tasks[taskId]
      && errState.tasks[taskId].redTeamInFlightPid === process.pid
    ) {
      errState.tasks[taskId].redTeamInFlightPid = null;
      saveLoopState(realRoot, errState);
    }
  } catch {
    // 容错：避免状态文件已被外部重置时掩盖原始异常。
  }
}

function shouldDeferSupersededCleanup(freshTask, snap) {
  // 并发换号（send / recover）先将旧作业标为 superseded 再拉起新作业；
  // 换号操作持有的 redTeamInFlightPid 仍存活期间，wait/status 不得提前清空旧绑定，避免恢复方误判状态漂移而误杀新作业。
  return snap?.status === "superseded"
    && Boolean(freshTask?.redTeamInFlightPid && isPidAlive(freshTask.redTeamInFlightPid));
}

function rewriteLoopFollowupError(error, taskId, targetJobId, realRoot) {
  const msg = String(error?.message || "");
  const rawRecover = `ftl red-team recover ${targetJobId} --headless`;
  if (!msg.includes(rawRecover)) return error;
  const loopRecover = `ftl loop red-team recover ${taskId} --headless --target ${JSON.stringify(realRoot)}`;
  return new Error(msg.replaceAll(rawRecover, loopRecover));
}

/**
 * 同步结算任务当前挂接的活跃异步红队作业（若已进入终态则以 `jobId` 精确核验后原子落盘）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {object} state 当前内存循环状态
 * @param {object} task 当前内存任务记录
 * @param {{redTeamJobsImpl?:object,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} [options] 选项
 * @returns {{settled:boolean,snapshot:object|null}} 同步结果
 */
function syncActiveLoopRedTeamJob(realRoot, state, task, options = {}) {
  const active = task?.activeRedTeamJob;
  if (!active || !active.jobId) return { settled: false, snapshot: null };

  const jobs = resolveRedTeamJobsApi(options);
  let snap;
  try {
    snap = jobs.getRedTeamJobStatus(realRoot, active.jobId, {
      env: options.env,
      platform: options.platform,
    });
  } catch (error) {
    // 仅对底层明确标记的“作业记录缺失”（ENOENT / RED_TEAM_JOB_NOT_FOUND）按 exit 11 结算释放卡死；
    // 权限/I/O/JSON 损坏等真实查询异常直接透传，严禁吞错伪造终态。
    if (error?.code !== "RED_TEAM_JOB_NOT_FOUND" && error?.code !== "ENOENT") {
      throw error;
    }
    snap = {
      jobId: active.jobId,
      status: "failed",
      done: true,
      finishedAt: new Date().toISOString(),
      result: { ok: false, exitCode: 11, verdict: null, error: error.message },
    };
  }

  if (!snap.done) {
    return { settled: false, snapshot: snap };
  }

  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === state.id && freshState.status === "running")
    ? freshState.tasks[task.id]
    : null;
  if (
    freshTask
    && freshTask.status === "in_progress"
    && freshTask.activeRedTeamJob?.jobId === active.jobId
    && !shouldDeferSupersededCleanup(freshTask, snap)
  ) {
    applyTerminalAsyncRedTeamRecord(freshTask, active, snap);
    saveLoopState(realRoot, freshState);
    // 同步调用方内存副本，确保同轮后续判定看到已结算状态。
    task.activeRedTeamJob = freshTask.activeRedTeamJob;
    task.lastRedTeamJobId = freshTask.lastRedTeamJobId;
    task.lastRedTeam = freshTask.lastRedTeam;
    task.lastDiffRedTeam = freshTask.lastDiffRedTeam;
    task.redTeamRounds = freshTask.redTeamRounds;
    return { settled: true, snapshot: snap };
  }

  // 已被并发命令结算或替换时同步磁盘最新视图到当前内存副本，绝不重复写盘。
  if (freshTask) {
    task.activeRedTeamJob = freshTask.activeRedTeamJob || null;
    task.lastRedTeamJobId = freshTask.lastRedTeamJobId || null;
    task.lastRedTeam = freshTask.lastRedTeam || null;
    task.lastDiffRedTeam = freshTask.lastDiffRedTeam || null;
    task.redTeamRounds = freshTask.redTeamRounds;
  }
  return { settled: false, snapshot: snap };
}

function assertMutableJobForFollowup(jobId, snap, actionLabel) {
  const isRecoverableFailure = snap.status === "failed" && !snap.result?.verdict;
  if (snap.done && !isRecoverableFailure) {
    const verdictInfo = snap.result?.verdict ? `, verdict=${snap.result.verdict}` : "";
    throw new Error(
      `作业 ${jobId} 已处于终态（status=${snap.status}${verdictInfo}），禁止通过 ${actionLabel} 绕过红队轮次或终态门禁`,
    );
  }
}

function findJobBoundRecord(task, jobId) {
  if (task.lastDiffRedTeam?.jobId === jobId) return task.lastDiffRedTeam;
  if (task.lastRedTeam?.jobId === jobId) return task.lastRedTeam;
  return null;
}

/**
 * 异步启动当前循环任务的物理只读红队作业（秒级返回，绑定任务 `mode` 与当前自有改动指纹）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,mode?:"design"|"diff",transport?:string|null,open?:boolean,provider?:string|null,model?:string|null,host?:string|null,resumeSessionId?:string|null,roleFile?:string|null,context?:string|null,files?:string[],jsonlFiles?:string[],stallTimeoutSec?:number,hardTimeoutSec?:number,prompt?:string,force?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} [options] 启动选项
 * @returns {Promise<{taskId:string,redTeamRounds:number,maxRedTeamRounds:number,diffFingerprint:string,staleStateIgnored?:boolean,snapshot:object}>} 启动结果
 */
export async function startLoopRedTeamJob(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const jobs = resolveRedTeamJobsApi(options);
  const mode = options.mode === "design" ? "design" : "diff";

  syncActiveLoopRedTeamJob(realRoot, state, task, options);

  if (task.activeRedTeamJob?.jobId) {
    throw new Error(
      `任务 ${task.id} 已有正在进行的红队作业（${task.activeRedTeamJob.jobId}），请先 wait / status / send / recover / stop`,
    );
  }
  if (task.redTeamInFlightPid && isPidAlive(task.redTeamInFlightPid)) {
    throw new Error(`任务 ${task.id} 已有正在进行的红队审查（pid=${task.redTeamInFlightPid}），请勿并发重复触发`);
  }
  if (mode === "diff" && !options.force && task.redTeamRounds >= state.maxRedTeamRounds) {
    throw new Error(
      `任务 ${task.id} 已达红队硬停损上限（${state.maxRedTeamRounds} 轮），请完成分诊拍板（或显式传 --force 覆写）`,
    );
  }

  const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
  const { ownedFiles } = computeWorkspaceDiffView(state, task, currentSnapshot);
  const diffFingerprint = computeOwnedDiffFingerprint(ownedFiles, currentSnapshot);
  const promptText = options.prompt || buildDefaultLoopRedTeamPrompt(task, ownedFiles);

  const expectedLoopId = state.id;
  const taskId = task.id;
  task.redTeamInFlightPid = process.pid;
  saveLoopState(realRoot, state);

  let snap;
  try {
    snap = await jobs.startRedTeamJob(realRoot, {
      mode,
      host: options.host || undefined,
      provider: options.provider || undefined,
      model: options.model || undefined,
      effort: options.effort || undefined,
      resumeSessionId: options.resumeSessionId || undefined,
      roleFile: options.roleFile || undefined,
      context: options.context || undefined,
      files: options.files || [],
      jsonlFiles: options.jsonlFiles || [],
      prompt: promptText,
      transport: options.transport || undefined,
      open: Boolean(options.open),
      stallTimeoutSec: options.stallTimeoutSec,
      hardTimeoutSec: options.hardTimeoutSec,
      env: options.env,
      platform: options.platform,
    });
  } catch (error) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    throw error;
  }

  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === expectedLoopId && freshState.status === "running")
    ? freshState.tasks[taskId]
    : null;
  if (!freshTask || freshTask.status !== "in_progress" || freshTask.activeRedTeamJob?.jobId) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    if (!snap.done) {
      bestEffortStopRedTeamJob(realRoot, jobs, snap.jobId, "循环状态在启动窗口内已变更，自动回收孤立红队作业", options);
    }
    return {
      taskId,
      redTeamRounds: freshTask?.redTeamRounds ?? task.redTeamRounds,
      maxRedTeamRounds: freshState?.maxRedTeamRounds ?? state.maxRedTeamRounds,
      diffFingerprint,
      staleStateIgnored: true,
      snapshot: rewriteSnapshotForLoop(snap, taskId, realRoot),
    };
  }

  freshTask.redTeamInFlightPid = null;
  const activeMeta = {
    jobId: snap.jobId,
    mode,
    diffFingerprint,
    startedAt: snap.startedAt || new Date().toISOString(),
  };
  if (snap.done) {
    // 0ms 瞬时终态（如双端 Provider 未安装返 exit 10）当场结算并清空 activeRedTeamJob，避免僵尸挂载。
    applyTerminalAsyncRedTeamRecord(freshTask, activeMeta, snap);
  } else {
    freshTask.activeRedTeamJob = activeMeta;
    freshTask.lastRedTeamJobId = snap.jobId;
  }
  saveLoopState(realRoot, freshState);

  return {
    taskId,
    redTeamRounds: freshTask.redTeamRounds,
    maxRedTeamRounds: freshState.maxRedTeamRounds,
    diffFingerprint,
    snapshot: rewriteSnapshotForLoop(snap, taskId, realRoot),
  };
}

/**
 * 分段等待当前循环任务的异步红队作业，并在进入终态时以 `jobId` 原子核验单次幂等结算。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,timeoutSec?:number,pollMs?:number,attentionIdleSec?:number,attentionToolThreshold?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} [options] 等待选项
 * @returns {Promise<{taskId:string,done:boolean,attentionTriggered:boolean,redTeamRounds:number,maxRedTeamRounds:number,snapshot:object}>} 分段等待结果
 */
export async function waitLoopRedTeamJob(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const jobs = resolveRedTeamJobsApi(options);

  const expectedLoopId = state.id;
  const taskId = task.id;
  const active = task.activeRedTeamJob;
  const targetJobId = active?.jobId || task.lastRedTeamJobId;
  if (!targetJobId) {
    throw new Error(`任务 ${task.id} 尚无红队异步作业记录（请先运行 ftl loop red-team start）`);
  }

  const waited = await jobs.waitRedTeamJob(realRoot, targetJobId, {
    timeoutSec: options.timeoutSec,
    pollMs: options.pollMs,
    attentionIdleSec: options.attentionIdleSec,
    attentionToolThreshold: options.attentionToolThreshold,
    env: options.env,
    platform: options.platform,
  });

  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === expectedLoopId && freshState.status === "running")
    ? freshState.tasks[taskId]
    : null;

  if (
    waited.done
    && freshTask
    && freshTask.status === "in_progress"
    && freshTask.activeRedTeamJob?.jobId === targetJobId
    && !shouldDeferSupersededCleanup(freshTask, waited.snapshot)
  ) {
    applyTerminalAsyncRedTeamRecord(freshTask, freshTask.activeRedTeamJob, waited.snapshot);
    saveLoopState(realRoot, freshState);
  }

  return {
    taskId,
    done: Boolean(waited.done),
    attentionTriggered: Boolean(waited.attentionTriggered),
    redTeamRounds: freshTask?.redTeamRounds ?? task.redTeamRounds,
    maxRedTeamRounds: freshState?.maxRedTeamRounds ?? state.maxRedTeamRounds,
    snapshot: rewriteSnapshotForLoop(waited.snapshot, taskId, realRoot),
  };
}

/**
 * 查询当前循环任务关联的异步红队作业实时状态（若已终态且尚未结算则顺带幂等结算）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,includeScreen?:boolean,screenLines?:number,attentionIdleSec?:number,attentionToolThreshold?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} [options] 查询选项
 * @returns {{taskId:string,redTeamRounds:number,maxRedTeamRounds:number,snapshot:object}} 状态快照
 */
export function getLoopRedTeamJobStatus(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const jobs = resolveRedTeamJobsApi(options);

  const targetJobId = task.activeRedTeamJob?.jobId || task.lastRedTeamJobId;
  if (!targetJobId) {
    throw new Error(`任务 ${task.id} 尚无红队异步作业记录（请先运行 ftl loop red-team start）`);
  }

  const snap = jobs.getRedTeamJobStatus(realRoot, targetJobId, {
    includeScreen: Boolean(options.includeScreen),
    screenLines: options.screenLines,
    attentionIdleSec: options.attentionIdleSec,
    attentionToolThreshold: options.attentionToolThreshold,
    env: options.env,
    platform: options.platform,
  });

  if (snap.done && task.activeRedTeamJob?.jobId === targetJobId) {
    const freshState = loadLoopState(realRoot);
    const freshTask = (freshState && freshState.id === state.id && freshState.status === "running")
      ? freshState.tasks[task.id]
      : null;
    if (
      freshTask
      && freshTask.status === "in_progress"
      && freshTask.activeRedTeamJob?.jobId === targetJobId
      && !shouldDeferSupersededCleanup(freshTask, snap)
    ) {
      applyTerminalAsyncRedTeamRecord(freshTask, freshTask.activeRedTeamJob, snap);
      saveLoopState(realRoot, freshState);
      task.redTeamRounds = freshTask.redTeamRounds;
    }
  }

  return {
    taskId: task.id,
    redTeamRounds: task.redTeamRounds,
    maxRedTeamRounds: state.maxRedTeamRounds,
    snapshot: rewriteSnapshotForLoop(snap, task.id, realRoot),
  };
}

/**
 * 向循环任务正在运行或超时故障（未产出合法结论）的红队作业发送纠偏/收口消息。
 *
 * 严禁对已产出 `PASS`/`REVISE` 的终态作业执行 `send` 绕过轮次上限；
 * `diff` 模式下若代码自原作业启动后已变动，拒绝续接旧会话防指纹错绑。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,message:string,hardTimeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} options 发送选项
 * @returns {Promise<{taskId:string,delivered:boolean,mode:string,jobId:string,previousJobId?:string,redTeamRounds:number,maxRedTeamRounds:number,staleStateIgnored?:boolean,snapshot:object}>} 发送结果
 */
export async function sendLoopRedTeamJobMessage(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const jobs = resolveRedTeamJobsApi(options);

  syncActiveLoopRedTeamJob(realRoot, state, task, options);

  if (task.redTeamInFlightPid && isPidAlive(task.redTeamInFlightPid)) {
    throw new Error(`任务 ${task.id} 已有正在进行的红队操作（pid=${task.redTeamInFlightPid}），请勿并发重复触发`);
  }

  const targetJobId = task.activeRedTeamJob?.jobId || task.lastRedTeamJobId;
  if (!targetJobId) {
    throw new Error(`任务 ${task.id} 尚无红队异步作业记录（请先运行 ftl loop red-team start）`);
  }

  const currentSnap = jobs.getRedTeamJobStatus(realRoot, targetJobId, {
    env: options.env,
    platform: options.platform,
  });
  assertMutableJobForFollowup(targetJobId, currentSnap, "send");

  const activeMeta = task.activeRedTeamJob?.jobId === targetJobId
    ? task.activeRedTeamJob
    : findJobBoundRecord(task, targetJobId);
  if (!activeMeta || !activeMeta.mode || !activeMeta.diffFingerprint) {
    throw new Error(
      `无法定位作业 ${targetJobId} 的原始审查指纹绑定，拒绝 send 续接，请运行 ftl loop red-team start 重审`,
    );
  }

  if (activeMeta.mode === "diff") {
    const curSnap = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
    const { ownedFiles } = computeWorkspaceDiffView(state, task, curSnap);
    const currentDiffFp = computeOwnedDiffFingerprint(ownedFiles, curSnap);
    if (currentDiffFp !== activeMeta.diffFingerprint) {
      throw new Error(
        `任务 ${task.id} 的自有改动在红队暂停/超时后已发生变化，拒绝通过 send 续接旧会话，请运行 ftl loop red-team start --mode diff 重审`,
      );
    }
  }

  const expectedLoopId = state.id;
  const taskId = task.id;
  const expectedActiveJobId = task.activeRedTeamJob?.jobId || null;
  task.redTeamInFlightPid = process.pid;
  saveLoopState(realRoot, state);

  let sent;
  try {
    sent = await jobs.sendRedTeamJobMessage(realRoot, targetJobId, options.message, {
      hardTimeoutSec: options.hardTimeoutSec,
      env: options.env,
      platform: options.platform,
    });
  } catch (error) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    throw rewriteLoopFollowupError(error, taskId, targetJobId, realRoot);
  }

  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === expectedLoopId && freshState.status === "running")
    ? freshState.tasks[taskId]
    : null;
  const activeUnchanged = freshTask && (freshTask.activeRedTeamJob?.jobId || null) === expectedActiveJobId;
  if (!freshTask || freshTask.status !== "in_progress" || !activeUnchanged) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    if (sent.mode === "headless_resume" && !sent.snapshot?.done) {
      bestEffortStopRedTeamJob(realRoot, jobs, sent.jobId, "循环状态在 send 窗口内已变更，自动回收孤立续接作业", options);
    }
    return {
      taskId,
      delivered: sent.delivered,
      mode: sent.mode,
      jobId: sent.jobId,
      ...(sent.previousJobId ? { previousJobId: sent.previousJobId } : {}),
      redTeamRounds: freshTask?.redTeamRounds ?? task.redTeamRounds,
      maxRedTeamRounds: freshState?.maxRedTeamRounds ?? state.maxRedTeamRounds,
      staleStateIgnored: true,
      snapshot: rewriteSnapshotForLoop(sent.snapshot, taskId, realRoot),
    };
  }

  freshTask.redTeamInFlightPid = null;
  if (sent.mode === "headless_resume") {
    const nextMeta = {
      jobId: sent.jobId,
      mode: activeMeta.mode,
      diffFingerprint: activeMeta.diffFingerprint,
      startedAt: sent.snapshot?.startedAt || new Date().toISOString(),
    };
    if (sent.snapshot?.done) {
      applyTerminalAsyncRedTeamRecord(freshTask, nextMeta, sent.snapshot);
    } else {
      freshTask.activeRedTeamJob = nextMeta;
      freshTask.lastRedTeamJobId = sent.jobId;
    }
  }
  saveLoopState(realRoot, freshState);

  return {
    taskId,
    delivered: sent.delivered,
    mode: sent.mode,
    jobId: sent.jobId,
    ...(sent.previousJobId ? { previousJobId: sent.previousJobId } : {}),
    redTeamRounds: freshTask.redTeamRounds,
    maxRedTeamRounds: freshState.maxRedTeamRounds,
    snapshot: rewriteSnapshotForLoop(sent.snapshot, taskId, realRoot),
  };
}

/**
 * 一键自愈循环任务中卡屏或故障（未产出合法结论）的红队作业，并原地更新循环状态绑定。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,strategy?:"auto"|"headless"|"homogenous",model?:string|null,hardTimeoutSec?:number,force?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} [options] 自愈选项
 * @returns {Promise<{taskId:string,strategy:string,previousJobId:string,redTeamRounds:number,maxRedTeamRounds:number,diffFingerprint:string,staleStateIgnored?:boolean,snapshot:object}>} 自愈结果
 */
export async function recoverLoopRedTeamJob(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const jobs = resolveRedTeamJobsApi(options);

  syncActiveLoopRedTeamJob(realRoot, state, task, options);

  if (task.redTeamInFlightPid && isPidAlive(task.redTeamInFlightPid)) {
    throw new Error(`任务 ${task.id} 已有正在进行的红队操作（pid=${task.redTeamInFlightPid}），请勿并发重复触发`);
  }

  const targetJobId = task.activeRedTeamJob?.jobId || task.lastRedTeamJobId;
  if (!targetJobId) {
    throw new Error(`任务 ${task.id} 尚无红队异步作业记录（请先运行 ftl loop red-team start）`);
  }

  const currentSnap = jobs.getRedTeamJobStatus(realRoot, targetJobId, {
    env: options.env,
    platform: options.platform,
  });
  assertMutableJobForFollowup(targetJobId, currentSnap, "recover");

  const boundRecord = task.activeRedTeamJob?.jobId === targetJobId
    ? task.activeRedTeamJob
    : findJobBoundRecord(task, targetJobId);
  const mode = boundRecord?.mode || (currentSnap.mode === "design" ? "design" : "diff");
  if (mode === "diff" && !options.force && task.redTeamRounds >= state.maxRedTeamRounds) {
    throw new Error(
      `任务 ${task.id} 已达红队硬停损上限（${state.maxRedTeamRounds} 轮），请完成分诊拍板（或显式传 --force 覆写）`,
    );
  }

  // recover 会以全新会话重审，按当前自有改动重新计算指纹，保证自愈结论精确绑定最新代码。
  const curSnap = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
  const { ownedFiles } = computeWorkspaceDiffView(state, task, curSnap);
  const freshDiffFingerprint = computeOwnedDiffFingerprint(ownedFiles, curSnap);

  const expectedLoopId = state.id;
  const taskId = task.id;
  const expectedActiveJobId = task.activeRedTeamJob?.jobId || null;
  task.redTeamInFlightPid = process.pid;
  saveLoopState(realRoot, state);

  let recovered;
  try {
    recovered = await jobs.recoverRedTeamJob(realRoot, targetJobId, {
      strategy: options.strategy || "auto",
      model: options.model ?? null,
      effort: options.effort ?? null,
      hardTimeoutSec: options.hardTimeoutSec,
      env: options.env,
      platform: options.platform,
    });
  } catch (error) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    throw error;
  }

  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === expectedLoopId && freshState.status === "running")
    ? freshState.tasks[taskId]
    : null;
  const activeUnchanged = freshTask && (freshTask.activeRedTeamJob?.jobId || null) === expectedActiveJobId;
  if (!freshTask || freshTask.status !== "in_progress" || !activeUnchanged) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    if (!recovered.snapshot?.done) {
      bestEffortStopRedTeamJob(realRoot, jobs, recovered.snapshot?.jobId, "循环状态在 recover 窗口内已变更，自动回收孤立自愈作业", options);
    }
    return {
      taskId,
      strategy: recovered.strategy,
      previousJobId: recovered.previousJobId,
      redTeamRounds: freshTask?.redTeamRounds ?? task.redTeamRounds,
      maxRedTeamRounds: freshState?.maxRedTeamRounds ?? state.maxRedTeamRounds,
      diffFingerprint: freshDiffFingerprint,
      staleStateIgnored: true,
      snapshot: rewriteSnapshotForLoop(recovered.snapshot, taskId, realRoot),
    };
  }

  freshTask.redTeamInFlightPid = null;
  const nextMeta = {
    jobId: recovered.snapshot.jobId,
    mode,
    diffFingerprint: freshDiffFingerprint,
    startedAt: recovered.snapshot.startedAt || new Date().toISOString(),
  };
  if (recovered.snapshot.done) {
    applyTerminalAsyncRedTeamRecord(freshTask, nextMeta, recovered.snapshot);
  } else {
    freshTask.activeRedTeamJob = nextMeta;
    freshTask.lastRedTeamJobId = recovered.snapshot.jobId;
  }
  saveLoopState(realRoot, freshState);

  return {
    taskId,
    strategy: recovered.strategy,
    previousJobId: recovered.previousJobId,
    redTeamRounds: freshTask.redTeamRounds,
    maxRedTeamRounds: freshState.maxRedTeamRounds,
    diffFingerprint: freshDiffFingerprint,
    snapshot: rewriteSnapshotForLoop(recovered.snapshot, taskId, realRoot),
  };
}

/**
 * 主动停止当前循环任务的活跃红队异步作业（不消耗红队轮次，不覆盖既有审查结论）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,reason?:string,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} [options] 停止选项
 * @returns {{taskId:string,jobId:string,status:string,snapshot:object}} 停止结果
 */
export function stopLoopRedTeamJob(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const jobs = resolveRedTeamJobsApi(options);
  const active = task.activeRedTeamJob;
  if (!active || !active.jobId) {
    throw new Error(`任务 ${task.id} 当前无进行中的红队作业`);
  }
  const activeMeta = { ...active };

  // 停止前先结算：若后台红队已产出终态（例如刚完成 REVISE/PASS），保留真实结论，绝不覆写为 stopped 绕过门禁。
  const preSync = syncActiveLoopRedTeamJob(realRoot, state, task, options);
  if (preSync.settled || !task.activeRedTeamJob) {
    return {
      taskId: task.id,
      jobId: activeMeta.jobId,
      status: preSync.snapshot?.status || "completed",
      alreadyFinished: true,
      snapshot: rewriteSnapshotForLoop(preSync.snapshot, task.id, realRoot),
    };
  }

  const stopped = jobs.stopRedTeamJob(realRoot, activeMeta.jobId, {
    reason: options.reason || "主 Agent 在任务循环中主动停止红队作业",
    env: options.env,
    platform: options.platform,
  });

  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === state.id && freshState.status === "running")
    ? freshState.tasks[task.id]
    : null;
  const alreadyFinished = Boolean(stopped && stopped.status !== "stopped" && stopped.status !== "superseded");
  if (freshTask && freshTask.activeRedTeamJob?.jobId === activeMeta.jobId) {
    if (alreadyFinished) {
      applyTerminalAsyncRedTeamRecord(freshTask, activeMeta, stopped);
    } else {
      freshTask.activeRedTeamJob = null;
      freshTask.lastRedTeamJobId = activeMeta.jobId;
    }
    saveLoopState(realRoot, freshState);
  }

  return {
    taskId: task.id,
    jobId: activeMeta.jobId,
    status: stopped?.status || "stopped",
    ...(alreadyFinished ? { alreadyFinished: true } : {}),
    snapshot: rewriteSnapshotForLoop(stopped, task.id, realRoot),
  };
}

/**
 * 为当前循环任务执行一等公民只读红队审查（同步兼容入口），绑定 `mode` 与受审改动指纹，并独立执行 2 轮硬停损。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,mode?:"design"|"diff",transport?:string|null,open?:boolean,provider?:string|null,model?:string|null,context?:string|null,prompt?:string,force?:boolean,env?:NodeJS.ProcessEnv,onEvent?:Function,runRedTeamImpl?:Function,redTeamJobsImpl?:object}} [options] 审查选项
 * @returns {Promise<{taskId:string,redTeamRounds:number,maxRedTeamRounds:number,diffFingerprint:string,staleStateIgnored?:boolean,result:object}>} 审查与绑定结果
 */
export async function runLoopRedTeam(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
  const mode = options.mode === "design" ? "design" : "diff";

  syncActiveLoopRedTeamJob(realRoot, state, task, options);

  if (task.activeRedTeamJob?.jobId) {
    throw new Error(
      `任务 ${task.id} 已有正在进行的红队作业（${task.activeRedTeamJob.jobId}），请先 wait / status / send / recover / stop`,
    );
  }
  if (mode === "diff" && !options.force && task.redTeamRounds >= state.maxRedTeamRounds) {
    throw new Error(
      `任务 ${task.id} 已达红队硬停损上限（${state.maxRedTeamRounds} 轮），请完成分诊拍板（或显式传 --force 覆写）`,
    );
  }
  if (task.redTeamInFlightPid && isPidAlive(task.redTeamInFlightPid)) {
    throw new Error(`任务 ${task.id} 已有正在进行的红队审查（pid=${task.redTeamInFlightPid}），请勿并发重复触发`);
  }

  const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
  const { ownedFiles } = computeWorkspaceDiffView(state, task, currentSnapshot);
  const diffFingerprint = computeOwnedDiffFingerprint(ownedFiles, currentSnapshot);

  const runner = options.runRedTeamImpl || runRedTeam;
  const promptText = options.prompt || buildDefaultLoopRedTeamPrompt(task, ownedFiles);

  const expectedLoopId = state.id;
  const taskId = task.id;
  task.redTeamInFlightPid = process.pid;
  saveLoopState(realRoot, state);

  let result;
  try {
    result = await runner(realRoot, {
      mode,
      transport: options.transport || undefined,
      open: Boolean(options.open),
      provider: options.provider || undefined,
      model: options.model || undefined,
      effort: options.effort || undefined,
      context: options.context || undefined,
      prompt: promptText,
      env: options.env,
      onEvent: options.onEvent,
    });
  } catch (error) {
    clearInFlightPidSafe(realRoot, expectedLoopId, taskId);
    throw error;
  }

  // 异步红队返回后重读最新状态：若中途已被 stop/reset/fail 或换为新循环，绝不拿旧快照覆盖磁盘。
  const freshState = loadLoopState(realRoot);
  const freshTask = (freshState && freshState.id === expectedLoopId && freshState.status === "running")
    ? freshState.tasks[taskId]
    : null;
  const rtRecord = {
    mode,
    verdict: result.verdict || null,
    exitCode: result.exitCode,
    sessionId: result.sessionId || null,
    jobId: null,
    diffFingerprint,
    recordedAt: new Date().toISOString(),
  };

  if (freshTask && freshTask.status === "in_progress") {
    freshTask.redTeamInFlightPid = null;
    // 同步直跑落盘时清空旧异步作业指针，避免后续误对历史失败异步作业执行 send/recover。
    freshTask.lastRedTeamJobId = null;
    if (mode === "diff") {
      freshTask.redTeamRounds += 1;
      freshTask.lastDiffRedTeam = rtRecord;
    }
    freshTask.lastRedTeam = rtRecord;
    saveLoopState(realRoot, freshState);
    return {
      taskId,
      redTeamRounds: freshTask.redTeamRounds,
      maxRedTeamRounds: freshState.maxRedTeamRounds,
      diffFingerprint,
      result,
    };
  }

  return {
    taskId,
    redTeamRounds: task.redTeamRounds,
    maxRedTeamRounds: state.maxRedTeamRounds,
    diffFingerprint,
    staleStateIgnored: true,
    result,
  };
}

/**
 * 标记当前任务失败或申请一次修复重试；失败时仅阻塞传递下游依赖，并将遗留脏文件晋升入保护基线防污染独立任务。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,reason?:string,retry?:boolean}} [options] 失败或重试选项
 * @returns {{taskId:string,status:string,fixRounds:number,maxFixRounds:number,blockedDownstream:string[],promotedProtected:string[]}} 处置结果
 */
export function failLoopTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const preState = loadLoopState(realRoot);
  if (!preState || preState.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const releaseLock = acquireArchiveLock(realRoot, "循环状态变更");
  try {
    const state = loadLoopState(realRoot);
    if (!state || state.status !== "running") {
      throw new Error("当前没有运行中的任务循环");
    }
    const task = resolveActiveLoopTask(state, options.id);
    if (task.pendingCommit) {
      throw new Error(`任务 ${task.id} 存在未收尾的提交锚点，请先运行 ftl loop next 完成崩溃自愈后再标记失败`);
    }
    const reason = (options.reason && String(options.reason).trim()) || "任务验证未通过";

    if (options.retry) {
      task.fixRounds += 1;
      if (task.fixRounds <= state.maxFixRounds) {
        task.failureReason = reason;
        saveLoopState(realRoot, state);
        return {
          taskId: task.id,
          status: "in_progress",
          fixRounds: task.fixRounds,
          maxFixRounds: state.maxFixRounds,
          blockedDownstream: [],
          promotedProtected: [],
        };
      }
    }

    // 进入 failed 终态：先回收该任务仍在运行的后台红队作业，再将遗留脏路径晋升入 protectedBaseline，
    // 防止脱离追踪的红队进程泄漏或后续独立任务误把失败改动混进自己的提交。
    cleanupActiveLoopRedTeamJobs(
      realRoot,
      { tasks: { [task.id]: task } },
      `任务 ${task.id} 已进入 failed 终态，自动回收关联红队作业`,
      options,
    );
    const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
    const { ownedFiles } = computeWorkspaceDiffView(state, task, currentSnapshot);
    const promotedProtected = [];
    for (const filePath of ownedFiles) {
      state.protectedBaseline[filePath] = {
        ...currentSnapshot[filePath],
        source: `failed:${task.id}`,
      };
      promotedProtected.push(filePath);
    }

    task.status = "failed";
    task.failureReason = options.retry
      ? `${reason}（已达修复预算上限 ${state.maxFixRounds} 轮）`
      : reason;
    if (state.currentTaskId === task.id) {
      state.currentTaskId = null;
      clearCurrentTaskPointerIfMatches(realRoot, task.path);
    }

    // 仅传播阻塞至依赖该任务的传递下游节点，无依赖的并行任务保持 pending 继续推进。
    const blockedDownstream = [];
    const blockedSet = new Set([task.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of state.order) {
        const candidate = state.tasks[id];
        if (candidate.status !== "pending") continue;
        if (candidate.dependsOn.some((depId) => blockedSet.has(depId))) {
          candidate.status = "blocked";
          candidate.blockedBy = task.id;
          blockedSet.add(id);
          blockedDownstream.push(id);
          changed = true;
        }
      }
    }

    saveLoopState(realRoot, state);
    return {
      taskId: task.id,
      status: "failed",
      fixRounds: task.fixRounds,
      maxFixRounds: state.maxFixRounds,
      blockedDownstream,
      promotedProtected,
    };
  } finally {
    releaseLock();
  }
}

function normalizeUserFileArg(realRoot, gitRoot, rawFile) {
  const abs = resolveSafeProjectPath(realRoot, rawFile, { expectKind: "any" });
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (stat && stat.isDirectory()) {
    throw new Error(`--files 仅支持精确文件路径，不允许传入目录（防递归带入受保护基线）:${rawFile}`);
  }
  return toPosixRel(gitRoot, abs);
}

/**
 * 为当前任务执行精确范围本地 `git commit`（严禁 `git push` / `--no-verify` / `git add -A`），
 * 默认在同一次提交中将当前任务目录按月归档至 `.trellis/tasks/archive/<YYYY-MM>/<id>/` 并一并入库；
 * 完整保留范围外既有暂存改动，遇 `.gitignore` 忽略仅磁盘归档不强提，提交失败时原子回滚索引、归档目录与 `task.json`。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,message?:string,files?:string[],allowNoRedTeam?:boolean,force?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object,onBeforeGitCommit?:Function,onAfterGitCommit?:Function}} [options] 提交选项
 * @returns {{taskId:string,commitSha:string,committedFiles:string[],promotedLeftovers:string[],message:string,redTeamStatus:string,redTeamNotice:string|null,archived:boolean,archivedTo:string|null,archiveCommitted:boolean,archiveReason:string|null}} 提交结果
 */
export function commitLoopTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const preState = loadLoopState(realRoot);
  if (!preState || preState.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }

  const releaseLock = acquireArchiveLock(realRoot, "循环提交或归档");
  try {
    const state = loadLoopState(realRoot);
    if (!state || state.status !== "running") {
      throw new Error("当前没有运行中的任务循环");
    }
    const task = resolveActiveLoopTask(state, options.id);
    if (task.pendingCommit) {
      throw new Error(`任务 ${task.id} 存在未收尾的提交锚点，请先运行 ftl loop next 完成崩溃自愈后再提交`);
    }

    // 提交前先结算已完成的后台红队作业；若仍有红队运行中则拒绝提交，防提交改动触发后台红队 exit 13 漂移。
    syncActiveLoopRedTeamJob(realRoot, state, task, options);
    if (task.activeRedTeamJob?.jobId) {
      throw new Error(
        `任务 ${task.id} 尚有进行中的红队作业（${task.activeRedTeamJob.jobId}），请先 wait 收口或 stop 后再提交`,
      );
    }
    if (task.redTeamInFlightPid && isPidAlive(task.redTeamInFlightPid)) {
      throw new Error(`任务 ${task.id} 尚有进行中的红队审查（pid=${task.redTeamInFlightPid}），请等待完成后再提交`);
    }

    const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
    const { ownedFiles, protectedConflicts } = computeWorkspaceDiffView(state, task, currentSnapshot);

    if (protectedConflicts.length > 0) {
      throw new Error(
        `受保护脏基线文件发生漂移，拒绝提交（请恢复基线文件或人工确认）:${protectedConflicts.join(", ")}`,
      );
    }

    let targetFiles;
    if (options.files !== undefined) {
      if (!Array.isArray(options.files) || options.files.length === 0) {
        throw new Error("--files 不能为空，请传入至少一个精确文件路径");
      }
      const protectedKeys = Object.keys(state.protectedBaseline || {});
      const ownedSet = new Set(ownedFiles);
      const queuedIds = new Set(state.order);
      targetFiles = [];
      for (const raw of options.files) {
        const rel = normalizeUserFileArg(realRoot, state.gitRoot, raw);
        if (
          Object.prototype.hasOwnProperty.call(state.protectedBaseline || {}, rel)
          || protectedKeys.some((p) => p.startsWith(`${rel}/`))
        ) {
          throw new Error(`指定路径命中受保护脏基线，禁止纳入循环提交:${rel}`);
        }
        if (isRuntimeIgnoredPath(rel, state.projectPrefix)) {
          throw new Error(`禁止将运行态文件提交进仓库:${rel}`);
        }
        if (!isWithinProjectPrefix(rel, state.projectPrefix)) {
          throw new Error(`指定路径超出当前项目边界，禁止纳入循环提交:${rel}`);
        }
        if (isQueuedTaskMetaPath(rel, state.projectPrefix, queuedIds)) {
          throw new Error(`禁止通过 --files 提交队列任务元数据文件（当前任务状态由引擎单独处理）:${rel}`);
        }
        // 显式 --files 只允许在当前任务自有改动（及红队已审集合）内缩小范围，严禁带入未审或任务外文件。
        if (!ownedSet.has(rel)) {
          throw new Error(`指定路径不属于当前任务自有改动范围（禁止偏离任务或红队审查集合）:${rel}`);
        }
        if (!targetFiles.includes(rel)) targetFiles.push(rel);
      }
    } else {
      targetFiles = [...ownedFiles];
    }

    if (targetFiles.length === 0) {
      throw new Error(`任务 ${task.id} 没有可提交的自有改动`);
    }

    // 校核红队门禁：仅在显式开启 `--require-red-team` 时由 CLI 硬阻断未通过 diff PASS 的任务
    // （design PASS 绝不替代 diff PASS，diff PASS 后改代码自动失效）；人工裁决可用 --force（或兼容别名 --allow-no-red-team）放行。
    // 未开启 `--require-red-team` 时红队作为主 Agent 自主分诊参考，REVISE/stale 不硬阻断提交，仅返回提示。
    const bypassRedTeamGate = Boolean(options.allowNoRedTeam || options.force);
    const diffFp = computeOwnedDiffFingerprint(ownedFiles, currentSnapshot);
    const rtStatus = evaluateRedTeamStatus(task, diffFp);
    if (state.requireRedTeam && !bypassRedTeamGate) {
      if (rtStatus === "failed") {
        throw new Error(
          `当前循环已启用 --require-red-team，任务 ${task.id} 最近一次 diff 红队结果为 未通过（作业异常/未产出合法裁决），请恢复复核后再提交（人工裁决可显式传 --force）`,
        );
      }
      if (rtStatus === "revise" || rtStatus === "revise_modified") {
        const modifiedHint = rtStatus === "revise_modified" ? "（此后任务改动快照已变化，提交前未再次复核）" : "";
        throw new Error(
          `当前循环已启用 --require-red-team，任务 ${task.id} 最近一次 diff 红队结果为 ${task.lastDiffRedTeam?.verdict || "未通过"}${modifiedHint}，请修复复核后再提交（人工裁决可显式传 --force）`,
        );
      }
      if (rtStatus === "stale") {
        throw new Error(
          `当前循环已启用 --require-red-team，任务 ${task.id} 在 diff 红队 PASS 后代码又发生变动，请重跑 ftl loop red-team start --mode diff（人工裁决可显式传 --force）`,
        );
      }
      if (rtStatus !== "passed") {
        throw new Error(
          `当前循环已启用 --require-red-team，任务 ${task.id} 尚缺有效的 diff 红队 PASS（当前:${rtStatus}；人工裁决可显式传 --force）`,
        );
      }
    }
    const redTeamNotice = !state.requireRedTeam ? buildDefaultModeRedTeamNotice(task.id, rtStatus) : null;

    // 提交前复核 task.json 完整性，防止运行期间手工改坏的元数据被 completeTask 覆盖丢失。
    readTaskMeta(realRoot, task.id);

    // 合并中无法执行 `git commit --only -- <files>`，在搬移任何目录前先 fail-closed 拦截。
    const mergeCheck = checkMergeInProgress(state.gitRoot);
    if (!mergeCheck.ok) {
      throw new Error(`检查 Git 合并状态失败:${mergeCheck.error}`);
    }
    if (mergeCheck.inMerge) {
      throw new Error("当前仓库处于合并中（存在 .git/MERGE_HEAD），请先完成或中止合并后再执行 ftl loop commit");
    }

    const info = resolveSafeTaskDir(realRoot, task.id);
    const taskJsonAbs = resolveSafeProjectPath(realRoot, `${task.path}/task.json`, { expectKind: "file" });
    const taskJsonGitRel = toPosixRel(state.gitRoot, taskJsonAbs);
    const currentTaskAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, { expectKind: "file" });
    const hadPrevTaskJson = fs.existsSync(taskJsonAbs);
    const prevTaskJson = hadPrevTaskJson ? fs.readFileSync(taskJsonAbs, "utf8") : null;
    const prevCurrentTask = fs.existsSync(currentTaskAbs) ? fs.readFileSync(currentTaskAbs, "utf8") : null;

    const baseHead = getHeadSha(state.gitRoot);
    const hasHead = Boolean(baseHead);
    const shouldIncludeTaskJson = hasHead && isPathTrackedInHead(state.gitRoot, taskJsonGitRel);

    const now = new Date();
    const completedAt = now.toISOString().slice(0, 10);
    const month = resolveArchiveMonthForLoop(completedAt, now);
    const destRel = `.trellis/tasks/archive/${month}/${task.id}`;
    const destAbs = resolveSafeProjectPath(realRoot, destRel, { ensureParents: false, expectKind: "directory" });
    const oldDirGitRel = toPosixRel(state.gitRoot, info.absPath);
    const destDirGitRel = toPosixRel(state.gitRoot, destAbs);

    const destExists = fs.existsSync(destAbs);
    const baselineCollision = hasProtectedBaselineCollision(state.protectedBaseline, oldDirGitRel)
      || hasProtectedBaselineCollision(state.protectedBaseline, destDirGitRel);

    const trackedRes = hasHead
      ? listTrackedFilesInHead(state.gitRoot, oldDirGitRel)
      : { ok: true, files: [], error: null };
    const indexRes = listIndexFiles(state.gitRoot, oldDirGitRel);
    const oldTracked = trackedRes.ok ? trackedRes.files : [];
    const oldTrackedSet = new Set(oldTracked);
    const oldStagedOnly = indexRes.ok ? indexRes.files.filter((p) => !oldTrackedSet.has(p)) : [];

    // 搬移前用 `--no-index` 检查原路径规则（包含拟写入的 task.json），防止已暂存或新写文件移入 archive 后绕过原路径 .gitignore。
    const oldFiles = collectRegularFilesRecursive(info.absPath, state.gitRoot);
    const oldIgnoreCandidates = oldFiles.includes(taskJsonGitRel) ? oldFiles : [...oldFiles, taskJsonGitRel];
    const oldIgnoreCheck = checkGitIgnoredPaths(state.gitRoot, oldIgnoreCandidates);
    const oldHasIgnored = oldIgnoreCheck.ok && oldIgnoreCandidates.some((p) => oldIgnoreCheck.ignored.has(p));

    let canMoveToArchive = true;
    let skipArchiveReason = null;
    if (destExists) {
      canMoveToArchive = false;
      skipArchiveReason = "dest_exists";
    } else if (baselineCollision) {
      canMoveToArchive = false;
      skipArchiveReason = "protected_baseline_collision";
    } else if (!hasHead && (!indexRes.ok || oldStagedOnly.length > 0)) {
      // 无 HEAD 仓库无法使用 `--only`，若原任务已有暂存项则保守降级原地更新，交由下方 foreignStaged 守卫原暂存区。
      canMoveToArchive = false;
      skipArchiveReason = "unborn_head_staged_task";
    }

    const message = (options.message && String(options.message).trim())
      || `feat(${task.id}): ${task.title}`;

    let unbornIndexPath = null;
    let unbornPrevIndexBytes = null;
    if (!hasHead) {
      // 无 HEAD 的新仓无法使用 `git commit --only`，若索引中存在目标文件之外的任何已暂存项则拒绝盲提。
      const targetSet = new Set(targetFiles);
      const foreignStaged = Object.entries(currentSnapshot)
        .filter(([p, e]) => !targetSet.has(p) && e.status && e.status[0] !== " " && e.status[0] !== "?")
        .map(([p]) => p);
      if (foreignStaged.length > 0) {
        throw new Error(`仓库尚无初始提交且存在目标外的已暂存文件，拒绝提交:${foreignStaged.join(", ")}`);
      }
      // 备份原 .git/index 字节，确保首次提交失败时完整恢复既有暂存版本（含 AM 部分暂存态）。
      const idxRes = runGit(state.gitRoot, ["rev-parse", "--git-path", "index"]);
      if (idxRes.status === 0 && idxRes.stdout.trim()) {
        unbornIndexPath = path.resolve(state.gitRoot, idxRes.stdout.trim());
        if (fs.existsSync(unbornIndexPath)) {
          unbornPrevIndexBytes = fs.readFileSync(unbornIndexPath);
        }
      }
    }

    let movedToArchive = false;
    let actualArchivedTo = null;
    let actualDestAbs = null;
    let archiveCommittable = false;
    let archiveReason = skipArchiveReason;
    let commitFiles = [];
    let archiveStagedToClean = [];
    const intentAdded = [];

    const rollbackCommitPrep = () => {
      let indexCleanOk = true;
      let indexError = null;
      let failedIntentPaths = [];
      let unbornRestoreFailed = false;
      if (intentAdded.length > 0) {
        const resetRes = runGit(state.gitRoot, ["--literal-pathspecs", "reset", "-q", "--", ...intentAdded], {
          timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
        });
        if (resetRes.error || resetRes.status !== 0) {
          indexCleanOk = false;
          failedIntentPaths = [...intentAdded];
          indexError = resetRes.error?.message || String(resetRes.stderr || resetRes.stdout || `git reset 退出码 ${resetRes.status}`).trim();
        }
      }
      if (!hasHead && unbornIndexPath) {
        try {
          if (unbornPrevIndexBytes !== null) {
            fs.writeFileSync(unbornIndexPath, unbornPrevIndexBytes);
          } else if (fs.existsSync(unbornIndexPath)) {
            fs.unlinkSync(unbornIndexPath);
          }
        } catch (err) {
          indexCleanOk = false;
          unbornRestoreFailed = true;
          indexError = err?.message || String(err);
        }
      }
      // 必须先将已搬移目录移回原位，再恢复 task.json，确保目录存在且不残留空月份目录。
      let dirRestored = !movedToArchive;
      if (movedToArchive && actualDestAbs && fs.existsSync(actualDestAbs) && !fs.existsSync(info.absPath)) {
        fs.renameSync(actualDestAbs, info.absPath);
        tryRemoveEmptyArchiveParents(realRoot, actualArchivedTo);
        dirRestored = true;
      }
      if (dirRestored) {
        if (prevTaskJson !== null) {
          atomicWriteFile(taskJsonAbs, prevTaskJson, 0o644);
        } else if (fs.existsSync(taskJsonAbs)) {
          fs.unlinkSync(taskJsonAbs);
        }
        if (prevCurrentTask !== null) {
          atomicWriteFile(currentTaskAbs, prevCurrentTask, 0o644);
        }
      }
      return { indexCleanOk, indexError, dirRestored, failedIntentPaths, unbornRestoreFailed };
    };

    const finalizeRollbackOrPreserveAnchor = (causeError) => {
      const rb = rollbackCommitPrep();
      if (rb.indexCleanOk) {
        delete task.pendingCommit;
        saveLoopState(realRoot, state);
        throw causeError;
      }
      // 索引清理失败时绝不静默删除 pendingCommit，保留精确受影响路径供解除 index.lock 后由 ftl loop next 补清。
      const affected = rb.failedIntentPaths.length > 0
        ? rb.failedIntentPaths
        : (task.pendingCommit?.unbornAddedPaths || []);
      task.pendingCommit = {
        ...task.pendingCommit,
        ownerPid: null,
        intentPaths: rb.failedIntentPaths,
        unbornAddedPaths: rb.unbornRestoreFailed ? (task.pendingCommit?.unbornAddedPaths || []) : [],
        unbornPrevStaged: rb.unbornRestoreFailed ? (task.pendingCommit?.unbornPrevStaged || []) : [],
        archiveFrom: rb.dirRestored ? null : task.pendingCommit?.archiveFrom,
        archivedTo: rb.dirRestored ? null : task.pendingCommit?.archivedTo,
        prevTaskJson: rb.dirRestored ? undefined : task.pendingCommit?.prevTaskJson,
      };
      saveLoopState(realRoot, state);
      throw new Error(
        `${causeError.message}；且回滚清理临时索引失败（受影响路径: ${affected.join(", ")}）:${rb.indexError}；已保留恢复锚点，请解除索引锁后运行 ftl loop next 完成清理`,
      );
    };

    // 搬移前写入初始提交锚点，确保即使搬移后立刻硬中断，重入 next 也能按锚点安全还原。
    task.pendingCommit = {
      ownerPid: process.pid,
      commitFiles: null,
      message,
      allowNoRedTeam: bypassRedTeamGate,
      diffFingerprint: diffFp,
      redTeamStatus: rtStatus,
      redTeamPassed: rtStatus === "passed",
      baseHead,
      committedSha: null,
      archiveFrom: canMoveToArchive ? info.relPath : null,
      archivedTo: canMoveToArchive ? destRel : null,
      archiveCommitted: false,
      archiveReason: skipArchiveReason,
      prevTaskJson,
      hadPrevTaskJson,
      intentPaths: [],
      unbornAddedPaths: [],
      unbornPrevStaged: [],
      cleanupStagedOnly: [],
      startedAt: now.toISOString(),
    };
    saveLoopState(realRoot, state);

    // 阶段 1：完成并归档任务目录，计算最终提交文件集，先持久化索引恢复清单再修改 Git 索引。
    try {
      const done = completeTask(realRoot, {
        id: task.id,
        archive: canMoveToArchive,
        allowDuringLoop: true,
        now,
      });
      let newFiles = [];
      if (done.archived) {
        movedToArchive = true;
        actualArchivedTo = done.archivedTo;
        actualDestAbs = resolveSafeProjectPath(realRoot, done.archivedTo, { expectKind: "directory" });
        newFiles = collectRegularFilesRecursive(actualDestAbs, state.gitRoot);
        const newIgnoreCheck = checkGitIgnoredPaths(state.gitRoot, newFiles);
        const newHasIgnored = newIgnoreCheck.ok && newFiles.some((p) => newIgnoreCheck.ignored.has(p));

        if (!trackedRes.ok || !indexRes.ok) {
          archiveCommittable = false;
          archiveReason = "git_index_check_failed";
        } else if (!oldIgnoreCheck.ok || !newIgnoreCheck.ok) {
          archiveCommittable = false;
          archiveReason = "gitignore_check_failed";
        } else if (oldHasIgnored || newHasIgnored) {
          archiveCommittable = false;
          archiveReason = "gitignored";
        } else {
          archiveCommittable = true;
          archiveReason = null;
        }

        commitFiles = archiveCommittable
          ? [...new Set([...targetFiles, ...oldTracked, ...newFiles])].sort((a, b) => a.localeCompare(b))
          : [...targetFiles].sort((a, b) => a.localeCompare(b));
        archiveStagedToClean = archiveCommittable ? [...oldStagedOnly] : [];
      } else {
        archiveCommittable = false;
        archiveReason = skipArchiveReason;
        commitFiles = [...targetFiles];
        if (shouldIncludeTaskJson && !commitFiles.includes(taskJsonGitRel)) {
          commitFiles.push(taskJsonGitRel);
        }
        commitFiles.sort((a, b) => a.localeCompare(b));
        archiveStagedToClean = [];
      }

      const newFileSet = new Set(archiveCommittable ? newFiles : []);
      const intentPaths = hasHead
        ? commitFiles.filter((rel) => currentSnapshot[rel]?.status === "??" || newFileSet.has(rel))
        : [];
      const unbornAddedPaths = hasHead ? [] : [...commitFiles];
      let unbornPrevStaged = [];
      if (!hasHead) {
        const stagedRes = readStagedEntries(state.gitRoot, unbornAddedPaths);
        if (!stagedRes.ok) {
          throw new Error(`读取无 HEAD 仓库原暂存索引失败:${stagedRes.error}`);
        }
        unbornPrevStaged = stagedRes.entries;
      }

      task.pendingCommit = {
        ...task.pendingCommit,
        commitFiles: [...commitFiles],
        archivedTo: actualArchivedTo,
        archiveCommitted: archiveCommittable,
        archiveReason,
        intentPaths,
        unbornAddedPaths,
        unbornPrevStaged,
        cleanupStagedOnly: [...archiveStagedToClean],
      };
      saveLoopState(realRoot, state);

      if (hasHead) {
        // 全程使用 `--literal-pathspecs` 禁止 Git 展开通配符（如 `src/*.js`），杜绝绕过保护基线。
        for (const rel of intentPaths) {
          const addRes = runGit(state.gitRoot, ["--literal-pathspecs", "add", "-N", "--", rel], {
            timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
          });
          if (addRes.error || addRes.status !== 0) {
            const err = addRes.error?.message || String(addRes.stderr || addRes.stdout || `退出码 ${addRes.status}`).trim();
            throw new Error(`git add -N 失败（${rel}）:${err}`);
          }
          intentAdded.push(rel);
        }
      } else {
        const addRes = runGit(state.gitRoot, ["--literal-pathspecs", "add", "--", ...commitFiles], {
          timeoutMs: DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS,
        });
        if (addRes.error || addRes.status !== 0) {
          const err = addRes.error?.message || String(addRes.stderr || addRes.stdout || `退出码 ${addRes.status}`).trim();
          throw new Error(`git add 失败:${err}`);
        }
      }
    } catch (error) {
      finalizeRollbackOrPreserveAnchor(error);
    }

    // 供测试模拟“目录搬移并修改索引后、git commit 前硬中断”的真实崩溃恢复窗口（不走同步回滚）。
    if (typeof options.onBeforeGitCommit === "function") {
      options.onBeforeGitCommit({ taskId: task.id, commitFiles, archivedTo: actualArchivedTo });
    }

    // 阶段 2：执行精确本地提交；非零退出时二次核验 HEAD，确认提交已落盘则绝不误回滚，存在歧义则 fail-closed 保留锚点。
    let commitSha = null;
    const commitGitRunner = typeof options.runGitCommitImpl === "function" ? options.runGitCommitImpl : runGit;
    const cmRes = hasHead
      ? commitGitRunner(state.gitRoot, ["--literal-pathspecs", "commit", "--only", "-m", message, "--", ...commitFiles])
      : commitGitRunner(state.gitRoot, ["commit", "-m", message]);
    if (!cmRes.error && cmRes.status === 0) {
      commitSha = getHeadSha(state.gitRoot);
    } else {
      const afterHead = getHeadSha(state.gitRoot);
      if (afterHead && afterHead !== baseHead && matchesCommitEvidence(state.gitRoot, afterHead, commitFiles, message)) {
        // 如 post-commit 钩子异常但 Git 提交本身已落盘，直接按已提交收尾，绝不反向回滚已入库归档。
        commitSha = afterHead;
      } else if (afterHead !== baseHead) {
        task.pendingCommit.ownerPid = null;
        saveLoopState(realRoot, state);
        const err = cmRes.error?.message || String(cmRes.stderr || cmRes.stdout || `退出码 ${cmRes.status}`).trim();
        throw new Error(
          `git commit 返回异常（${err}）但 HEAD 已前进且未匹配预期提交，拒绝自动回滚并保留提交锚点，请人工核查 Git 历史后处理`,
        );
      } else {
        const err = cmRes.error?.message || String(cmRes.stderr || cmRes.stdout || `退出码 ${cmRes.status}`).trim();
        finalizeRollbackOrPreserveAnchor(new Error(`git commit 失败:${err}`));
      }
    }

    // 阶段 3：提交成功后第一时间持久化 committedSha，随后清理旧路径暂存残留并落盘完成态。
    task.pendingCommit.committedSha = commitSha;
    saveLoopState(realRoot, state);

    // 供测试模拟“git commit 已落盘但 state.json 写盘前中断”的真实崩溃恢复窗口。
    if (typeof options.onAfterGitCommit === "function") {
      options.onAfterGitCommit({ commitSha, taskId: task.id, commitFiles, archivedTo: actualArchivedTo });
    }

    if (archiveCommittable && archiveStagedToClean.length > 0) {
      const cleanupRes = cleanupArchivedStagedOnlyIndex(state.gitRoot, archiveStagedToClean);
      if (!cleanupRes.ok) {
        task.pendingCommit.ownerPid = null;
        task.pendingCommit.committedSha = commitSha;
        task.pendingCommit.cleanupStagedOnly = cleanupRes.failedPaths;
        saveLoopState(realRoot, state);
        throw new Error(
          `任务提交 ${commitSha.slice(0, 8)} 已落盘，但清理旧任务暂存索引失败（受影响路径: ${cleanupRes.failedPaths.join(", ")}）:${cleanupRes.error}；请稍后重跑 ftl loop next 完成索引收尾`,
        );
      }
    }

    // 部分提交（--files）遗留未提交的自有改动晋升为受保护基线，防止后续独立任务误将其混入自己提交。
    const committedSet = new Set(commitFiles);
    const promotedLeftovers = [];
    const afterCommitSnap = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);
    for (const filePath of ownedFiles) {
      if (committedSet.has(filePath)) continue;
      if (afterCommitSnap[filePath]) {
        state.protectedBaseline[filePath] = {
          ...afterCommitSnap[filePath],
          source: `leftover:${task.id}`,
        };
        promotedLeftovers.push(filePath);
      }
    }

    delete task.pendingCommit;
    task.status = "completed";
    task.commitSha = commitSha;
    task.committedFiles = commitFiles;
    task.committedRedTeamStatus = rtStatus;
    task.archivedTo = actualArchivedTo;
    task.archiveCommitted = archiveCommittable;
    task.archiveReason = archiveReason;
    state.currentTaskId = null;
    saveLoopState(realRoot, state);

    return {
      taskId: task.id,
      commitSha,
      committedFiles: commitFiles,
      promotedLeftovers,
      message,
      redTeamStatus: rtStatus,
      redTeamNotice,
      archived: Boolean(actualArchivedTo),
      archivedTo: actualArchivedTo,
      archiveCommitted: archiveCommittable,
      archiveReason,
    };
  } finally {
    releaseLock();
  }
}

/**
 * 停止或重置当前任务循环（绝不触碰任何 Git 提交或工作区代码），并回收关联的活跃红队后台作业。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{reset?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,redTeamJobsImpl?:object}} [options] 选项
 * @returns {{status:string,removed:boolean}} 停止结果
 */
export function stopLoop(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const statePath = getLoopStatePath(realRoot);
  if (options.reset) {
    if (!fs.existsSync(statePath)) return { status: "reset", removed: false };
    const releaseLock = acquireArchiveLock(realRoot, "循环状态变更");
    try {
      const existed = fs.existsSync(statePath);
      if (existed) {
        // 删除 state.json 前 best-effort 读取并回收全部活跃红队作业（容忍损坏文件，绝不阻断 --reset）。
        try {
          const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
          cleanupActiveLoopRedTeamJobs(realRoot, parsed, "任务循环已执行 stop --reset，自动回收关联红队作业", options);
        } catch {
          // 损坏或半写状态文件直接忽略解析错误并继续清理。
        }
        fs.unlinkSync(statePath);
      }
      return { status: "reset", removed: existed };
    } finally {
      releaseLock();
    }
  }
  if (!fs.existsSync(statePath)) return { status: "none", removed: false };
  const releaseLock = acquireArchiveLock(realRoot, "循环状态变更");
  try {
    const state = loadLoopState(realRoot);
    if (!state) return { status: "none", removed: false };
    cleanupActiveLoopRedTeamJobs(realRoot, state, "任务循环已执行 stop，自动回收关联红队作业", options);
    state.status = "stopped";
    saveLoopState(realRoot, state);
    return { status: "stopped", removed: false };
  } finally {
    releaseLock();
  }
}
