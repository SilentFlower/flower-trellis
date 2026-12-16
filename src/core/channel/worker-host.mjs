/**
 * 独立单轮 Worker 监督进程（由 `runner.js` 以 `detached` 方式拉起，轮次结束后自动退出）。
 *
 * 为什么使用短生命周期监督进程：
 * 1. `ft channel spawn` / `send` 可立即返回而不挂死调用方，同时后台仍有明确执行主体（`runnerPid`）负责消费输出；
 * 2. 独立执行 `stall_timeout`（exit 125）、`hard_timeout`（exit 124）、只读工作区内容哈希核对（exit 13）与进程树回收；
 * 3. 单轮结束写回 `sessionId` / `finalText` / `exitCode` 后自动退出，零常驻空闲内存占用。
 */
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildProviderInvocation,
  classifyProviderError,
  parseProviderJsonlLine,
} from "./adapters.js";
import { killProcessTree, killProcessTreeSync } from "./process-tree.js";
import {
  appendChannelEvent,
  getWorkerStderrPath,
  readWorkerStderrTail,
  updateWorkerMeta,
} from "./store.js";

/**
 * 抓取项目工作区只读核对指纹（Git 仓库结合 status 与脏/未跟踪文件内容 SHA-256；非 Git 仓库做文件哈希快照）。
 *
 * 为什么不能只看 `git status --porcelain`：
 * 对已经处于 ` M` 或 `??` 状态的文件再次写入时，状态字母不会变化；
 * 叠加所有脏/未跟踪文件的内容 SHA-256，可 100% 捕获违规二次写入（忽略 `.trellis/.runtime/` 运行态目录）。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{kind:"git"|"fs",entries:Record<string,string>}} 指纹对象
 */
export function captureWorkspaceFingerprint(realRoot) {
  const gitTop = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: realRoot,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });

  if (gitTop.status === 0 && gitTop.stdout.trim()) {
    // `git status --porcelain` 输出始终相对 Git 仓库根，子项目/monorepo 必须相对 gitRoot 解析真实路径。
    const gitRoot = fs.realpathSync(gitTop.stdout.trim());
    const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: realRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10000,
      windowsHide: true,
    });
    const entries = {};
    if (statusRes.status === 0) {
      const tokens = statusRes.stdout.split("\0").filter(Boolean);
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        const statusCode = token.slice(0, 2);
        const relPath = token.slice(3).replaceAll("\\", "/");
        if (statusCode.startsWith("R") || statusCode.startsWith("C")) i += 1;
        if (!relPath || relPath === ".trellis/.runtime" || relPath.startsWith(".trellis/.runtime/") || relPath.includes("/.trellis/.runtime/")) continue;
        const abs = path.join(gitRoot, ...relPath.split("/"));
        const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
        const contentHash = stat?.isFile()
          ? crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex")
          : stat?.isSymbolicLink()
            ? `symlink:${fs.readlinkSync(abs)}`
            : "missing";
        entries[relPath] = `${statusCode}:${contentHash}`;
      }
    }
    return { kind: "git", entries };
  }

  const entries = {};
  const walk = (absDir, relDir = "") => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (rel === ".trellis/.runtime" || rel.startsWith(".trellis/.runtime/")) continue;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        entries[rel] = `symlink:${fs.readlinkSync(abs)}`;
      } else if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        entries[rel] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      }
    }
  };
  walk(realRoot);
  return { kind: "fs", entries };
}

/**
 * 对比轮次前后工作区指纹，返回发生漂移的文件相对路径列表。
 *
 * @param {{entries:Record<string,string>}} before 轮次前指纹
 * @param {{entries:Record<string,string>}} after 轮次后指纹
 * @returns {string[]} 漂移路径列表
 */
export function diffWorkspaceFingerprints(before, after) {
  const keys = new Set([...Object.keys(before.entries || {}), ...Object.keys(after.entries || {})]);
  const drifted = [];
  for (const key of keys) {
    if (before.entries?.[key] !== after.entries?.[key]) drifted.push(key);
  }
  return drifted.sort((a, b) => a.localeCompare(b));
}

async function runHostJob(jobPath) {
  const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
  try {
    fs.unlinkSync(jobPath);
  } catch {
    // 清理临时任务文件。
  }

  const {
    projectRoot,
    channelId,
    workerName,
    provider,
    model,
    readOnly,
    resumeSessionId,
    prompt,
    cwd,
    stallTimeoutMs,
    hardTimeoutMs,
    baselineFingerprint,
  } = job;

  const stderrPath = getWorkerStderrPath(projectRoot, channelId, workerName);
  const stderrStream = fs.createWriteStream(stderrPath, { flags: "a" });
  const startedAt = new Date().toISOString();

  let sessionId = resumeSessionId || null;
  let currentTool = null;
  let charsStreamed = 0;
  let lastEventMs = Date.now();
  let lastEventAt = startedAt;
  let finalText = "";
  const textChunks = [];
  let lastErrorText = "";
  let errorKind = null;
  let terminatedReason = null;
  let childPid = null;
  let settled = false;

  const invocation = buildProviderInvocation({
    provider,
    cwd: cwd || projectRoot,
    readOnly,
    model,
    resumeSessionId,
  });

  const child = spawn(invocation.command, invocation.args, {
    cwd: cwd || projectRoot,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
    env: process.env,
  });
  childPid = child.pid || null;

  updateWorkerMeta(projectRoot, channelId, workerName, (prev) => ({
    ...(prev || {}),
    name: workerName,
    provider,
    model: model || null,
    readOnly: Boolean(readOnly),
    runnerPid: process.pid,
    providerPid: childPid,
    sessionId,
    state: "running",
    startedAt,
    lastEventAt,
    currentTool: null,
    charsStreamed: 0,
    exitCode: null,
    error: null,
    errorKind: null,
  }));

  appendChannelEvent(projectRoot, channelId, {
    worker: workerName,
    type: "worker_start",
    provider,
    model: model || null,
    readOnly: Boolean(readOnly),
    runnerPid: process.pid,
    providerPid: childPid,
    resumeSessionId: resumeSessionId || null,
  });

  const touchActivity = (extra = {}) => {
    lastEventMs = Date.now();
    lastEventAt = new Date(lastEventMs).toISOString();
    updateWorkerMeta(projectRoot, channelId, workerName, (prev) => ({
      ...(prev || {}),
      sessionId,
      currentTool,
      charsStreamed,
      lastEventAt,
      ...extra,
    }));
  };

  let stdoutBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let newlineIdx;
    while ((newlineIdx = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, newlineIdx);
      stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
      const parsedEvents = parseProviderJsonlLine(provider, line);
      if (parsedEvents.length === 0 && line.trim()) {
        // 兼容非 JSON 纯文本回退，确保事件时间戳持续推进。
        charsStreamed += line.length;
        textChunks.push(line);
        touchActivity();
        continue;
      }
      for (const ev of parsedEvents) {
        if (ev.type === "session") {
          sessionId = ev.sessionId;
          touchActivity();
        } else if (ev.type === "tool_use") {
          currentTool = ev.tool;
          appendChannelEvent(projectRoot, channelId, {
            worker: workerName,
            type: "tool_use",
            tool: ev.tool,
            detail: ev.detail || "",
          });
          touchActivity();
        } else if (ev.type === "text") {
          currentTool = null;
          charsStreamed += ev.text.length;
          textChunks.push(ev.text);
          appendChannelEvent(projectRoot, channelId, {
            worker: workerName,
            type: "text_delta",
            text: ev.text,
          });
          touchActivity();
        } else if (ev.type === "final_text") {
          currentTool = null;
          charsStreamed += ev.text.length;
          finalText = ev.text;
          appendChannelEvent(projectRoot, channelId, {
            worker: workerName,
            type: "text_delta",
            text: ev.text,
            final: true,
          });
          touchActivity();
        } else if (ev.type === "error") {
          lastErrorText = ev.error;
          errorKind = ev.errorKind || errorKind;
          appendChannelEvent(projectRoot, channelId, {
            worker: workerName,
            type: "error",
            error: ev.error,
            errorKind: ev.errorKind || null,
          });
          touchActivity();
        }
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrStream.write(chunk);
    const text = chunk.toString("utf8");
    const kind = classifyProviderError(text);
    if (kind && !errorKind) errorKind = kind;
  });

  child.stdin.on("error", () => {
    // 子进程提前关闭 stdin 时静默容错。
  });
  child.stdin.end(prompt, "utf8");

  let forceResolveClose = null;
  const abortWith = async (reason, exitCode, state) => {
    if (settled) return;
    terminatedReason = { reason, exitCode, state };
    await killProcessTree(childPid, { graceMs: 150 });
    // 防止孙进程持有 stdout/stderr 句柄导致 child `close` 迟迟不触发，宽限后强制收尾退出。
    setTimeout(() => forceResolveClose?.({ code: exitCode, spawnErr: null }), 300).unref();
  };

  // 双超时监控：stallTimeout（无新事件早退 exit 125）+ hardTimeout（总上限 exit 124）。
  const stallCheckMs = Math.max(50, Math.min(1000, Math.floor(stallTimeoutMs / 4)));
  const stallTimer = setInterval(() => {
    if (Date.now() - lastEventMs >= stallTimeoutMs) {
      void abortWith("stall_timeout", 125, "timed_out");
    }
  }, stallCheckMs);

  const hardTimer = setTimeout(() => {
    void abortWith("hard_timeout", 124, "timed_out");
  }, hardTimeoutMs);

  const onStopSignal = () => {
    void abortWith("interrupted", 130, "interrupted");
  };
  process.on("SIGTERM", onStopSignal);
  process.on("SIGINT", onStopSignal);
  process.on("exit", () => {
    if (childPid) killProcessTreeSync(childPid);
  });

  const { code, spawnErr } = await new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    forceResolveClose = finish;
    child.on("error", (err) => finish({ code: 11, spawnErr: err }));
    child.on("close", (exitCode) => finish({ code: exitCode ?? 11, spawnErr: null }));
  });

  settled = true;
  clearInterval(stallTimer);
  clearTimeout(hardTimer);
  process.off("SIGTERM", onStopSignal);
  process.off("SIGINT", onStopSignal);

  await new Promise((resolve) => stderrStream.end(resolve));

  if (stdoutBuf.trim()) {
    for (const ev of parseProviderJsonlLine(provider, stdoutBuf)) {
      if (ev.type === "session") sessionId = ev.sessionId;
      if (ev.type === "final_text") finalText = ev.text;
      if (ev.type === "text") textChunks.push(ev.text);
      if (ev.type === "error") {
        lastErrorText = ev.error;
        errorKind = ev.errorKind || errorKind;
      }
    }
  }

  const outputText = finalText || textChunks.join("");
  const stderrTail = readWorkerStderrTail(projectRoot, channelId, workerName, 20);
  if (!errorKind && stderrTail) errorKind = classifyProviderError(stderrTail);

  let finalState;
  let finalExitCode;
  let finalError = lastErrorText || (spawnErr ? spawnErr.message : null);

  if (terminatedReason) {
    finalState = terminatedReason.state;
    finalExitCode = terminatedReason.exitCode;
    finalError = terminatedReason.reason === "stall_timeout"
      ? `worker 无新事件超时（stall_timeout），当前工具:${currentTool || "none"}`
      : terminatedReason.reason === "hard_timeout"
        ? "worker 总运行超时（hard_timeout）"
        : "worker 被外部中断";
    if (terminatedReason.reason === "interrupted") {
      appendChannelEvent(projectRoot, channelId, { worker: workerName, type: "interrupted" });
    }
  } else if (readOnly && baselineFingerprint) {
    const afterFp = captureWorkspaceFingerprint(projectRoot);
    const drifted = diffWorkspaceFingerprints(baselineFingerprint, afterFp);
    if (drifted.length > 0) {
      finalState = "failed";
      finalExitCode = 13;
      finalError = `只读越界：检测到工作区发生写入漂移（${drifted.join(", ")}）`;
      appendChannelEvent(projectRoot, channelId, {
        worker: workerName,
        type: "error",
        error: finalError,
        reason: "readonly_violation",
        driftedPaths: drifted,
      });
    } else if (code === 0 && !spawnErr) {
      finalState = "idle";
      finalExitCode = 0;
    } else {
      finalState = "failed";
      finalExitCode = errorKind === "auth_failed" ? 10 : (code || 11);
      finalError = finalError || stderrTail || `provider 退出码 ${code}`;
    }
  } else if (code === 0 && !spawnErr) {
    finalState = "idle";
    finalExitCode = 0;
  } else {
    finalState = "failed";
    finalExitCode = errorKind === "auth_failed" ? 10 : (code || 11);
    finalError = finalError || stderrTail || `provider 退出码 ${code}`;
  }

  const finishedAt = new Date().toISOString();
  // 先落盘终态事件再将 meta 置为终态，确保 waitChannel / watchChannel 观察到退出时不会漏读 turn_done 与 worker_exit。
  if (finalState === "idle") {
    appendChannelEvent(projectRoot, channelId, {
      worker: workerName,
      type: "turn_done",
      sessionId,
      chars: outputText.length,
      text: outputText,
    });
  }
  appendChannelEvent(projectRoot, channelId, {
    worker: workerName,
    type: "worker_exit",
    state: finalState,
    exitCode: finalExitCode,
    sessionId,
    currentTool,
    error: finalError,
    errorKind,
    stderrTail,
  });

  updateWorkerMeta(projectRoot, channelId, workerName, (prev) => ({
    ...(prev || {}),
    runnerPid: null,
    providerPid: null,
    sessionId,
    state: finalState,
    exitCode: finalExitCode,
    finishedAt,
    lastEventAt: finishedAt,
    currentTool: finalState === "idle" ? null : currentTool,
    charsStreamed,
    lastOutput: outputText,
    error: finalError,
    errorKind,
  }));
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry && process.argv[2]) {
  runHostJob(process.argv[2])
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error?.stack || error?.message || String(error));
      process.exit(1);
    });
}
