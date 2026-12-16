/**
 * Flower Trellis 1.0 净室跨会话轻量记忆检索引擎（`ft mem`）。
 *
 * 设计要点（纯 Node.js、零数据库、零外部依赖）：
 * 1. `search`：扫描 `.trellis/{workspace,tasks,spec}/` 文档，支持 `--scope`、`--since <YYYY-MM-DD>`、
 *    `--include-git`（Git 提交历史）与 `--include-sessions`（严格按当前项目路径隔离的 Claude/Codex 本地 JSONL 会话）；
 * 2. `recent`：汇总近期 workspace 笔记、任务文档与最近提交时间线；
 * 3. `note`：向 `.trellis/workspace/<developer>/notes.md` 追加带 ISO 日期的轻量技术决策记录。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertOrdinaryProjectRoot, resolveSafeProjectPath } from "../sync/hash.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

function normalizePathForMatch(p) {
  return path.resolve(p).replaceAll("\\", "/").toLowerCase();
}

function encodeClaudeProjectDirName(realRoot) {
  // 实测对齐 Claude Code 2.x 编码规则：所有非 ASCII 字母数字字符均替换为 `-`。
  return String(realRoot || "").replace(/[^a-zA-Z0-9]/g, "-");
}

function extractTextFromSessionEntry(obj) {
  const parts = [];
  if (typeof obj.text === "string") parts.push(obj.text);
  if (typeof obj.content === "string") parts.push(obj.content);
  if (typeof obj.message?.content === "string") parts.push(obj.message.content);
  if (Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (typeof block?.text === "string") parts.push(block.text);
    }
  }
  if (Array.isArray(obj.payload?.content)) {
    for (const block of obj.payload.content) {
      if (typeof block?.text === "string") parts.push(block.text);
    }
  }
  if (typeof obj.payload?.text === "string") parts.push(obj.payload.text);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function searchLocalProviderSessions(realRoot, queryObj, sinceMs, limit, env = process.env) {
  const hits = [];
  const normRoot = normalizePathForMatch(realRoot);

  // 1. Claude 本地项目会话目录（默认 ~/.claude/projects/<encoded-cwd>/*.jsonl）
  const claudeBase = env.FLOWER_MEM_CLAUDE_DIR || path.join(os.homedir(), ".claude", "projects");
  const claudeProjectDir = path.join(claudeBase, encodeClaudeProjectDirName(realRoot));
  if (fs.existsSync(claudeProjectDir) && fs.statSync(claudeProjectDir).isDirectory()) {
    for (const entry of fs.readdirSync(claudeProjectDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const abs = path.join(claudeProjectDir, entry.name);
      const stat = fs.statSync(abs);
      if (sinceMs !== null && stat.mtimeMs < sinceMs) continue;
      const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].trim()) continue;
        let obj;
        try {
          obj = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        // 若记录显式携带 cwd，严格校验必须归属当前项目。
        if (typeof obj.cwd === "string" && normalizePathForMatch(obj.cwd) !== normRoot) continue;
        const text = extractTextFromSessionEntry(obj);
        if (!text) continue;
        const score = scoreLine(text.toLowerCase(), queryObj.phrase, queryObj.tokens);
        if (score <= 0) continue;
        const tsMs = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : stat.mtimeMs;
        if (sinceMs !== null && Number.isFinite(tsMs) && tsMs < sinceMs) continue;
        hits.push({
          source: "claude-session",
          path: `claude:${entry.name}`,
          line: i + 1,
          score,
          updatedAt: new Date(Number.isFinite(tsMs) ? tsMs : stat.mtimeMs).toISOString().slice(0, 10),
          snippet: text.slice(0, 220),
        });
      }
    }
  }

  // 2. Codex 本地会话目录（默认 ~/.codex/sessions/**/*.jsonl，严格按 session_meta.cwd 过滤项目）
  const codexBase = env.FLOWER_MEM_CODEX_DIR || path.join(os.homedir(), ".codex", "sessions");
  if (fs.existsSync(codexBase) && fs.statSync(codexBase).isDirectory()) {
    const jsonlFiles = [];
    const walkCodex = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walkCodex(abs);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) jsonlFiles.push(abs);
      }
    };
    walkCodex(codexBase);

    for (const abs of jsonlFiles) {
      const stat = fs.statSync(abs);
      if (sinceMs !== null && stat.mtimeMs < sinceMs) continue;
      const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
      let belongsToProject = false;
      const pending = [];

      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].trim()) continue;
        let obj;
        try {
          obj = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        const metaCwd = obj.cwd || obj.payload?.cwd;
        if (typeof metaCwd === "string") {
          if (normalizePathForMatch(metaCwd) === normRoot) belongsToProject = true;
          else if (obj.type === "session_meta") {
            belongsToProject = false;
            break;
          }
        }
        const text = extractTextFromSessionEntry(obj);
        if (!text) continue;
        const score = scoreLine(text.toLowerCase(), queryObj.phrase, queryObj.tokens);
        if (score <= 0) continue;
        const tsMs = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : stat.mtimeMs;
        if (sinceMs !== null && Number.isFinite(tsMs) && tsMs < sinceMs) continue;
        pending.push({
          source: "codex-session",
          path: `codex:${path.basename(abs)}`,
          line: i + 1,
          score,
          updatedAt: new Date(Number.isFinite(tsMs) ? tsMs : stat.mtimeMs).toISOString().slice(0, 10),
          snippet: text.slice(0, 220),
        });
      }
      if (belongsToProject) hits.push(...pending);
    }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * 在项目文档、可选 Git 历史与本地会话中检索历史技术决策与上下文。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} query 检索关键词或短语
 * @param {{scope?:"all"|"workspace"|"tasks"|"spec",since?:string,limit?:number,includeGit?:boolean,includeSessions?:boolean,env?:NodeJS.ProcessEnv}} [options] 检索选项
 * @returns {{query:string,scope:string,since:string|null,total:number,hits:Array<{source:string,path:string,line:number,score:number,updatedAt:string,snippet:string}>}} 检索结果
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
        snippet: line.trim().slice(0, 220),
      });
    }
  }

  if (options.includeGit) {
    hits.push(...searchGitHistory(realRoot, queryObj, options.since || null, limit));
  }
  if (options.includeSessions) {
    hits.push(...searchLocalProviderSessions(realRoot, queryObj, sinceMs, limit, options.env));
  }

  hits.sort((a, b) => (b.score - a.score) || b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  const sliced = hits.slice(0, limit);
  return {
    query: queryObj.phrase,
    scope,
    since: options.since || null,
    total: hits.length,
    hits: sliced,
  };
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

function resolveDeveloperName(realRoot, explicitDev) {
  if (explicitDev && /^[a-z0-9._-]{1,40}$/i.test(explicitDev)) return explicitDev;
  const devFile = path.join(realRoot, ".trellis", ".developer");
  if (fs.existsSync(devFile)) {
    const match = fs.readFileSync(devFile, "utf8").match(/^name\s*=\s*(.+)$/m);
    const cleaned = match?.[1]?.trim().replace(/[^a-z0-9._-]/gi, "-");
    if (cleaned) return cleaned;
  }
  return "default";
}

/**
 * 向 `.trellis/workspace/<developer>/notes.md` 追加一条带 ISO 日期的轻量决策笔记。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{text:string,title?:string,developer?:string,now?:Date}} options 笔记参数
 * @returns {{path:string,date:string,title:string}} 写入结果
 */
export function appendMemoryNote(projectRoot, options) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const text = String(options?.text || "").trim();
  if (!text) throw new Error("笔记内容不能为空");

  const dev = resolveDeveloperName(realRoot, options.developer);
  const date = (options.now instanceof Date ? options.now : new Date()).toISOString().slice(0, 10);
  const title = (options.title || text.split("\n")[0].slice(0, 60)).trim();
  const relPath = `.trellis/workspace/${dev}/notes.md`;
  const absPath = resolveSafeProjectPath(realRoot, relPath, { ensureParents: true, expectKind: "file" });

  // 直接使用 O_APPEND 追加，消除首次并发写标题与追加之间的竞态覆盖。
  const entry = `## ${date} — ${title}\n\n${text}\n\n`;
  fs.appendFileSync(absPath, entry, { encoding: "utf8", mode: 0o644 });
  return { path: relPath, date, title };
}
