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
  // POSIX：优先向整个进程组（-pid）发 SIGKILL，组长已死时仍可清掉残留子进程。
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程组已全部退出。
    }
  }
  return true;
}

/**
 * 优雅终止进程树（POSIX 先 SIGTERM 宽限后 SIGKILL，持续探活整个进程组直至清净）。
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

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return false;
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isGroupOrPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  if (isGroupOrPidAlive(pid)) {
    killProcessTreeSync(pid);
  }
  return true;
}

/**
 * 注册父进程退出时的连带子进程树回收钩子，返回解除注册函数以避免监听器泄漏。
 *
 * @param {() => number[]} getPids 返回当前活跃子进程 PID 列表的回调
 * @returns {() => void} 解除钩子函数
 */
export function registerParentCleanup(getPids) {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const pid of getPids()) {
      killProcessTreeSync(pid);
    }
  };
  const onSignal = (signal) => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  process.on("exit", cleanup);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  return () => {
    process.off("exit", cleanup);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}
