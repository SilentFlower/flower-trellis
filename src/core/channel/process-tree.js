/**
 * 跨平台子进程树管理与父进程退出清理工具。
 *
 * 为什么需要全后代进程组 + 会话级回收模块：
 * 1. Provider CLI（codex / claude）启动 stdio MCP 时可能调用 `setpgid` 将其放入独立 `PGID`
 *    （例如 `npx -> npm exec -> sh -> node` 三层套壳），仅对根进程执行 `process.kill(-pid)`
 *    会完全漏掉跨进程组子进程，导致其在宿主退出后被 `systemd --user` 收养常驻后台；
 * 2. POSIX 下需综合 `ppid` 后代遍历、所有非受保护的独立 `PGID` 以及独立会话 `SID`（即使根进程已早退，
 *    同会话内被收养的孤儿仍保留原 `SID`），同时严格排除当前进程、祖先链与自身进程组/会话防误杀；
 * 3. Windows 通过 `taskkill /T /F` 整树回收；前台调用被 Ctrl+C 或外层超时打断时通过退出钩子确保无残留。
 */
import { spawnSync } from "node:child_process";

/**
 * 探测指定 PID 当前是否仍存活。
 *
 * @param {number|null|undefined} pid 进程 ID
 * @returns {boolean} 是否存活
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isPosixGroupAlive(pgid) {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isGroupOrPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== "win32" && isPosixGroupAlive(pid)) {
    return true;
  }
  return isPidAlive(pid);
}

/**
 * 读取当前 POSIX 进程表（优先读取 `pid/ppid/pgid/sid`，在不支持 `sid=` 的 BSD/macOS `ps` 上自动回退 3 列）。
 *
 * @returns {Array<{pid:number,ppid:number,pgid:number,sid:number|null}>} 进程行列表
 */
function readPosixProcessTable() {
  if (process.platform === "win32") return [];
  let res = spawnSync("ps", ["-eo", "pid=,ppid=,pgid=,sid="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  let hasSid = res.status === 0 && Boolean(res.stdout);
  if (!hasSid) {
    res = spawnSync("ps", ["-eo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  }
  if (res.status !== 0 || !res.stdout) return [];
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = hasSid
      ? line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/)
      : line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
    if (!match) continue;
    rows.push({
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      pgid: Number.parseInt(match[3], 10),
      sid: hasSid ? Number.parseInt(match[4], 10) : null,
    });
  }
  return rows;
}

/**
 * 构建绝不可发信号的保护集合（自身 PID、全部祖先 PID、以及自身与祖先所在的进程组/会话）。
 *
 * @param {Array<{pid:number,ppid:number,pgid:number,sid:number|null}>} rows 进程表
 * @param {number} selfPid 当前进程 PID
 * @returns {{byPid:Map<number,object>,protectedPids:Set<number>,protectedPgids:Set<number>,protectedSids:Set<number>}} 保护索引
 */
function buildProtectedSets(rows, selfPid = process.pid) {
  const byPid = new Map();
  for (const row of rows) {
    if (Number.isInteger(row?.pid) && row.pid > 0) byPid.set(row.pid, row);
  }
  const protectedPids = new Set([0, 1, selfPid]);
  const protectedPgids = new Set([0, 1]);
  const protectedSids = new Set([0, 1]);

  let cur = selfPid;
  const seen = new Set();
  while (Number.isInteger(cur) && cur > 1 && !seen.has(cur)) {
    seen.add(cur);
    protectedPids.add(cur);
    const row = byPid.get(cur);
    if (!row) break;
    if (Number.isInteger(row.pgid) && row.pgid > 1) protectedPgids.add(row.pgid);
    if (Number.isInteger(row.sid) && row.sid > 1) protectedSids.add(row.sid);
    cur = row.ppid;
  }
  return { byPid, protectedPids, protectedPgids, protectedSids };
}

/**
 * 基于进程表与种子（根 PID / 历史快照）做不动点展开，收集全部待回收进程、独立进程组与独立会话。
 *
 * @param {{rootPid?:number|null,includeSession?:boolean,entries?:Array<{pid:number,pgid:number|null,sid:number|null}>,pgids?:number[],sessionIds?:number[]}} seed 种子集合
 * @param {Array<{pid:number,ppid:number,pgid:number,sid:number|null}>} rows 当前进程表
 * @param {number} [selfPid] 当前进程 PID
 * @returns {{rootPid:number|null,includeSession:boolean,entries:Array<{pid:number,pgid:number|null,sid:number|null}>,pids:number[],pgids:number[],sessionIds:number[]}} 展开后的回收目标
 */
function collectPosixTargets(seed, rows, selfPid = process.pid) {
  const rootPid = Number.isInteger(seed?.rootPid) && seed.rootPid > 1 ? seed.rootPid : null;
  const includeSession = Boolean(seed?.includeSession);
  const { byPid, protectedPids, protectedPgids, protectedSids } = buildProtectedSets(rows, selfPid);

  const childrenByParent = new Map();
  const rowsByPgid = new Map();
  const rowsBySid = new Map();
  for (const row of rows) {
    if (!childrenByParent.has(row.ppid)) childrenByParent.set(row.ppid, []);
    childrenByParent.get(row.ppid).push(row);
    if (Number.isInteger(row.pgid) && row.pgid > 1) {
      if (!rowsByPgid.has(row.pgid)) rowsByPgid.set(row.pgid, []);
      rowsByPgid.get(row.pgid).push(row);
    }
    if (Number.isInteger(row.sid) && row.sid > 1) {
      if (!rowsBySid.has(row.sid)) rowsBySid.set(row.sid, []);
      rowsBySid.get(row.sid).push(row);
    }
  }

  const queue = [];
  const visitedPids = new Set();
  const discoveredRows = [];
  const targetPgids = new Set();
  const targetSids = new Set();
  const pendingPgids = new Set();
  const expandedPgids = new Set();
  const pendingSids = new Set();
  const expandedSids = new Set();

  const enqueueRow = (row) => {
    if (!row || !Number.isInteger(row.pid) || row.pid <= 1) return;
    if (protectedPids.has(row.pid) || visitedPids.has(row.pid)) return;
    visitedPids.add(row.pid);
    queue.push(row);
  };

  if (rootPid) {
    const rootRow = byPid.get(rootPid);
    if (rootRow) {
      enqueueRow(rootRow);
      if (rootRow.sid === rootPid && !protectedSids.has(rootPid)) {
        targetSids.add(rootPid);
        pendingSids.add(rootPid);
      }
    }
    // 仅当根进程已退或根进程自身就是该 PGID 组长时，才把 `rootPid` 作为同组种子，
    // 避免非组长根进程误把外部父/兄弟进程组拉进回收范围。
    if (!protectedPgids.has(rootPid) && rowsByPgid.has(rootPid) && (!rootRow || rootRow.pgid === rootPid)) {
      targetPgids.add(rootPid);
      pendingPgids.add(rootPid);
    }
    // 调用方明确知道 `rootPid` 是独立会话首领（如 `detached: true` 或 PTY 终端）时，
    // 即使 `rootPid` 已提前退出、子进程已被 `systemd --user` 收养，仍可凭 `sid === rootPid` 精准找回。
    if (includeSession && !protectedSids.has(rootPid)) {
      targetSids.add(rootPid);
      pendingSids.add(rootPid);
    }
  }

  for (const entry of Array.isArray(seed?.entries) ? seed.entries : []) {
    if (!Number.isInteger(entry?.pid) || entry.pid <= 1) continue;
    const liveRow = byPid.get(entry.pid);
    if (!liveRow) continue;
    // 若快照记录了会话 ID，核对一致后再命中，杜绝极端 PID 复用误伤无关会话。
    if (Number.isInteger(entry.sid) && Number.isInteger(liveRow.sid) && entry.sid !== liveRow.sid) continue;
    enqueueRow(liveRow);
  }
  for (const pgid of Array.isArray(seed?.pgids) ? seed.pgids : []) {
    if (Number.isInteger(pgid) && pgid > 1 && !protectedPgids.has(pgid)) {
      if (rowsByPgid.has(pgid)) {
        targetPgids.add(pgid);
        pendingPgids.add(pgid);
      }
    }
  }
  for (const sid of Array.isArray(seed?.sessionIds) ? seed.sessionIds : []) {
    // 仅对当前仍有存活成员的会话继续展开（或根进程要求按会话清扫时），自然淘汰已彻底退出的历史 SID。
    if (Number.isInteger(sid) && sid > 1 && !protectedSids.has(sid) && rowsBySid.has(sid)) {
      targetSids.add(sid);
      pendingSids.add(sid);
    }
  }

  while (queue.length > 0 || pendingPgids.size > 0 || pendingSids.size > 0) {
    for (const pgid of [...pendingPgids]) {
      pendingPgids.delete(pgid);
      if (expandedPgids.has(pgid)) continue;
      expandedPgids.add(pgid);
      for (const row of rowsByPgid.get(pgid) || []) enqueueRow(row);
    }
    for (const sid of [...pendingSids]) {
      pendingSids.delete(sid);
      if (expandedSids.has(sid)) continue;
      expandedSids.add(sid);
      for (const row of rowsBySid.get(sid) || []) enqueueRow(row);
    }
    while (queue.length > 0) {
      const cur = queue.shift();
      discoveredRows.push(cur);
      if (Number.isInteger(cur.sid) && cur.sid === cur.pid && cur.sid > 1 && !protectedSids.has(cur.sid)) {
        targetSids.add(cur.sid);
        if (!expandedSids.has(cur.sid)) pendingSids.add(cur.sid);
      }
      // 仅当 `cur` 自身是该 PGID 组长，或其组长已退出且该 PGID 全部成员均属于目标会话时，
      // 才将其 PGID 纳入整组查杀；严禁把复用 PID 所在外部 PGID 的无关父/兄弟进程牵连进来。
      if (Number.isInteger(cur.pgid) && cur.pgid > 1 && !protectedPgids.has(cur.pgid)) {
        const ownsPgid = cur.pgid === cur.pid;
        const orphanedInTargetSession = !ownsPgid
          && !byPid.has(cur.pgid)
          && Number.isInteger(cur.sid)
          && targetSids.has(cur.sid)
          && (rowsByPgid.get(cur.pgid) || []).every((r) => r.sid === cur.sid);
        if (ownsPgid || orphanedInTargetSession) {
          targetPgids.add(cur.pgid);
          if (!expandedPgids.has(cur.pgid)) pendingPgids.add(cur.pgid);
        }
      }
      for (const child of childrenByParent.get(cur.pid) || []) {
        enqueueRow(child);
      }
    }
  }

  // 子进程排在根进程之前，避免父进程先退导致中间清理竞态；根 PGID 同样排在子 PGID 之后。
  const orderedRows = [...discoveredRows].reverse();
  const rootRow = rootPid ? byPid.get(rootPid) : null;
  const rootPgid = Number.isInteger(rootRow?.pgid) ? rootRow.pgid : rootPid;
  const orderedPgids = [...targetPgids].filter((g) => g !== rootPgid);
  if (Number.isInteger(rootPgid) && targetPgids.has(rootPgid)) {
    orderedPgids.push(rootPgid);
  }

  return {
    rootPid,
    includeSession,
    entries: orderedRows.map((row) => ({ pid: row.pid, pgid: row.pgid ?? null, sid: row.sid ?? null })),
    pids: orderedRows.map((row) => row.pid),
    pgids: orderedPgids,
    sessionIds: [...targetSids],
  };
}

function signalPosixTargets(targets, signal) {
  let sent = false;
  for (const pgid of targets.pgids) {
    try {
      process.kill(-pgid, signal);
      sent = true;
    } catch {
      // 进程组已退出或当前进程无权限。
    }
  }
  for (const targetPid of targets.pids) {
    try {
      process.kill(targetPid, signal);
      sent = true;
    } catch {
      // 目标进程已退出。
    }
  }
  return sent;
}

function hasLivePosixTargets(targets) {
  if (!targets) return false;
  return targets.pgids.some((pgid) => isPosixGroupAlive(pgid))
    || targets.pids.some((targetPid) => isPidAlive(targetPid));
}

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, Math.floor(ms));
}

/**
 * 采集指定根进程的 POSIX 后代进程树、独立进程组（PGID）与会话（SID）快照（纯只读）。
 *
 * 适用于外部终止器（如 `hc kill`）执行前预采后代拓扑，防止宿主先死导致 `ppid` 断链后无法追踪跨 PGID 孤儿；
 * 传入 `previousSnapshot` 时会基于上一轮快照重扫存活成员，既保留中间启动器退出后仍存活的跨 SID 孤儿，又自然淘汰已退出进程。
 *
 * @param {number|null|undefined} pid 根进程 ID
 * @param {{includeSession?:boolean,previousSnapshot?:object|null,platform?:NodeJS.Platform,selfPid?:number,processRows?:Array<{pid:number,ppid:number,pgid:number,sid:number|null}>}} [options] 采集选项
 * @returns {{rootPid:number|null,includeSession:boolean,entries:Array<{pid:number,pgid:number|null,sid:number|null}>,pids:number[],pgids:number[],sessionIds:number[]}} 进程树快照
 */
export function captureProcessTree(pid, options = {}) {
  const platform = options.platform || process.platform;
  const rootPid = Number.isInteger(pid) && pid > 1 ? pid : null;
  const includeSession = Boolean(options.includeSession);
  const prev = options.previousSnapshot && typeof options.previousSnapshot === "object"
    ? options.previousSnapshot
    : null;
  if (platform === "win32" || !rootPid) {
    return { rootPid, includeSession, entries: [], pids: [], pgids: [], sessionIds: [] };
  }
  const rows = Array.isArray(options.processRows) ? options.processRows : readPosixProcessTable();
  if (rows.length === 0) {
    return prev || {
      rootPid,
      includeSession,
      entries: [],
      pids: [],
      pgids: [],
      sessionIds: includeSession ? [rootPid] : [],
    };
  }
  const seed = prev
    ? {
      ...prev,
      rootPid,
      includeSession: includeSession || Boolean(prev.includeSession),
    }
    : { rootPid, includeSession };
  return collectPosixTargets(seed, rows, options.selfPid ?? process.pid);
}

/**
 * 按先前快照（或会话种子）同步清扫仍存活的跨进程组残留子进程。
 *
 * 若复扫未发现任何存活目标则立即返回 `false`（零额外等待）；发现残留时按 `graceMs`
 * 先发 `SIGTERM` 给完整进程组并短暂宽限，到期仍存活则升级 `SIGKILL`。
 *
 * @param {{rootPid?:number|null,includeSession?:boolean,entries?:Array<{pid:number,pgid:number|null,sid:number|null}>,pids?:number[],pgids?:number[],sessionIds?:number[]}|null|undefined} snapshot 进程树快照
 * @param {{graceMs?:number,platform?:NodeJS.Platform}} [options] 清扫选项
 * @returns {boolean} 是否曾向残留进程发出终止信号
 */
export function sweepProcessTreeSync(snapshot, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "win32" || !snapshot) return false;
  const rows = readPosixProcessTable();
  if (rows.length === 0) return false;

  const liveTargets = collectPosixTargets(snapshot, rows);
  if (liveTargets.pids.length === 0 && liveTargets.pgids.length === 0) {
    return false;
  }

  const graceMs = Number.isFinite(options.graceMs) && options.graceMs > 0 ? options.graceMs : 0;
  if (graceMs <= 0) {
    return signalPosixTargets(liveTargets, "SIGKILL");
  }

  const sent = signalPosixTargets(liveTargets, "SIGTERM");
  if (!sent) return false;

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!hasLivePosixTargets(liveTargets)) {
      const checkRows = readPosixProcessTable();
      const afterCheck = collectPosixTargets(liveTargets, checkRows);
      if (afterCheck.pids.length === 0 && afterCheck.pgids.length === 0) return true;
    }
    sleepSyncMs(Math.min(20, Math.max(1, deadline - Date.now())));
  }

  // 宽限期满后复扫一次，连同宽限窗口内新派生的孙进程与孤儿一并强杀。
  const finalRows = readPosixProcessTable();
  const remaining = finalRows.length > 0 ? collectPosixTargets(liveTargets, finalRows) : liveTargets;
  if (remaining.pids.length > 0 || remaining.pgids.length > 0) {
    signalPosixTargets(remaining, "SIGKILL");
  }
  return true;
}

/**
 * 同步终止指定进程及其整个子进程树（含跨 `PGID` 后代与独立会话孤儿，适用于 `exit` 钩子、退出收尾与快速清理）。
 *
 * @param {number|null|undefined} pid 根进程 ID
 * @param {{includeSession?:boolean,graceMs?:number}} [options] 清理选项
 * @returns {boolean} 是否曾发出终止信号
 */
export function killProcessTreeSync(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    if (!isPidAlive(pid)) return false;
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return true;
  }

  const includeSession = Boolean(options.includeSession);
  const rows = readPosixProcessTable();
  if (rows.length === 0) {
    // 极简环境无法调用 `ps` 时退化为单进程组/单 PID 回收，避免功能回退。
    if (!isGroupOrPidAlive(pid)) return false;
    try {
      process.kill(-pid, "SIGKILL");
      return true;
    } catch {
      try {
        process.kill(pid, "SIGKILL");
        return true;
      } catch {
        return false;
      }
    }
  }

  const targets = collectPosixTargets({ rootPid: pid, includeSession }, rows);
  if (targets.pids.length === 0 && targets.pgids.length === 0) {
    return false;
  }
  return sweepProcessTreeSync(targets, { graceMs: options.graceMs ?? 0 });
}

/**
 * 优雅终止进程树（POSIX 全量扫描后代与独立 `PGID`/会话，先 `SIGTERM` 宽限后复扫升级 `SIGKILL`）。
 *
 * @param {number|null|undefined} pid 根进程 ID
 * @param {{graceMs?:number,includeSession?:boolean,snapshot?:object|null}} [options] 宽限、会话回收与预采快照选项
 * @returns {Promise<boolean>} 是否曾发出终止信号
 */
export async function killProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const graceMs = options.graceMs ?? 250;

  if (process.platform === "win32") {
    return killProcessTreeSync(pid);
  }

  const includeSession = Boolean(options.includeSession);
  const rows = readPosixProcessTable();
  if (rows.length === 0) {
    if (!isGroupOrPidAlive(pid)) return false;
    let sent = false;
    try {
      process.kill(-pid, "SIGTERM");
      sent = true;
    } catch {
      try {
        process.kill(pid, "SIGTERM");
        sent = true;
      } catch {
        return false;
      }
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (!isGroupOrPidAlive(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (isGroupOrPidAlive(pid)) killProcessTreeSync(pid, { includeSession });
    return sent;
  }

  const seed = options.snapshot
    ? {
      ...options.snapshot,
      rootPid: pid,
      includeSession: includeSession || Boolean(options.snapshot.includeSession),
    }
    : { rootPid: pid, includeSession };
  const initialTargets = collectPosixTargets(seed, rows);
  if (initialTargets.pids.length === 0 && initialTargets.pgids.length === 0) {
    return false;
  }

  const sent = signalPosixTargets(initialTargets, "SIGTERM");
  if (!sent) return false;

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!hasLivePosixTargets(initialTargets)) {
      const checkRows = readPosixProcessTable();
      const remaining = collectPosixTargets(initialTargets, checkRows);
      if (remaining.pids.length === 0 && remaining.pgids.length === 0) return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const finalRows = readPosixProcessTable();
  const remaining = finalRows.length > 0 ? collectPosixTargets(initialTargets, finalRows) : initialTargets;
  if (remaining.pids.length > 0 || remaining.pgids.length > 0) {
    signalPosixTargets(remaining, "SIGKILL");
  }
  return true;
}

/**
 * 注册父进程退出时的连带子进程树与自定义同步回收钩子，返回解除注册函数以避免监听器泄漏。
 *
 * @param {() => number[]} getPids 返回当前活跃子进程 PID 列表的回调
 * @param {() => void} [onSyncCleanup] 可选的额外同步清理回调（如关闭后台终端或清理临时文件）
 * @returns {() => void} 解除钩子函数
 */
export function registerParentCleanup(getPids, onSyncCleanup = null) {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof onSyncCleanup === "function") {
      try {
        onSyncCleanup();
      } catch {
        // 清理钩子失败不阻断剩余进程回收。
      }
    }
    for (const pid of getPids()) {
      killProcessTreeSync(pid, { includeSession: true });
    }
  };
  const onSignal = (signal) => {
    cleanup();
    const code = signal === "SIGINT" ? 130 : (signal === "SIGHUP" ? 129 : 143);
    process.exit(code);
  };

  process.on("exit", cleanup);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (process.platform !== "win32") process.on("SIGHUP", onSignal);

  return () => {
    process.off("exit", cleanup);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (process.platform !== "win32") process.off("SIGHUP", onSignal);
  };
}
