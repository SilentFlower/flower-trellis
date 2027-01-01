/**
 * Flower Trellis 1.0 极简任务管理运行时（`ftl task <new|list|current|switch|clear|complete|archive>`）。
 *
 * 为什么取代业务仓 `.trellis/scripts/task.py` + 98 KB `task_lifecycle.py`：
 * 1.0 彻底移除重型多状态机和业务仓 Python 脚本，只在跨天大需求时按需维护轻量的
 * `.trellis/tasks/<MM-DD-slug>/{task.json,prd.md}` 与 `.trellis/.current-task` 指针；
 * 任务完结时默认直接按月归档到 `.trellis/tasks/archive/<YYYY-MM>/<id>/`，无需人工记着单独清理；
 * 所有路径解析统一逐级拒绝软链与项目外逃逸。
 */
import fs from "node:fs";
import path from "node:path";
import { isPidAlive } from "../channel/process-tree.js";
import {
  assertOrdinaryProjectRoot,
  atomicWriteFile,
  canonicalRealpath,
  isWithinRoot,
  resolveSafeProjectPath,
} from "../sync/hash.js";

const TASKS_ROOT_REL = ".trellis/tasks";
const CURRENT_TASK_REL = ".trellis/.current-task";
const LOOP_STATE_REL = ".trellis/.runtime/loop/state.json";
const LOOP_ARCHIVE_LOCK_REL = ".trellis/.runtime/loop/archive.lock";
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;
const DATED_PREFIX_RE = /^\d{2}-\d{2}-/;
const PRD_HEADING_RE = /^#{1,6}(?:\s|$)/;
const PRD_EMPTY_LIST_RE = /^(?:[-*+]\s*(?:\[\s*\])?|\d+\.)\s*$/;

/**
 * 判断任务 `prd.md` 正文是否仍为空骨架（仅含标题、空列表项、空复选框或 HTML 注释，无任何实质内容）。
 *
 * 为什么不做字数阈值而按“实质非空行 > 0”判定：
 * 精炼单任务 PRD 可能仅 3~5 行目标与验收项；只要存在任意一条真实正文即放行，避免误伤极简任务，
 * 同时稳定拦截 `ftl task new` 自动生成的默认占位骨架。
 *
 * @param {string|null|undefined} content `prd.md` 文本内容
 * @returns {boolean} 是否为空骨架
 */
export function isEmptyPrdSkeleton(content) {
  if (typeof content !== "string" || !content.trim()) return true;
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, "");
  const lines = withoutComments.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (PRD_HEADING_RE.test(trimmed)) continue;
    if (PRD_EMPTY_LIST_RE.test(trimmed)) continue;
    return false;
  }
  return true;
}

function readRunningLoopStateSafe(realRoot) {
  try {
    const abs = resolveSafeProjectPath(realRoot, LOOP_STATE_REL, { expectKind: "file" });
    if (!fs.existsSync(abs)) return null;
    const parsed = JSON.parse(fs.readFileSync(abs, "utf8"));
    return parsed && typeof parsed === "object" && parsed.status === "running" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 探测 `.trellis/.runtime/loop/archive.lock` 是否正由存活进程持有，防止手工归档与循环提交/终态归档并发踩踏。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {number|null} 持有锁的存活进程 PID；无有效锁返回 null
 */
function readAliveLoopArchiveLockPid(realRoot) {
  try {
    const lockAbs = resolveSafeProjectPath(realRoot, LOOP_ARCHIVE_LOCK_REL, { expectKind: "file" });
    if (!fs.existsSync(lockAbs)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockAbs, "utf8"));
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0 && isPidAlive(parsed.pid)) {
        return parsed.pid;
      }
      return null;
    } catch {
      // 刚创建尚未写完内容的锁文件（2 秒内）视为正在初始化，拒绝抢占竞争窗口。
      const stat = fs.lstatSync(lockAbs);
      if (Date.now() - stat.mtimeMs < 2000) return -1;
      return null;
    }
  } catch {
    return null;
  }
}

/**
 * 将外部传入的任务引用或 ID 规范化为单层安全任务目录名。
 *
 * @param {string} rawRef 任务 ID 或 `.trellis/tasks/<id>` 引用
 * @returns {string} 校验通过的单层任务目录名
 */
export function normalizeTaskId(rawRef) {
  if (typeof rawRef !== "string") {
    throw new Error("任务 ID 必须是非空字符串");
  }
  let value = rawRef.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  while (value.startsWith("./")) value = value.slice(2);
  if (value.startsWith(".trellis/tasks/")) value = value.slice(".trellis/tasks/".length);
  else if (value.startsWith("tasks/")) value = value.slice("tasks/".length);

  if (
    !value
    || value === "."
    || value === ".."
    || value === "archive"
    || value.includes("/")
    || value.includes("\0")
    || !SLUG_RE.test(value)
  ) {
    throw new Error(`任务 ID 非法或存在路径穿越风险:${rawRef}`);
  }
  return value;
}

/**
 * 严格校验并返回位于 `<realRoot>/.trellis/tasks/<id>` 内的安全目录绝对路径，逐级拒绝软链。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} taskRef 任务 ID 或引用
 * @param {{ensureBaseDir?:boolean}} [options] 选项
 * @returns {{realRoot:string,tasksRootAbs:string,id:string,relPath:string,absPath:string}} 安全任务路径信息
 */
export function resolveSafeTaskDir(projectRoot, taskRef, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const id = normalizeTaskId(taskRef);
  const relPath = `${TASKS_ROOT_REL}/${id}`;
  const tasksRootAbs = resolveSafeProjectPath(realRoot, TASKS_ROOT_REL, {
    ensureParents: options.ensureBaseDir === true,
    expectKind: "directory",
  });
  if (options.ensureBaseDir && !fs.existsSync(tasksRootAbs)) {
    fs.mkdirSync(tasksRootAbs, { recursive: true });
  }
  const absPath = resolveSafeProjectPath(realRoot, relPath, {
    ensureParents: false,
    expectKind: "directory",
  });
  const realTasksRoot = fs.existsSync(tasksRootAbs) ? canonicalRealpath(tasksRootAbs) : tasksRootAbs;
  if (fs.existsSync(absPath)) {
    const realTaskDir = canonicalRealpath(absPath);
    if (realTaskDir === realTasksRoot || !isWithinRoot(realTasksRoot, realTaskDir)) {
      throw new Error(`任务目录逃逸 .trellis/tasks 边界:${taskRef}`);
    }
  }
  return { realRoot, tasksRootAbs: realTasksRoot, id, relPath, absPath };
}

function readTaskJsonSafe(realRoot, id) {
  const jsonRel = `${TASKS_ROOT_REL}/${id}/task.json`;
  const jsonAbs = resolveSafeProjectPath(realRoot, jsonRel, { expectKind: "file" });
  if (!fs.existsSync(jsonAbs)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(jsonAbs, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatMonthDay(date) {
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

/**
 * 创建新任务目录（`.trellis/tasks/<MM-DD-slug>/`）、写入 `task.json` 与轻量 `prd.md`，并设为当前任务。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{slug:string,title?:string,now?:Date}} options 创建参数
 * @returns {{id:string,path:string,task:object}} 已创建任务摘要
 */
export function createTask(projectRoot, options) {
  const slug = String(options?.slug || "").trim().toLowerCase();
  if (!SLUG_RE.test(slug) || slug === "archive") {
    throw new Error(`任务 slug 不合法（仅允许小写字母、数字、-、_）:${options?.slug}`);
  }
  const now = options?.now instanceof Date ? options.now : new Date();
  const id = DATED_PREFIX_RE.test(slug) ? slug : `${formatMonthDay(now)}-${slug}`;
  const info = resolveSafeTaskDir(projectRoot, id, { ensureBaseDir: true });

  if (fs.existsSync(info.absPath)) {
    throw new Error(`任务目录已存在:${info.relPath}`);
  }

  const title = (options?.title && String(options.title).trim()) || slug;
  const createdAt = now.toISOString().slice(0, 10);
  const task = {
    id,
    name: slug,
    title,
    status: "in_progress",
    createdAt,
    completedAt: null,
  };

  fs.mkdirSync(info.absPath);
  const jsonAbs = resolveSafeProjectPath(info.realRoot, `${info.relPath}/task.json`, { expectKind: "file" });
  const prdAbs = resolveSafeProjectPath(info.realRoot, `${info.relPath}/prd.md`, { expectKind: "file" });
  atomicWriteFile(jsonAbs, `${JSON.stringify(task, null, 2)}\n`, 0o644);
  atomicWriteFile(
    prdAbs,
    `# ${title}\n\n## Goal\n\n- \n\n## Acceptance Criteria\n\n- \n`,
    0o644,
  );

  const currentAbs = resolveSafeProjectPath(info.realRoot, CURRENT_TASK_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  atomicWriteFile(currentAbs, `${info.relPath}\n`, 0o644);

  return { id, path: info.relPath, task };
}

/**
 * 读取当前任务指针（严格校验边界与软链，绝不读取项目外路径）。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{status:"active"|"missing"|"invalid"|"none",id:string|null,path:string|null,task:object|null}} 当前任务状态
 */
export function getCurrentTask(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const currentAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, { expectKind: "file" });
  if (!fs.existsSync(currentAbs)) {
    return { status: "none", id: null, path: null, task: null };
  }
  const raw = fs.readFileSync(currentAbs, "utf8").trim();
  if (!raw) {
    return { status: "none", id: null, path: null, task: null };
  }

  let info;
  try {
    info = resolveSafeTaskDir(realRoot, raw);
  } catch {
    return { status: "invalid", id: null, path: raw, task: null };
  }

  if (!fs.existsSync(info.absPath)) {
    return { status: "missing", id: info.id, path: info.relPath, task: null };
  }
  const task = readTaskJsonSafe(realRoot, info.id);
  return { status: "active", id: info.id, path: info.relPath, task };
}

/**
 * 将 `.trellis/.current-task` 切换指向指定已存在且未完结的任务目录（拒绝软链、归档与越界路径）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id:string}} options 切换参数
 * @returns {{id:string,path:string,task:object|null}} 切换后的当前任务摘要
 */
export function switchTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  if (!options?.allowDuringLoop) {
    const runningLoop = readRunningLoopStateSafe(realRoot);
    if (runningLoop?.currentTaskId) {
      throw new Error(
        `当前存在运行中的 ftl loop（当前任务 ${runningLoop.currentTaskId}），禁止手工切换任务指针（请通过 ftl loop next / stop 管理）`,
      );
    }
  }
  if (!options?.id) {
    throw new Error("缺少待切换任务 ID");
  }
  const info = resolveSafeTaskDir(realRoot, options.id);
  if (!fs.existsSync(info.absPath)) {
    throw new Error(`任务目录不存在:${info.relPath}`);
  }
  const task = readTaskJsonSafe(realRoot, info.id);
  if (task?.status === "completed") {
    throw new Error(`任务已完结，不可设为当前活跃任务:${info.relPath}`);
  }
  const currentAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  atomicWriteFile(currentAbs, `${info.relPath}\n`, 0o644);
  return { id: info.id, path: info.relPath, task };
}

/**
 * 清空 `.trellis/.current-task` 活跃任务指针（幂等；即使指针内容失效或损坏也可安全清理）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{allowDuringLoop?:boolean}} [options] 选项
 * @returns {{cleared:boolean,previous:string|null}} 清理结果
 */
export function clearCurrentTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  if (!options?.allowDuringLoop) {
    const runningLoop = readRunningLoopStateSafe(realRoot);
    if (runningLoop?.currentTaskId) {
      throw new Error(
        `当前存在运行中的 ftl loop（当前任务 ${runningLoop.currentTaskId}），禁止手工清空任务指针（请通过 ftl loop stop 停止循环）`,
      );
    }
  }
  const currentAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, { expectKind: "file" });
  if (!fs.existsSync(currentAbs)) {
    return { cleared: false, previous: null };
  }
  let previous = null;
  try {
    const raw = fs.readFileSync(currentAbs, "utf8").trim();
    previous = raw || null;
  } catch {
    previous = null;
  }
  fs.unlinkSync(currentAbs);
  return { cleared: true, previous };
}

/**
 * 列出 `.trellis/tasks/` 下的任务目录（跳过 `archive/` 与软链）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{all?:boolean}} [options] 是否包含已完成任务
 * @returns {{currentId:string|null,tasks:Array<{id:string,path:string,title:string,status:string,createdAt:string|null,isCurrent:boolean}>}} 任务列表
 */
export function listTasks(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const tasksRootAbs = resolveSafeProjectPath(realRoot, TASKS_ROOT_REL, { expectKind: "directory" });
  const current = getCurrentTask(realRoot);
  const currentId = current.status === "active" ? current.id : null;

  if (!fs.existsSync(tasksRootAbs)) {
    return { currentId, tasks: [] };
  }

  const tasks = [];
  for (const entry of fs.readdirSync(tasksRootAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "archive" || entry.name.startsWith(".")) continue;
    const childAbs = path.join(tasksRootAbs, entry.name);
    const stat = fs.lstatSync(childAbs);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (!SLUG_RE.test(entry.name)) continue;

    const meta = readTaskJsonSafe(realRoot, entry.name);
    const status = meta?.status || "unknown";
    if (!options.all && status === "completed") continue;
    tasks.push({
      id: entry.name,
      path: `${TASKS_ROOT_REL}/${entry.name}`,
      title: meta?.title || entry.name,
      status,
      createdAt: meta?.createdAt || null,
      isCurrent: entry.name === currentId,
    });
  }

  return { currentId, tasks };
}

function resolveArchiveMonth(completedAt, now) {
  const match = typeof completedAt === "string" ? completedAt.trim().match(/^(\d{4}-\d{2})\b/) : null;
  if (match) return match[1];
  return now.toISOString().slice(0, 7);
}

function planTaskArchiveTarget(realRoot, id, month) {
  const monthDirRel = `${TASKS_ROOT_REL}/archive/${month}`;
  const destRel = `${monthDirRel}/${id}`;
  // 预先逐级校验归档目录树，防止软链逃逸；同时检查目标冲突以在写盘前 fail-closed。
  const monthDirAbs = resolveSafeProjectPath(realRoot, monthDirRel, {
    ensureParents: false,
    expectKind: "directory",
  });
  const destAbs = resolveSafeProjectPath(realRoot, destRel, {
    ensureParents: false,
    expectKind: "directory",
  });
  if (fs.existsSync(destAbs)) {
    throw new Error(`任务归档目标已存在:${destRel}`);
  }
  return { monthDirRel, monthDirAbs, destRel, destAbs };
}

function clearCurrentPointerIfMatches(realRoot, id, current = null) {
  const resolvedCurrent = current || getCurrentTask(realRoot);
  if (resolvedCurrent.id !== id) return false;
  const currentAbs = resolveSafeProjectPath(realRoot, CURRENT_TASK_REL, { expectKind: "file" });
  if (fs.existsSync(currentAbs)) {
    fs.unlinkSync(currentAbs);
    return true;
  }
  return false;
}

/**
 * 统计 `.trellis/tasks/` 顶层仍未归档的已完成（`status === "completed"`）任务。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{count:number,ids:string[]}} 已完成但未归档的任务计数与 ID 列表
 */
export function countCompletedUnarchivedTasks(projectRoot) {
  const all = listTasks(projectRoot, { all: true }).tasks;
  const ids = all.filter((item) => item.status === "completed").map((item) => item.id);
  return { count: ids.length, ids };
}

/**
 * 将指定任务目录按月归档到 `.trellis/tasks/archive/<YYYY-MM>/<id>/`，并在匹配时清理活跃指针。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id:string,now?:Date}} options 归档参数
 * @returns {{id:string,from:string,to:string,clearedCurrent:boolean}} 归档结果
 */
export function archiveTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  if (!options?.id) {
    throw new Error("缺少待归档任务 ID");
  }
  const info = resolveSafeTaskDir(realRoot, options.id);
  if (!options?.allowDuringLoop) {
    // 若循环提交或终态归档正在持锁写盘，先拦截手工归档，消除取得锁至写盘之间的并发窗口。
    const lockPid = readAliveLoopArchiveLockPid(realRoot);
    if (lockPid !== null) {
      const pidNote = lockPid > 0 ? `（pid=${lockPid}）` : "（锁初始化中）";
      throw new Error(
        `当前有 ftl loop 提交或归档正在执行中${pidNote}，请等待完成后再手动归档`,
      );
    }
    const runningLoop = readRunningLoopStateSafe(realRoot);
    if (runningLoop && Object.prototype.hasOwnProperty.call(runningLoop.tasks || {}, info.id)) {
      const loopTask = runningLoop.tasks[info.id];
      const isLockedInLoop = runningLoop.currentTaskId === info.id
        || loopTask?.status !== "completed"
        || Boolean(runningLoop.pendingArchive);
      if (isLockedInLoop) {
        throw new Error(
          `任务 ${info.id} 正由运行中的 ftl loop 托管，请待循环结束或执行 ftl loop stop 后再归档`,
        );
      }
    }
  }
  if (!fs.existsSync(info.absPath)) {
    throw new Error(`任务目录不存在:${info.relPath}`);
  }
  const now = options?.now instanceof Date ? options.now : new Date();
  const meta = readTaskJsonSafe(realRoot, info.id);
  const month = resolveArchiveMonth(meta?.completedAt, now);
  const target = planTaskArchiveTarget(realRoot, info.id, month);

  const monthDirAbs = resolveSafeProjectPath(realRoot, target.monthDirRel, {
    ensureParents: true,
    expectKind: "directory",
  });
  if (!fs.existsSync(monthDirAbs)) {
    fs.mkdirSync(monthDirAbs, { recursive: true });
  }
  fs.renameSync(info.absPath, target.destAbs);
  const clearedCurrent = clearCurrentPointerIfMatches(realRoot, info.id);

  return {
    id: info.id,
    from: info.relPath,
    to: target.destRel,
    clearedCurrent,
  };
}

/**
 * 批量归档 `.trellis/tasks/` 顶层全部 `status === "completed"` 的历史任务。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{now?:Date}} [options] 归档选项
 * @returns {{archived:Array<{id:string,from:string,to:string,clearedCurrent:boolean}>,skipped:Array<{id:string,reason:string}>}} 批量归档结果
 */
export function archiveCompletedTasks(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const { ids } = countCompletedUnarchivedTasks(realRoot);
  const archived = [];
  const skipped = [];
  for (const id of ids) {
    try {
      archived.push(archiveTask(realRoot, { id, now: options.now }));
    } catch (error) {
      skipped.push({ id, reason: error.message });
    }
  }
  return { archived, skipped };
}

/**
 * 标记指定任务（默认当前任务）为已完成，并在匹配时清理 `.trellis/.current-task`。
 * 默认同步按月归档到 `.trellis/tasks/archive/<YYYY-MM>/<id>/`（传 `archive: false` 保留原地）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string|null,archive?:boolean,now?:Date}} [options] 完成参数
 * @returns {{id:string,path:string,previousPath:string,archived:boolean,archivedTo:string|null,task:object,clearedCurrent:boolean}} 完成结果
 */
export function completeTask(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const current = getCurrentTask(realRoot);
  const targetRef = options?.id ? String(options.id) : current.id;
  if (!targetRef) {
    throw new Error("未指定任务 ID 且当前没有活跃任务");
  }

  const info = resolveSafeTaskDir(realRoot, targetRef);
  if (!options?.allowDuringLoop) {
    const runningLoop = readRunningLoopStateSafe(realRoot);
    if (runningLoop && Object.prototype.hasOwnProperty.call(runningLoop.tasks || {}, info.id)) {
      throw new Error(
        `任务 ${info.id} 正由运行中的 ftl loop 托管，禁止绕过循环直接完结（请使用 ftl loop commit / fail / stop）`,
      );
    }
  }
  if (!fs.existsSync(info.absPath)) {
    throw new Error(`任务目录不存在:${info.relPath}`);
  }

  const now = options?.now instanceof Date ? options.now : new Date();
  const shouldArchive = options?.archive !== false;
  const existing = readTaskJsonSafe(realRoot, info.id) || {
    id: info.id,
    name: info.id,
    title: info.id,
    createdAt: null,
  };
  const completedAt = now.toISOString().slice(0, 10);
  const updated = {
    ...existing,
    id: existing.id || info.id,
    status: "completed",
    completedAt,
  };

  // 先预检归档目标是否冲突或含软链，失败则零写盘直接中止，避免半写脏态。
  const archiveTarget = shouldArchive
    ? planTaskArchiveTarget(realRoot, info.id, resolveArchiveMonth(completedAt, now))
    : null;

  const jsonAbs = resolveSafeProjectPath(realRoot, `${info.relPath}/task.json`, { expectKind: "file" });
  atomicWriteFile(jsonAbs, `${JSON.stringify(updated, null, 2)}\n`, 0o644);

  let finalPath = info.relPath;
  let archivedTo = null;
  if (archiveTarget) {
    const monthDirAbs = resolveSafeProjectPath(realRoot, archiveTarget.monthDirRel, {
      ensureParents: true,
      expectKind: "directory",
    });
    if (!fs.existsSync(monthDirAbs)) {
      fs.mkdirSync(monthDirAbs, { recursive: true });
    }
    fs.renameSync(info.absPath, archiveTarget.destAbs);
    finalPath = archiveTarget.destRel;
    archivedTo = archiveTarget.destRel;
  }

  const clearedCurrent = clearCurrentPointerIfMatches(realRoot, info.id, current);

  return {
    id: info.id,
    path: finalPath,
    previousPath: info.relPath,
    archived: Boolean(archivedTo),
    archivedTo,
    task: updated,
    clearedCurrent,
  };
}
