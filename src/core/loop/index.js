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
import { isPidAlive } from "../channel/process-tree.js";
import { runRedTeam } from "../channel/red-team.js";
import { readChannelAndRedTeamConfig } from "../channel/config.js";
import { completeTask, normalizeTaskId, resolveSafeTaskDir } from "../runtime/task.js";
import { assertOrdinaryProjectRoot, atomicWriteFile, canonicalRealpath, resolveSafeProjectPath } from "../sync/hash.js";

const LOOP_STATE_REL = ".trellis/.runtime/loop/state.json";
const CURRENT_TASK_REL = ".trellis/.current-task";
const DEFAULT_MAX_FIX_ROUNDS = 2;

const OPEN_Q_HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/;
const OPEN_Q_TITLE_RE = /(?:open\s+questions|待确认问题|开放问题|未决问题)/i;
const RESOLVED_ITEM_RE = /^(?:[-*+]\s+\[[xX]\](?:\s|$)|[-*+]?\s*(?:none|n\/a|无|暂无|已全部确认|已确认|（无）|\(none\)|-)\s*[。.!！]?$)/i;

function runGit(cwd, args) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  const rel = prefix && gitRelPath.startsWith(prefix) ? gitRelPath.slice(prefix.length) : gitRelPath;
  if (!rel.startsWith(".trellis/tasks/")) return false;
  const rest = rel.slice(".trellis/tasks/".length);
  const taskId = rest.split("/")[0];
  return queuedIds.has(taskId);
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
  if (diffRt.verdict !== "PASS") return "revise";
  if (diffRt.diffFingerprint !== currentDiffFingerprint) return "stale";
  return "passed";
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
 * 启动新的显式 DAG 任务循环：校验队列、DAG 无环、Open Questions 门禁并抓拍脏基线。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{tasks:string[],dependsOn?:string[],maxFixRounds?:number,requireRedTeam?:boolean,allowOpenQuestions?:boolean}} options 启动选项
 * @returns {{ok:boolean,exitCode:number,state?:object,blockedTasks?:Array<{id:string,questions:string[]}>,error?:string}} 启动结果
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

    const prdAbs = resolveSafeProjectPath(realRoot, `${info.relPath}/prd.md`, { expectKind: "file" });
    if (!options.allowOpenQuestions && fs.existsSync(prdAbs)) {
      const questions = scanUnresolvedOpenQuestions(fs.readFileSync(prdAbs, "utf8"));
      if (questions.length > 0) {
        blockedOpenQuestions.push({ id, questions });
      }
    }

    taskRecords[id] = {
      id,
      path: info.relPath,
      title: meta?.title || id,
      dependsOn: mergedDeps,
      status: meta?.status === "completed" ? "completed" : "pending",
      fixRounds: 0,
      redTeamRounds: 0,
      taskBaseline: null,
      taskStartHead: null,
      lastRedTeam: null,
      lastDiffRedTeam: null,
      commitSha: null,
      committedFiles: [],
      failureReason: null,
      blockedBy: null,
    };
  }

  assertAcyclicDag(order, depsById);

  if (blockedOpenQuestions.length > 0) {
    return {
      ok: false,
      exitCode: 2,
      blockedTasks: blockedOpenQuestions,
      error: "检测到任务 prd.md 存在未决 Open Questions，请先向用户确认（或显式传 --allow-open-questions）",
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
  };

  saveLoopState(realRoot, state);
  return { ok: true, exitCode: 0, state };
}

function isDependencySatisfied(state, depId) {
  if (state.tasks[depId]) return state.tasks[depId].status === "completed";
  return true; // 外部依赖已在 start 阶段验证为 completed。
}

/**
 * 幂等获取下一个可执行任务（若已有 `in_progress` 任务则原样返回以支持上下文压缩断点续跑）。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{status:string,resumed:boolean,task:object|null,ownedFiles:string[],protectedConflicts:string[],redTeamStatus:string|null,summary:object}} 推进结果
 */
export function nextLoopTask(projectRoot) {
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
      summary: buildLoopSummary(state),
    };
  }

  const currentSnapshot = captureGitDirtySnapshot(state.gitRoot, state.projectPrefix);

  // 1. 已有进行中任务 → 仅当存在本引擎预登记的 pendingCommit 且当前 HEAD 的文件集合、消息与红队门禁完全匹配时才自愈推进；
  //    外部窗口的无关提交或手工修改 task.json 绝不误认成当前任务完成，避免跳过红队放行下游。
  const activeTask = state.currentTaskId ? state.tasks[state.currentTaskId] : null;
  if (activeTask && activeTask.status === "in_progress") {
    const { ownedFiles, protectedConflicts } = computeWorkspaceDiffView(state, activeTask, currentSnapshot);
    const meta = readTaskMeta(realRoot, activeTask.id, { includeArchive: true });
    const currentHead = getHeadSha(state.gitRoot);
    const pending = activeTask.pendingCommit || null;
    const baseHead = pending?.baseHead ?? activeTask.taskStartHead ?? state.startHead;
    const headMoved = Boolean(currentHead && currentHead !== baseHead);
    let verifiedCrashRecovery = false;
    if (meta?.status === "completed" && headMoved && pending) {
      const committedInHead = getCommitFiles(state.gitRoot, currentHead);
      const headSubject = getCommitSubject(state.gitRoot, currentHead);
      const expectedFiles = [...(pending.commitFiles || [])].sort((a, b) => a.localeCompare(b));
      const filesMatch = expectedFiles.length > 0
        && committedInHead.length === expectedFiles.length
        && committedInHead.every((f, idx) => f === expectedFiles[idx]);
      const messageMatches = !pending.message || headSubject === pending.message.split(/\r?\n/)[0].trim();
      const redTeamValid = !state.requireRedTeam || pending.allowNoRedTeam || pending.redTeamPassed;
      verifiedCrashRecovery = filesMatch && messageMatches && redTeamValid;
    }
    if (verifiedCrashRecovery) {
      // Git 提交与 task.json 已落盘但 state.json 未能更新时自愈；若有部分提交遗留文件则同步晋升保护。
      for (const filePath of ownedFiles) {
        if (currentSnapshot[filePath]) {
          state.protectedBaseline[filePath] = {
            ...currentSnapshot[filePath],
            source: `leftover:${activeTask.id}`,
          };
        }
      }
      const recoveredFiles = [...(pending.commitFiles || [])];
      delete activeTask.pendingCommit;
      activeTask.status = "completed";
      activeTask.commitSha = currentHead;
      activeTask.committedFiles = recoveredFiles;
      state.currentTaskId = null;
      saveLoopState(realRoot, state);
    } else {
      setCurrentTaskPointer(realRoot, activeTask.path);
      const diffFp = computeOwnedDiffFingerprint(ownedFiles, currentSnapshot);
      return {
        status: "in_progress",
        resumed: true,
        task: activeTask,
        ownedFiles,
        protectedConflicts,
        redTeamStatus: evaluateRedTeamStatus(activeTask, diffFp),
        summary: buildLoopSummary(state),
      };
    }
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
      summary: buildLoopSummary(state),
    };
  }

  // 3. 无更多就绪任务 → 自动收敛循环终态。
  state.currentTaskId = null;
  const allCompleted = state.order.every((id) => state.tasks[id].status === "completed");
  state.status = allCompleted ? "completed" : "finished_with_blocks";
  saveLoopState(realRoot, state);

  return {
    status: state.status,
    resumed: false,
    task: null,
    ownedFiles: [],
    protectedConflicts: [],
    redTeamStatus: null,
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
    commits: items.filter((t) => t.commitSha).map((t) => ({ id: t.id, commitSha: t.commitSha })),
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
        failureReason: t.failureReason,
        blockedBy: t.blockedBy,
        lastRedTeam: t.lastRedTeam,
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

/**
 * 为当前循环任务执行一等公民只读红队审查，绑定 `mode` 与受审改动指纹，并独立执行 2 轮硬停损。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,mode?:"design"|"diff",transport?:string|null,open?:boolean,provider?:string|null,model?:string|null,context?:string|null,prompt?:string,force?:boolean,env?:NodeJS.ProcessEnv,onEvent?:Function,runRedTeamImpl?:Function}} [options] 审查选项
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
  const promptText = options.prompt
    || `Audit task ${task.id} (${task.title}). Focus on files changed for this task: ${ownedFiles.join(", ") || "(check workspace diff)"}.`;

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
      context: options.context || undefined,
      prompt: promptText,
      env: options.env,
      onEvent: options.onEvent,
    });
  } catch (error) {
    const errState = loadLoopState(realRoot);
    if (errState && errState.id === expectedLoopId && errState.tasks[taskId]) {
      errState.tasks[taskId].redTeamInFlightPid = null;
      saveLoopState(realRoot, errState);
    }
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
    diffFingerprint,
    recordedAt: new Date().toISOString(),
  };

  if (freshTask && freshTask.status === "in_progress") {
    freshTask.redTeamInFlightPid = null;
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
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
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

  // 进入 failed 终态：将本任务遗留脏路径晋升入 protectedBaseline，防止后续独立任务误把失败改动混进自己的提交。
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
 * 完整保留范围外既有暂存改动，提交失败时原子回滚索引与 `task.json`。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,message?:string,files?:string[],allowNoRedTeam?:boolean}} [options] 提交选项
 * @returns {{taskId:string,commitSha:string,committedFiles:string[],promotedLeftovers:string[],message:string}} 提交结果
 */
export function commitLoopTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = loadLoopState(realRoot);
  if (!state || state.status !== "running") {
    throw new Error("当前没有运行中的任务循环");
  }
  const task = resolveActiveLoopTask(state, options.id);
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

  // 校核红队门禁：design PASS 绝不替代 diff PASS；diff PASS 后改动代码即失效。
  const diffFp = computeOwnedDiffFingerprint(ownedFiles, currentSnapshot);
  const rtStatus = evaluateRedTeamStatus(task, diffFp);
  if (!options.allowNoRedTeam) {
    if (rtStatus === "revise") {
      throw new Error(`任务 ${task.id} 最近一次 diff 红队结果为 ${task.lastDiffRedTeam?.verdict || "未通过"}，请修复复核后再提交（或显式传 --allow-no-red-team）`);
    }
    if (rtStatus === "stale") {
      throw new Error(`任务 ${task.id} 在 diff 红队 PASS 后代码又发生变动，请重跑 ftl loop red-team --mode diff（或显式传 --allow-no-red-team）`);
    }
    if (state.requireRedTeam && rtStatus !== "passed") {
      throw new Error(`当前循环已启用 --require-red-team，任务 ${task.id} 尚缺有效的 diff 红队 PASS（当前:${rtStatus}）`);
    }
  }

  // 提交前复核 task.json 完整性，防止运行期间手工改坏的元数据被 completeTask 覆盖丢失。
  readTaskMeta(realRoot, task.id);

  const taskJsonAbs = resolveSafeProjectPath(realRoot, `${task.path}/task.json`, { expectKind: "file" });
  const taskJsonGitRel = toPosixRel(state.gitRoot, taskJsonAbs);
  const currentTaskAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, { expectKind: "file" });
  const prevTaskJson = fs.existsSync(taskJsonAbs) ? fs.readFileSync(taskJsonAbs, "utf8") : null;
  const prevCurrentTask = fs.existsSync(currentTaskAbs) ? fs.readFileSync(currentTaskAbs, "utf8") : null;
  const shouldIncludeTaskJson = isPathTrackedInHead(state.gitRoot, taskJsonGitRel);

  const commitFiles = [...targetFiles];
  if (shouldIncludeTaskJson && !commitFiles.includes(taskJsonGitRel)) {
    commitFiles.push(taskJsonGitRel);
  }

  const message = (options.message && String(options.message).trim())
    || `feat(${task.id}): ${task.title}`;

  const hasHead = Boolean(getHeadSha(state.gitRoot));
  let unbornIndexPath = null;
  let unbornPrevIndexBytes = null;
  if (!hasHead) {
    // 无 HEAD 的新仓无法使用 `git commit --only`，若索引中存在目标文件之外的任何已暂存项则拒绝盲提。
    const targetSet = new Set(commitFiles);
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

  const intentAdded = [];
  const rollbackCommitPrep = () => {
    if (intentAdded.length > 0) {
      runGit(state.gitRoot, ["--literal-pathspecs", "reset", "--", ...intentAdded]);
    }
    if (!hasHead && unbornIndexPath) {
      if (unbornPrevIndexBytes !== null) {
        fs.writeFileSync(unbornIndexPath, unbornPrevIndexBytes);
      } else if (fs.existsSync(unbornIndexPath)) {
        fs.unlinkSync(unbornIndexPath);
      }
    }
    if (prevTaskJson !== null) {
      atomicWriteFile(taskJsonAbs, prevTaskJson, 0o644);
    } else if (fs.existsSync(taskJsonAbs)) {
      fs.unlinkSync(taskJsonAbs);
    }
    if (prevCurrentTask !== null) {
      atomicWriteFile(currentTaskAbs, prevCurrentTask, 0o644);
    }
  };

  // 写入预提交锚点，供提交成功但最终 state.json 写盘前中断时的精确核验自愈使用。
  task.pendingCommit = {
    commitFiles: [...commitFiles].sort((a, b) => a.localeCompare(b)),
    message,
    allowNoRedTeam: Boolean(options.allowNoRedTeam),
    diffFingerprint: diffFp,
    redTeamPassed: rtStatus === "passed",
    baseHead: getHeadSha(state.gitRoot),
    startedAt: new Date().toISOString(),
  };
  saveLoopState(realRoot, state);

  try {
    // 全部准备写入纳入统一回滚区，防止 completeTask 或 git commit 任一步失败留下半写脏态。
    // 循环内保持原地更新 task.json（archive: false），保证单任务 git commit --only 精确回滚与下游 DAG 依赖查询稳定。
    completeTask(realRoot, { id: task.id, archive: false, allowDuringLoop: true });

    if (hasHead) {
      // 全程使用 `--literal-pathspecs` 禁止 Git 展开通配符（如 `src/*.js`），杜绝绕过保护基线。
      for (const rel of commitFiles) {
        if (currentSnapshot[rel]?.status === "??") {
          const addRes = runGit(state.gitRoot, ["--literal-pathspecs", "add", "-N", "--", rel]);
          if (addRes.status !== 0) {
            throw new Error(`git add -N 失败（${rel}）:${addRes.stderr.trim()}`);
          }
          intentAdded.push(rel);
        }
      }
      const cmRes = runGit(state.gitRoot, ["--literal-pathspecs", "commit", "--only", "-m", message, "--", ...commitFiles]);
      if (cmRes.status !== 0) {
        throw new Error(`git commit 失败:${cmRes.stderr.trim() || cmRes.stdout.trim()}`);
      }
    } else {
      const addRes = runGit(state.gitRoot, ["--literal-pathspecs", "add", "--", ...commitFiles]);
      if (addRes.status !== 0) {
        throw new Error(`git add 失败:${addRes.stderr.trim()}`);
      }
      const cmRes = runGit(state.gitRoot, ["commit", "-m", message]);
      if (cmRes.status !== 0) {
        throw new Error(`git commit 失败:${cmRes.stderr.trim() || cmRes.stdout.trim()}`);
      }
    }
  } catch (error) {
    rollbackCommitPrep();
    delete task.pendingCommit;
    saveLoopState(realRoot, state);
    throw error;
  }

  const commitSha = getHeadSha(state.gitRoot);
  // 供测试模拟“git commit 已落盘但 state.json 写盘前中断”的真实崩溃恢复窗口。
  if (typeof options.onAfterGitCommit === "function") {
    options.onAfterGitCommit({ commitSha, taskId: task.id, commitFiles });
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
  state.currentTaskId = null;
  saveLoopState(realRoot, state);

  return {
    taskId: task.id,
    commitSha,
    committedFiles: commitFiles,
    promotedLeftovers,
    message,
  };
}

/**
 * 停止或重置当前任务循环（绝不触碰任何 Git 提交或工作区代码）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{reset?:boolean}} [options] 选项
 * @returns {{status:string,removed:boolean}} 停止结果
 */
export function stopLoop(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const statePath = getLoopStatePath(realRoot);
  if (options.reset) {
    const existed = fs.existsSync(statePath);
    if (existed) fs.unlinkSync(statePath);
    return { status: "reset", removed: existed };
  }
  const state = loadLoopState(realRoot);
  if (!state) return { status: "none", removed: false };
  state.status = "stopped";
  saveLoopState(realRoot, state);
  return { status: "stopped", removed: false };
}
