/**
 * 零依赖无头单轮执行器（`hc` 未安装或显式 `--headless` 时的唯一兜底轨道）。
 *
 * 设计原则：
 * 1. 直连 `child_process.spawn`（零中间监督进程跳转、零状态文件竞争）；
 * 2. Prompt 100% 经 UTF-8 LF `stdin` 传入，天然无 argv 长度上限与多行引号破坏问题；
 * 3. Windows 批处理（`.cmd`/`.bat`）通过 `cmd.exe /d /s /c` + 逐参数独立双引号安全转义，
 *    既支持带空格路径与参数，又完整保留用户自定义包装器里的 env 与附加参数；
 * 4. 内置双超时守卫（`stall_timeout` -> 125、`hard_timeout` -> 124）、进程树回收与只读 SHA-256 指纹核验（13）。
 */
import { spawn } from "node:child_process";
import {
  buildProviderInvocation,
  classifyProviderError,
  parseProviderJsonlLine,
} from "./adapters.js";
import { captureWorkspaceFingerprint, diffWorkspaceFingerprints } from "./fingerprint.js";
import {
  captureProcessTree,
  killProcessTree,
  registerParentCleanup,
  sweepProcessTreeSync,
} from "./process-tree.js";

const MAX_STDERR_BYTES = 16 * 1024;
const NESTED_HOST_ENV_KEYS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];

/**
 * 按 Windows `cmd.exe /d /s /c` 规则为批处理命令与每个参数添加独立双引号。
 *
 * 为什么不能用 Node `spawn(..., { shell: true })`：
 * Node 传 `shell: true` 时仅用空格直接拼接 `command` 与 `args`，路径或参数包含空格（如
 * `C:\Program Files\Team Tools\codex.cmd`、`-C C:\Work\My Project`）会直接断词错位；
 * 使用 `cmd.exe /d /s /c` 配合外层引号包裹的逐项双引号命令行 + `windowsVerbatimArguments: true`
 * 可原样将每个参数透传给目标 `.cmd`/`.bat` 包装脚本。
 *
 * @param {string} command 批处理可执行路径
 * @param {string[]} args 参数数组
 * @returns {string} 适用于 `cmd.exe /d /s /c` 的完整命令行字符串
 */
export function formatWindowsCmdCommand(command, args = []) {
  const quoteToken = (token) => {
    const raw = String(token ?? "");
    // 将内部双引号翻倍并包裹双引号，确保空格与 `&|<>^` 等元字符全部按字面传递。
    const escaped = raw.replace(/"/g, "\"\"");
    return `"${escaped}"`;
  };
  const inner = [command, ...args].map(quoteToken).join(" ");
  return `"${inner}"`;
}

function buildCleanChildEnv(baseEnv) {
  const clean = { ...baseEnv };
  for (const key of NESTED_HOST_ENV_KEYS) delete clean[key];
  return clean;
}

/**
 * 以无头流式协议执行单轮 Provider 调用，并可选核验工作区物理只读指纹。
 *
 * @param {{provider:"codex"|"claude",cwd:string,prompt:string,readOnly?:boolean,model?:string|null,effort?:string|null,resumeSessionId?:string|null,stallTimeoutSec?:number,hardTimeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,onEvent?:(ev:object)=>void}} options 执行选项
 * @returns {Promise<{exitCode:number,sessionId:string|null,output:string,error:string|null,errorKind:"rate_limit"|"auth_failed"|null,currentTool:string|null,stderrTail:string,driftedFiles:string[]}>} 本轮执行结果
 */
export async function runHeadlessTurn(options) {
  const {
    provider,
    cwd,
    prompt,
    readOnly = false,
    model = null,
    effort = null,
    resumeSessionId = null,
    stallTimeoutSec = 300,
    hardTimeoutSec = 600,
    env = process.env,
    platform = process.platform,
    onEvent,
  } = options;

  const invocation = buildProviderInvocation({
    provider,
    cwd,
    readOnly,
    model,
    effort,
    resumeSessionId,
    env,
    platform,
  });

  const baselineFp = readOnly ? captureWorkspaceFingerprint(cwd) : null;
  const childEnv = buildCleanChildEnv(env);
  const isWin = platform === "win32";

  let spawnCmd = invocation.command;
  let spawnArgs = invocation.args;
  const spawnOpts = {
    cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: !isWin,
  };

  if (isWin && invocation.isBatch) {
    spawnCmd = env.ComSpec || env.COMSPEC || "cmd.exe";
    spawnArgs = ["/d", "/s", "/c", formatWindowsCmdCommand(invocation.command, invocation.args)];
    spawnOpts.windowsVerbatimArguments = true;
  }

  return await new Promise((resolve) => {
    let settled = false;
    let sessionId = resumeSessionId || null;
    let reportedSessionId = null;
    let currentTool = null;
    let finalText = "";
    let lastCommentary = "";
    const textChunks = [];
    const plainLines = [];
    let lastError = null;
    let lastErrorKind = null;
    let fatalResultError = false;
    let stderrBuf = "";
    let stdoutLineBuf = "";
    let timedOutCode = null;
    let timedOutReason = null;
    let forceFinishTimer = null;
    let exitSweepTimer = null;
    let exitForceFinishTimer = null;
    let observedSnapshot = null;
    let lastSnapshotMs = 0;
    let timeoutKillPromise = null;
    let lastActivityMs = Date.now();
    const startedMs = lastActivityMs;

    const child = spawn(spawnCmd, spawnArgs, spawnOpts);

    // 运行期间按节流基于上一轮快照重扫存活后代，既保留中间启动器退出后仍存活的跨 SID 孤儿，
    // 也自然淘汰已退出的短生命周期子进程，并同时覆盖仅 3 列 ps 的 macOS 环境。
    const refreshObservedSnapshot = (force = false) => {
      if (settled || isWin || !child.pid) return;
      const now = Date.now();
      if (!force && lastSnapshotMs > 0 && (now - lastSnapshotMs) < 1500) return;
      lastSnapshotMs = now;
      const snap = captureProcessTree(child.pid, {
        includeSession: true,
        previousSnapshot: observedSnapshot,
      });
      if (snap.pids.length > 0 || snap.pgids.length > 0 || snap.sessionIds.length > 0) {
        observedSnapshot = snap;
      }
    };

    const sweepChildTargetsSync = (graceMs) => {
      if (isWin || !child.pid) return;
      const seed = observedSnapshot
        ? { ...observedSnapshot, rootPid: child.pid, includeSession: true }
        : {
          rootPid: child.pid,
          includeSession: true,
          entries: [],
          pids: [],
          pgids: [],
          sessionIds: [child.pid],
        };
      sweepProcessTreeSync(seed, { graceMs });
    };

    const unregisterCleanup = registerParentCleanup(
      () => (child.pid ? [child.pid] : []),
      () => {
        if (!isWin && observedSnapshot) {
          sweepProcessTreeSync(observedSnapshot, { graceMs: 0 });
        }
      },
    );

    const stallMs = stallTimeoutSec > 0 ? stallTimeoutSec * 1000 : 0;
    const hardMs = hardTimeoutSec > 0 ? hardTimeoutSec * 1000 : 0;

    const triggerTimeout = (code, reason) => {
      timedOutCode = code;
      timedOutReason = reason;
      clearInterval(timer);
      refreshObservedSnapshot(true);
      if (child.pid) {
        timeoutKillPromise = killProcessTree(child.pid, {
          graceMs: 150,
          includeSession: !isWin,
          snapshot: observedSnapshot,
        });
      }
      // 若子进程派生了继承 stdio 的独立进程组后台工具，600ms 后强制断开管道并收敛，绝不无限挂死。
      forceFinishTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* 忽略销毁异常 */ }
        try { child.stderr?.destroy(); } catch { /* 忽略销毁异常 */ }
        void finish(code);
      }, 600);
      forceFinishTimer.unref?.();
    };

    const timer = setInterval(() => {
      refreshObservedSnapshot(false);
      const now = Date.now();
      if (hardMs > 0 && (now - startedMs) >= hardMs) {
        triggerTimeout(124, `无头执行超过硬超时上限（hard_timeout=${hardTimeoutSec}s）`);
        return;
      }
      if (stallMs > 0 && (now - lastActivityMs) >= stallMs) {
        triggerTimeout(125, `无头执行无新事件超时（stall_timeout=${stallTimeoutSec}s，当前工具:${currentTool || "none"}）`);
      }
    }, 100);
    timer.unref?.();

    const finish = async (rawCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (forceFinishTimer) clearTimeout(forceFinishTimer);
      if (exitSweepTimer) clearTimeout(exitSweepTimer);
      if (exitForceFinishTimer) clearTimeout(exitForceFinishTimer);
      unregisterCleanup();

      // 若由超时触发终止，先等待异步宽限 + SIGKILL 完整收口，防止上层 worker 立即 `process.exit(0)` 截断强杀阶段。
      if (timeoutKillPromise) {
        try {
          await timeoutKillPromise;
        } catch {
          // 忽略超时清理异常，下方继续执行同步兜底清扫。
        }
      }

      // POSIX 下无头子进程以 `detached: true` 作为独立会话首领启动（SID === child.pid）；
      // 无论正常退出还是超时收敛，收尾前统一按运行期快照 + 会话清扫跨 PGID / 跨 SID 残留子进程。
      sweepChildTargetsSync(timedOutCode ? 0 : 150);

      if (stdoutLineBuf.trim()) {
        processLine(stdoutLineBuf);
        stdoutLineBuf = "";
      }

      const output = (finalText || textChunks.join("") || plainLines.join("\n") || lastCommentary).trim();
      const stderrTail = stderrBuf.trim().slice(-2000);

      let driftedFiles = [];
      if (readOnly && baselineFp) {
        const afterFp = captureWorkspaceFingerprint(cwd);
        driftedFiles = diffWorkspaceFingerprints(baselineFp, afterFp);
      }

      if (driftedFiles.length > 0) {
        const hasHeadShift = driftedFiles.includes(".git/HEAD");
        const driftError = hasHeadShift
          ? `检测到审查期间工作区基线变化（含主仓 HEAD 提交或切换，审查结论已过期并触发 fail-closed 拦截）: ${driftedFiles.slice(0, 8).join(", ")}`
          : `检测到只读红队修改了工作区文件（已触发 fail-closed 拦截）: ${driftedFiles.slice(0, 8).join(", ")}`;
        resolve({
          exitCode: 13,
          sessionId,
          output,
          error: driftError,
          errorKind: null,
          currentTool,
          stderrTail,
          driftedFiles,
        });
        return;
      }

      if (timedOutCode) {
        resolve({
          exitCode: timedOutCode,
          sessionId,
          output,
          error: timedOutReason,
          errorKind: null,
          currentTool,
          stderrTail,
          driftedFiles: [],
        });
        return;
      }

      if (spawnErr) {
        const msg = spawnErr.message || String(spawnErr);
        resolve({
          exitCode: 11,
          sessionId,
          output,
          error: `启动 ${provider} 失败: ${msg}`,
          errorKind: classifyProviderError(msg),
          currentTool,
          stderrTail,
          driftedFiles: [],
        });
        return;
      }

      // Codex 网络瞬态断线重连后若正常退出且产出了有效助手文本，不把先前的瞬态流 error 判为失败。
      const hasEffectiveError = rawCode !== 0 || fatalResultError || (Boolean(lastError) && !output);
      const combinedErr = lastError || (rawCode !== 0 ? (stderrTail || `${provider} 退出码 ${rawCode}`) : null);
      const inferredKind = lastErrorKind || classifyProviderError(combinedErr || stderrTail);
      if (hasEffectiveError) {
        const providerUnavailable = inferredKind === "auth_failed"
          || inferredKind === "model_unavailable"
          || inferredKind === "quota_exceeded";
        const exitCode = providerUnavailable ? 10 : 11;
        resolve({
          exitCode,
          sessionId,
          output,
          error: combinedErr,
          errorKind: inferredKind,
          currentTool,
          stderrTail,
          driftedFiles: [],
        });
        return;
      }

      resolve({
        exitCode: 0,
        sessionId,
        output,
        error: null,
        errorKind: null,
        currentTool: null,
        stderrTail,
        driftedFiles: [],
      });
    };

    const processLine = (rawLine) => {
      const events = parseProviderJsonlLine(provider, rawLine);
      if (events.length === 0) {
        const trimmed = rawLine.trim();
        if (trimmed && !trimmed.startsWith("{")) plainLines.push(trimmed);
        return;
      }
      for (const ev of events) {
        if (ev.type === "session" && ev.sessionId) {
          sessionId = ev.sessionId;
          if (reportedSessionId !== sessionId) {
            reportedSessionId = sessionId;
            onEvent?.({ type: "session_observed", sessionId });
          }
        } else if (ev.type === "tool_use") {
          currentTool = ev.tool;
          onEvent?.({ type: "tool_use", tool: ev.tool, detail: ev.detail || "" });
        } else if (ev.type === "commentary" && ev.text) {
          lastCommentary = ev.text;
          onEvent?.({ type: "commentary", text: ev.text });
        } else if (ev.type === "text" && ev.text) {
          textChunks.push(ev.text);
          if (!fatalResultError) {
            lastError = null;
            lastErrorKind = null;
          }
        } else if (ev.type === "final_text" && ev.text) {
          finalText = ev.text;
          if (!fatalResultError) {
            lastError = null;
            lastErrorKind = null;
          }
        } else if (ev.type === "error") {
          lastError = ev.error;
          lastErrorKind = ev.errorKind || classifyProviderError(ev.error);
          if (
            provider === "claude"
            && (lastErrorKind === "auth_failed" || lastErrorKind === "model_unavailable" || lastErrorKind === "quota_exceeded")
          ) {
            fatalResultError = true;
          }
        }
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      lastActivityMs = Date.now();
      if (!observedSnapshot) refreshObservedSnapshot(true);
      stdoutLineBuf += chunk;
      let idx = stdoutLineBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutLineBuf.slice(0, idx);
        stdoutLineBuf = stdoutLineBuf.slice(idx + 1);
        processLine(line);
        idx = stdoutLineBuf.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      lastActivityMs = Date.now();
      stderrBuf += chunk;
      if (stderrBuf.length > MAX_STDERR_BYTES) {
        stderrBuf = stderrBuf.slice(-MAX_STDERR_BYTES);
      }
    });

    child.stdin?.on("error", () => {
      // 子进程提前退出时忽略 stdin EPIPE，交由 close 事件回报真实错误。
    });
    const normalizedPrompt = String(prompt || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    try {
      child.stdin?.end(normalizedPrompt, "utf8");
    } catch {
      // 忽略写入异常，等待 close 处理。
    }

    child.on("error", (err) => { void finish(11, err); });
    // 主 CLI 已退出但 `close` 迟迟未触发时（常见于 MCP 继承了 stderr 管道且忽略 stdin EOF），
    // 给缓冲区短暂排空窗口后立刻清扫同会话与运行期快照中的残留子进程，避免干等完整 `stall_timeout`。
    child.on("exit", (code) => {
      if (settled || isWin || !child.pid) return;
      exitSweepTimer = setTimeout(() => {
        if (settled) return;
        sweepChildTargetsSync(150);
        exitForceFinishTimer = setTimeout(() => {
          if (settled) return;
          try { child.stdout?.destroy(); } catch { /* 忽略销毁异常 */ }
          try { child.stderr?.destroy(); } catch { /* 忽略销毁异常 */ }
          void finish(code ?? 1);
        }, 300);
        exitForceFinishTimer.unref?.();
      }, 100);
      exitSweepTimer.unref?.();
    });
    child.on("close", (code) => { void finish(code ?? 1); });
  });
}
