/**
 * Flower Trellis 1.0 净室跨会话轻量记忆检索引擎（`ftl mem`）。
 *
 * 设计要点（纯 Node.js、零数据库、零外部依赖）：
 * 1. `search`：扫描 `.trellis/{workspace,tasks,spec}/` 文档，支持 `--scope`、`--since <YYYY-MM-DD>`、
 *    `--include-git`（Git 提交历史）与 `--include-sessions`（严格按当前项目路径隔离的 Claude/Codex 本地 JSONL 会话）；
 * 2. `sessions` / `show`：列出当前项目近期 Claude/Codex 会话，并清洗工具调用与系统样板后还原干净对话上下文
 *    （适配 `/compact` 压缩过的 append-only 长会话，流式分块读取零整文件 OOM 风险）；
 * 3. `recent`：汇总近期 workspace 笔记、任务文档与最近提交时间线；
 * 4. `note`：向 `.trellis/workspace/<developer>/notes.md` 追加带 ISO 日期的轻量技术决策记录。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readGitDeveloper } from "../../lib/developer.js";
import { assertOrdinaryProjectRoot, canonicalRealpath, resolveSafeProjectPath } from "../sync/hash.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STREAM_CHUNK_BYTES = 256 * 1024;
const HEADER_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_SEARCH_SESSIONS = 40;
const DEFAULT_SHOW_LIMIT = 30;
const DEFAULT_SHOW_CONTEXT = 4;
const DEFAULT_SHOW_MAX_CHARS = 2000;
const SESSION_PREVIEW_MAX_LINES = 500;

const CLAUDE_SKIP_TYPE_MARKERS = [
  '"type":"attachment"',
  '"type":"file-history-snapshot"',
  '"type":"file-history-delta"',
  '"type":"last-prompt"',
  '"type":"mode"',
  '"type":"permission-mode"',
  '"type":"atis-latch"',
  '"type":"queue-operation"',
  '"type":"progress"',
];

const CODEX_BOILERPLATE_PREFIXES = [
  "# AGENTS.md instructions for ",
  "<environment_context>",
  "<INSTRUCTIONS>",
  "<permissions instructions>",
  "<collaboration_mode>",
  "<session-context>",
];

function parseSinceMs(since) {
  if (!since) return null;
  if (!DATE_RE.test(since)) {
    throw new Error(`--since 日期格式必须是 YYYY-MM-DD:${since}`);
  }
  const ms = Date.parse(`${since}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) throw new Error(`非法日期:${since}`);
  return ms;
}

function tokenizeQuery(query) {
  const cleaned = String(query || "").trim().toLowerCase();
  if (!cleaned) return { phrase: "", tokens: [] };
  const tokens = [...new Set(cleaned.split(/[\s,;:()[\]{}"'`]+/).filter((t) => t.length >= 1))];
  return { phrase: cleaned, tokens };
}

function scoreLine(lineLower, phrase, tokens) {
  if (!phrase) return 0;
  let score = 0;
  if (lineLower.includes(phrase)) score += 10;
  for (const token of tokens) {
    if (lineLower.includes(token)) score += 3;
  }
  return score;
}

function buildMatchSnippet(text, queryObj, maxLen = 220) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const lower = clean.toLowerCase();
  let matchIdx = queryObj?.phrase ? lower.indexOf(queryObj.phrase) : -1;
  if (matchIdx < 0 && Array.isArray(queryObj?.tokens)) {
    for (const token of queryObj.tokens) {
      const idx = lower.indexOf(token);
      if (idx >= 0 && (matchIdx < 0 || idx < matchIdx)) matchIdx = idx;
    }
  }
  if (matchIdx < 0 || matchIdx < Math.floor(maxLen * 0.6)) {
    return `${clean.slice(0, maxLen - 1)}…`;
  }
  const start = Math.max(0, matchIdx - Math.floor(maxLen * 0.35));
  const end = Math.min(clean.length, start + maxLen - 2);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function walkMarkdownFiles(realRoot, relBase, filterFn = null) {
  const absBase = path.join(realRoot, ...relBase.split("/"));
  if (!fs.existsSync(absBase) || !fs.statSync(absBase).isDirectory()) return [];
  const out = [];
  const walk = (absDir, relDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(absChild, relChild);
      else if (entry.isFile() && entry.name.endsWith(".md") && (!filterFn || filterFn(relChild, entry.name))) {
        out.push({ rel: relChild, abs: absChild });
      }
    }
  };
  walk(absBase, relBase);
  return out;
}

function collectScopedDocs(realRoot, scope) {
  const docs = [];
  if (scope === "all" || scope === "workspace") {
    for (const f of walkMarkdownFiles(realRoot, ".trellis/workspace")) {
      docs.push({ ...f, source: "workspace" });
    }
  }
  if (scope === "all" || scope === "tasks") {
    for (const f of walkMarkdownFiles(realRoot, ".trellis/tasks", (_, name) => name === "prd.md" || name === "design.md" || name === "notes.md")) {
      docs.push({ ...f, source: "tasks" });
    }
  }
  if (scope === "all" || scope === "spec") {
    for (const f of walkMarkdownFiles(realRoot, ".trellis/spec")) {
      docs.push({ ...f, source: "spec" });
    }
  }
  return docs;
}

function extractIsoDateMs(text) {
  const match = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function searchGitHistory(realRoot, queryObj, since, limit) {
  const args = ["log", "-n", "120", "--date=short", "--format=%H\t%ad\t%s"];
  if (since) args.push(`--since=${since}`);
  const res = spawnSync("git", args, { cwd: realRoot, encoding: "utf8", timeout: 5000, windowsHide: true });
  if (res.status !== 0 || !res.stdout) return [];

  const hits = [];
  for (const line of res.stdout.split(/\r?\n/).filter(Boolean)) {
    const [hash, date, ...subjectParts] = line.split("\t");
    const subject = subjectParts.join("\t");
    const score = scoreLine(subject.toLowerCase(), queryObj.phrase, queryObj.tokens);
    if (score <= 0) continue;
    hits.push({
      source: "git",
      path: `git:${hash.slice(0, 7)}`,
      line: 1,
      score,
      updatedAt: date,
      snippet: subject.trim(),
    });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function normalizePathForMatch(p) {
  let normalized = path.resolve(p);
  try {
    normalized = canonicalRealpath(normalized);
  } catch {
    // 目录可能已迁移或来自历史会话记录，退回 path.resolve。
  }
  const posix = normalized.replaceAll("\\", "/");
  return CASE_INSENSITIVE_FS ? posix.toLowerCase() : posix;
}

function encodeClaudeProjectDirName(realRoot) {
  // 实测对齐 Claude Code 2.x 编码规则：所有非 ASCII 字母数字字符均替换为 `-`。
  return String(realRoot || "").replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * 以固定 256 KB 分块逐行遍历大文件，避免将数十 MB 的已压缩 JSONL 整文件读入堆内存。
 *
 * @param {string} filePath 文件绝对路径
 * @param {(line:string, lineNo:number) => boolean|void} onLine 行回调，返回 `false` 时立即提前停止
 * @returns {void}
 */
function forEachFileLineSync(filePath, onLine) {
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let carry = Buffer.alloc(0);
  let lineNo = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      const slice = bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead);
      let start = 0;
      while (true) {
        const nl = slice.indexOf(10, start);
        if (nl === -1) {
          const rest = slice.subarray(start);
          carry = carry.length ? Buffer.concat([carry, rest]) : Buffer.from(rest);
          break;
        }
        lineNo += 1;
        let lineBuf = slice.subarray(start, nl);
        if (carry.length) {
          lineBuf = Buffer.concat([carry, lineBuf]);
          carry = Buffer.alloc(0);
        }
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 13) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        if (onLine(lineBuf.toString("utf8"), lineNo) === false) return;
        start = nl + 1;
      }
    }
    if (carry.length > 0) {
      lineNo += 1;
      const finalBuf = carry[carry.length - 1] === 13 ? carry.subarray(0, carry.length - 1) : carry;
      onLine(finalBuf.toString("utf8"), lineNo);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 有界读取文件首行（默认上限 256 KB），覆盖 Codex 内嵌 `base_instructions` 后的长 `session_meta` 行，
 * 使跨项目过滤可在不读取文件体的前提下毫秒级跳过非本仓会话。
 *
 * @param {string} filePath 文件绝对路径
 * @param {number} [maxBytes] 最大读取字节数
 * @returns {string} 首行文本
 */
function readFirstLineBoundedSync(filePath, maxBytes = HEADER_MAX_BYTES) {
  const fd = fs.openSync(filePath, "r");
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes));
  const parts = [];
  let offset = 0;
  try {
    while (offset < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - offset);
      const n = fs.readSync(fd, chunk, 0, toRead, offset);
      if (n <= 0) break;
      const nl = chunk.indexOf(10, 0);
      if (nl >= 0 && nl < n) {
        parts.push(Buffer.from(chunk.subarray(0, nl)));
        break;
      }
      parts.push(Buffer.from(chunk.subarray(0, n)));
      offset += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  const raw = Buffer.concat(parts).toString("utf8");
  return raw.endsWith("\r") ? raw.slice(0, -1) : raw;
}

function readCodexSessionHeader(filePath) {
  try {
    const firstLine = readFirstLineBoundedSync(filePath);
    if (!firstLine.trim()) return null;
    const obj = JSON.parse(firstLine);
    const cwd = obj.payload?.cwd || obj.cwd;
    if (typeof cwd !== "string" || !cwd.trim()) return null;
    return {
      cwd,
      id: typeof (obj.payload?.id || obj.payload?.session_id) === "string"
        ? (obj.payload.id || obj.payload.session_id)
        : null,
      timestamp: typeof (obj.payload?.timestamp || obj.timestamp) === "string"
        ? (obj.payload?.timestamp || obj.timestamp)
        : null,
    };
  } catch {
    return null;
  }
}

function isCodexBoilerplateText(text) {
  const trimmed = String(text || "").trimStart();
  if (!trimmed) return true;
  return CODEX_BOILERPLATE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function stripClaudeBoilerplate(text) {
  let cleaned = String(text || "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (!cleaned) return "";
  // 跳过 Claude 本地斜杠命令包装行（如 /compact 的 caveat 与 command-name 壳），避免污染首句摘要与检索结果。
  if (
    cleaned.startsWith("<local-command-caveat>")
    || cleaned.startsWith("<command-name>")
    || cleaned.startsWith("<local-command-stdout>")
    || cleaned.startsWith("<session-context>")
  ) {
    const stripped = cleaned
      .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
      .replace(/<command-name>[\s\S]*?<\/command-name>/g, "")
      .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
      .replace(/<command-args>[\s\S]*?<\/command-args>/g, "")
      .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
      .replace(/<session-context>[\s\S]*?<\/session-context>/g, "")
      .trim();
    cleaned = stripped;
  }
  return cleaned;
}

/**
 * 解析单条 Claude JSONL 记录，过滤工具载荷、系统元条目与默认重复的压缩摘要。
 *
 * @param {object} obj JSONL 单行对象
 * @param {{includeSummaries?:boolean,includeBoundaries?:boolean}} [options] 解析选项
 * @returns {{kind:"message"|"compact_summary"|"compact_boundary",role:string,text:string,timestamp:string|null}|null} 清洗后对话条目
 */
function parseClaudeDialogueEntry(obj, options = {}) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type === "system" && obj.subtype === "compact_boundary") {
    return options.includeBoundaries
      ? { kind: "compact_boundary", role: "system", text: "--- 会话已压缩 ---", timestamp: obj.timestamp || null }
      : null;
  }
  if (obj.type && obj.type !== "user" && obj.type !== "assistant") return null;
  if (obj.isMeta === true) return null;
  if (obj.isCompactSummary === true && !options.includeSummaries) return null;

  const parts = [];
  if (typeof obj.message?.content === "string") {
    parts.push(obj.message.content);
  } else if (Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (typeof block?.text === "string" && (!block.type || block.type === "text")) {
        parts.push(block.text);
      }
    }
  } else {
    if (typeof obj.text === "string") parts.push(obj.text);
    if (typeof obj.content === "string") parts.push(obj.content);
  }

  const text = stripClaudeBoilerplate(parts.join("\n"));
  if (!text) return null;

  const role = obj.type === "user" || obj.message?.role === "user"
    ? "user"
    : obj.type === "assistant" || obj.message?.role === "assistant"
      ? "assistant"
      : "message";

  return {
    kind: obj.isCompactSummary ? "compact_summary" : "message",
    role,
    text,
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : null,
  };
}

/**
 * 解析单条 Codex JSONL 记录，过滤 `developer` 系统提示、工具输出与 `AGENTS.md`/`<environment_context>` 注入样板。
 *
 * @param {object} obj JSONL 单行对象
 * @param {{includeBoundaries?:boolean}} [options] 解析选项
 * @returns {{kind:"message"|"compact_boundary",role:string,phase:string|null,text:string,timestamp:string|null}|null} 清洗后对话条目
 */
function parseCodexDialogueEntry(obj, options = {}) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type === "compacted") {
    return options.includeBoundaries
      ? { kind: "compact_boundary", role: "system", phase: null, text: "--- 会话已压缩 ---", timestamp: obj.timestamp || null }
      : null;
  }
  if (obj.type && obj.type !== "response_item") return null;
  if (obj.payload?.type && obj.payload.type !== "message") return null;
  if (obj.payload?.role === "developer" || obj.payload?.role === "system") return null;

  const parts = [];
  if (Array.isArray(obj.payload?.content)) {
    for (const block of obj.payload.content) {
      if (
        typeof block?.text === "string"
        && (!block.type || block.type === "input_text" || block.type === "output_text" || block.type === "text")
        && !isCodexBoilerplateText(block.text)
      ) {
        parts.push(block.text.trim());
      }
    }
  } else if (typeof obj.payload?.text === "string" && !isCodexBoilerplateText(obj.payload.text)) {
    parts.push(obj.payload.text.trim());
  }

  const text = parts.filter(Boolean).join("\n").trim();
  if (!text) return null;

  const role = obj.payload?.role === "user"
    ? "user"
    : obj.payload?.role === "assistant"
      ? "assistant"
      : "message";

  return {
    kind: "message",
    role,
    phase: typeof obj.payload?.phase === "string" ? obj.payload.phase : null,
    text,
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : null,
  };
}

function buildRootMatchSet(projectRoot, realRoot) {
  return new Set([normalizePathForMatch(realRoot), normalizePathForMatch(path.resolve(projectRoot))]);
}

function claudeSessionBelongsToProject(filePath, rootMatchSet) {
  let sawAnyCwd = false;
  let matched = false;
  forEachFileLineSync(filePath, (line, lineNo) => {
    if (lineNo > SESSION_PREVIEW_MAX_LINES) return false;
    if (!line || !line.includes('"cwd"')) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof obj.cwd !== "string" || !obj.cwd.trim()) return;
    sawAnyCwd = true;
    if (rootMatchSet.has(normalizePathForMatch(obj.cwd))) {
      matched = true;
      return false;
    }
  });
  // 若文件内显式携带了 cwd 但无一匹配当前项目（如 Claude 编码把 app-one 与 app_one 映射到同目录），严格拒绝串读；
  // 仅当整文件完全未携带 cwd 字段（最小合成/历史日志）时按目录归属放行。
  return !sawAnyCwd || matched;
}

function listClaudeProjectFiles(realRoot, sinceMs, env, rootMatchSet = null) {
  const claudeBase = env.FLOWER_MEM_CLAUDE_DIR || path.join(os.homedir(), ".claude", "projects");
  const claudeProjectDir = path.join(claudeBase, encodeClaudeProjectDirName(realRoot));
  if (!fs.existsSync(claudeProjectDir)) return [];
  let dirStat;
  try {
    dirStat = fs.statSync(claudeProjectDir);
  } catch {
    return [];
  }
  if (!dirStat.isDirectory()) return [];

  const files = [];
  for (const entry of fs.readdirSync(claudeProjectDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const abs = path.join(claudeProjectDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (sinceMs !== null && stat.mtimeMs < sinceMs) continue;
    if (rootMatchSet && !claudeSessionBelongsToProject(abs, rootMatchSet)) continue;
    files.push({
      provider: "claude",
      abs,
      file: entry.name,
      id: entry.name.slice(0, -".jsonl".length),
      pathRef: `claude:${entry.name}`,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
    });
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
}

function collectCodexRawFiles(sinceMs, env) {
  const codexBase = env.FLOWER_MEM_CODEX_DIR || path.join(os.homedir(), ".codex", "sessions");
  if (!fs.existsSync(codexBase)) return [];
  let baseStat;
  try {
    baseStat = fs.statSync(codexBase);
  } catch {
    return [];
  }
  if (!baseStat.isDirectory()) return [];

  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          continue;
        }
        if (sinceMs !== null && stat.mtimeMs < sinceMs) continue;
        files.push({ abs, file: entry.name, mtimeMs: stat.mtimeMs, sizeBytes: stat.size });
      }
    }
  };
  walk(codexBase);
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
}

function listCodexProjectFiles(rootMatchSet, sinceMs, env, maxMatched = Infinity) {
  const rawFiles = collectCodexRawFiles(sinceMs, env);
  const matched = [];
  let truncated = false;
  for (const item of rawFiles) {
    const header = readCodexSessionHeader(item.abs);
    if (!header || !rootMatchSet.has(normalizePathForMatch(header.cwd))) continue;
    if (matched.length >= maxMatched) {
      truncated = true;
      break;
    }
    matched.push({
      provider: "codex",
      abs: item.abs,
      file: item.file,
      id: header.id || item.file.slice(0, -".jsonl".length),
      pathRef: `codex:${item.file}`,
      mtimeMs: item.mtimeMs,
      sizeBytes: item.sizeBytes,
    });
  }
  return { files: matched, truncated };
}

function isSkippableClaudeRawLine(line, skipSystem = false) {
  // 真实对话行必然携带 `"message":`，仅对不含 `"message"` 的元数据行做快筛，避免正文恰好引用 JSON 字段时误跳过。
  if (line.includes('"message":') || line.includes('"message" :')) return false;
  for (const marker of CLAUDE_SKIP_TYPE_MARKERS) {
    if (line.includes(marker)) return true;
  }
  if (skipSystem && line.includes('"type":"system"')) return true;
  return false;
}

function canFastPreFilterTokens(queryObj) {
  return queryObj.tokens.length > 0 && queryObj.tokens.every((t) => !/[\\"]/.test(t));
}

function rawLineMightMatch(rawLine, queryObj, allowTokenPreFilter) {
  if (!allowTokenPreFilter) return true;
  // 若该行含 JSON Unicode 转义，跳过字面快筛以免漏检，交由 JSON.parse 精确判定。
  if (rawLine.includes("\\u")) return true;
  const lower = rawLine.toLowerCase();
  for (const token of queryObj.tokens) {
    if (lower.includes(token)) return true;
  }
  return false;
}

function searchLocalProviderSessions(projectRoot, realRoot, queryObj, sinceMs, limit, options = {}) {
  const env = options.env || process.env;
  const includeSummaries = options.includeSummaries === true;
  const maxSessions = options.maxSessions === 0 || options.maxSessions === Infinity
    ? Infinity
    : (Number.isInteger(options.maxSessions) && options.maxSessions > 0 ? options.maxSessions : DEFAULT_MAX_SEARCH_SESSIONS);
  const rootMatchSet = buildRootMatchSet(projectRoot, realRoot);
  const allowTokenPreFilter = canFastPreFilterTokens(queryObj);
  const hits = [];

  // 1. Claude 本地项目会话目录（流式分块扫描，完整覆盖已压缩长会话）
  const claudeFiles = listClaudeProjectFiles(realRoot, sinceMs, env, rootMatchSet);
  const claudeTarget = claudeFiles.slice(0, maxSessions);
  for (const fileInfo of claudeTarget) {
    forEachFileLineSync(fileInfo.abs, (line, lineNo) => {
      if (!line || isSkippableClaudeRawLine(line, true)) return;
      if (!rawLineMightMatch(line, queryObj, allowTokenPreFilter)) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      // 若记录显式携带 cwd，严格校验必须归属当前项目。
      if (typeof obj.cwd === "string" && !rootMatchSet.has(normalizePathForMatch(obj.cwd))) return;
      const entry = parseClaudeDialogueEntry(obj, { includeSummaries });
      if (!entry) return;
      const score = scoreLine(entry.text.toLowerCase(), queryObj.phrase, queryObj.tokens);
      if (score <= 0) return;
      const tsMs = entry.timestamp ? Date.parse(entry.timestamp) : fileInfo.mtimeMs;
      if (sinceMs !== null && Number.isFinite(tsMs) && tsMs < sinceMs) return;
      hits.push({
        source: "claude-session",
        path: fileInfo.pathRef,
        line: lineNo,
        score,
        updatedAt: new Date(Number.isFinite(tsMs) ? tsMs : fileInfo.mtimeMs).toISOString().slice(0, 10),
        snippet: buildMatchSnippet(entry.text, queryObj, 220),
      });
    });
  }

  // 2. Codex 本地会话目录（仅读首行 session_meta 过滤项目，再流式扫描正文）
  const codexRes = listCodexProjectFiles(rootMatchSet, sinceMs, env, maxSessions);
  for (const fileInfo of codexRes.files) {
    forEachFileLineSync(fileInfo.abs, (line, lineNo) => {
      if (!line) return;
      if (lineNo === 1 && line.includes('"session_meta"')) return;
      if (!line.includes('"content"') && !line.includes('"text"')) return;
      if (!rawLineMightMatch(line, queryObj, allowTokenPreFilter)) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      const entry = parseCodexDialogueEntry(obj);
      if (!entry) return;
      const score = scoreLine(entry.text.toLowerCase(), queryObj.phrase, queryObj.tokens);
      if (score <= 0) return;
      const tsMs = entry.timestamp ? Date.parse(entry.timestamp) : fileInfo.mtimeMs;
      if (sinceMs !== null && Number.isFinite(tsMs) && tsMs < sinceMs) return;
      hits.push({
        source: "codex-session",
        path: fileInfo.pathRef,
        line: lineNo,
        score,
        updatedAt: new Date(Number.isFinite(tsMs) ? tsMs : fileInfo.mtimeMs).toISOString().slice(0, 10),
        snippet: buildMatchSnippet(entry.text, queryObj, 220),
      });
    });
  }

  return {
    hits: hits.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit),
    sessionsMeta: {
      claude: { scanned: claudeTarget.length, truncated: claudeFiles.length > claudeTarget.length },
      codex: { scanned: codexRes.files.length, truncated: codexRes.truncated },
    },
  };
}

function readFirstUserPrompt(fileInfo, rootMatchSet) {
  let firstUserPrompt = "";
  forEachFileLineSync(fileInfo.abs, (line, lineNo) => {
    if (lineNo > SESSION_PREVIEW_MAX_LINES) return false;
    if (!line) return;
    if (fileInfo.provider === "claude") {
      if (isSkippableClaudeRawLine(line, true)) return;
    } else if (!line.includes('"content"') && !line.includes('"text"')) {
      return;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (fileInfo.provider === "claude" && typeof obj.cwd === "string" && !rootMatchSet.has(normalizePathForMatch(obj.cwd))) {
      return;
    }
    const entry = fileInfo.provider === "claude"
      ? parseClaudeDialogueEntry(obj, { includeSummaries: false })
      : parseCodexDialogueEntry(obj);
    if (!entry) return;
    if (entry.role === "user" || !firstUserPrompt) {
      const compact = entry.text.replace(/\s+/g, " ").trim().slice(0, 120);
      if (compact) {
        firstUserPrompt = compact;
        if (entry.role === "user") return false;
      }
    }
  });
  return firstUserPrompt;
}

/**
 * 列出当前项目近期的 Claude Code / Codex 本地会话清单（严格按当前项目隔离，零跨仓泄露）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{provider?:"all"|"claude"|"codex",limit?:number,since?:string,env?:NodeJS.ProcessEnv}} [options] 列表选项
 * @returns {{provider:string,since:string|null,total:number,sessions:Array<{provider:string,id:string,file:string,pathRef:string,updatedAt:string,sizeBytes:number,firstUserPrompt:string}>}} 会话列表
 */
export function listProjectSessions(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const provider = options.provider || "all";
  if (!["all", "claude", "codex"].includes(provider)) {
    throw new Error(`--provider 仅支持 all / claude / codex:${provider}`);
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
  const sinceMs = parseSinceMs(options.since);
  const env = options.env || process.env;
  const rootMatchSet = buildRootMatchSet(projectRoot, realRoot);

  const candidates = [];
  if (provider === "all" || provider === "claude") {
    candidates.push(...listClaudeProjectFiles(realRoot, sinceMs, env, rootMatchSet).slice(0, limit));
  }
  if (provider === "all" || provider === "codex") {
    candidates.push(...listCodexProjectFiles(rootMatchSet, sinceMs, env, limit).files);
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.pathRef.localeCompare(b.pathRef));
  const selected = candidates.slice(0, limit);

  return {
    provider,
    since: options.since || null,
    total: selected.length,
    sessions: selected.map((item) => ({
      provider: item.provider,
      id: item.id,
      file: item.file,
      pathRef: item.pathRef,
      updatedAt: new Date(item.mtimeMs).toISOString().slice(0, 10),
      sizeBytes: item.sizeBytes,
      firstUserPrompt: readFirstUserPrompt(item, rootMatchSet),
    })),
  };
}

function resolveProjectSessionFile(projectRoot, realRoot, sessionRef, env) {
  const raw = String(sessionRef || "").trim();
  if (!raw || raw.includes("..") || raw.includes("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new Error(`非法会话引用:${sessionRef}`);
  }
  let explicitProvider = null;
  let needle = raw;
  if (raw.startsWith("claude:")) {
    explicitProvider = "claude";
    needle = raw.slice("claude:".length);
  } else if (raw.startsWith("codex:")) {
    explicitProvider = "codex";
    needle = raw.slice("codex:".length);
  }
  if (!needle) throw new Error(`非法会话引用:${sessionRef}`);
  const needleLower = needle.toLowerCase();
  const rootMatchSet = buildRootMatchSet(projectRoot, realRoot);
  const matches = [];

  if (!explicitProvider || explicitProvider === "claude") {
    for (const item of listClaudeProjectFiles(realRoot, null, env, rootMatchSet)) {
      const fLow = item.file.toLowerCase();
      const idLow = item.id.toLowerCase();
      if (fLow === needleLower || idLow === needleLower || idLow.startsWith(needleLower)) {
        matches.push(item);
      }
    }
  }

  if (!explicitProvider || explicitProvider === "codex") {
    const rawCodex = collectCodexRawFiles(null, env);
    // 先按文件名 / UUID 子串快速筛选再校验首行 cwd，避免翻开上千个无关 Codex 文件。
    const fastCandidates = rawCodex.filter((item) => {
      const fLow = item.file.toLowerCase();
      const stem = fLow.slice(0, -".jsonl".length);
      return fLow === needleLower || stem === needleLower || stem.startsWith(needleLower) || stem.includes(needleLower);
    });
    for (const item of fastCandidates) {
      const header = readCodexSessionHeader(item.abs);
      if (!header || !rootMatchSet.has(normalizePathForMatch(header.cwd))) continue;
      matches.push({
        provider: "codex",
        abs: item.abs,
        file: item.file,
        id: header.id || item.file.slice(0, -".jsonl".length),
        pathRef: `codex:${item.file}`,
        mtimeMs: item.mtimeMs,
        sizeBytes: item.sizeBytes,
      });
    }
    // 文件名未包含 session id（如自定义文件名）时，回退按首行 session_meta.id 匹配本仓会话。
    if (matches.length === 0) {
      for (const item of rawCodex) {
        const header = readCodexSessionHeader(item.abs);
        if (!header || !rootMatchSet.has(normalizePathForMatch(header.cwd))) continue;
        const idLow = String(header.id || "").toLowerCase();
        if (idLow && (idLow === needleLower || idLow.startsWith(needleLower))) {
          matches.push({
            provider: "codex",
            abs: item.abs,
            file: item.file,
            id: header.id,
            pathRef: `codex:${item.file}`,
            mtimeMs: item.mtimeMs,
            sizeBytes: item.sizeBytes,
          });
        }
      }
    }
  }

  if (matches.length === 0) {
    throw new Error(`未在当前项目找到匹配的本地会话:${sessionRef}`);
  }
  const exact = matches.filter((m) => m.file.toLowerCase() === needleLower || m.id.toLowerCase() === needleLower);
  if (exact.length === 1) return exact[0];
  if (matches.length === 1) return matches[0];
  throw new Error(
    `会话引用匹配到多个会话，请提供更完整前缀:${matches.slice(0, 5).map((m) => m.pathRef).join(", ")}`,
  );
}

/**
 * 清洗并读取当前项目指定 Claude/Codex 会话的干净对话内容（过滤工具调用与系统样板，保留压缩边界与压缩前原文）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} sessionRef 会话引用（支持 `claude:<file>`、`codex:<file>`、session ID 或唯一前缀）
 * @param {{around?:number|null,context?:number,tail?:number|null,limit?:number,maxCharsPerTurn?:number,includeSummaries?:boolean,env?:NodeJS.ProcessEnv}} [options] 读取选项
 * @returns {{provider:string,id:string,file:string,pathRef:string,updatedAt:string,totalEntries:number,compactedCount:number,truncated:boolean,window:{mode:string,startIndex:number,endIndex:number},entries:Array<{line:number,role:string,kind:string,timestamp:string|null,text:string}>}} 清洗后的会话对话窗口
 */
export function readProjectSession(projectRoot, sessionRef, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const rootMatchSet = buildRootMatchSet(projectRoot, realRoot);
  const fileInfo = resolveProjectSessionFile(projectRoot, realRoot, sessionRef, env);
  const includeSummaries = options.includeSummaries === true;
  const maxChars = options.maxCharsPerTurn === 0
    ? 0
    : (Number.isInteger(options.maxCharsPerTurn) && options.maxCharsPerTurn > 0 ? options.maxCharsPerTurn : DEFAULT_SHOW_MAX_CHARS);

  const allEntries = [];
  let compactedCount = 0;

  forEachFileLineSync(fileInfo.abs, (line, lineNo) => {
    if (!line) return;
    if (fileInfo.provider === "claude") {
      if (isSkippableClaudeRawLine(line, false)) return;
    } else if (lineNo === 1 && line.includes('"session_meta"')) {
      return;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (fileInfo.provider === "claude") {
      if (typeof obj.cwd === "string" && !rootMatchSet.has(normalizePathForMatch(obj.cwd))) return;
      const entry = parseClaudeDialogueEntry(obj, { includeSummaries, includeBoundaries: true });
      if (!entry) return;
      if (entry.kind === "compact_boundary") compactedCount += 1;
      allEntries.push({
        line: lineNo,
        role: entry.role,
        kind: entry.kind,
        timestamp: entry.timestamp,
        text: entry.text,
      });
    } else {
      const entry = parseCodexDialogueEntry(obj, { includeBoundaries: true });
      if (!entry) return;
      if (entry.kind === "compact_boundary") compactedCount += 1;
      allEntries.push({
        line: lineNo,
        role: entry.role,
        kind: entry.kind,
        timestamp: entry.timestamp,
        text: entry.text,
      });
    }
  });

  let startIndex = 0;
  let endIndex = allEntries.length;
  let mode = "tail";

  if (Number.isInteger(options.around) && options.around > 0) {
    mode = "around";
    const ctx = Number.isInteger(options.context) && options.context >= 0 ? options.context : DEFAULT_SHOW_CONTEXT;
    let closestIdx = 0;
    let minDiff = Infinity;
    for (let i = 0; i < allEntries.length; i += 1) {
      const diff = Math.abs(allEntries[i].line - options.around);
      if (diff < minDiff) {
        minDiff = diff;
        closestIdx = i;
      }
    }
    startIndex = Math.max(0, closestIdx - ctx);
    endIndex = Math.min(allEntries.length, closestIdx + ctx + 1);
  } else if (Number.isInteger(options.tail) && options.tail > 0) {
    mode = "tail";
    startIndex = Math.max(0, allEntries.length - options.tail);
    endIndex = allEntries.length;
  } else {
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_SHOW_LIMIT;
    mode = allEntries.length > limit ? "tail" : "full";
    startIndex = Math.max(0, allEntries.length - limit);
    endIndex = allEntries.length;
  }

  const sliced = allEntries.slice(startIndex, endIndex).map((item) => {
    if (maxChars > 0 && item.text.length > maxChars) {
      return {
        ...item,
        text: `${item.text.slice(0, maxChars)}\n…[已截断，原长 ${item.text.length} 字符]`,
      };
    }
    return item;
  });

  return {
    provider: fileInfo.provider,
    id: fileInfo.id,
    file: fileInfo.file,
    pathRef: fileInfo.pathRef,
    updatedAt: new Date(fileInfo.mtimeMs).toISOString().slice(0, 10),
    totalEntries: allEntries.length,
    compactedCount,
    truncated: startIndex > 0 || endIndex < allEntries.length,
    window: { mode, startIndex, endIndex },
    entries: sliced,
  };
}

/**
 * 在项目文档、可选 Git 历史与本地会话中检索历史技术决策与上下文。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} query 检索关键词或短语
 * @param {{scope?:"all"|"workspace"|"tasks"|"spec",since?:string,limit?:number,includeGit?:boolean,includeSessions?:boolean,maxSessions?:number,includeSummaries?:boolean,env?:NodeJS.ProcessEnv}} [options] 检索选项
 * @returns {{query:string,scope:string,since:string|null,total:number,hits:Array<{source:string,path:string,line:number,score:number,updatedAt:string,snippet:string}>,sessionsMeta?:object}} 检索结果
 */
export function searchMemory(projectRoot, query, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const scope = options.scope || "all";
  if (!["all", "workspace", "tasks", "spec"].includes(scope)) {
    throw new Error(`--scope 仅支持 all / workspace / tasks / spec:${scope}`);
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
  const sinceMs = parseSinceMs(options.since);
  const queryObj = tokenizeQuery(query);
  if (!queryObj.phrase) {
    throw new Error("检索词不能为空");
  }

  const hits = [];
  for (const doc of collectScopedDocs(realRoot, scope)) {
    const stat = fs.statSync(doc.abs);
    const lines = fs.readFileSync(doc.abs, "utf8").replace(/\r\n/g, "\n").split("\n");
    let sectionDateMs = null;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^#{1,4}\s+/.test(line)) {
        const headingDate = extractIsoDateMs(line);
        if (headingDate !== null) sectionDateMs = headingDate;
      }
      const score = scoreLine(line.toLowerCase(), queryObj.phrase, queryObj.tokens);
      if (score <= 0) continue;

      const effectiveMs = extractIsoDateMs(line) ?? sectionDateMs ?? stat.mtimeMs;
      if (sinceMs !== null && effectiveMs < sinceMs) continue;

      hits.push({
        source: doc.source,
        path: doc.rel,
        line: i + 1,
        score,
        updatedAt: new Date(effectiveMs).toISOString().slice(0, 10),
        snippet: buildMatchSnippet(line.trim(), queryObj, 220),
      });
    }
  }

  if (options.includeGit) {
    hits.push(...searchGitHistory(realRoot, queryObj, options.since || null, limit));
  }
  let sessionsMeta;
  if (options.includeSessions) {
    const sessionRes = searchLocalProviderSessions(projectRoot, realRoot, queryObj, sinceMs, limit, options);
    hits.push(...sessionRes.hits);
    sessionsMeta = sessionRes.sessionsMeta;
  }

  hits.sort((a, b) => (b.score - a.score) || b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  const sliced = hits.slice(0, limit);
  const out = {
    query: queryObj.phrase,
    scope,
    since: options.since || null,
    total: hits.length,
    hits: sliced,
  };
  if (sessionsMeta) out.sessionsMeta = sessionsMeta;
  return out;
}

/**
 * 列出项目近期活跃记忆（workspace 笔记、任务文档与最近 Git 提交）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{limit?:number}} [options] 数量选项
 * @returns {{docs:Array<{source:string,path:string,updatedAt:string,bytes:number}>,commits:Array<{hash:string,date:string,subject:string}>}} 近期时间线
 */
export function listRecentMemory(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10;

  const docs = collectScopedDocs(realRoot, "all")
    .map((doc) => {
      const stat = fs.statSync(doc.abs);
      return {
        source: doc.source,
        path: doc.rel,
        mtimeMs: stat.mtimeMs,
        updatedAt: new Date(stat.mtimeMs).toISOString().slice(0, 10),
        bytes: stat.size,
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map(({ mtimeMs: _, ...rest }) => rest);

  const gitRes = spawnSync("git", ["log", `-n`, String(limit), "--date=short", "--format=%h\t%ad\t%s"], {
    cwd: realRoot,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  const commits = gitRes.status === 0 && gitRes.stdout
    ? gitRes.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [hash, date, ...rest] = line.split("\t");
      return { hash, date, subject: rest.join("\t") };
    })
    : [];

  return { docs, commits };
}

function sanitizeDeveloperSegment(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/[^a-z0-9._-]/gi, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return cleaned || null;
}

function resolveDeveloperName(realRoot, explicitDev, env = process.env) {
  if (explicitDev && /^[a-z0-9._-]{1,40}$/i.test(explicitDev)) return explicitDev;
  const devFile = path.join(realRoot, ".trellis", ".developer");
  if (fs.existsSync(devFile)) {
    const match = fs.readFileSync(devFile, "utf8").match(/^name\s*=\s*(.+)$/m);
    const cleaned = sanitizeDeveloperSegment(match?.[1]);
    if (cleaned) return cleaned;
  }
  // 1.0 项目默认不再生成 `.trellis/.developer`，回退读取当前仓库可见的 git user.name。
  const gitDev = sanitizeDeveloperSegment(readGitDeveloper(realRoot, { env, timeoutMs: 200 }));
  if (gitDev) return gitDev;
  return "default";
}

/**
 * 向 `.trellis/workspace/<developer>/notes.md` 追加一条带 ISO 日期的轻量决策笔记。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{text:string,title?:string,developer?:string,now?:Date,env?:NodeJS.ProcessEnv}} options 笔记参数
 * @returns {{path:string,date:string,title:string}} 写入结果
 */
export function appendMemoryNote(projectRoot, options) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const text = String(options?.text || "").trim();
  if (!text) throw new Error("笔记内容不能为空");

  const dev = resolveDeveloperName(realRoot, options.developer, options.env);
  const date = (options.now instanceof Date ? options.now : new Date()).toISOString().slice(0, 10);
  const title = (options.title || text.split("\n")[0].slice(0, 60)).trim();
  const relPath = `.trellis/workspace/${dev}/notes.md`;
  const absPath = resolveSafeProjectPath(realRoot, relPath, { ensureParents: true, expectKind: "file" });

  // 直接使用 O_APPEND 追加，消除首次并发写标题与追加之间的竞态覆盖。
  const entry = `## ${date} — ${title}\n\n${text}\n\n`;
  fs.appendFileSync(absPath, entry, { encoding: "utf8", mode: 0o644 });
  return { path: relPath, date, title };
}
