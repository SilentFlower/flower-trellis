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
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PKG_ROOT } from "../../lib/paths.js";
import { assertOrdinaryProjectRoot, resolveSafeProjectPath } from "../sync/hash.js";
import {
  buildInteractiveProviderInvocation,
  detectInheritedHostModel,
  resolveProviderExecutablePath,
  SUPPORTED_PROVIDERS,
} from "./adapters.js";
import { isPidAlive, killProcessTree, registerParentCleanup } from "./process-tree.js";
import {
  appendChannelEvent,
  assertValidChannelId,
  assertValidWorkerName,
  createChannelStore,
  deleteChannelStore,
  getChannelDir,
  getChannelsRoot,
  listChannelStores,
  loadChannelMeta,
  loadLastRedTeamSession,
  pruneChannelStores,
  readChannelAndRedTeamConfig,
  readChannelEvents,
  readWorkerStderrTail,
  reserveWorkerSlot,
  updateWorkerMeta,
} from "./store.js";
import { captureWorkspaceFingerprint } from "./worker-host.mjs";

const WORKER_HOST_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker-host.mjs");
const CLI_ENTRY_SCRIPT = path.join(PKG_ROOT, "bin", "flower-trellis.js");

/**
 * 根据当前终端环境构造右侧分屏启动命令及失败降级新窗口规格（支持 tmux、原生 Windows Terminal 与 WSL2 + Windows Terminal）。
 *
 * 优先级策略：
 * 1. 默认优先在原窗口分屏打开（tmux 带 `-t $TMUX_PANE` 锁原窗格，Windows Terminal 默认 `-w 0 split-pane`）；
 * 2. 原窗口打不开/分屏失败时自动降级为新窗口（`tmux new-window` 或 `wt.exe -w new new-tab`）；
 * 3. 可通过 `FLOWER_WT_WINDOW=new`（或窗口名）显式指定 Windows Terminal 目标窗口。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string[]} cliArgs 传给 `flower-trellis` 的子命令参数列表
 * @param {{env?:NodeJS.ProcessEnv,platform?:string,execPath?:string,cliEntry?:string,username?:string,title?:string}} [ctx] 运行时上下文
 * @returns {{kind:"tmux"|"tmux-window"|"wt"|"wt-new"|"wt-wsl"|"wt-wsl-new",command:string,args:string[],windowsHide?:boolean,fallback?:{kind:string,command:string,args:string[],windowsHide?:boolean}|null}|null} 分屏命令规格；不支持时返回 null
 */
export function buildSplitPaneCommand(realRoot, cliArgs, ctx = {}) {
  const env = ctx.env || process.env;
  const platform = ctx.platform || process.platform;
  const execPath = ctx.execPath || process.execPath;
  const cliEntry = ctx.cliEntry || CLI_ENTRY_SCRIPT;
  const title = ctx.title || "ft channel";
  // 直接使用当前 node 与 CLI 绝对路径，避免新分屏未加载 nvm/PATH 或误命中旧版全局 ft。
  if (env.TMUX) {
    const splitArgs = ["split-window", "-h"];
    if (env.TMUX_PANE) splitArgs.push("-t", env.TMUX_PANE);
    splitArgs.push(execPath, cliEntry, ...cliArgs);
    return {
      kind: "tmux",
      command: "tmux",
      args: splitArgs,
      fallback: {
        kind: "tmux-window",
        command: "tmux",
        args: ["new-window", "-n", title, execPath, cliEntry, ...cliArgs],
      },
    };
  }
  if (platform === "win32" && env.WT_SESSION) {
    const wtWindow = String(env.FLOWER_WT_WINDOW || "0").trim() || "0";
    const targetCmd = [execPath, cliEntry, ...cliArgs];
    const newWindowSpec = {
      kind: "wt-new",
      command: "wt.exe",
      args: ["-w", "new", "new-tab", "--title", title, "--", ...targetCmd],
      windowsHide: true,
    };
    if (wtWindow === "new" || wtWindow === "-1") {
      return { ...newWindowSpec, fallback: null };
    }
    return {
      kind: "wt",
      command: "wt.exe",
      // 使用 `--` 终止 wt.exe 自身选项解析，防止子命令参数被 wt.exe 吞掉。
      args: ["-w", wtWindow, "split-pane", "--title", title, "--", ...targetCmd],
      windowsHide: true,
      fallback: newWindowSpec,
    };
  }
  if (platform === "linux" && env.WT_SESSION && env.WSL_DISTRO_NAME) {
    let username = ctx.username;
    if (username === undefined) {
      try {
        username = os.userInfo().username;
      } catch {
        username = "";
      }
    }
    const wslArgs = ["wsl.exe", "-d", env.WSL_DISTRO_NAME];
    if (username) wslArgs.push("-u", username);
    wslArgs.push("--cd", realRoot, "--", execPath, cliEntry, ...cliArgs);
    const wtWindow = String(env.FLOWER_WT_WINDOW || "0").trim() || "0";
    const newWindowSpec = {
      kind: "wt-wsl-new",
      command: "wt.exe",
      args: ["-w", "new", "new-tab", "--title", title, "--", ...wslArgs],
      windowsHide: true,
    };
    if (wtWindow === "new" || wtWindow === "-1") {
      return { ...newWindowSpec, fallback: null };
    }
    return {
      kind: "wt-wsl",
      command: "wt.exe",
      args: ["-w", wtWindow, "split-pane", "--title", title, "--", ...wslArgs],
      windowsHide: true,
      fallback: newWindowSpec,
    };
  }
  return null;
}

/**
 * 执行终端窗口启动命令：优先在原窗口分屏打开，失败时自动降级弹新窗口。
 *
 * @param {ReturnType<typeof buildSplitPaneCommand>} spec 分屏及降级规格
 * @param {typeof spawnSync} [spawnImpl] 进程启动函数（测试可注入）
 * @returns {{ok:boolean,kind:string|null}} 启动结果
 */
export function launchTerminalWindow(spec, spawnImpl = spawnSync) {
  if (!spec) return { ok: false, kind: null };
  const primary = spawnImpl(spec.command, spec.args, {
    stdio: "ignore",
    windowsHide: Boolean(spec.windowsHide),
  });
  if (primary && !primary.error && primary.status === 0) {
    return { ok: true, kind: spec.kind };
  }
  // 可执行程序本身缺失时无需用同一命令重试降级分支。
  if (primary?.error?.code === "ENOENT" && spec.fallback?.command === spec.command) {
    return { ok: false, kind: null };
  }
  if (spec.fallback) {
    const fb = spawnImpl(spec.fallback.command, spec.fallback.args, {
      stdio: "ignore",
      windowsHide: Boolean(spec.fallback.windowsHide),
    });
    if (fb && !fb.error && fb.status === 0) {
      return { ok: true, kind: spec.fallback.kind };
    }
  }
  return { ok: false, kind: null };
}

/**
 * 构造 `ft channel watch --open-window` 分屏启动命令。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string[]} watchArgs 传给 `flower-trellis` 的 watch 参数列表
 * @param {{env?:NodeJS.ProcessEnv,platform?:string,execPath?:string,cliEntry?:string,username?:string}} [ctx] 运行时上下文
 * @returns {ReturnType<typeof buildSplitPaneCommand>} 分屏命令规格；不支持时返回 null
 */
export function buildWatchWindowCommand(realRoot, watchArgs, ctx = {}) {
  return buildSplitPaneCommand(realRoot, watchArgs, { ...ctx, title: "ft channel watch" });
}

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

  const resolvedModel = options.model ?? (
    options.inheritHostModel === false
      ? null
      : detectInheritedHostModel(provider, { env: options.env || process.env })
  );
  const reserved = reserveWorkerSlot(
    realRoot,
    channelId,
    workerName,
    {
      name: workerName,
      provider,
      model: resolvedModel || null,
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
    if (options.verbose) watchArgs.push("--verbose");

    const spec = buildWatchWindowCommand(realRoot, watchArgs);
    const launched = launchTerminalWindow(spec);
    if (launched.ok) return { openedWindow: launched.kind, observedChannels: [], eventCount: 0 };
    // 无 tmux / Windows Terminal（含 WSL2）环境或拉起失败时静默降级为当前终端内联跟播。
  }

  options.onStart?.({ realRoot, channelId: options.channelId || null, followLatest: Boolean(options.followLatest) });

  const pollMs = options.pollMs ?? 100;
  const deadline = options.maxDurationMs ? (Date.now() + options.maxDurationMs) : Infinity;
  const cursorByChannel = new Map();
  const observedChannels = new Set();
  let activeId = options.channelId || null;
  let announcedId = null;
  let eventCount = 0;
  let lastTickMs = 0;

  while (Date.now() < deadline && !options.signal?.aborted) {
    let switchedMeta = null;
    if (options.followLatest || !activeId) {
      const latest = listChannelStores(realRoot)[0];
      if (latest && latest.id !== activeId) {
        activeId = latest.id;
        switchedMeta = latest;
      }
    }
    if (activeId) {
      if (activeId !== announcedId) {
        announcedId = activeId;
        const meta = switchedMeta || loadChannelMeta(realRoot, activeId);
        options.onChannelSwitch?.({ channelId: activeId, createdAt: meta?.createdAt || null });
      }
      observedChannels.add(activeId);
      const afterLine = cursorByChannel.get(activeId) || 0;
      const { events, totalLines } = readChannelEvents(realRoot, activeId, { afterLine });
      cursorByChannel.set(activeId, totalLines);
      for (const ev of events) {
        eventCount += 1;
        options.onEvent?.(ev);
      }
      const nowMs = Date.now();
      const tickDue = Boolean(options.onTick) && (nowMs - lastTickMs) >= 180;
      const meta = (options.stopWhenIdle || tickDue) ? loadChannelMeta(realRoot, activeId) : null;
      if (tickDue) {
        lastTickMs = nowMs;
        options.onTick({ channelId: activeId, meta });
      }
      if (options.stopWhenIdle) {
        const workers = Object.values(meta?.workers || {});
        if (workers.length > 0 && workers.every((w) => w.state !== "running")) break;
      }
    } else if (options.onTick && (Date.now() - lastTickMs) >= 180) {
      lastTickMs = Date.now();
      options.onTick({ channelId: null, meta: null });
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

function buildInteractiveChildEnv(baseEnv, extraPathDirs = []) {
  const env = { ...baseEnv };
  // 清理外层 Claude Code 宿主标记，防止在子分屏启动独立原版 claude TUI 时触发嵌套拦截。
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const pathKey = process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const currentEntries = String(env[pathKey] || "").split(path.delimiter).filter(Boolean);
  const merged = [];
  for (const dir of [...extraPathDirs, ...currentEntries]) {
    if (dir && !merged.includes(dir)) merged.push(dir);
  }
  if (merged.length > 0) env[pathKey] = merged.join(path.delimiter);
  return env;
}

function buildInteractiveLaunchContext(spec, baseEnv = process.env) {
  const extraDirs = [path.dirname(process.execPath), ...(spec.extraPathDirs || [])];
  const childEnv = buildInteractiveChildEnv(baseEnv, extraDirs);
  if (spec.providerEnv && typeof spec.providerEnv === "object") {
    for (const [k, v] of Object.entries(spec.providerEnv)) {
      if (typeof v === "string" && v) childEnv[k] = v;
    }
  }
  if (spec.binaryPath) {
    if (spec.provider === "codex") childEnv.FLOWER_CHANNEL_CODEX_BIN = spec.binaryPath;
    if (spec.provider === "claude") childEnv.FLOWER_CHANNEL_CLAUDE_BIN = spec.binaryPath;
  }
  const invocation = buildInteractiveProviderInvocation({
    provider: spec.provider,
    cwd: spec.cwd,
    readOnly: Boolean(spec.readOnly),
    model: spec.model || null,
    sessionId: spec.sessionId || null,
    resumeSessionId: spec.resumeSessionId || null,
    prompt: spec.prompt || "",
    env: childEnv,
  });
  return { childEnv, invocation };
}

function runInteractiveSpecInline(spec, baseEnv = process.env) {
  const { childEnv, invocation } = buildInteractiveLaunchContext(spec, baseEnv);
  const res = spawnSync(invocation.command, invocation.args, {
    cwd: spec.cwd,
    env: childEnv,
    stdio: "inherit",
  });
  if (res.error) throw res.error;
  return { exitCode: res.status ?? (res.signal ? 130 : 1) };
}

function writeTuiStatusSafe(statusFile, payload, { onlyIfExists = false } = {}) {
  if (!statusFile) return;
  if (onlyIfExists && !fs.existsSync(statusFile)) return;
  try {
    fs.writeFileSync(statusFile, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {
    // 状态文件仅用于父进程提前感知窗格关闭，写失败不阻断 TUI 运行。
  }
}

/**
 * 读取并销毁临时 TUI 启动描述文件，在当前终端 TTY 中原地启动原版 `codex` / `claude` TUI，
 * 若存在 `statusFile` 则同步记录子进程存活与退出状态供主进程感知。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} launchFile 位于 `.trellis/.runtime/channels/.tui-launch-*.json` 的启动文件
 * @returns {Promise<{exitCode:number,provider:string}>} 子进程退出码
 */
export async function execTuiLaunchFile(projectRoot, launchFile) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const channelsRoot = path.resolve(getChannelsRoot(realRoot));
  const resolved = path.resolve(launchFile);
  const baseName = path.basename(resolved);
  // 严格限定仅读取/清理频道运行态目录下的 .tui-launch-*.json，防止误删任意文件。
  if (path.dirname(resolved) !== channelsRoot || !/^\.tui-launch-[a-f0-9]+\.json$/.test(baseName)) {
    throw new Error(`非法 TUI 启动文件路径:${launchFile}`);
  }
  const spec = JSON.parse(fs.readFileSync(resolved, "utf8"));
  try {
    fs.rmSync(resolved, { force: true });
  } catch {
    // 清理失败不影响原版 TUI 启动。
  }

  // 限定 statusFile 同样位于运行态目录内，避免异常路径写入项目文件。
  let safeStatusFile = null;
  if (typeof spec.statusFile === "string" && spec.statusFile) {
    const resolvedStatus = path.resolve(spec.statusFile);
    if (path.dirname(resolvedStatus) === channelsRoot && /^\.tui-status-[a-f0-9]+\.json$/.test(path.basename(resolvedStatus))) {
      safeStatusFile = resolvedStatus;
    }
  }

  const { childEnv, invocation } = buildInteractiveLaunchContext(spec, process.env);
  const exitCode = await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: spec.cwd,
        env: childEnv,
        stdio: "inherit",
      });
    } catch (err) {
      // 捕获同步异常（如超大 prompt 触发 E2BIG），立即写回退出态避免父进程误等总超时。
      writeTuiStatusSafe(safeStatusFile, { pid: null, state: "exited", exitCode: 1, error: err.message });
      reject(err);
      return;
    }
    writeTuiStatusSafe(safeStatusFile, { pid: child.pid || null, state: "running", provider: spec.provider });
    child.on("error", (err) => {
      writeTuiStatusSafe(
        safeStatusFile,
        { pid: null, state: "exited", exitCode: 1, error: err.message },
        { onlyIfExists: true },
      );
      reject(err);
    });
    child.on("close", (code, signal) => {
      const finalCode = code ?? (signal ? 130 : 1);
      // 父进程完成清理删掉 statusFile 后，用户日后关闭分屏时不再重建残留文件。
      writeTuiStatusSafe(
        safeStatusFile,
        { pid: null, state: "exited", exitCode: finalCode },
        { onlyIfExists: true },
      );
      resolve(finalCode);
    });
  });

  return { exitCode, provider: spec.provider };
}

/**
 * 打开原版交互式 `codex` / `claude` TUI 供人类直接接管（默认优先右侧分屏，不支持分屏或 `--inline` 时原地启动）。
 *
 * 支持两种模式：
 * 1. 新开会话：`--provider codex|claude` + 可选 `--model` / `--read-only` / `--resume` / `--file` / prompt；
 * 2. 接管频道：`channelId`（+ 可选 `worker`）自动继承频道内该 worker 的 provider、model、readOnly 与 sessionId。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{channelId?:string|null,worker?:string|null,last?:boolean,provider?:string|null,model?:string|null,readOnly?:boolean,sessionId?:string|null,resumeSessionId?:string|null,statusFile?:string|null,fallbackToInline?:boolean,prompt?:string,files?:string[],jsonlFiles?:string[],inline?:boolean,env?:NodeJS.ProcessEnv}} [options] 启动选项
 * @returns {{openedWindow:"tmux"|"tmux-window"|"wt"|"wt-new"|"wt-wsl"|"wt-wsl-new"|null,inline:boolean,exitCode:number,provider:string,model:string|null,readOnly:boolean,resumeSessionId:string|null}} 启动结果
 */
export function openInteractiveAgent(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  let provider = options.provider || null;
  let model = options.model ?? null;
  let readOnly = options.readOnly;
  let resumeSessionId = options.resumeSessionId || null;

  if (options.last && !options.channelId) {
    // 优先接管最近一次红队会话（即便其临时频道已清理），其次回退最近频道中真正拥有 sessionId 的 worker。
    const lastRt = loadLastRedTeamSession(realRoot);
    if (lastRt) {
      provider = provider || lastRt.provider;
      if (model === null) model = lastRt.model || null;
      if (readOnly === undefined) readOnly = true;
      if (!resumeSessionId) resumeSessionId = lastRt.sessionId;
    } else {
      let latestWorker = null;
      for (const ch of listChannelStores(realRoot)) {
        const hit = Object.values(ch?.workers || {}).find((w) => typeof w.sessionId === "string" && w.sessionId);
        if (hit) {
          latestWorker = hit;
          break;
        }
      }
      if (!latestWorker) {
        throw new Error("暂无可接管的最近会话（请先运行 ft red-team 或完成一轮 ft channel spawn）");
      }
      provider = provider || latestWorker.provider;
      if (model === null) model = latestWorker.model || null;
      if (readOnly === undefined) readOnly = Boolean(latestWorker.readOnly);
      if (!resumeSessionId) resumeSessionId = latestWorker.sessionId;
    }
  }

  if (options.channelId) {
    assertValidChannelId(options.channelId);
    const meta = loadChannelMeta(realRoot, options.channelId);
    if (!meta) throw new Error(`频道不存在:${options.channelId}`);
    const workerMap = meta.workers || {};
    let targetWorker = null;
    if (options.worker) {
      targetWorker = workerMap[assertValidWorkerName(options.worker)] || null;
      if (!targetWorker) throw new Error(`频道 ${options.channelId} 中不存在 worker:${options.worker}`);
    } else {
      const workers = Object.values(workerMap);
      if (workers.length === 0) throw new Error(`频道 ${options.channelId} 尚无 worker 可接管`);
      targetWorker = workers[0];
    }
    provider = provider || targetWorker.provider;
    if (model === null) model = targetWorker.model || null;
    if (readOnly === undefined) readOnly = Boolean(targetWorker.readOnly);
    if (!resumeSessionId) resumeSessionId = targetWorker.sessionId || null;
  }

  if (!provider || !SUPPORTED_PROVIDERS.includes(provider)) {
    throw new Error(`请通过 --provider <codex|claude> 或传入已有 <channelId> 指定要打开的交互终端`);
  }
  const binaryPath = resolveProviderExecutablePath(provider, env);
  if (!binaryPath) {
    throw new Error(`未找到可用的 ${provider} CLI，请确认已安装并在 PATH 中`);
  }
  if (model === null && options.inheritHostModel !== false) {
    model = detectInheritedHostModel(provider, { env });
  }

  const prompt = assembleWorkerPrompt(realRoot, options);
  const extraPathDirs = [path.dirname(process.execPath)];
  if (path.isAbsolute(binaryPath)) extraPathDirs.push(path.dirname(binaryPath));
  // 显式透传 Provider 配置目录，确保新分屏与父进程监听的是同一套本地会话落盘目录。
  const providerEnv = {};
  if (env.CODEX_HOME) providerEnv.CODEX_HOME = env.CODEX_HOME;
  if (env.CLAUDE_CONFIG_DIR) providerEnv.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;

  const spec = {
    provider,
    cwd: realRoot,
    readOnly: Boolean(readOnly),
    model,
    sessionId: options.sessionId || null,
    resumeSessionId,
    statusFile: options.statusFile || null,
    prompt,
    binaryPath,
    extraPathDirs: [...new Set(extraPathDirs)],
    providerEnv,
  };

  if (!options.inline) {
    const channelsRoot = getChannelsRoot(realRoot);
    fs.mkdirSync(channelsRoot, { recursive: true });
    const launchFile = path.join(channelsRoot, `.tui-launch-${crypto.randomBytes(6).toString("hex")}.json`);
    const title = `ft ${provider}${spec.readOnly ? " [RO]" : ""}${resumeSessionId ? " (resume)" : ""}`;
    const splitSpec = buildSplitPaneCommand(
      realRoot,
      ["channel", "open", "--target", realRoot, "--launch-file", launchFile],
      { env, title },
    );
    if (splitSpec) {
      // 通过临时 JSON 承载多行 prompt 与参数，彻底规避 Windows Terminal / WSL 命令行转义与长度截断。
      fs.writeFileSync(launchFile, JSON.stringify(spec), { encoding: "utf8", mode: 0o600 });
      const launched = launchTerminalWindow(splitSpec);
      if (launched.ok) {
        return {
          openedWindow: launched.kind,
          inline: false,
          exitCode: 0,
          provider,
          model,
          readOnly: spec.readOnly,
          resumeSessionId,
        };
      }
      try {
        fs.rmSync(launchFile, { force: true });
      } catch {
        // 清理失败不影响后续降级。
      }
    }
    if (options.fallbackToInline === false) {
      return {
        openedWindow: null,
        inline: false,
        exitCode: 1,
        provider,
        model,
        readOnly: spec.readOnly,
        resumeSessionId,
      };
    }
    if (!process.stdin.isTTY) {
      throw new Error("当前环境不支持分屏且标准输入非交互 TTY，无法启动原版交互 TUI（请改用默认流式模式或在终端中传 --inline）");
    }
  }

  const inlineRes = runInteractiveSpecInline(spec, env);
  return {
    openedWindow: null,
    inline: true,
    exitCode: inlineRes.exitCode,
    provider,
    model,
    readOnly: spec.readOnly,
    resumeSessionId,
  };
}
