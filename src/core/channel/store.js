/**
 * 频道运行时存储层（`.trellis/.runtime/channels/`）、配置读取与短临界区互斥锁。
 *
 * 设计要点：
 * 1. 零常驻 broker、零外部数据库：全部状态落盘于 `meta.json` + 追加式 `events.jsonl` + `<worker>.stderr.log`；
 * 2. 短临界区锁（`wx` 锁文件 + 死进程/超时锁自动回收）保护并发容量检查、worker 登记与双 PID 状态修复；
 * 3. 读取 `.trellis/config.yaml` 的 `channel` 与 `red_team` 极简配置段，缺省回退安全默认值。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertOrdinaryProjectRoot, atomicWriteFile } from "../sync/hash.js";
import { isPidAlive, killProcessTreeSync } from "./process-tree.js";

const CHANNELS_REL = ".trellis/.runtime/channels";
const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;

/** 默认频道与红队配置。 */
export const DEFAULT_CHANNEL_CONFIG = Object.freeze({
  stallTimeoutSec: 120,
  hardTimeoutSec: 600,
  idleTimeoutSec: 900,
  maxLiveWorkers: 4,
});

export const DEFAULT_RED_TEAM_CONFIG = Object.freeze({
  transport: "headless",
  maxRounds: 2,
  byHost: Object.freeze({
    claude: Object.freeze({ primary: "codex", fallback: "claude", model: null }),
    codex: Object.freeze({ primary: "claude", fallback: "codex", model: null }),
  }),
});

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseScalar(raw) {
  const cleaned = raw.replace(/\s+#.*$/, "").trim();
  if (!cleaned || cleaned === "null" || cleaned === "~") return null;
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (/^-?\d+$/.test(cleaned)) return Number.parseInt(cleaned, 10);
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
}

/**
 * 从 `.trellis/config.yaml` 解析 `channel` 与 `red_team` 极简配置段（零外部 YAML 依赖）。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{channel:object,redTeam:object}} 合并默认值的配置对象
 */
export function readChannelAndRedTeamConfig(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const channel = { ...DEFAULT_CHANNEL_CONFIG };
  const redTeam = {
    transport: DEFAULT_RED_TEAM_CONFIG.transport,
    maxRounds: DEFAULT_RED_TEAM_CONFIG.maxRounds,
    byHost: {
      claude: { ...DEFAULT_RED_TEAM_CONFIG.byHost.claude },
      codex: { ...DEFAULT_RED_TEAM_CONFIG.byHost.codex },
    },
  };

  const configPath = path.join(realRoot, ".trellis", "config.yaml");
  if (!fs.existsSync(configPath)) return { channel, redTeam };

  const lines = fs.readFileSync(configPath, "utf8").replace(/\r\n/g, "\n").split("\n");
  let topSection = null;
  let subSection = null;
  let hostKey = null;

  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const kv = line.trim().match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;

    if (indent === 0) {
      topSection = key;
      subSection = null;
      hostKey = null;
      continue;
    }
    if (topSection === "channel" && indent >= 2) {
      const val = parseScalar(rawVal);
      if (key === "stall_timeout_sec" && Number.isInteger(val) && val > 0) channel.stallTimeoutSec = val;
      if (key === "hard_timeout_sec" && Number.isInteger(val) && val > 0) channel.hardTimeoutSec = val;
      if (key === "idle_timeout_sec" && Number.isInteger(val) && val > 0) channel.idleTimeoutSec = val;
      if (key === "max_live_workers" && Number.isInteger(val) && val > 0) channel.maxLiveWorkers = val;
    } else if (topSection === "red_team") {
      if (indent === 2) {
        if (key === "transport") {
          const val = parseScalar(rawVal);
          if (val === "tui" || val === "headless") redTeam.transport = val;
        } else if (key === "max_rounds") {
          const val = parseScalar(rawVal);
          if (Number.isInteger(val) && val > 0) redTeam.maxRounds = val;
        }
        subSection = key;
        hostKey = null;
      } else if (subSection === "by_host" && indent === 4) {
        hostKey = key;
        if (!redTeam.byHost[hostKey]) {
          redTeam.byHost[hostKey] = { primary: null, fallback: null, model: null };
        }
      } else if (subSection === "by_host" && hostKey && indent >= 6) {
        const val = parseScalar(rawVal);
        if (key === "primary" && typeof val === "string") redTeam.byHost[hostKey].primary = val;
        if (key === "fallback" && typeof val === "string") redTeam.byHost[hostKey].fallback = val;
        if (key === "model") redTeam.byHost[hostKey].model = typeof val === "string" && val ? val : null;
      }
    }
  }

  return { channel, redTeam };
}

/**
 * 校验频道 ID 格式合法性（防路径穿越）。
 *
 * @param {string} channelId 频道 ID
 * @returns {string} 校验通过的频道 ID
 */
export function assertValidChannelId(channelId) {
  if (typeof channelId !== "string" || !CHANNEL_ID_RE.test(channelId)) {
    throw new Error(`非法频道 ID:${channelId}`);
  }
  return channelId;
}

/**
 * 校验 worker 名称格式合法性。
 *
 * @param {string} name worker 名称
 * @returns {string} 校验通过的名称
 */
export function assertValidWorkerName(name) {
  if (typeof name !== "string" || !WORKER_NAME_RE.test(name)) {
    throw new Error(`非法 worker 名称:${name}`);
  }
  return name;
}

export function getChannelsRoot(realRoot) {
  return path.join(realRoot, ...CHANNELS_REL.split("/"));
}

export function getChannelDir(realRoot, channelId) {
  return path.join(getChannelsRoot(realRoot), assertValidChannelId(channelId));
}

export function getChannelMetaPath(realRoot, channelId) {
  return path.join(getChannelDir(realRoot, channelId), "meta.json");
}

export function getChannelEventsPath(realRoot, channelId) {
  return path.join(getChannelDir(realRoot, channelId), "events.jsonl");
}

export function getWorkerStderrPath(realRoot, channelId, workerName) {
  return path.join(getChannelDir(realRoot, channelId), `${assertValidWorkerName(workerName)}.stderr.log`);
}

/**
 * 在项目级短临界区互斥锁内执行同步回调（用于容量检查、登记与元数据状态修复）。
 *
 * @template T
 * @param {string} realRoot 项目根规范路径
 * @param {() => T} fn 临界区逻辑
 * @param {{timeoutMs?:number,staleMs?:number}} [options] 锁选项
 * @returns {T} 回调返回值
 */
export function withChannelLock(realRoot, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 4000;
  const staleMs = options.staleMs ?? 15000;
  const root = getChannelsRoot(realRoot);
  fs.mkdirSync(root, { recursive: true });
  const lockPath = path.join(root, ".lock");
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        const dead = raw?.pid && !isPidAlive(raw.pid);
        const expired = typeof raw?.ts === "number" && (Date.now() - raw.ts) > staleMs;
        if (dead || expired) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // 锁文件可能正在写入或已释放，稍后重试。
      }
      sleepSync(20);
    }
  }
  if (!acquired) {
    throw new Error(`获取频道互斥锁超时:${lockPath}`);
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 忽略清理竞争。
    }
  }
}

/**
 * 追加一条结构化事件到频道 `events.jsonl`。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} channelId 频道 ID
 * @param {object} event 事件负载
 * @returns {object} 带时间戳与 channelId 的完整事件
 */
export function appendChannelEvent(realRoot, channelId, event) {
  const dir = getChannelDir(realRoot, channelId);
  fs.mkdirSync(dir, { recursive: true });
  const full = {
    ts: new Date().toISOString(),
    channelId,
    ...event,
  };
  fs.appendFileSync(getChannelEventsPath(realRoot, channelId), `${JSON.stringify(full)}\n`, "utf8");
  return full;
}

/**
 * 读取频道事件流（可选从指定字节偏移或行号增量读取）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} channelId 频道 ID
 * @param {{afterLine?:number}} [options] 读取选项
 * @returns {{events:object[],totalLines:number}} 事件列表与总行数
 */
export function readChannelEvents(realRoot, channelId, options = {}) {
  const eventsPath = getChannelEventsPath(realRoot, channelId);
  if (!fs.existsSync(eventsPath)) return { events: [], totalLines: 0 };
  const lines = fs.readFileSync(eventsPath, "utf8").split("\n").filter(Boolean);
  const start = Math.max(0, options.afterLine || 0);
  const events = [];
  for (let i = start; i < lines.length; i += 1) {
    try {
      events.push(JSON.parse(lines[i]));
    } catch {
      // 忽略尚未写完的尾行。
    }
  }
  return { events, totalLines: lines.length };
}

/**
 * 读取指定 worker 的 stderr 尾部若干行（供超时/崩溃诊断）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} channelId 频道 ID
 * @param {string} workerName worker 名称
 * @param {number} [maxLines] 最大返回行数
 * @returns {string} 尾部文本
 */
export function readWorkerStderrTail(realRoot, channelId, workerName, maxLines = 20) {
  const logPath = getWorkerStderrPath(realRoot, channelId, workerName);
  if (!fs.existsSync(logPath)) return "";
  const lines = fs.readFileSync(logPath, "utf8").replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  return lines.slice(-maxLines).join("\n");
}

function readMetaUnlocked(realRoot, channelId) {
  const metaPath = getChannelMetaPath(realRoot, channelId);
  if (!fs.existsSync(metaPath)) return null;
  return JSON.parse(fs.readFileSync(metaPath, "utf8"));
}

function writeMetaUnlocked(realRoot, channelId, meta) {
  atomicWriteFile(getChannelMetaPath(realRoot, channelId), `${JSON.stringify(meta, null, 2)}\n`, 0o600);
}

/**
 * 创建新频道目录与初始 `meta.json`。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{id?:string,ephemeral?:boolean}} [options] 频道选项
 * @returns {object} 创建后的频道元数据
 */
export function createChannelStore(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const channelId = options.id
    ? assertValidChannelId(options.id)
    : `ch-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

  return withChannelLock(realRoot, () => {
    const dir = getChannelDir(realRoot, channelId);
    if (fs.existsSync(getChannelMetaPath(realRoot, channelId))) {
      throw new Error(`频道已存在:${channelId}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const meta = {
      schemaVersion: 1,
      id: channelId,
      createdAt: new Date().toISOString(),
      ephemeral: options.ephemeral === true,
      projectRoot: realRoot,
      workers: {},
    };
    writeMetaUnlocked(realRoot, channelId, meta);
    return meta;
  });
}

function reconcileMetaUnlocked(realRoot, meta) {
  if (!meta?.workers) return false;
  let dirty = false;
  for (const [name, worker] of Object.entries(meta.workers)) {
    const runnerAlive = isPidAlive(worker.runnerPid);
    const providerAlive = isPidAlive(worker.providerPid);
    if (worker.state === "running" && !runnerAlive && !providerAlive) {
      worker.state = "crashed";
      worker.exitCode = 11;
      worker.finishedAt = new Date().toISOString();
      worker.error = worker.error || "worker 进程意外退出（幽灵 PID 已自动清理）";
      appendChannelEvent(realRoot, meta.id, {
        worker: name,
        type: "worker_exit",
        state: "crashed",
        exitCode: 11,
        reason: "ghost_pid",
      });
      dirty = true;
    }
  }
  if (dirty) writeMetaUnlocked(realRoot, meta.id, meta);
  return dirty;
}

/**
 * 读取并做双 PID 探活自修复后的频道元数据；不存在返回 null。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @returns {object|null} 频道元数据
 */
export function loadChannelMeta(projectRoot, channelId) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  return withChannelLock(realRoot, () => {
    const meta = readMetaUnlocked(realRoot, channelId);
    if (!meta) return null;
    reconcileMetaUnlocked(realRoot, meta);
    return meta;
  });
}

/**
 * 在互斥锁内原子更新频道内某 worker 的元数据字段。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {string} workerName worker 名称
 * @param {(worker:object|undefined, meta:object) => object} updater 更新器
 * @returns {object} 更新后的 worker 元数据
 */
export function updateWorkerMeta(projectRoot, channelId, workerName, updater) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  assertValidWorkerName(workerName);
  return withChannelLock(realRoot, () => {
    const meta = readMetaUnlocked(realRoot, channelId);
    if (!meta) throw new Error(`频道不存在:${channelId}`);
    const nextWorker = updater(meta.workers[workerName], meta);
    meta.workers[workerName] = nextWorker;
    writeMetaUnlocked(realRoot, channelId, meta);
    return nextWorker;
  });
}

/**
 * 列出项目内所有频道（顺带执行幽灵 PID 自清理，按创建时间倒序）。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {object[]} 频道元数据列表
 */
export function listChannelStores(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const root = getChannelsRoot(realRoot);
  if (!fs.existsSync(root)) return [];

  return withChannelLock(realRoot, () => {
    const items = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const meta = readMetaUnlocked(realRoot, entry.name);
      if (!meta) continue;
      reconcileMetaUnlocked(realRoot, meta);
      items.push(meta);
    }
    return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  });
}

function countLiveTuiStatusesUnlocked(channelsRoot) {
  if (!fs.existsSync(channelsRoot)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(channelsRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\.tui-status-[a-f0-9]+\.json$/.test(entry.name)) continue;
    const abs = path.join(channelsRoot, entry.name);
    try {
      const st = JSON.parse(fs.readFileSync(abs, "utf8"));
      const alive = (st.state === "starting" || st.state === "running")
        && (isPidAlive(st.ownerPid) || isPidAlive(st.pid));
      if (alive) {
        count += 1;
      } else {
        fs.rmSync(abs, { force: true });
      }
    } catch {
      // 忽略并发写入瞬间残缺的状态文件。
    }
  }
  return count;
}

/**
 * 为原版 TUI 红队（`--tui` / `transport: tui`）在短临界区互斥锁内原子申请并发槽位（与频道 worker 共享 `max_live_workers` 上限）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} statusFile 位于运行态目录的 `.tui-status-<id>.json` 路径
 * @param {string} provider Provider 名称
 * @param {{maxLiveWorkers?:number}} [limits] 限额覆写
 * @returns {void}
 */
export function reserveTuiSlot(projectRoot, statusFile, provider, limits = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const cfg = readChannelAndRedTeamConfig(realRoot).channel;
  const maxLive = limits.maxLiveWorkers ?? cfg.maxLiveWorkers;

  withChannelLock(realRoot, () => {
    const root = getChannelsRoot(realRoot);
    fs.mkdirSync(root, { recursive: true });
    let liveCount = countLiveTuiStatusesUnlocked(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const meta = readMetaUnlocked(realRoot, entry.name);
      if (!meta) continue;
      if (reconcileMetaUnlocked(realRoot, meta)) {
        writeMetaUnlocked(realRoot, entry.name, meta);
      }
      for (const w of Object.values(meta.workers || {})) {
        if (w.state === "running") liveCount += 1;
      }
    }
    if (liveCount >= maxLive) {
      throw new Error(`活跃 worker 数量已达上限（${maxLive}），请先等待完成或执行 ft channel kill 释放`);
    }
    fs.writeFileSync(
      statusFile,
      `${JSON.stringify({ ownerPid: process.pid, pid: null, state: "starting", provider })}\n`,
      "utf8",
    );
  });
}

/**
 * 原子检查全局活跃 worker 容量（OOM 守卫）并在锁内登记新 worker/轮次占位，防并发超发。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @param {string} workerName worker 名称
 * @param {object} initialWorker 初始 worker 元数据
 * @param {{maxLiveWorkers?:number,idleTimeoutSec?:number}} [limits] 限额覆写
 * @returns {object} 登记成功的 worker 元数据
 */
export function reserveWorkerSlot(projectRoot, channelId, workerName, initialWorker, limits = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  assertValidWorkerName(workerName);
  const cfg = readChannelAndRedTeamConfig(realRoot).channel;
  const maxLive = limits.maxLiveWorkers ?? cfg.maxLiveWorkers;
  const idleTimeoutMs = (limits.idleTimeoutSec ?? cfg.idleTimeoutSec) * 1000;

  return withChannelLock(realRoot, () => {
    const root = getChannelsRoot(realRoot);
    let liveCount = countLiveTuiStatusesUnlocked(root);
    const now = Date.now();

    if (fs.existsSync(root)) {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const meta = readMetaUnlocked(realRoot, entry.name);
        if (!meta) continue;
        reconcileMetaUnlocked(realRoot, meta);
        let changed = false;
        for (const [wName, w] of Object.entries(meta.workers || {})) {
          if (w.state !== "running") continue;
          const lastTs = Date.parse(w.lastEventAt || w.startedAt || meta.createdAt);
          // 清理超时空闲的僵尸 running worker。
          if (Number.isFinite(lastTs) && (now - lastTs) > idleTimeoutMs) {
            killProcessTreeSync(w.providerPid);
            killProcessTreeSync(w.runnerPid);
            w.state = "timed_out";
            w.exitCode = 125;
            w.finishedAt = new Date().toISOString();
            changed = true;
            continue;
          }
          if (!(entry.name === channelId && wName === workerName)) {
            liveCount += 1;
          }
        }
        if (changed) writeMetaUnlocked(realRoot, entry.name, meta);
      }
    }

    const targetMeta = readMetaUnlocked(realRoot, channelId);
    if (!targetMeta) throw new Error(`频道不存在:${channelId}`);
    const existing = targetMeta.workers[workerName];
    if (existing?.state === "running") {
      throw new Error(`worker ${workerName} 正在运行中，请先等待结束或执行 interrupt`);
    }
    if (initialWorker.state === "running" && liveCount >= maxLive) {
      throw new Error(`活跃 worker 已达上限（${liveCount}/${maxLive}），请先清理空闲频道（ft channel prune）`);
    }

    targetMeta.workers[workerName] = initialWorker;
    writeMetaUnlocked(realRoot, channelId, targetMeta);
    return initialWorker;
  });
}

/**
 * 清理已退出或过期的频道目录（正在运行的频道跳过，除非传入 `force`）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{all?:boolean,force?:boolean,olderThanSec?:number}} [options] 清理选项
 * @returns {{removed:string[],kept:string[]}} 清理结果
 */
export function pruneChannelStores(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const root = getChannelsRoot(realRoot);
  if (!fs.existsSync(root)) return { removed: [], kept: [] };
  const now = Date.now();
  const minAgeMs = (options.olderThanSec ?? 0) * 1000;

  return withChannelLock(realRoot, () => {
    const removed = [];
    const kept = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const meta = readMetaUnlocked(realRoot, entry.name);
      if (!meta) continue;
      reconcileMetaUnlocked(realRoot, meta);

      const hasRunning = Object.values(meta.workers || {}).some((w) => w.state === "running");
      if (hasRunning && !options.force) {
        kept.push(entry.name);
        continue;
      }
      const createdMs = Date.parse(meta.createdAt || "");
      const oldEnough = !minAgeMs || (Number.isFinite(createdMs) && (now - createdMs) >= minAgeMs);
      const shouldRemove = options.force || options.all || (meta.ephemeral && oldEnough) || (!hasRunning && oldEnough && minAgeMs > 0);
      if (!shouldRemove) {
        kept.push(entry.name);
        continue;
      }
      for (const w of Object.values(meta.workers || {})) {
        if (w.state === "running") {
          killProcessTreeSync(w.providerPid);
          killProcessTreeSync(w.runnerPid);
        }
      }
      fs.rmSync(getChannelDir(realRoot, entry.name), { recursive: true, force: true });
      removed.push(entry.name);
    }
    return { removed: removed.sort(), kept: kept.sort() };
  });
}

/**
 * 删除单个指定频道目录（用于 ephemeral 频道自动清理或 `kill` 后的彻底回收）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} channelId 频道 ID
 * @returns {void}
 */
export function deleteChannelStore(projectRoot, channelId) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertValidChannelId(channelId);
  withChannelLock(realRoot, () => {
    const dir = getChannelDir(realRoot, channelId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });
}

function getLastRedTeamPath(realRoot) {
  return path.join(getChannelsRoot(realRoot), ".last-red-team.json");
}

/**
 * 记录最近一次红队会话指针，供 `ft red-team --resume last` 与 `ft channel open --last` 多轮续接或接管。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{provider:string,model?:string|null,sessionId:string,mode?:string,verdict?:string|null}} record 会话摘要
 * @returns {void}
 */
export function saveLastRedTeamSession(projectRoot, record) {
  if (!record || !record.sessionId || !record.provider) return;
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const channelsRoot = getChannelsRoot(realRoot);
  fs.mkdirSync(channelsRoot, { recursive: true });
  const payload = {
    provider: record.provider,
    model: record.model || null,
    sessionId: record.sessionId,
    mode: record.mode || "diff",
    verdict: record.verdict || null,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(getLastRedTeamPath(realRoot), `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * 读取最近一次红队会话指针。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{provider:string,model:string|null,sessionId:string,mode:string,verdict:string|null,updatedAt:string}|null} 最近红队记录
 */
export function loadLastRedTeamSession(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const file = getLastRedTeamPath(realRoot);
  if (!fs.existsSync(file)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`最近红队会话记录损坏（${file}）:${error.message}`);
  }
  if (!data || typeof data.sessionId !== "string" || !data.sessionId || typeof data.provider !== "string" || !data.provider) {
    throw new Error(`最近红队会话记录格式无效（${file}）`);
  }
  return data;
}
