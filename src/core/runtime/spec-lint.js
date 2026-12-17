/**
 * Flower Trellis 1.0 确定性 Spec 健康体检器（`ftl spec lint`）。
 *
 * 只做 100% 确定性跨语言体检（不做脆弱启发式）：
 * 1. `dead-link`（error）：Markdown 相对链接指向不存在文件或越界项目根；
 * 2. `dead-path`（error）：正文反引号中的确定项目路径（先剥离 `#符号` 与 `:行号` 后缀）不存在；
 * 3. `size-budget`（warn / error）：单文件提醒 200 行 / 10 KB，红线 400 行 / 20 KB；
 * 4. `ascii-tree` / `hardcoded-line-ref`（warn）：大段静态 ASCII 目录树与硬编码行号引用；
 * 5. `applies-to-missing`（error）：可选 YAML frontmatter `applies_to` 声明路径已不存在。
 */
import fs from "node:fs";
import path from "node:path";
import { readConfiguredPackages } from "../../lib/config-preserver.js";
import { assertOrdinaryProjectRoot, canonicalRealpath, isWithinRoot } from "../sync/hash.js";

/** 默认单文件体积预算（行 / 字节）。 */
export const DEFAULT_SPEC_LINT_BUDGET = Object.freeze({
  warnLines: 200,
  errorLines: 400,
  warnBytes: 10 * 1024,
  errorBytes: 20 * 1024,
});

const KNOWN_PATH_ROOTS = [
  "src/", "bin/", "scripts/", "test/", "tests/", "doc/", "docs/", "templates/",
  "packages/", "apps/", "lib/", "cmd/", "internal/", "pkg/", "server/", "client/", "web/", "api/",
  ".trellis/", ".claude/", ".codex/", ".agents/", ".flower/", ".github/", "./",
];

const PLACEHOLDER_CHARS_RE = /[*?<>{}$\[\]]|\.\.\./;
const HARDCODED_LINE_SUFFIX_RE = /:(\d+(?:-\d+)?)$/;
const ASCII_TREE_LINE_RE = /(?:├──|└──)/;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const BACKTICK_RE = /`([^`\n]+)`/g;
const RUNTIME_EPHEMERAL_PREFIXES = [".trellis/.runtime/", ".claude/worktrees/", ".flower/"];
const WORKSPACE_ROOT_META_PREFIXES = [".trellis/", ".claude/", ".codex/", ".agents/", ".flower/", ".github/"];
const DOT_PAIR_SHORTHAND_RE = /^\.[a-z0-9_-]+\/\.[a-z0-9_-]+$/i;
const JSON_FIELD_SUFFIX_RE = /(\.json)\.[A-Za-z0-9_.-]+$/;

function parseFrontmatterAppliesTo(lines) {
  if (lines[0]?.trim() !== "---") return { appliesTo: [], bodyStartLine: 1 };
  const endIndex = lines.findIndex((line, idx) => idx > 0 && idx < 60 && line.trim() === "---");
  if (endIndex < 0) return { appliesTo: [], bodyStartLine: 1 };

  const appliesTo = [];
  const stripQuotes = (s) => s.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
  for (let i = 1; i < endIndex; i += 1) {
    const match = lines[i].match(/^applies_to\s*:\s*(.*)$/);
    if (!match) continue;
    const rawVal = match[1].replace(/\s+#.*$/, "").trim();
    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      appliesTo.push(...rawVal.slice(1, -1).split(",").map(stripQuotes).filter(Boolean));
    } else if (rawVal) {
      appliesTo.push(stripQuotes(rawVal));
    } else {
      for (let j = i + 1; j < endIndex; j += 1) {
        const item = lines[j].match(/^\s*-\s+(.+)$/);
        if (!item) break;
        const cleaned = stripQuotes(item[1]);
        if (cleaned) appliesTo.push(cleaned);
        i = j;
      }
    }
  }
  return { appliesTo, bodyStartLine: endIndex + 2 };
}

function buildPackageContext(realRoot) {
  const rootMap = new Map();
  const missingMap = new Map();
  for (const pkg of readConfiguredPackages(realRoot)) {
    const abs = path.resolve(realRoot, ...pkg.path.split("/"));
    if (!isWithinRoot(realRoot, abs)) continue;
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) {
      // 仓库清单 + 脚本模式常见按需拉取部分子仓：记录已声明但未检出的包，后续跳过包内源码路径误报。
      missingMap.set(pkg.name, { name: pkg.name, path: pkg.path });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const realPkg = canonicalRealpath(abs);
    if (!isWithinRoot(realRoot, realPkg) || realPkg === realRoot) continue;
    rootMap.set(pkg.name, realPkg);
  }
  return { rootMap, missingMap };
}

/**
 * 为 `.trellis/spec/<pkg>/...` 解析可选包根目录或未检出包标记（优先 `.trellis/config.yaml` 的 `packages`，
 * 其次回退到项目根下同名普通子目录），消除多仓 / Monorepo 包内相对路径与未检出包的 `dead-path` 误报。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} specRel 规范文档相对路径（如 `.trellis/spec/pkg-a/backend/index.md`）
 * @param {{rootMap:Map<string,string>,missingMap:Map<string,{name:string,path:string}>}} packageContext 配置包映射与未检出包集合
 * @returns {{extraRoots:string[],missingPackage:{name:string,path:string}|null}} 包根与未检出状态
 */
function resolveSpecPackageContext(realRoot, specRel, packageContext) {
  const sub = specRel.replace(/^\.trellis\/spec\//, "");
  const firstSeg = sub.split("/")[0];
  if (!firstSeg || firstSeg === "guides" || firstSeg === "node_modules" || firstSeg.endsWith(".md") || firstSeg.startsWith(".")) {
    return { extraRoots: [], missingPackage: null };
  }
  if (packageContext.rootMap.has(firstSeg)) {
    return { extraRoots: [packageContext.rootMap.get(firstSeg)], missingPackage: null };
  }
  if (packageContext.missingMap.has(firstSeg)) {
    return { extraRoots: [], missingPackage: packageContext.missingMap.get(firstSeg) };
  }
  const fallbackAbs = path.join(realRoot, firstSeg);
  const stat = fs.lstatSync(fallbackAbs, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
    const realFallback = canonicalRealpath(fallbackAbs);
    if (isWithinRoot(realRoot, realFallback) && realFallback !== realRoot) {
      return { extraRoots: [realFallback], missingPackage: null };
    }
  }
  return { extraRoots: [], missingPackage: null };
}

function isWorkspaceRootMetaPath(relPosix) {
  const cleaned = relPosix.replace(/^\.\//, "");
  return WORKSPACE_ROOT_META_PREFIXES.some((prefix) => cleaned.startsWith(prefix));
}

function checkProjectPathExists(realRoot, relPosix, extraRoots = []) {
  const cleaned = relPosix.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned) return { exists: true, escaped: false };
  const resolved = path.resolve(realRoot, ...cleaned.split("/"));
  if (!isWithinRoot(realRoot, resolved)) return { exists: false, escaped: true };
  if (fs.existsSync(resolved)) return { exists: true, escaped: false };
  for (const pkgRoot of extraRoots) {
    const pkgResolved = path.resolve(pkgRoot, ...cleaned.split("/"));
    if (isWithinRoot(pkgRoot, pkgResolved) && fs.existsSync(pkgResolved)) {
      return { exists: true, escaped: false };
    }
  }
  return { exists: false, escaped: false };
}

function listSpecMarkdownFiles(realRoot) {
  const specRootAbs = path.join(realRoot, ".trellis", "spec");
  if (!fs.existsSync(specRootAbs) || !fs.statSync(specRootAbs).isDirectory()) {
    return { specRootExists: false, files: [] };
  }

  const files = [];
  const walk = (absDir, relDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "archive" || entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(absChild, relChild);
      else if (entry.isFile() && entry.name.endsWith(".md")) files.push({ rel: relChild, abs: absChild });
    }
  };
  walk(specRootAbs, ".trellis/spec");
  return { specRootExists: true, files };
}

function lintSingleSpecFile(realRoot, fileSpec, budget, pkgInfo = { extraRoots: [], missingPackage: null }) {
  const extraRoots = pkgInfo.extraRoots || [];
  const missingPackage = pkgInfo.missingPackage || null;
  const normalized = fs.readFileSync(fileSpec.abs, "utf8").replace(/\r\n/g, "\n");
  const bytes = Buffer.byteLength(normalized, "utf8");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  const lineCount = normalized.endsWith("\n") ? lines.length - 1 : lines.length;
  const findings = [];
  let skippedUnclonedPaths = 0;
  const add = (line, severity, rule, message, target) => findings.push(
    target === undefined
      ? { file: fileSpec.rel, line, severity, rule, message }
      : { file: fileSpec.rel, line, severity, rule, target, message },
  );

  // 1. 体积预算（warn: 200 行 / 10 KB，error: 400 行 / 20 KB）
  if (lineCount > budget.errorLines || bytes > budget.errorBytes) {
    add(1, "error", "size-budget", `文件超出红线预算（${lineCount} 行 / ${bytes} B，红线 ${budget.errorLines} 行 / ${budget.errorBytes} B），建议压缩或把机械规则下沉为单测/Linter`);
  } else if (lineCount > budget.warnLines || bytes > budget.warnBytes) {
    add(1, "warn", "size-budget", `文件超出提醒预算（${lineCount} 行 / ${bytes} B，建议 <= ${budget.warnLines} 行 / ${budget.warnBytes} B）`);
  }

  // 2. frontmatter `applies_to` 静态路径存在性
  const { appliesTo, bodyStartLine } = parseFrontmatterAppliesTo(lines);
  for (const rawPattern of appliesTo) {
    const wildcardIdx = rawPattern.search(/[*?\[{]/);
    let staticBase = rawPattern.replace(/\/+$/, "");
    if (wildcardIdx >= 0) {
      const beforeWildcard = rawPattern.slice(0, wildcardIdx);
      // 通配符前已以 `/` 结尾（如 `src/**`）直接查该目录；落在文件名中部（如 `src/host-*.js`）回退到父目录。
      staticBase = beforeWildcard.endsWith("/")
        ? beforeWildcard.replace(/\/+$/, "")
        : path.posix.dirname(beforeWildcard);
      if (staticBase === ".") staticBase = "";
    }
    if (!staticBase) continue;
    const status = checkProjectPathExists(realRoot, staticBase, extraRoots);
    if (!status.exists) {
      if (missingPackage && !status.escaped && !isWorkspaceRootMetaPath(staticBase)) {
        skippedUnclonedPaths += 1;
        continue;
      }
      add(1, "error", "applies-to-missing", status.escaped
        ? `applies_to 路径越界项目根:${rawPattern}`
        : `applies_to 声明的代码目录/文件已不存在:${rawPattern}`, rawPattern);
    }
  }

  // 3. 逐行扫描正文（跳过代码块内路径检查，但检测代码块内静态 ASCII 目录树）
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStartLine = 0;
  let treeLinesInFence = 0;
  const fileDirAbs = path.dirname(fileSpec.abs);

  for (let i = bodyStartLine - 1; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);

    if (fenceMatch) {
      const marker = fenceMatch[1];
      const trailing = fenceMatch[2].trim();
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceStartLine = lineNo;
        treeLinesInFence = 0;
        continue;
      }
      // CommonMark 围栏闭合规则：必须同字符（` 或 ~）、长度 >= 开启围栏且行尾无 info string。
      if (marker[0] === fenceChar && marker.length >= fenceLen && trailing === "") {
        if (treeLinesInFence >= 4) {
          add(fenceStartLine, "warn", "ascii-tree", `检测到 ${treeLinesInFence} 行静态 ASCII 目录树，极易腐烂；建议删除，改由模型实时查目录或写架构守卫测试`);
        }
        inFence = false;
        continue;
      }
    }

    if (inFence) {
      if (ASCII_TREE_LINE_RE.test(line)) treeLinesInFence += 1;
      continue;
    }

    // 3a. Markdown 相对链接检查（先剥离行内反引号代码片段，避免把示例代码误判为死链）
    const lineOutsideInlineCode = line.replace(/`[^`\n]+`/g, "");
    for (const match of lineOutsideInlineCode.matchAll(MD_LINK_RE)) {
      const rawHref = match[1].trim();
      if (!rawHref || rawHref.startsWith("#") || /^(?:https?|mailto|tel|data):/i.test(rawHref)) continue;
      let cleanHref = rawHref.split("#")[0].split("?")[0];
      if (!cleanHref || PLACEHOLDER_CHARS_RE.test(cleanHref)) continue;
      try {
        cleanHref = decodeURIComponent(cleanHref);
      } catch {
        // 保留原始片段继续判定。
      }

      const resolved = path.resolve(fileDirAbs, cleanHref);
      if (!isWithinRoot(realRoot, resolved)) {
        add(lineNo, "error", "dead-link", `相对链接越界项目根:${rawHref}`, rawHref);
      } else if (!fs.existsSync(resolved)) {
        add(lineNo, "error", "dead-link", `相对链接指向不存在的目标:${rawHref}`, rawHref);
      }
    }

    // 3b. 反引号代码路径检查（先剥离 `#符号/锚点` 再剥离 `:行号` 与 `.json.<field>` 后缀）
    for (const match of line.matchAll(BACKTICK_RE)) {
      const token = match[1].trim();
      if (!token || /\s/.test(token) || !token.includes("/") || /^(?:https?|git|ssh|file):/i.test(token)) continue;
      if (!KNOWN_PATH_ROOTS.some((prefix) => token.startsWith(prefix))) continue;

      let pathOnly = token;
      const hashIdx = pathOnly.indexOf("#");
      if (hashIdx > 0) pathOnly = pathOnly.slice(0, hashIdx);
      // 先提取尾部 `:行号`（兼容 `file::symbol:42`），再剥离 `::symbol`，避免截断吞掉行号告警。
      let lineSuffixMatch = pathOnly.match(HARDCODED_LINE_SUFFIX_RE);
      if (lineSuffixMatch) pathOnly = pathOnly.slice(0, -lineSuffixMatch[0].length);
      const doubleColonIdx = pathOnly.indexOf("::");
      if (doubleColonIdx > 0) pathOnly = pathOnly.slice(0, doubleColonIdx);
      if (!lineSuffixMatch) {
        lineSuffixMatch = pathOnly.match(HARDCODED_LINE_SUFFIX_RE);
        if (lineSuffixMatch) pathOnly = pathOnly.slice(0, -lineSuffixMatch[0].length);
      }
      pathOnly = pathOnly.replace(JSON_FIELD_SUFFIX_RE, "$1").replace(/[,.;:]+$/, "");

      if (!pathOnly || PLACEHOLDER_CHARS_RE.test(pathOnly) || DOT_PAIR_SHORTHAND_RE.test(pathOnly)) continue;
      if (RUNTIME_EPHEMERAL_PREFIXES.some((prefix) => pathOnly.startsWith(prefix))) continue;

      if (lineSuffixMatch) {
        add(lineNo, "warn", "hardcoded-line-ref", `硬编码源码行号引用（${token}）极易失真，建议改用符号名或语义边界`, token);
      }

      const status = checkProjectPathExists(realRoot, pathOnly, extraRoots);
      if (!status.exists) {
        if (missingPackage && !status.escaped && !isWorkspaceRootMetaPath(pathOnly)) {
          skippedUnclonedPaths += 1;
          continue;
        }
        add(lineNo, "error", "dead-path", status.escaped
          ? `引用路径越界项目根:${pathOnly}`
          : `引用路径在当前工作区不存在:${pathOnly}`, pathOnly);
      }
    }
  }

  return { file: fileSpec.rel, lines: lineCount, bytes, findings, skippedUnclonedPaths };
}

/**
 * 扫描并评估项目 `.trellis/spec/` 全部 Markdown 文档的健康状态。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{warnLines?:number,errorLines?:number,warnBytes?:number,errorBytes?:number,strict?:boolean}} [options] 检查选项
 * @returns {{ok:boolean,specRootExists:boolean,scannedFiles:number,totalBytes:number,errors:number,warnings:number,budget:object,skippedPackages:Array<{name:string,path:string}>,files:object[],findings:object[]}} 诊断报告
 */
export function lintProjectSpecs(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const budget = {
    warnLines: options.warnLines ?? DEFAULT_SPEC_LINT_BUDGET.warnLines,
    errorLines: options.errorLines ?? DEFAULT_SPEC_LINT_BUDGET.errorLines,
    warnBytes: options.warnBytes ?? DEFAULT_SPEC_LINT_BUDGET.warnBytes,
    errorBytes: options.errorBytes ?? DEFAULT_SPEC_LINT_BUDGET.errorBytes,
  };
  const { specRootExists, files: specFiles } = listSpecMarkdownFiles(realRoot);
  if (!specRootExists) {
    return {
      ok: true,
      specRootExists: false,
      scannedFiles: 0,
      totalBytes: 0,
      errors: 0,
      warnings: 0,
      budget,
      skippedPackages: [],
      files: [],
      findings: [],
    };
  }

  const packageContext = buildPackageContext(realRoot);
  const skippedPackageMap = new Map();
  const fileReports = [];
  const allFindings = [];
  let totalBytes = 0;

  for (const fileSpec of specFiles) {
    const pkgInfo = resolveSpecPackageContext(realRoot, fileSpec.rel, packageContext);
    const report = lintSingleSpecFile(realRoot, fileSpec, budget, pkgInfo);
    if (pkgInfo.missingPackage && report.skippedUnclonedPaths > 0) {
      skippedPackageMap.set(pkgInfo.missingPackage.name, pkgInfo.missingPackage);
    }
    totalBytes += report.bytes;
    fileReports.push({
      file: report.file,
      lines: report.lines,
      bytes: report.bytes,
      errors: report.findings.filter((f) => f.severity === "error").length,
      warnings: report.findings.filter((f) => f.severity === "warn").length,
    });
    allFindings.push(...report.findings);
  }

  const errors = allFindings.filter((f) => f.severity === "error").length;
  const warnings = allFindings.filter((f) => f.severity === "warn").length;
  const skippedPackages = [...skippedPackageMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    ok: options.strict === true ? (errors === 0 && warnings === 0) : errors === 0,
    specRootExists: true,
    scannedFiles: specFiles.length,
    totalBytes,
    errors,
    warnings,
    budget,
    skippedPackages,
    files: fileReports,
    findings: allFindings,
  };
}
