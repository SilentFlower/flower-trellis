/**
 * 跨平台子进程树管理与父进程退出清理工具。
 *
 * 为什么需要独立进程树模块：
 * 1. Provider CLI（codex / claude）可能派生二级工具子进程，普通 `child.kill()` 容易留下孤儿；
 * 2. POSIX 通过 `detached: true` + `process.kill(-pid)` 整组回收，Windows 通过 `taskkill /T /F` 整树回收；
 * 3. 前台调用被 Ctrl+C 或外层超时打断时，通过退出钩子确保无残留 worker。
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

function isGroupOrPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if (error?.code === "EPERM") return true;
    }
  }
  return isPidAlive(pid);
}

function listPosixDescendants(rootPid) {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status !== 0 || !res.stdout) return [];
  const childrenByParent = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  }
  const descendants = [];
  const queue = [rootPid];
  const seen = new Set([rootPid]);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of childrenByParent.get(cur) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

function signalPosixTree(pid, signal) {
  try {
    process.kill(-pid, signal);
    return { sent: true, usedGroup: true, descendants: [] };
  } catch {
    // 非进程组组长（例如交互式分屏 TUI 进程）无法按 `-pid` 整组发信号，遍历后代进程逐级清理防孙进程泄漏。
    const descendants = listPosixDescendants(pid);
    let sent = false;
    for (const childPid of [...descendants].reverse()) {
      try {
        process.kill(childPid, signal);
        sent = true;
      } catch {
        // 子进程已退出。
      }
    }
    try {
      process.kill(pid, signal);
      sent = true;
    } catch {
      // 根进程已退出。
    }
    return { sent, usedGroup: false, descendants };
  }
}

/**
 * 同步强杀指定进程及其整个子进程树（适用于 `exit` 钩子与快速清理）。
 *
 * @param {number|null|undefined} pid 根进程 ID
 * @returns {boolean} 是否曾发出终止信号
 */
export function killProcessTreeSync(pid) {
  if (!isGroupOrPidAlive(pid)) return false;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return true;
  }
  return signalPosixTree(pid, "SIGKILL").sent;
}

/**
 * 优雅终止进程树（POSIX 先 SIGTERM 宽限后 SIGKILL，持续探活进程组或后代树直至清净）。
 *
 * @param {number|null|undefined} pid 根进程 ID
 * @param {{graceMs?:number}} [options] 宽限选项
 * @returns {Promise<boolean>} 是否曾发出终止信号
 */
export async function killProcessTree(pid, options = {}) {
  if (!isGroupOrPidAlive(pid)) return false;
  const graceMs = options.graceMs ?? 250;

  if (process.platform === "win32") {
    return killProcessTreeSync(pid);
  }

  const first = signalPosixTree(pid, "SIGTERM");
  if (!first.sent) return false;

  const trackedTargets = first.usedGroup ? [] : [...first.descendants, pid];
  const anyAlive = () => (
    first.usedGroup
      ? isGroupOrPidAlive(pid)
      : trackedTargets.some((targetPid) => isPidAlive(targetPid))
  );

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!anyAlive()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  if (anyAlive()) {
    if (first.usedGroup) {
      killProcessTreeSync(pid);
    } else {
      for (const targetPid of [...listPosixDescendants(pid).reverse(), ...trackedTargets]) {
        try {
          process.kill(targetPid, "SIGKILL");
        } catch {
          // 目标已退出。
        }
      }
    }
  }
  return true;
}

/**
 * 注册父进程退出时的连带子进程树与自定义同步回收钩子，返回解除注册函数以避免监听器泄漏。
 *
 * @param {() => number[]} getPids 返回当前活跃子进程 PID 列表的回调
 * @param {() => void} [onSyncCleanup] 可选的额外同步清理回调（如关闭后台 tmux 会话或清理临时文件）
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
      killProcessTreeSync(pid);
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
