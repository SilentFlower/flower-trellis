/**
 * 红队与频道极简配置读取、最近红队会话记录与安全 Prompt 附件拼装。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertOrdinaryProjectRoot, atomicWriteFile, resolveSafeProjectPath } from "../sync/hash.js";

const RUNTIME_DIR_REL = ".trellis/.runtime/channels";
const LAST_RED_TEAM_FILE = ".last-red-team.json";

/** 默认频道超时与并发配置。 */
export const DEFAULT_CHANNEL_CONFIG = Object.freeze({
  stallTimeoutSec: 300,
  hardTimeoutSec: 600,
  idleTimeoutSec: 900,
  maxLiveWorkers: 4,
});

/** 默认红队路由与传输配置（`auto` = 有 `hc` 走后台原版 TUI，无 `hc` 降级 `headless`）。 */
export const DEFAULT_RED_TEAM_CONFIG = Object.freeze({
  transport: "auto",
  maxRounds: 2,
  byHost: Object.freeze({
    claude: Object.freeze({ primary: "codex", fallback: "claude", model: null, effort: null }),
    codex: Object.freeze({ primary: "claude", fallback: "codex", model: null, effort: null }),
  }),
});

function parseScalar(raw) {
  const trimmed = String(raw ?? "").trim();
  // 留空仅剩行尾注释（如 `effort:   # 可选：...`）时，主正则已吃掉冒号后空白，必须先拦截 `#` 开头整段注释。
  if (!trimmed || trimmed.startsWith("#")) return null;
  const cleaned = trimmed.replace(/\s+#.*$/, "").trim();
  if (!cleaned || cleaned === "null" || cleaned === "~") return null;
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (/^-?\d+$/.test(cleaned)) return Number.parseInt(cleaned, 10);
  if ((cleaned.startsWith("\"") && cleaned.endsWith("\"")) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
}

/**
 * 计算项目根路径的稳定短标签（用于 `hc --label ft_project=<tag>` 隔离多项目红队终端）。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {string} 10 位十六进制项目标识
 */
export function computeProjectTag(realRoot) {
  return crypto.createHash("sha256").update(String(realRoot || "")).digest("hex").slice(0, 10);
}

function parseDurationToSec(val) {
  if (Number.isInteger(val) && val > 0) return val;
  if (typeof val !== "string") return null;
  const m = val.trim().match(/^(\d+)\s*(s|m|h)$/i);
  if (!m) return null;
  const num = Number.parseInt(m[1], 10);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit === "h") return num * 3600;
  if (unit === "m") return num * 60;
  return num;
}

/**
 * 从 `.trellis/config.yaml` 解析 `channel` 与 `red_team` 极简配置段（零外部 YAML 依赖）。
 *
 * 兼容 0.6 遗留的 `channel.worker_guard.idle_timeout`（如 `5m`、`300s`）与 `max_live_workers`，
 * 新式 `idle_timeout_sec` 优先；若命中旧式键会在返回对象附带 `deprecatedKeys` 便于诊断。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{channel:object,redTeam:object,deprecatedKeys:string[]}} 合并默认值的配置对象
 */
export function readChannelAndRedTeamConfig(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const channel = { ...DEFAULT_CHANNEL_CONFIG };
  const deprecatedKeys = [];
  let hasExplicitIdleSec = false;
  const redTeam = {
    transport: DEFAULT_RED_TEAM_CONFIG.transport,
    maxRounds: DEFAULT_RED_TEAM_CONFIG.maxRounds,
    byHost: {
      claude: { ...DEFAULT_RED_TEAM_CONFIG.byHost.claude },
      codex: { ...DEFAULT_RED_TEAM_CONFIG.byHost.codex },
    },
  };

  const configPath = path.join(realRoot, ".trellis", "config.yaml");
  if (!fs.existsSync(configPath)) return { channel, redTeam, deprecatedKeys };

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
      if (indent === 2 && key === "worker_guard") {
        if (!deprecatedKeys.includes("channel.worker_guard")) deprecatedKeys.push("channel.worker_guard");
        subSection = "worker_guard";
        continue;
      }
      const val = parseScalar(rawVal);
      if (key === "stall_timeout_sec" && Number.isInteger(val) && val > 0) channel.stallTimeoutSec = val;
      if (key === "hard_timeout_sec" && Number.isInteger(val) && val > 0) channel.hardTimeoutSec = val;
      if (key === "idle_timeout_sec" && Number.isInteger(val) && val > 0) {
        channel.idleTimeoutSec = val;
        hasExplicitIdleSec = true;
      }
      if (key === "idle_timeout") {
        const legacyKey = subSection === "worker_guard" ? "channel.worker_guard.idle_timeout" : "channel.idle_timeout";
        if (!deprecatedKeys.includes(legacyKey)) deprecatedKeys.push(legacyKey);
        const parsedSec = parseDurationToSec(val);
        if (!hasExplicitIdleSec && parsedSec !== null) channel.idleTimeoutSec = parsedSec;
      }
      if (key === "max_live_workers" && Number.isInteger(val) && val > 0) channel.maxLiveWorkers = val;
    } else if (topSection === "red_team") {
      if (indent === 2) {
        if (key === "transport") {
          const val = parseScalar(rawVal);
          if (val === "auto" || val === "hc" || val === "tui" || val === "headless") redTeam.transport = val;
        } else if (key === "max_rounds") {
          const val = parseScalar(rawVal);
          if (Number.isInteger(val) && val > 0) redTeam.maxRounds = val;
        }
        subSection = key;
        hostKey = null;
      } else if (subSection === "by_host" && indent === 4) {
        hostKey = key;
        if (!redTeam.byHost[hostKey]) {
          redTeam.byHost[hostKey] = { primary: null, fallback: null, model: null, effort: null };
        }
      } else if (subSection === "by_host" && hostKey && indent >= 6) {
        const val = parseScalar(rawVal);
        if (key === "primary" && typeof val === "string") redTeam.byHost[hostKey].primary = val;
        if (key === "fallback" && typeof val === "string") redTeam.byHost[hostKey].fallback = val;
        if (key === "model") redTeam.byHost[hostKey].model = typeof val === "string" && val.trim() ? val.trim() : null;
        if (key === "effort") redTeam.byHost[hostKey].effort = typeof val === "string" && val.trim() ? val.trim() : null;
      }
    }
  }

  return { channel, redTeam, deprecatedKeys };
}

function getLastRedTeamPath(realRoot) {
  return path.join(realRoot, ...RUNTIME_DIR_REL.split("/"), LAST_RED_TEAM_FILE);
}

/**
 * 持久化最近一次红队审查的会话记录（供 `ftl red-team --resume last` 与 `ftl channel open --last` 使用）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{provider:string,model?:string|null,effort?:string|null,sessionId?:string|null,mode?:string,verdict?:string|null,terminalName?:string|null}} record 会话记录
 */
export function saveLastRedTeamSession(projectRoot, record) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  if (!record?.provider || (!record?.sessionId && !record?.terminalName)) return;
  const payload = {
    provider: record.provider,
    model: record.model || null,
    effort: record.effort || null,
    sessionId: record.sessionId || null,
    mode: record.mode || "diff",
    verdict: record.verdict || null,
    terminalName: record.terminalName || null,
    recordedAt: new Date().toISOString(),
  };
  atomicWriteFile(getLastRedTeamPath(realRoot), `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * 读取最近一次红队审查记录。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {{provider:string,model:string|null,effort?:string|null,sessionId:string|null,mode:string,verdict:string|null,terminalName:string|null,recordedAt:string}|null} 最近记录
 */
export function loadLastRedTeamSession(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const filePath = getLastRedTeamPath(realRoot);
  if (!fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!data?.provider || (!data?.sessionId && !data?.terminalName)) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * 将主提示词、项目内上下文文件（`--file`）与 Trellis JSONL 清单（`--jsonl`）装配为完整 Prompt。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{prompt?:string,files?:string[],jsonlFiles?:string[]}} [options] 装配选项
 * @returns {string} 完整 Prompt 文本
 */
export function assemblePrompt(realRoot, options = {}) {
  const sections = [];
  if (options.prompt && String(options.prompt).trim()) {
    sections.push(String(options.prompt).trim());
  }

  const filePaths = [];
  const seen = new Set();
  const addFile = (relPath) => {
    const clean = String(relPath || "").trim().replaceAll("\\", "/");
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    filePaths.push(clean);
  };

  for (const f of options.files || []) addFile(f);
  for (const jf of options.jsonlFiles || []) {
    const absJsonl = resolveSafeProjectPath(realRoot, jf);
    if (!fs.existsSync(absJsonl)) throw new Error(`JSONL 上下文清单不存在:${jf}`);
    for (const rawLine of fs.readFileSync(absJsonl, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.file) addFile(entry.file);
    }
  }

  for (const rel of filePaths) {
    const abs = resolveSafeProjectPath(realRoot, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`上下文文件不存在:${rel}`);
    }
    const content = fs.readFileSync(abs, "utf8");
    sections.push(`--- File: ${rel} ---\n${content}`);
  }

  return sections.join("\n\n").trim();
}
