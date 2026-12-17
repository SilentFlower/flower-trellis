/**
 * Flower Trellis 1.0 纯 Node.js 轻量 Spec / SOP 发现器（`ftl spec find` / `ftl spec route`）。
 *
 * 为什么取代旧版 `.trellis/scripts/spec_router.py` 并留在 CLI 内：
 * 1. 业务仓 `.trellis/scripts/` 保持 0 B、零 Python 依赖、跨平台开箱即用；
 * 2. 专门解决“发版 SOP / 排障 / 迁移 / 跨模块约定”等面向动作的知识发现，不靠 AI 盲猜目录；
 * 3. 保留 `index.md` 摘要采集、`triggers`、大文档章节行号定位与非路由示例段屏蔽，并叠加 1.0 `applies_to` 文件路径匹配与中文 n-gram 重叠归约。
 */
import fs from "node:fs";
import path from "node:path";
import { readConfiguredPackages } from "../../lib/config-preserver.js";
import { assertOrdinaryProjectRoot, canonicalRealpath, isWithinRoot } from "../sync/hash.js";

/** 默认与安全上限常量。 */
export const DEFAULT_SPEC_FIND_LIMIT = 3;
export const MAX_SPEC_FIND_LIMIT = 20;
const FULL_FILE_MAX_BYTES = 10 * 1024;
const MAX_SECTION_LOAD_BYTES = 12 * 1024;
const MAX_SELECTED_SECTIONS = 2;
const MAX_BODY_CHARS = 8000;
const MAX_SECTION_BODY_CHARS = 4000;
const MIN_SCORE = 3;
const MIN_ANCHORED_BODY_HITS = 2;
const MIN_BODY_ONLY_HITS = 3;
const MIN_SECTION_BODY_HITS = 2;

const TOKEN_RE = /[a-z0-9]+|[一-鿿]+/g;
const CJK_RE = /^[一-鿿]+$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADER_RE = /^(#{1,3})\s+(.+?)\s*#*$/;
const NUMBERED_HEADING_RE = /^(?:\d+(?:\.\d+)*|[ivxlcdm]+)[.)、:：\s-]+/i;
const MD_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** 屏蔽测试/正反例章节正文，防止示例里刻意写入的关键词反向召回整篇无关文档。 */
const NON_ROUTING_BODY_HEADINGS = new Set([
  "tests required",
  "validation & error matrix",
  "validation and error matrix",
  "validation matrix",
  "good/base/bad cases",
  "wrong vs correct",
  "scenarios and examples",
  "反例与正例",
  "正反示例",
  "错误示例",
]);

/** 过滤高频通用泛词，防止单个泛词（如 flow / spec / 流程 / 文档）拉入无关规范。 */
const WEAK_TOKENS = new Set([
  "action", "actions", "after", "and", "are", "before", "can", "change", "changes",
  "check", "cli", "code", "command", "commands", "commit", "config", "context", "current",
  "data", "default", "doc", "docs", "documentation", "edit", "file", "files", "flow",
  "flower", "for", "from", "guide", "guides", "help", "how", "in", "index", "into",
  "is", "it", "list", "match", "matches", "matching", "md", "mode", "new", "normal",
  "not", "of", "on", "or", "path", "paths", "project", "py", "read", "readme", "reason",
  "relevant", "rule", "rules", "run", "simple", "small", "sop", "spec", "specs", "src",
  "status", "step", "steps", "task", "tasks", "that", "the", "this", "to", "trellis",
  "update", "use", "using", "what", "when", "with", "work", "workflow",
  "一下", "一个", "一些", "这个", "那个", "怎么", "如何", "需要", "进行", "支持",
  "使用", "问题", "处理", "功能", "相关", "说明", "文档", "规范", "流程", "规则",
  "约束", "配置", "检查", "修改", "改动", "更新", "代码", "文件", "目录", "项目",
  "当前", "默认", "通用", "标准", "操作", "步骤", "方案", "设计", "实现", "查看",
]);

function stripInlineCommentAndQuotes(raw) {
  return String(raw || "").replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
}

/**
 * 解析 Markdown 顶部轻量 YAML frontmatter（限前 80 行），提取路由相关字段。
 *
 * @param {string} text Markdown 原文
 * @returns {{metadata: {kind:string,load:string,priority:string,triggers:string[],tags:string[],appliesTo:string[]}, frontmatterEndLine:number}} 解析结果
 */
export function parseSpecFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  const metadata = {
    kind: "",
    load: "",
    priority: "",
    triggers: [],
    tags: [],
    appliesTo: [],
  };
  if (lines[0]?.trim() !== "---") {
    return { metadata, frontmatterEndLine: 0 };
  }
  const endIndex = lines.findIndex((line, idx) => idx > 0 && idx < 80 && line.trim() === "---");
  if (endIndex < 0) {
    return { metadata, frontmatterEndLine: 0 };
  }

  const listTargets = {
    triggers: metadata.triggers,
    tags: metadata.tags,
    keywords: metadata.tags,
    applies_to: metadata.appliesTo,
  };

  for (let i = 1; i < endIndex; i += 1) {
    const match = lines[i].match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rawVal = match[2].replace(/\s+#.*$/, "").trim();

    if (key === "kind" || key === "load" || key === "priority") {
      metadata[key] = stripInlineCommentAndQuotes(rawVal);
      continue;
    }

    const bucket = listTargets[key];
    if (!bucket) continue;

    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1);
      for (const item of inner.split(",")) {
        const cleaned = stripInlineCommentAndQuotes(item);
        if (cleaned) bucket.push(cleaned);
      }
    } else if (rawVal) {
      const cleaned = stripInlineCommentAndQuotes(rawVal);
      if (cleaned) bucket.push(cleaned);
    } else {
      for (let j = i + 1; j < endIndex; j += 1) {
        const itemMatch = lines[j].match(/^\s*-\s+(.+)$/);
        if (!itemMatch) break;
        const cleaned = stripInlineCommentAndQuotes(itemMatch[1]);
        if (cleaned) bucket.push(cleaned);
        i = j;
      }
    }
  }

  return { metadata, frontmatterEndLine: endIndex + 1 };
}

/**
 * 提取中英文混合检索 token：英文/数字按词切分，连续汉字生成 2~6 字 n-gram。
 *
 * @param {string} text 待分词文本
 * @returns {string[]} 去重保序的标准化小写 token 列表
 */
export function normalizeSpecTokens(text) {
  const seen = new Set();
  const tokens = [];
  const push = (token) => {
    if (!token || token.length < 2 || seen.has(token)) return;
    seen.add(token);
    tokens.push(token);
  };

  const lower = String(text || "").toLowerCase();
  for (const match of lower.matchAll(TOKEN_RE)) {
    const token = match[0];
    if (CJK_RE.test(token)) {
      const maxSize = Math.min(6, token.length);
      for (let size = 2; size <= maxSize; size += 1) {
        for (let start = 0; start <= token.length - size; start += 1) {
          push(token.slice(start, start + size));
        }
      }
    } else {
      push(token);
    }
  }
  return tokens;
}

/**
 * 将中文 n-gram 重叠命中归约为独立语义词，防止单个长词膨胀出 5+ 个重复计数。
 *
 * 例如命中 `["发版", "版前", "前置", "发版前置"]` 时归约为 `["发版前置"]`，
 * 但互不包含的 `["发版", "门禁"]` 会完整保留为 2 个独立命中。
 *
 * @param {string[]} hits 原始命中 token 列表
 * @returns {string[]} 去重归约后的独立命中列表
 */
function compactOverlappingHits(hits) {
  if (hits.length <= 1) return hits;
  // 按长度降序筛选，已被更长命中包含的子串视为同一次语义命中。
  const sortedByLen = [...hits].sort((a, b) => b.length - a.length);
  const kept = [];
  for (const token of sortedByLen) {
    if (kept.some((longer) => longer.includes(token))) continue;
    kept.push(token);
  }
  const keptSet = new Set(kept);
  return hits.filter((token) => keptSet.has(token));
}

function significantHits(queryTokens, targetTokens) {
  if (queryTokens.length === 0 || targetTokens.length === 0) return [];
  const targetSet = new Set(targetTokens);
  const raw = [];
  for (const token of queryTokens) {
    if (WEAK_TOKENS.has(token)) continue;
    if (targetSet.has(token)) raw.push(token);
  }
  return compactOverlappingHits(raw);
}

/**
 * 解析 H1~H3 Markdown 章节，保留原始 1-based 行号并忽略围栏代码块内的 `#` 伪标题。
 *
 * @param {string} text Markdown 全文
 * @param {number} frontmatterEndLine frontmatter 结束行号（1-based，无则为 0）
 * @returns {Array<{heading:string,headingPath:string,routingHeading:string,level:number,startLine:number,endLine:number,text:string,sampleText:string}>} 章节列表
 */
function parseSections(text, frontmatterEndLine) {
  const rawLines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
  if (rawLines.length === 0) return [];

  const headingStack = new Map();
  const records = [];
  let fenceChar = null;
  let fenceLength = 0;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNumber = idx + 1;
    if (frontmatterEndLine > 0 && lineNumber <= frontmatterEndLine) continue;

    const line = rawLines[idx].replace(/\r?\n$/, "");
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fenceChar === null) {
        fenceChar = marker[0];
        fenceLength = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const headerMatch = line.match(HEADER_RE);
    if (!headerMatch) continue;

    const level = headerMatch[1].length;
    const heading = headerMatch[2].trim();
    for (const existingLevel of [...headingStack.keys()]) {
      if (existingLevel >= level) headingStack.delete(existingLevel);
    }
    headingStack.set(level, heading);

    const sortedLevels = [...headingStack.keys()].sort((a, b) => a - b);
    const headingPath = sortedLevels.filter((l) => l <= level).map((l) => headingStack.get(l)).join(" > ");
    const routingParts = sortedLevels.filter((l) => l >= 2 && l <= level).map((l) => headingStack.get(l));
    const routingHeading = routingParts.length > 0 ? routingParts.join(" > ") : heading;

    records.push({ heading, headingPath, routingHeading, level, startLine: lineNumber });
  }

  return records.map((rec, index) => {
    let endLine = rawLines.length;
    const sampleEndLine = index + 1 < records.length ? records[index + 1].startLine - 1 : rawLines.length;
    for (let next = index + 1; next < records.length; next += 1) {
      if (records[next].level <= rec.level) {
        endLine = records[next].startLine - 1;
        break;
      }
    }
    return {
      ...rec,
      endLine,
      text: rawLines.slice(rec.startLine - 1, endLine).join(""),
      sampleText: rawLines.slice(rec.startLine, sampleEndLine).join(""),
    };
  });
}

function allowsBodyRouting(section) {
  const normalized = section.heading.trim().toLowerCase().replace(NUMBERED_HEADING_RE, "").trim();
  return !NON_ROUTING_BODY_HEADINGS.has(normalized);
}

function bestBodyHits(queryTokens, text, frontmatterEndLine, sections) {
  let samples;
  if (sections.length > 0) {
    samples = sections
      .filter((section) => allowsBodyRouting(section))
      .map((section) => section.sampleText.slice(0, MAX_SECTION_BODY_CHARS));
  } else {
    const body = frontmatterEndLine > 0 ? text.split(/\r?\n/).slice(frontmatterEndLine).join("\n") : text;
    samples = [body.slice(0, MAX_BODY_CHARS)];
  }

  let best = [];
  for (const sample of samples) {
    const hits = significantHits(queryTokens, normalizeSpecTokens(sample));
    if (hits.length > best.length) best = hits;
  }
  return best;
}

function prefixBodyHits(queryTokens, text, frontmatterEndLine, sections) {
  const rawLines = text.split(/\r?\n/);
  const masked = [...rawLines];
  for (let i = 0; i < Math.min(frontmatterEndLine, masked.length); i += 1) {
    masked[i] = "";
  }
  // 遮蔽非路由示例章节正文，保持原始行位置不扩大前缀取样窗口。
  for (const section of sections) {
    if (allowsBodyRouting(section)) continue;
    for (let lineIdx = section.startLine; lineIdx < section.endLine && lineIdx < masked.length; lineIdx += 1) {
      masked[lineIdx] = " ".repeat(masked[lineIdx].length);
    }
  }
  const sample = masked.join("\n").slice(0, MAX_BODY_CHARS);
  return significantHits(queryTokens, normalizeSpecTokens(sample));
}

function scoreSection(section, queryTokens) {
  const headingHits = significantHits(queryTokens, normalizeSpecTokens(section.routingHeading));
  const bodySample = allowsBodyRouting(section) ? section.sampleText.slice(0, MAX_SECTION_BODY_CHARS) : "";
  const bodyHits = significantHits(queryTokens, normalizeSpecTokens(bodySample));

  let confidence = null;
  if (headingHits.length >= 2 || (headingHits.length > 0 && bodyHits.length >= MIN_ANCHORED_BODY_HITS)) {
    confidence = "high";
  } else if (headingHits.length > 0 || bodyHits.length >= MIN_SECTION_BODY_HITS) {
    confidence = "medium";
  } else {
    return null;
  }

  return {
    match: {
      heading: section.headingPath,
      startLine: section.startLine,
      endLine: section.endLine,
      score: 4 * headingHits.length + bodyHits.length,
      confidence,
      bytes: Buffer.byteLength(section.text, "utf8"),
    },
    level: section.level,
  };
}

function sectionsOverlap(left, right) {
  return !(left.endLine < right.startLine || right.endLine < left.startLine);
}

function buildLoadPlan(text, sections, queryTokens) {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= FULL_FILE_MAX_BYTES) {
    return { loadStrategy: "full", sections: [], bytes: totalBytes };
  }
  if (queryTokens.length === 0) {
    return { loadStrategy: "outline", sections: [], bytes: totalBytes };
  }

  const hasDetailed = sections.some((s) => s.level >= 2);
  const eligible = sections.filter((s) => !hasDetailed || s.level >= 2);
  const scored = eligible
    .map((section) => scoreSection(section, queryTokens))
    .filter(Boolean)
    .sort((a, b) => {
      const confDiff = (a.match.confidence === "high" ? 0 : 1) - (b.match.confidence === "high" ? 0 : 1);
      if (confDiff !== 0) return confDiff;
      if (b.match.score !== a.match.score) return b.match.score - a.match.score;
      if (b.level !== a.level) return b.level - a.level;
      if (a.match.bytes !== b.match.bytes) return a.match.bytes - b.match.bytes;
      return a.match.startLine - b.match.startLine;
    });

  const selected = [];
  let budgetUsed = 0;
  for (const item of scored) {
    if (item.match.bytes > MAX_SECTION_LOAD_BYTES) continue;
    if (budgetUsed + item.match.bytes > MAX_SECTION_LOAD_BYTES) continue;
    if (selected.some((existing) => sectionsOverlap(item.match, existing))) continue;
    selected.push(item.match);
    budgetUsed += item.match.bytes;
    if (selected.length >= MAX_SELECTED_SECTIONS) break;
  }

  return selected.length > 0
    ? { loadStrategy: "sections", sections: selected, bytes: totalBytes }
    : { loadStrategy: "outline", sections: [], bytes: totalBytes };
}

/**
 * 将 `applies_to` 的轻量 glob 转换为 POSIX 路径正则。
 *
 * @param {string} pattern glob 模式（如 `src/core/sync/**` 或 `src/*.js`）
 * @returns {RegExp} 编译后的锚定正则
 */
function globToRegExp(pattern) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  let re = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "/" && normalized.slice(i) === "/**") {
      // `dir/**` 同时匹配目录自身及其任意深度子路径，但绝不误匹配 `dir-other/...`。
      re += "(?:/.*)?";
      i += 2;
      continue;
    }
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // 无通配符目录前缀声明（如 `src/commands`）兼容匹配其内部文件。
  if (!/[*?]/.test(normalized)) {
    re += "(?:/.*)?$";
  } else {
    re += "$";
  }
  return new RegExp(re);
}

function globSpecificity(pattern) {
  const cleaned = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = cleaned.split("/").filter(Boolean);
  let staticPrefix = 0;
  for (const part of parts) {
    if (/[*?]/.test(part)) break;
    staticPrefix += 1;
  }
  return Math.min(staticPrefix, 4);
}

function normalizeTargetFiles(realRoot, files = []) {
  const normalized = [];
  const seen = new Set();
  for (const raw of files) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    let rel = trimmed.replace(/\\/g, "/");
    if (path.isAbsolute(trimmed)) {
      const resolved = path.resolve(trimmed);
      if (isWithinRoot(realRoot, resolved)) {
        rel = path.relative(realRoot, resolved).replace(/\\/g, "/");
      }
    }
    rel = rel.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    normalized.push(rel);
  }
  return normalized;
}

function listSpecMarkdownFiles(realRoot) {
  const specRootAbs = path.join(realRoot, ".trellis", "spec");
  const rootStat = fs.lstatSync(specRootAbs, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { specRootExists: false, specRootAbs, files: [] };
  }

  const files = [];
  const walk = (absDir, relDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "archive" || entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(absChild, relChild);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push({
          rel: relChild,
          specRel: relChild.replace(/^\.trellis\/spec\//, ""),
          abs: absChild,
          isIndex: entry.name === "index.md",
        });
      }
    }
  };
  walk(specRootAbs, ".trellis/spec");
  return { specRootExists: true, specRootAbs, files };
}

function safeReadUtf8(absPath) {
  try {
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * 从全部 `index.md` 的相对链接行提取目标子文档的中文/英文路由描述，
 * 并记录哪些 `index.md` 属于目录索引页（已链接至同仓子文档）。
 *
 * @param {string} specRootAbs `.trellis/spec` 绝对路径
 * @param {Array<{rel:string,specRel:string,abs:string,isIndex:boolean}>} specFiles 扫描到的全部文档
 * @returns {{descriptions:Map<string,string[]>, directoryIndexes:Set<string>}} 索引映射
 */
function collectIndexDescriptions(specRootAbs, specFiles) {
  const descriptions = new Map();
  const directoryIndexes = new Set();
  const specRootReal = canonicalRealpath(specRootAbs);

  for (const file of specFiles) {
    if (!file.isIndex) continue;
    const text = safeReadUtf8(file.abs);
    if (text === null) continue;
    const { frontmatterEndLine } = parseSpecFrontmatter(text);
    const bodyLines = text.split(/\r?\n/).slice(frontmatterEndLine);

    for (const line of bodyLines) {
      const matches = [...line.matchAll(MD_LINK_RE)];
      if (matches.length === 0) continue;
      const cleanLine = line.replace(MD_LINK_RE, "$1").trim();

      for (const match of matches) {
        const label = match[1].trim();
        const rawHref = match[2].split("#", 1)[0].trim();
        if (!rawHref || /^(?:https?|mailto|file):/i.test(rawHref) || rawHref.startsWith("#")) continue;

        let decodedHref = rawHref;
        try {
          decodedHref = decodeURIComponent(rawHref);
        } catch {
          // 保留原值继续检查。
        }
        const resolved = path.resolve(path.dirname(file.abs), decodedHref);
        const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
        const targetReal = canonicalRealpath(resolved);
        if (!isWithinRoot(specRootReal, targetReal) || targetReal === canonicalRealpath(file.abs)) continue;

        const targetSpecRel = path.relative(specRootReal, targetReal).replace(/\\/g, "/");
        directoryIndexes.add(file.specRel);
        const desc = `${label} ${cleanLine}`.trim();
        if (!desc) continue;
        if (!descriptions.has(targetSpecRel)) descriptions.set(targetSpecRel, []);
        descriptions.get(targetSpecRel).push(desc);
      }
    }
  }

  return { descriptions, directoryIndexes };
}

function classifyConfidence({ matchedTriggers, matchedAppliesTo, pathHits, headerHits, indexHits, tagHits, bodyHits }) {
  if (matchedTriggers.length > 0 || matchedAppliesTo.length > 0) return "high";

  const anchorGroups = [pathHits, headerHits, indexHits, tagHits];
  const nonEmptyGroups = anchorGroups.filter((group) => group.length > 0).length;
  if (anchorGroups.some((group) => group.length >= 2)) return "high";
  if (nonEmptyGroups >= 2) return "high";
  if (nonEmptyGroups === 1 && bodyHits.length >= MIN_ANCHORED_BODY_HITS) return "high";
  if (nonEmptyGroups === 1) return "medium";
  if (bodyHits.length >= MIN_BODY_ONLY_HITS) return "medium";
  return null;
}

function actionForLoadStrategy(confidence, loadStrategy) {
  if (confidence === "high") {
    if (loadStrategy === "full") return "read full file before acting";
    if (loadStrategy === "sections") return "read matched sections before acting; expand only if needed";
    return "inspect headings and read relevant sections before acting";
  }
  if (loadStrategy === "full") return "read full file if clearly relevant";
  if (loadStrategy === "sections") return "read matched sections if clearly relevant";
  return "inspect headings if clearly relevant";
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 匹配 SOP 显式 trigger：中文支持连续子串匹配，ASCII 首尾字符要求词边界，
 * 避免 `tag` 误命中 `stage` / `storage`，同时允许中英混排（如 `打tag`、`发版release`）。
 *
 * @param {string} queryLower 小写查询串
 * @param {string} triggerLower 小写触发词
 * @returns {boolean} 是否命中
 */
function matchesTrigger(queryLower, triggerLower) {
  if (!queryLower || !triggerLower) return false;
  const startsAscii = /^[a-z0-9]/.test(triggerLower);
  const endsAscii = /[a-z0-9]$/.test(triggerLower);
  if (!startsAscii && !endsAscii) {
    return queryLower.includes(triggerLower);
  }
  const prefix = startsAscii ? "(?<![a-z0-9])" : "";
  const suffix = endsAscii ? "(?![a-z0-9])" : "";
  return new RegExp(`${prefix}${escapeRegExp(triggerLower)}${suffix}`).test(queryLower);
}

function buildPackageRelPathMap(realRoot) {
  const map = new Map();
  for (const pkg of readConfiguredPackages(realRoot)) {
    const abs = path.resolve(realRoot, ...pkg.path.split("/"));
    if (!isWithinRoot(realRoot, abs)) continue;
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) {
      // 未检出子仓仍保留配置的逻辑路径前缀，确保 `--files <pkg-path>/...` 可正常命中对应包规范。
      map.set(pkg.name, pkg.path);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const realPkg = canonicalRealpath(abs);
    if (!isWithinRoot(realRoot, realPkg) || realPkg === realRoot) continue;
    map.set(pkg.name, path.relative(realRoot, realPkg).replaceAll("\\", "/"));
  }
  return map;
}

function resolveSpecPackageRelPrefix(realRoot, specRel, packageRelPathMap) {
  const firstSeg = specRel.split("/")[0];
  if (!firstSeg || firstSeg === "guides" || firstSeg === "node_modules" || firstSeg.endsWith(".md") || firstSeg.startsWith(".")) {
    return null;
  }
  if (packageRelPathMap.has(firstSeg)) {
    return packageRelPathMap.get(firstSeg);
  }
  const fallbackAbs = path.join(realRoot, firstSeg);
  const stat = fs.lstatSync(fallbackAbs, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
    const realFallback = canonicalRealpath(fallbackAbs);
    if (isWithinRoot(realRoot, realFallback) && realFallback !== realRoot) {
      return path.relative(realRoot, realFallback).replaceAll("\\", "/");
    }
  }
  return null;
}

function scoreSingleSpec({ file, query, queryTokens, targetFiles, indexDescriptions, packageRelPrefix = null }) {
  const text = safeReadUtf8(file.abs);
  if (text === null) return null;

  const { metadata, frontmatterEndLine } = parseSpecFrontmatter(text);
  const sections = parseSections(text, frontmatterEndLine);

  const queryLower = query.toLowerCase();
  let score = 0;
  const reasons = [];

  // 1. 显式 triggers 触发词（最适合发版/排障/热修等 SOP 精准命中）。
  const matchedTriggers = [];
  if (queryLower) {
    for (const trigger of metadata.triggers) {
      const lower = trigger.toLowerCase();
      if (lower && matchesTrigger(queryLower, lower)) matchedTriggers.push(trigger);
    }
    if (matchedTriggers.length > 0) {
      score += 8 * matchedTriggers.length;
      reasons.push(`matched triggers: ${matchedTriggers.slice(0, 5).join(", ")}`);
    }
  }

  // 2. 1.0 frontmatter `applies_to` 文件路径匹配（`--files` 传入时生效，同时支持多仓包内相对路径）。
  const matchedAppliesTo = [];
  if (targetFiles.length > 0 && metadata.appliesTo.length > 0) {
    const candidateFiles = [...targetFiles];
    if (packageRelPrefix) {
      const prefixSlash = `${packageRelPrefix}/`;
      for (const f of targetFiles) {
        if (f.startsWith(prefixSlash)) {
          const inner = f.slice(prefixSlash.length);
          if (inner) candidateFiles.push(inner);
        }
      }
    }
    let maxSpecificity = 0;
    for (const pattern of metadata.appliesTo) {
      const re = globToRegExp(pattern);
      if (candidateFiles.some((f) => re.test(f))) {
        matchedAppliesTo.push(pattern);
        maxSpecificity = Math.max(maxSpecificity, globSpecificity(pattern));
      }
    }
    if (matchedAppliesTo.length > 0) {
      score += 7 * matchedAppliesTo.length + maxSpecificity;
      reasons.push(`matched applies_to: ${matchedAppliesTo.slice(0, 4).join(", ")}`);
    }
  }

  // 3. 路径、tags/keywords、index.md 摘要、标题与正文 token 匹配。
  const pathHits = significantHits(queryTokens, normalizeSpecTokens(file.specRel));
  if (pathHits.length > 0) {
    score += 5 * pathHits.length;
    reasons.push(`matched path: ${pathHits.slice(0, 5).join(", ")}`);
  }

  const tagHits = significantHits(queryTokens, normalizeSpecTokens(metadata.tags.join(" ")));
  if (tagHits.length > 0) {
    score += 5 * tagHits.length;
    reasons.push(`matched tags: ${tagHits.slice(0, 5).join(", ")}`);
  }

  const indexText = (indexDescriptions.get(file.specRel) || []).join(" ");
  const indexHits = significantHits(queryTokens, normalizeSpecTokens(indexText));
  if (indexHits.length > 0) {
    score += 4 * indexHits.length;
    reasons.push(`matched index: ${indexHits.slice(0, 5).join(", ")}`);
  }

  const headerText = sections.map((s) => s.heading).join(" ");
  const headerHits = significantHits(queryTokens, normalizeSpecTokens(headerText));
  if (headerHits.length > 0) {
    score += 3 * headerHits.length;
    reasons.push(`matched headings: ${headerHits.slice(0, 5).join(", ")}`);
  }

  const hasAnchor = matchedTriggers.length > 0
    || matchedAppliesTo.length > 0
    || pathHits.length > 0
    || tagHits.length > 0
    || indexHits.length > 0
    || headerHits.length > 0;
  const bodyHits = queryTokens.length > 0
    ? (hasAnchor
      ? prefixBodyHits(queryTokens, text, frontmatterEndLine, sections)
      : bestBodyHits(queryTokens, text, frontmatterEndLine, sections))
    : [];
  if (bodyHits.length > 0) {
    score += bodyHits.length;
    reasons.push(`matched body: ${bodyHits.slice(0, 5).join(", ")}`);
  }

  const confidence = classifyConfidence({
    matchedTriggers,
    matchedAppliesTo,
    pathHits,
    headerHits,
    indexHits,
    tagHits,
    bodyHits,
  });
  if (!confidence) return null;

  // SOP / 高优先级元数据仅在已有实质命中后轻微加权，绝不无中生有。
  const kindLower = metadata.kind.toLowerCase();
  const loadLower = metadata.load.toLowerCase();
  if (["sop", "procedure", "guide", "thinking-guide"].includes(kindLower) && score > 0) score += 2;
  if (["before_action", "before-acting", "before_acting"].includes(loadLower) && score > 0) score += 2;
  if (metadata.priority.toLowerCase() === "high" && score > 0) score += 2;

  if (score < MIN_SCORE) return null;

  const loadPlan = buildLoadPlan(text, sections, queryTokens);
  const kind = metadata.kind || (file.specRel.startsWith("guides/") ? "thinking-guide" : "spec");

  return {
    candidate: {
      path: file.rel,
      kind,
      score,
      confidence,
      loadStrategy: loadPlan.loadStrategy,
      bytes: loadPlan.bytes,
      sections: loadPlan.sections,
      ...(metadata.load ? { load: metadata.load } : {}),
      ...(metadata.priority ? { priority: metadata.priority } : {}),
      reasons,
      action: actionForLoadStrategy(confidence, loadPlan.loadStrategy),
    },
    hasExplicitSopMeta: metadata.triggers.length > 0 || kindLower === "sop",
  };
}

/**
 * 按意图关键词与/或涉及文件路径检索项目 `.trellis/spec/` 中的相关活规范与 SOP。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{query?:string,files?:string[],limit?:number}} [options] 检索参数
 * @returns {{ok:boolean,specRootExists:boolean,scannedFiles:number,query:string,files:string[],candidates:object[]}} 结构化检索结果
 */
export function findProjectSpecs(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const query = String(options.query || "").trim();
  const targetFiles = normalizeTargetFiles(realRoot, options.files || []);
  const limit = Math.min(
    MAX_SPEC_FIND_LIMIT,
    Math.max(1, Number.isSafeInteger(options.limit) ? options.limit : DEFAULT_SPEC_FIND_LIMIT),
  );

  const { specRootExists, specRootAbs, files: specFiles } = listSpecMarkdownFiles(realRoot);
  if (!specRootExists) {
    return { ok: true, specRootExists: false, scannedFiles: 0, query, files: targetFiles, candidates: [] };
  }

  const queryTokens = normalizeSpecTokens(query);
  if (queryTokens.length === 0 && targetFiles.length === 0 && !query) {
    return { ok: true, specRootExists: true, scannedFiles: specFiles.length, query, files: targetFiles, candidates: [] };
  }

  const { descriptions: indexDescriptions, directoryIndexes } = collectIndexDescriptions(specRootAbs, specFiles);
  const packageRelPathMap = buildPackageRelPathMap(realRoot);
  const primaryCandidates = [];
  const fallbackIndexCandidates = [];

  for (const file of specFiles) {
    const isPureDirectoryIndex = file.isIndex && directoryIndexes.has(file.specRel);
    const packageRelPrefix = resolveSpecPackageRelPrefix(realRoot, file.specRel, packageRelPathMap);
    const scored = scoreSingleSpec({ file, query, queryTokens, targetFiles, indexDescriptions, packageRelPrefix });
    if (!scored) continue;

    if (isPureDirectoryIndex && !scored.hasExplicitSopMeta) {
      // 目录索引页默认已把摘要注入各子文档，不与子文档抢占前排；仅当无具体子文档命中时保留兜底。
      fallbackIndexCandidates.push({
        ...scored.candidate,
        confidence: "medium",
        action: "inspect index and open matching child spec if relevant",
      });
    } else {
      primaryCandidates.push(scored.candidate);
    }
  }

  const pool = primaryCandidates.length > 0 ? primaryCandidates : fallbackIndexCandidates;
  pool.sort((a, b) => {
    const confDiff = (a.confidence === "high" ? 0 : 1) - (b.confidence === "high" ? 0 : 1);
    if (confDiff !== 0) return confDiff;
    if (b.score !== a.score) return b.score - a.score;
    return a.path.localeCompare(b.path);
  });

  return {
    ok: true,
    specRootExists: true,
    scannedFiles: specFiles.length,
    query,
    files: targetFiles,
    candidates: pool.slice(0, limit),
  };
}

/**
 * 将 `findProjectSpecs` 结果格式化为面向 AI 与人类的紧凑 Markdown。
 *
 * @param {ReturnType<typeof findProjectSpecs>} result 检索结果
 * @returns {string} 紧凑 Markdown 文本
 */
export function formatSpecFindMarkdown(result) {
  if (!result.specRootExists) {
    return "未找到 .trellis/spec/ 目录，无可检索规范。";
  }
  const lines = ["## Relevant Project Specs", ""];
  if (result.candidates.length === 0) {
    lines.push("未命中相关项目 SOP/规范，按常规流程继续即可。");
    return lines.join("\n");
  }

  for (const candidate of result.candidates) {
    lines.push(`- ${candidate.path}`);
    lines.push(`  kind: ${candidate.kind} | confidence: ${candidate.confidence} | score: ${candidate.score} | load_strategy: ${candidate.loadStrategy}`);
    for (const section of candidate.sections) {
      lines.push(
        `  section: lines ${section.startLine}-${section.endLine} | ${section.heading} | confidence=${section.confidence} | bytes=${section.bytes}`,
      );
    }
    if (candidate.reasons.length > 0) {
      lines.push(`  reason: ${candidate.reasons.join("; ")}`);
    }
    lines.push(`  action: ${candidate.action}`);
  }
  return lines.join("\n");
}
