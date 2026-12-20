import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CHANNEL_CONFIG } from "../core/channel/config.js";

/** 1.0 `.trellis/config.yaml` 用户本地配置保留白名单（保留 `session_auto_commit` 仅用于 0.6 迁移无损兼容，避免误报未知顶层键归档告警）。 */
export const V1_PRESERVED_TOP_LEVEL_KEYS = Object.freeze([
  "packages",
  "default_package",
  "red_team",
  "channel",
  "session_auto_commit",
]);

/**
 * flower-trellis 在 update 前后需要保留的项目本地配置 key。
 *
 * 这些字段描述目标项目自身结构,不是 Trellis 模板默认值;用户在上游冲突菜单里选择
 * "Apply Overwrite to all" 时,它们最容易被整文件模板覆盖。
 */
const PRESERVED_TOP_LEVEL_KEYS = [
  ...V1_PRESERVED_TOP_LEVEL_KEYS,
  "confirmation_timeout",
];

/** 返回目标项目 `.trellis/config.yaml` 路径。 */
function configPath(target) {
  return path.join(target, ".trellis", "config.yaml");
}

/** 返回一行开头的空白缩进。 */
function leadingWhitespace(line) {
  return line.match(/^\s*/)?.[0] || "";
}

/** 返回一行是否是未注释的顶层 YAML key，并提取去引号后的 key 名。 */
function parseTopLevelKeyName(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || leadingWhitespace(line)) return null;
  const match = trimmed.match(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^:#\s][^:#]*?))\s*:/);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? "").trim() || null;
}

/**
 * 列出 YAML 文本中全部未注释的顶层配置键（按出现顺序去重）。
 *
 * @param {string} content YAML 文本
 * @returns {string[]} 顶层键列表
 */
export function listTopLevelKeys(content) {
  const keys = [];
  const seen = new Set();
  for (const line of splitYamlLines(String(content || ""))) {
    const key = parseTopLevelKeyName(line);
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/** 判断一行是否是未注释的顶层 YAML key（支持裸键及单/双引号键）。 */
function isTopLevelKey(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || leadingWhitespace(line)) return false;
  return /^(?:"[^"\r\n]+"|'[^'\r\n]+'|[^:#\s][^:#]*)\s*:/.test(trimmed);
}

/** 转义正则中的特殊字符。 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 判断一行是否是指定的未注释顶层 YAML key（支持 `key:`、`"key":`、`'key':`）。 */
function isNamedTopLevelKey(line, key) {
  const trimmed = line.trim();
  const escaped = escapeRegExp(key);
  return isTopLevelKey(line) && new RegExp(`^(?:${escaped}|"${escaped}"|'${escaped}')\\s*:`).test(trimmed);
}

/** 找到指定顶层 key 的行号。 */
function findBlockStart(lines, key) {
  return lines.findIndex((line) => isNamedTopLevelKey(line, key));
}

/** 找到紧贴顶层 key 的注释块起点,只向上吸收连续顶层注释。 */
function findAttachedBlockStart(lines, start) {
  for (let i = start - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (trimmed === "") return i + 1;
    if (leadingWhitespace(lines[i]) || !trimmed.startsWith("#")) return i + 1;
  }
  return 0;
}

/** 找到 YAML 顶层块结束位置。 */
function findTopLevelBlockEnd(lines, start) {
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isTopLevelKey(lines[i])) return i;
  }
  return lines.length;
}

/** 判断一行是否是块末尾可留给后续模板段落的分隔注释或空行。 */
function isDetachedTrailingLine(line) {
  const trimmed = line.trim();
  return trimmed === "" || (!leadingWhitespace(line) && trimmed.startsWith("#"));
}

/** 去掉块末尾的顶层分隔注释/空行,避免替换时吃掉下一个模板段落的说明。 */
function trimDetachedTrailingLines(lines, start, end) {
  let nextEnd = end;
  while (nextEnd > start + 1 && isDetachedTrailingLine(lines[nextEnd - 1])) {
    nextEnd -= 1;
  }
  return nextEnd;
}

/** 把文件内容拆成统一换行的行数组。 */
function splitYamlLines(content) {
  const normalized = content.replace(/\r\n/g, "\n");
  return normalized.length === 0
    ? []
    : normalized.replace(/\n$/, "").split("\n");
}

/** 从 YAML 文本中提取指定顶层块。 */
function extractTopLevelBlock(content, key) {
  const lines = splitYamlLines(content);
  const start = findBlockStart(lines, key);
  if (start === -1) return null;

  const attachedStart = findAttachedBlockStart(lines, start);
  const rawEnd = findTopLevelBlockEnd(lines, start);
  const end = trimDetachedTrailingLines(lines, start, rawEnd);
  const text = lines.slice(attachedStart, end).join("\n");
  return text ? { key, text } : null;
}

/** 去除行内 YAML 注释（保留引号内的 `#`）并剥离外层单/双引号。 */
function parseYamlScalarValue(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith("\"") || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (quote === "\"" && ch === "\\" && i + 1 < trimmed.length) {
        out += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) break;
      out += ch;
    }
    return out.trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/**
 * 读取项目 `.trellis/config.yaml` 中声明的 `packages` 列表（零外部 YAML 依赖）。
 *
 * 为什么独立解析而非引入完整 YAML 依赖：
 * 1.0 运行时（`ftl spec lint` / `ftl spec find` / `ftl red-team` 指纹）保持纯 Node.js 零外包依赖，
 * 只需稳定提取 `packages.<name>.path / type / git` 即可支持多仓与 Git Submodule 边界解析。
 *
 * @param {string} target 目标项目根目录
 * @returns {Array<{name: string, path: string, type: string|null, git: boolean}>} 已规范化的包声明列表
 */
export function readConfiguredPackages(target) {
  const file = configPath(target);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return [];

  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }

  const lines = splitYamlLines(content);
  const start = findBlockStart(lines, "packages");
  if (start === -1) return [];
  const end = findTopLevelBlockEnd(lines, start);

  const entries = [];
  let pkgIndent = null;
  let current = null;

  for (let i = start + 1; i < end; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = leadingWhitespace(line).length;
    if (indent === 0) break;
    if (pkgIndent === null) pkgIndent = indent;

    if (indent === pkgIndent) {
      const match = trimmed.match(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^:#\s][^:#]*?))\s*:\s*(.*)$/);
      if (!match) {
        current = null;
        continue;
      }
      const name = (match[1] || match[2] || match[3] || "").trim();
      if (!name) {
        current = null;
        continue;
      }
      const rest = match[4].trim();
      current = { name, path: "", type: null, git: false };
      entries.push(current);

      if (rest.startsWith("{") && rest.includes("}")) {
        const inner = rest.slice(1, rest.lastIndexOf("}"));
        for (const pair of inner.split(",")) {
          const kv = pair.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
          if (!kv) continue;
          const k = kv[1].toLowerCase();
          const v = parseYamlScalarValue(kv[2]);
          if (k === "path") current.path = v;
          else if (k === "type") current.type = v || null;
          else if (k === "git") current.git = /^(?:true|yes|1)$/i.test(v);
        }
      } else {
        const scalar = parseYamlScalarValue(rest);
        if (scalar) current.path = scalar;
      }
      continue;
    }

    if (indent > pkgIndent && current) {
      const propMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!propMatch) continue;
      const key = propMatch[1].toLowerCase();
      const val = parseYamlScalarValue(propMatch[2]);
      if (key === "path") current.path = val;
      else if (key === "type") current.type = val || null;
      else if (key === "git") current.git = /^(?:true|yes|1)$/i.test(val);
    }
  }

  return entries
    .map((entry) => {
      const rel = (entry.path || entry.name)
        .replaceAll("\\", "/")
        .replace(/^\.\//, "")
        .replace(/\/+$/, "");
      return {
        name: entry.name,
        path: rel,
        type: entry.type,
        git: entry.git,
      };
    })
    .filter((entry) => Boolean(entry.path) && !path.isAbsolute(entry.path) && !entry.path.split("/").includes(".."));
}

/** 在行数组中替换或追加指定顶层块。 */
function replaceOrAppendTopLevelBlock(lines, key, text) {
  const blockLines = text.split("\n");
  const start = findBlockStart(lines, key);

  if (start === -1) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(...blockLines);
    return true;
  }

  const attachedStart = findAttachedBlockStart(lines, start);
  const rawEnd = findTopLevelBlockEnd(lines, start);
  const end = trimDetachedTrailingLines(lines, start, rawEnd);
  const current = lines.slice(attachedStart, end).join("\n");
  if (current === text) return false;

  lines.splice(attachedStart, end - attachedStart, ...blockLines);
  return true;
}

function parseLegacyDurationToPositiveSec(raw) {
  const cleaned = parseYamlScalarValue(raw);
  if (!cleaned) return null;
  if (/^[1-9]\d*$/.test(cleaned)) {
    return Number.parseInt(cleaned, 10);
  }
  const match = cleaned.match(/^([1-9]\d*)\s*(s|m|h)$/i);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (unit === "h") return num * 3600;
  if (unit === "m") return num * 60;
  return num;
}

/**
 * 将纯 0.6 遗留的 `channel.worker_guard` 段落无损规整为 1.0 四键格式。
 *
 * 仅当 `channel:` 下除注释/空行外严格只含 `worker_guard` 及其正整数 `idle_timeout` /
 * `max_live_workers` 时执行规整；若含 `0` 禁用值、`trusted_context_dirs`、
 * `auto_trust_trellis_symlinks`、已有 1.0 键或任意未知键，立即 fail-closed 原样保留。
 *
 * @param {string} blockText 提取出的 `channel` 顶层 YAML 块（可含前置注释）
 * @returns {{normalized:boolean,text:string}} 规整结果
 */
export function normalizeLegacyChannelBlock(blockText) {
  const lines = splitYamlLines(String(blockText || ""));
  let channelSeen = false;
  let workerGuardIndent = null;
  let guardChildIndent = null;
  let idleTimeoutSec = null;
  let maxLiveWorkers = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = leadingWhitespace(line).length;

    if (!channelSeen) {
      if (indent !== 0 || !isNamedTopLevelKey(line, "channel")) {
        return { normalized: false, text: blockText };
      }
      const afterColon = trimmed.slice(trimmed.indexOf(":") + 1);
      if (parseYamlScalarValue(afterColon)) {
        return { normalized: false, text: blockText };
      }
      channelSeen = true;
      continue;
    }

    if (indent === 0) return { normalized: false, text: blockText };

    if (workerGuardIndent === null) {
      const m = trimmed.match(/^(?:"worker_guard"|'worker_guard'|worker_guard)\s*:(.*)$/);
      if (!m || parseYamlScalarValue(m[1])) {
        return { normalized: false, text: blockText };
      }
      workerGuardIndent = indent;
      continue;
    }

    if (indent <= workerGuardIndent) {
      return { normalized: false, text: blockText };
    }
    if (guardChildIndent === null) {
      guardChildIndent = indent;
    } else if (indent !== guardChildIndent) {
      return { normalized: false, text: blockText };
    }

    const kv = trimmed.match(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))\s*:\s*(.*)$/);
    if (!kv) return { normalized: false, text: blockText };
    const key = kv[1] ?? kv[2] ?? kv[3];
    const rawVal = kv[4];
    if (key === "idle_timeout") {
      if (idleTimeoutSec !== null) return { normalized: false, text: blockText };
      const parsed = parseLegacyDurationToPositiveSec(rawVal);
      if (parsed === null) return { normalized: false, text: blockText };
      idleTimeoutSec = parsed;
    } else if (key === "max_live_workers") {
      if (maxLiveWorkers !== null) return { normalized: false, text: blockText };
      const scalar = parseYamlScalarValue(rawVal);
      if (!/^[1-9]\d*$/.test(scalar)) return { normalized: false, text: blockText };
      maxLiveWorkers = Number.parseInt(scalar, 10);
    } else {
      return { normalized: false, text: blockText };
    }
  }

  if (!channelSeen || workerGuardIndent === null || (idleTimeoutSec === null && maxLiveWorkers === null)) {
    return { normalized: false, text: blockText };
  }

  const idleSec = idleTimeoutSec ?? DEFAULT_CHANNEL_CONFIG.idleTimeoutSec;
  const maxWorkers = maxLiveWorkers ?? DEFAULT_CHANNEL_CONFIG.maxLiveWorkers;

  return {
    normalized: true,
    text: [
      "channel:",
      `  stall_timeout_sec: ${DEFAULT_CHANNEL_CONFIG.stallTimeoutSec}`,
      `  hard_timeout_sec: ${DEFAULT_CHANNEL_CONFIG.hardTimeoutSec}`,
      `  idle_timeout_sec: ${idleSec}`,
      `  max_live_workers: ${maxWorkers}`,
    ].join("\n"),
  };
}

/**
 * 捕获目标项目 `.trellis/config.yaml` 中需要在 update 后保留的本地配置块。
 *
 * @param {string} target 目标项目根目录
 * @param {{keys?:readonly string[],normalizeLegacyChannel?:boolean}} [options] 可选保留键白名单与旧 `channel.worker_guard` 规整开关
 * @returns {{entries: Array<{key: string, text: string}>, migratedKeys: string[]}} 配置保护快照
 */
export function captureConfigPreserveSnapshot(target, options = {}) {
  const file = configPath(target);
  if (!fs.existsSync(file)) return { entries: [], migratedKeys: [] };

  const keys = Array.isArray(options.keys) && options.keys.length > 0
    ? options.keys
    : PRESERVED_TOP_LEVEL_KEYS;
  try {
    const content = fs.readFileSync(file, "utf8");
    const migratedKeys = [];
    const entries = keys
      .map((key) => {
        const extracted = extractTopLevelBlock(content, key);
        if (!extracted) return null;
        if (options.normalizeLegacyChannel === true && key === "channel") {
          const normalized = normalizeLegacyChannelBlock(extracted.text);
          if (normalized.normalized) {
            migratedKeys.push("channel.worker_guard");
            return { key, text: normalized.text };
          }
        }
        return extracted;
      })
      .filter(Boolean);
    return { entries, migratedKeys };
  } catch {
    return { entries: [], migratedKeys: [] };
  }
}

/**
 * 把 update 前捕获的本地配置块恢复到当前 `.trellis/config.yaml`。
 *
 * 只替换或追加白名单顶层块,避免用旧配置整文件覆盖模板新增段落。
 *
 * @param {string} target 目标项目根目录
 * @param {{entries?: Array<{key: string, text: string}>}|null} snapshot 配置保护快照
 * @param {{keys?:readonly string[],strict?:boolean}} [options] 可选允许恢复键白名单与严格抛错开关
 * @returns {{restored: boolean, keys: string[]}} 是否写入以及被恢复的 key
 */
export function restoreConfigPreserveSnapshot(target, snapshot, options = {}) {
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  if (entries.length === 0) return { restored: false, keys: [] };

  const file = configPath(target);
  if (!fs.existsSync(file)) return { restored: false, keys: [] };

  const allowedKeys = Array.isArray(options.keys) && options.keys.length > 0
    ? options.keys
    : PRESERVED_TOP_LEVEL_KEYS;
  try {
    const current = fs.readFileSync(file, "utf8");
    const lines = splitYamlLines(current);
    const restoredKeys = [];

    for (const entry of entries) {
      if (!entry || !allowedKeys.includes(entry.key) || typeof entry.text !== "string") {
        continue;
      }
      if (replaceOrAppendTopLevelBlock(lines, entry.key, entry.text)) {
        restoredKeys.push(entry.key);
      }
    }

    if (restoredKeys.length === 0) return { restored: false, keys: [] };

    const desired = lines.join("\n") + (lines.length > 0 ? "\n" : "");
    if (desired === current) return { restored: false, keys: [] };

    fs.writeFileSync(file, desired);
    return { restored: true, keys: restoredKeys };
  } catch (error) {
    if (options.strict === true) throw error;
    return { restored: false, keys: [] };
  }
}
