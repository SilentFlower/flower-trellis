/**
 * 频道运行时协调器（`ft channel` 全部操作：create/spawn/send/wait/status/watch/messages/logs/interrupt/kill/list/prune）。
 *
 * 架构要点：
 * 1. 每轮执行由独立短生命周期监督进程 `worker-host.mjs` 承载，主 CLI 返回后后台仍可稳定收流、超时回收与写回 sessionId；
 * 2. `--file` / `--jsonl` 上下文加载经项目安全路径校验；
 * 3. `watch` 支持 `--follow-latest` 自动跟播最新频道及 `--open-window`（tmux / wt.exe，无环境静默降级）。
 */
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertOrdinaryProjectRoot, resolveSafeProjectPath } from "../sync/hash.js";
import { SUPPORTED_PROVIDERS } from "./adapters.js";
import { isPidAlive, killProcessTree, registerParentCleanup } from "./process-tree.js";
import {
  appendChannelEvent,
  assertValidChannelId,
  assertValidWorkerName,
  createChannelStore,
  deleteChannelStore,
  getChannelDir,
  listChannelStores,
  loadChannelMeta,
  pruneChannelStores,
  readChannelAndRedTeamConfig,
  readChannelEvents,
  readWorkerStderrTail,
  reserveWorkerSlot,
  updateWorkerMeta,
} from "./store.js";
import { captureWorkspaceFingerprint } from "./worker-host.mjs";

const WORKER_HOST_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker-host.mjs");

function buildWorkerStatusSnapshot(realRoot, channelId, worker) {
  const runnerAlive = isPidAlive(worker.runnerPid);
  const providerAlive = isPidAlive(worker.providerPid);
  const lastMs = Date.parse(worker.lastEventAt || worker.startedAt || "");
  const idleSeconds = Number.isFinite(lastMs) ? Math.max(0, Math.floor((Date.now() - lastMs) / 1000)) : 0;
  return {
    name: worker.name,
    provider: worker.provider,
    model: worker.model || null,
    readOnly: Boolean(worker.readOnly),
    runnerPid: worker.runnerPid || null,
    providerPid: worker.providerPid || null,
    alive: runnerAlive || providerAlive,
    state: worker.state,
    sessionId: worker.sessionId || null,
    currentTool: worker.currentTool || null,
    idleSeconds,
    charsStreamed: worker.charsStreamed || 0,
    exitCode: worker.exitCode ?? null,
    error: worker.error || null,
    errorKind: worker.errorKind || null,
    lastOutput: worker.lastOutput || "",
    stderrTail: readWorkerStderrTail(realRoot, channelId, worker.name, 15),
  };
}

/**
 * 加载 `--file` 与 `--jsonl` 上下文文件并拼装为发送给 worker 的完整 prompt。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{prompt?:string,files?:string[],jsonlFiles?:string[]}} options 文本与上下文文件选项
 * @returns {string} 拼装后的完整 prompt
 */
export function assembleWorkerPrompt(realRoot, options = {}) {
  const sections = [];
  if (options.prompt) sections.push(String(options.prompt).trimEnd());

  for (const rel of options.files || []) {
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    if (!fs.existsSync(abs)) throw new Error(`上下文文件不存在:${rel}`);
    sections.push(`--- FILE: ${rel} ---\n${fs.readFileSync(abs, "utf8").trimEnd()}`);
  }

  for (const rel of options.jsonlFiles || []) {
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    if (!fs.existsSync(abs)) throw new Error(`JSONL 索引文件不存在:${rel}`);
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let item;
      try {
        item = JSON.parse(line);
      } catch (error) {
        throw new Error(`JSONL 行格式非法:${rel}`, { cause: error });
      }
      // 同时兼容标准 `path` 与既有 Trellis `check.jsonl` 的 `file` 字段。
      const entryPath = item?.path || item?.file;
      if (!entryPath) continue;
      const itemAbs = resolveSafeProjectPath(realRoot, entryPath, { expectKind: "file" });
      if (!fs.existsSync(itemAbs)) continue;
      sections.push(`--- FILE (${rel}): ${entryPath} ---\n${fs.readFileSync(itemAbs, "utf8").trimEnd()}`);
    }
  }

  return sections.filter(Boolean).join("\n\n");
}

function launchHostTurn(realRoot, channelId, workerSpec, prompt, options = {}) {
  const cfg = readChannelAndRedTeamConfig(realRoot).channel;
  const stallTimeoutMs = (options.stallTimeoutSec ?? cfg.stallTimeoutSec) * 1000;
  const hardTimeoutMs = (options.hardTimeoutSec ?? cfg.hardTimeoutSec) * 1000;
  const baselineFingerprint = workerSpec.readOnly ? captureWorkspaceFingerprint(realRoot) : null;

  const jobFile = path.join(
    getChannelDir(realRoot, channelId),
    `.job-${workerSpec.name}-${crypto.randomBytes(4).toString("hex")}.json`,
  );
  fs.writeFileSync(
    jobFile,
    JSON.stringify({
      projectRoot: realRoot,
      channelId,
      workerName: workerSpec.name,
      provider: workerSpec.provider,
      model: workerSpec.model || null,
      readOnly: Boolean(workerSpec.readOnly),
      resumeSessionId: options.resumeSessionId ?? workerSpec.sessionId ?? null,
      prompt,
      cwd: realRoot,
      stallTimeoutMs,
      hardTimeoutMs,
      baselineFingerprint,
    }),
    { encoding: "utf8", mode: 0o600 },
  );

  appendChannelEvent(realRoot, channelId, {
    worker: workerSpec.name,
    type: "message",
    direction: "in",
    chars: prompt.length,
    preview: prompt.slice(0, 160),
  });

  const hostChild = spawn(process.execPath, [WORKER_HOST_SCRIPT, jobFile], {
    cwd: realRoot,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
  hostChild.unref();

  return updateWorkerMeta(realRoot, channelId, workerSpec.name, (prev) => ({
    ...(prev || workerSpec),
    runnerPid: hostChild.pid || null,
    state: "running",
    lastEventAt: new Date().toISOString(),
  }));
}

/**
 * 创建频道。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string,ephemeral?:boolean}} [options] 选项
 * @returns {object} 频道元数据
 */
export function createChannel(projectRoot, options = {}) {
  return createChannelStore(projectRoot, options);
}

/**
 * 在频道内登记并可选启动一个 worker。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {{name?:string,provider:"codex"|"claude",model?:string|null,readOnly?:boolean,prompt?:string,files?:string[],jsonlFiles?:string[],resumeSessionId?:string|null,stallTimeoutSec?:number,hardTimeoutSec?:number,maxLiveWorkers?:number,idleTimeoutSec?:number,env?:NodeJS.ProcessEnv}} options 启动选项
 * @returns {object} worker 元数据
 */
export function spawnWorker(projectRoot, channelId, options) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  const provider = options.provider;
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw new Error(`不支持的 Provider:${provider}（仅支持 codex / claude）`);
  }
  const workerName = assertValidWorkerName(options.name || provider);
  const prompt = assembleWorkerPrompt(realRoot, options);
  const willRun = prompt.length > 0;
  const now = new Date().toISOString();

  const reserved = reserveWorkerSlot(
    realRoot,
    channelId,
    workerName,
    {
      name: workerName,
      provider,
      model: options.model || null,
      readOnly: Boolean(options.readOnly),
      runnerPid: willRun ? process.pid : null,
      providerPid: null,
      sessionId: options.resumeSessionId || null,
      state: willRun ? "running" : "ready",
      startedAt: now,
      lastEventAt: now,
      currentTool: null,
      charsStreamed: 0,
      exitCode: null,
      error: null,
      errorKind: null,
      lastOutput: "",
    },
    { maxLiveWorkers: options.maxLiveWorkers, idleTimeoutSec: options.idleTimeoutSec },
  );

  if (!willRun) return reserved;
  return launchHostTurn(realRoot, channelId, reserved, prompt, options);
}

/**
 * 向频道内指定 worker 发送新一轮消息（自动续接已保存的 `sessionId` 或显式 `--resume`）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {string} workerName worker 名称
 * @param {{prompt?:string,files?:string[],jsonlFiles?:string[],resumeSessionId?:string|null,stallTimeoutSec?:number,hardTimeoutSec?:number,maxLiveWorkers?:number,idleTimeoutSec?:number,env?:NodeJS.ProcessEnv}} options 发送选项
 * @returns {object} 更新后的 worker 元数据
 */
export function sendToWorker(projectRoot, channelId, workerName, options) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  assertValidWorkerName(workerName);

  const meta = loadChannelMeta(realRoot, channelId);
  if (!meta) throw new Error(`频道不存在:${channelId}`);
  const existing = meta.workers[workerName];
  if (!existing) throw new Error(`频道 ${channelId} 中不存在 worker:${workerName}`);

  const prompt = assembleWorkerPrompt(realRoot, options);
  if (!prompt) throw new Error("发送消息不能为空（请传入文本、--file 或 --jsonl）");

  const reserved = reserveWorkerSlot(
    realRoot,
    channelId,
    workerName,
    {
      ...existing,
      runnerPid: process.pid,
      providerPid: null,
      state: "running",
      lastEventAt: new Date().toISOString(),
      currentTool: null,
      exitCode: null,
      error: null,
      errorKind: null,
    },
    { maxLiveWorkers: options.maxLiveWorkers, idleTimeoutSec: options.idleTimeoutSec },
  );

  return launchHostTurn(realRoot, channelId, reserved, prompt, {
    ...options,
    resumeSessionId: options.resumeSessionId ?? existing.sessionId ?? null,
  });
}

/**
 * 读取频道状态快照（自动执行双 PID 探活与幽灵清理）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @returns {{channelId:string,createdAt:string,ephemeral:boolean,workers:object[]}} 状态快照
 */
export function getChannelStatus(projectRoot, channelId) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const meta = loadChannelMeta(realRoot, channelId);
  if (!meta) throw new Error(`频道不存在:${channelId}`);
  return {
    channelId: meta.id,
    createdAt: meta.createdAt,
    ephemeral: Boolean(meta.ephemeral),
    workers: Object.values(meta.workers || {})
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((w) => buildWorkerStatusSnapshot(realRoot, meta.id, w)),
  };
}

/**
 * 阻塞等待频道中指定 worker（或全部 worker）完成当前轮次，支持流式事件与定期心跳。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {{worker?:string,pollMs?:number,heartbeatMs?:number,killOnParentExit?:boolean,onEvent?:(event:object)=>void,onHeartbeat?:(status:object)=>void}} [options] 等待选项
 * @returns {Promise<{channelId:string,workers:object[],exitCode:number}>} 等待结果
 */
export async function waitChannel(projectRoot, channelId, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  const pollMs = options.pollMs ?? 50;
  const heartbeatMs = options.heartbeatMs ?? 0;
  let seenLines = options.startLine ?? 0;
  let lastHeartbeatMs = Date.now();

  const unregister = options.killOnParentExit
    ? registerParentCleanup(() => {
      const m = loadChannelMeta(realRoot, channelId);
      if (!m) return [];
      return Object.values(m.workers || {})
        .filter((w) => !options.worker || w.name === options.worker)
        .flatMap((w) => [w.providerPid, w.runnerPid])
        .filter((pid) => Number.isInteger(pid) && pid > 0);
    })
    : () => {};

  try {
    while (true) {
      const { events, totalLines } = readChannelEvents(realRoot, channelId, { afterLine: seenLines });
      seenLines = totalLines;
      for (const ev of events) {
        if (!options.worker || ev.worker === options.worker) {
          options.onEvent?.(ev);
        }
      }

      const status = getChannelStatus(realRoot, channelId);
      const targets = options.worker
        ? status.workers.filter((w) => w.name === options.worker)
        : status.workers;
      if (targets.length === 0) {
        throw new Error(`频道 ${channelId} 中未找到目标 worker${options.worker ? `:${options.worker}` : ""}`);
      }

      const stillRunning = targets.some((w) => w.state === "running");
      if (!stillRunning) {
        // 结束前再捞一次尾部事件，保证最后一条 turn_done / worker_exit 不遗漏。
        const tail = readChannelEvents(realRoot, channelId, { afterLine: seenLines });
        for (const ev of tail.events) {
          if (!options.worker || ev.worker === options.worker) options.onEvent?.(ev);
        }
        const firstNonZero = targets.find((w) => (w.exitCode ?? 0) !== 0);
        return {
          channelId,
          workers: targets,
          exitCode: firstNonZero ? firstNonZero.exitCode : 0,
        };
      }

      if (heartbeatMs > 0 && (Date.now() - lastHeartbeatMs) >= heartbeatMs) {
        lastHeartbeatMs = Date.now();
        options.onHeartbeat?.(status);
      }

      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally {
    unregister();
  }
}

/**
 * 只读观察频道事件流（支持 `--follow-latest` 自动跟播最新频道与 `--open-window` 分屏启动）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{channelId?:string,followLatest?:boolean,openWindow?:boolean,pollMs?:number,maxDurationMs?:number,stopWhenIdle?:boolean,signal?:AbortSignal,onEvent?:(event:object)=>void}} [options] 观察选项
 * @returns {Promise<{openedWindow:string|null,observedChannels:string[],eventCount:number}>} 观察结果
 */
export async function watchChannel(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);

  if (options.openWindow) {
    const watchArgs = ["channel", "watch", "--target", realRoot];
    if (options.followLatest) watchArgs.push("--follow-latest");
    else if (options.channelId) watchArgs.push(options.channelId);

    if (process.env.TMUX) {
      const res = spawnSync("tmux", ["split-window", "-h", "ft", ...watchArgs], { stdio: "ignore" });
      if (res.status === 0) return { openedWindow: "tmux", observedChannels: [], eventCount: 0 };
    } else if (process.platform === "win32" && process.env.WT_SESSION) {
      const res = spawnSync("wt.exe", ["-w", "0", "split-pane", "ft", ...watchArgs], { stdio: "ignore", windowsHide: true });
      if (res.status === 0) return { openedWindow: "wt", observedChannels: [], eventCount: 0 };
    }
    // 无 tmux / Windows Terminal 环境时静默降级为当前终端内联跟播。
  }

  const pollMs = options.pollMs ?? 100;
  const deadline = options.maxDurationMs ? (Date.now() + options.maxDurationMs) : Infinity;
  const cursorByChannel = new Map();
  const observedChannels = new Set();
  let activeId = options.channelId || null;
  let eventCount = 0;

  while (Date.now() < deadline && !options.signal?.aborted) {
    if (options.followLatest || !activeId) {
      const latest = listChannelStores(realRoot)[0];
      if (latest && latest.id !== activeId) {
        activeId = latest.id;
      }
    }
    if (activeId) {
      observedChannels.add(activeId);
      const afterLine = cursorByChannel.get(activeId) || 0;
      const { events, totalLines } = readChannelEvents(realRoot, activeId, { afterLine });
      cursorByChannel.set(activeId, totalLines);
      for (const ev of events) {
        eventCount += 1;
        options.onEvent?.(ev);
      }
      if (options.stopWhenIdle) {
        const meta = loadChannelMeta(realRoot, activeId);
        const workers = Object.values(meta?.workers || {});
        if (workers.length > 0 && workers.every((w) => w.state !== "running")) break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return {
    openedWindow: null,
    observedChannels: [...observedChannels],
    eventCount,
  };
}

/**
 * 列出频道中的对话消息与轮次输出。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {{worker?:string}} [options] 过滤选项
 * @returns {object[]} 消息事件列表
 */
export function listMessages(projectRoot, channelId, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  const { events } = readChannelEvents(realRoot, channelId);
  return events.filter((ev) => (
    (ev.type === "message" || ev.type === "turn_done" || ev.type === "error")
    && (!options.worker || ev.worker === options.worker)
  ));
}

/**
 * 读取指定 worker 的 stderr 日志。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {string} workerName worker 名称
 * @param {{lines?:number}} [options] 行数限制
 * @returns {string} 日志内容
 */
export function readWorkerLogs(projectRoot, channelId, workerName, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  return readWorkerStderrTail(realRoot, channelId, workerName, options.lines ?? 100);
}

/**
 * 中断频道中正在运行的单个 worker（优雅终止并回收整个进程树）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {string} [workerName] worker 名称（缺省中断频道内全部运行中 worker）
 * @returns {Promise<{channelId:string,interrupted:string[]}>} 中断结果
 */
export async function interruptWorker(projectRoot, channelId, workerName = null) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const meta = loadChannelMeta(realRoot, channelId);
  if (!meta) throw new Error(`频道不存在:${channelId}`);

  const targets = workerName
    ? [meta.workers[assertValidWorkerName(workerName)]].filter(Boolean)
    : Object.values(meta.workers || {});
  const interrupted = [];

  for (const w of targets) {
    const killedProvider = await killProcessTree(w.providerPid, { graceMs: 150 });
    const killedRunner = await killProcessTree(w.runnerPid, { graceMs: 150 });
    if (killedProvider || killedRunner || w.state === "running") {
      updateWorkerMeta(realRoot, channelId, w.name, (prev) => ({
        ...(prev || w),
        runnerPid: null,
        providerPid: null,
        state: "interrupted",
        exitCode: 130,
        finishedAt: new Date().toISOString(),
      }));
      appendChannelEvent(realRoot, channelId, { worker: w.name, type: "interrupted" });
      interrupted.push(w.name);
    }
  }
  return { channelId, interrupted };
}

/**
 * 彻底终止频道内全部 worker 进程树；若为 ephemeral 或传入 `removeDir` 则同步清理目录。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {{removeDir?:boolean}} [options] 选项
 * @returns {Promise<{channelId:string,killed:string[],removed:boolean}>} 回收结果
 */
export async function killChannel(projectRoot, channelId, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const meta = loadChannelMeta(realRoot, channelId);
  if (!meta) return { channelId, killed: [], removed: false };

  const killed = [];
  for (const w of Object.values(meta.workers || {})) {
    const k1 = await killProcessTree(w.providerPid, { graceMs: 150 });
    const k2 = await killProcessTree(w.runnerPid, { graceMs: 150 });
    if (k1 || k2 || w.state === "running") {
      killed.push(w.name);
    }
  }

  const shouldRemove = options.removeDir ?? Boolean(meta.ephemeral);
  if (shouldRemove) {
    deleteChannelStore(realRoot, channelId);
  } else {
    for (const w of Object.values(meta.workers || {})) {
      if (w.state === "running") {
        updateWorkerMeta(realRoot, channelId, w.name, (prev) => ({
          ...(prev || w),
          runnerPid: null,
          providerPid: null,
          state: "killed",
          exitCode: 137,
          finishedAt: new Date().toISOString(),
        }));
      }
    }
  }
  return { channelId, killed, removed: shouldRemove };
}

/**
 * 列出项目内全部频道。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {object[]} 频道摘要列表
 */
export function listChannels(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  return listChannelStores(realRoot).map((meta) => ({
    channelId: meta.id,
    createdAt: meta.createdAt,
    ephemeral: Boolean(meta.ephemeral),
    workers: Object.values(meta.workers || {}).map((w) => buildWorkerStatusSnapshot(realRoot, meta.id, w)),
  }));
}

/**
 * 清理已退出或过期的频道。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{all?:boolean,force?:boolean,olderThanSec?:number}} [options] 选项
 * @returns {{removed:string[],kept:string[]}} 清理结果
 */
export function pruneChannels(projectRoot, options = {}) {
  return pruneChannelStores(projectRoot, options);
}
