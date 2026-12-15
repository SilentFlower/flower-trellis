/**
 * 1.0 自有托管范围、备份排除规则、平台识别与 M0 冻结基线加载器。
 *
 * 为什么净室自研该模块：
 * 彻底取代 `update-transaction.js` 与 `trellis-control.js` 对
 * `@mindfoldhq/trellis/dist/configurators/index.js` 和 `dist/commands/update.js` 的直接 import，
 * 让整个同步、快照、启停与迁移体系 100% 脱离上游包。
 */
import fs from "node:fs";
import path from "node:path";
import { PKG_ROOT } from "../../lib/paths.js";
import { readTemplateHashes } from "./hash.js";

const LEGACY_BASELINE_PATH = path.join(PKG_ROOT, "src", "migration", "legacy-baseline-0.6.json");

/**
 * 全部可能由 0.6.x 或 1.0 托管的平台与框架根目录清单。
 *
 * 覆盖一等公民（Claude Code / Codex）及历史 22 平台目录，确保跨版本补偿快照与回滚无漏网目录。
 */
export const ALL_MANAGED_DIRS = Object.freeze([
  ".trellis",
  ".claude",
  ".codex",
  ".agents",
  ".cursor",
  ".opencode",
  ".kilocode",
  ".kiro",
  ".gemini",
  ".agent",
  ".devin",
  ".qoder",
  ".codebuddy",
  ".github",
  ".factory",
  ".pi",
  ".reasonix",
  ".zcode",
  ".omp",
  ".trae",
  ".grok",
  ".kimi-code",
  ".snow",
]);

/** 1.0 一等公民平台与默认启用平台集合。 */
export const V1_DEFAULT_PLATFORMS = Object.freeze(["claude", "codex"]);
export const V1_SUPPORTED_PLATFORMS = Object.freeze(["claude", "codex"]);

/**
 * 不应进入补偿快照的用户数据、工作树与运行态路径前缀（对齐既有 update-backups.test.js 契约）。
 */
const EXCLUDED_EXACT_PATHS = new Set([
  ".trellis/.developer",
  ".trellis/.current-task",
  ".trellis/.ralph-state.json",
  ".trellis/.agent-log",
  ".trellis/.session-id",
  ".trellis/.plan-log",
]);

const EXCLUDED_DIR_PREFIXES = [
  ".trellis/workspace",
  ".trellis/tasks",
  ".trellis/spec",
  ".trellis/worktrees",
  ".trellis/worktree",
  ".trellis/.runtime",
  ".trellis/.agents",
];

/**
 * 历史 Trellis 平台 ID 与目录/前缀的映射表（供 `getConfiguredPlatforms` 兼容识别使用）。
 *
 * 注意：`claude-code` 是旧 `trellis-control.js` 公开契约使用的平台标识，
 * 1.0 新模块通过 `normalizeV1Platform()` 统一归一为 `claude`。
 */
const PLATFORM_DIR_PREFIXES = Object.freeze([
  { id: "claude-code", v1Id: "claude", prefixes: [".claude/"], detectFiles: [".claude/settings.json", ".claude/skills", ".claude/agents/trellis-implement.md"] },
  { id: "codex", v1Id: "codex", prefixes: [".codex/"], detectFiles: [".codex/hooks.json", ".codex/config.toml", ".codex/agents/trellis-implement.toml"] },
  { id: "cursor", v1Id: null, prefixes: [".cursor/"], detectFiles: [".cursor/hooks.json", ".cursor/commands"] },
  { id: "opencode", v1Id: null, prefixes: [".opencode/"], detectFiles: [".opencode/package.json", ".opencode/commands"] },
  { id: "kilo", v1Id: null, prefixes: [".kilocode/"], detectFiles: [".kilocode/workflows"] },
  { id: "kiro", v1Id: null, prefixes: [".kiro/"], detectFiles: [".kiro/agents", ".kiro/hooks"] },
  { id: "gemini", v1Id: null, prefixes: [".gemini/"], detectFiles: [".gemini/settings.json", ".gemini/agents"] },
  { id: "antigravity", v1Id: null, prefixes: [".agent/"], detectFiles: [".agent/workflows"] },
  { id: "devin", v1Id: null, prefixes: [".devin/"], detectFiles: [".devin/workflows"] },
  { id: "qoder", v1Id: null, prefixes: [".qoder/"], detectFiles: [".qoder/settings.json", ".qoder/agents"] },
  { id: "codebuddy", v1Id: null, prefixes: [".codebuddy/"], detectFiles: [".codebuddy/settings.json", ".codebuddy/agents"] },
  { id: "copilot", v1Id: null, prefixes: [".github/copilot", ".github/hooks/", ".github/agents/", ".github/prompts/", ".github/skills/"], detectFiles: [".github/copilot-instructions.md", ".github/hooks"] },
  { id: "droid", v1Id: null, prefixes: [".factory/"], detectFiles: [".factory/settings.json", ".factory/droids"] },
  { id: "pi", v1Id: null, prefixes: [".pi/"], detectFiles: [".pi/settings.json", ".pi/extensions"] },
  { id: "reasonix", v1Id: null, prefixes: [".reasonix/"], detectFiles: [".reasonix/skills"] },
  { id: "zcode", v1Id: null, prefixes: [".zcode/"], detectFiles: [".zcode/config.json", ".zcode/agents"] },
  { id: "omp", v1Id: null, prefixes: [".omp/"], detectFiles: [".omp/extensions", ".omp/agents"] },
  { id: "trae", v1Id: null, prefixes: [".trae/"], detectFiles: [".trae/hooks.json", ".trae/agents"] },
  { id: "grok", v1Id: null, prefixes: [".grok/"], detectFiles: [".grok/agents", ".grok/commands"] },
  { id: "kimi", v1Id: null, prefixes: [".kimi-code/"], detectFiles: [".kimi-code/skills"] },
  { id: "snow", v1Id: null, prefixes: [".snow/"], detectFiles: [".snow/SNOW.md", ".snow/agents"] },
]);

/**
 * 共享 JSON 中不含 `.trellis/` 或平台路径前缀、但属于旧 Trellis 默认注入的极简托管片段。
 *
 * 供解耦后的 `trellis-control.js` 做精确结构减法，避免猜测或误删用户配置。
 */
const LEGACY_SHARED_JSON_FRAGMENTS = Object.freeze({
  "claude-code": Object.freeze({
    ".claude/settings.json": Object.freeze({
      env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" },
      enabledPlugins: {},
    }),
  }),
  pi: Object.freeze({
    ".pi/settings.json": Object.freeze({
      enableSkillCommands: true,
      extensions: ["./extensions/trellis/index.ts"],
    }),
  }),
});

let cachedBaseline = null;

/**
 * 缓存并读取 M0 冻结的 `legacy-baseline-0.6.json`。
 *
 * @returns {object} 冻结基线对象
 */
export function loadLegacyBaseline() {
  if (!cachedBaseline) {
    cachedBaseline = JSON.parse(fs.readFileSync(LEGACY_BASELINE_PATH, "utf8"));
  }
  return cachedBaseline;
}

/**
 * 查询某条项目相对路径在冻结基线中对应的条目（精确文件优先，其次按 canonicalSkillRoots 查规范表）。
 *
 * @param {object} baseline 冻结基线对象
 * @param {string} relativePosixPath 项目内 POSIX 相对路径
 * @returns {object|null} 基线条目；非旧托管路径返回 null
 */
export function lookupLegacyBaselineEntry(baseline, relativePosixPath) {
  if (Object.prototype.hasOwnProperty.call(baseline.files, relativePosixPath)) {
    return baseline.files[relativePosixPath];
  }
  for (const rootSpec of baseline.canonicalSkillRoots) {
    const prefix = `${rootSpec.root}/`;
    if (relativePosixPath.startsWith(prefix)) {
      const subPath = relativePosixPath.slice(prefix.length);
      const bucket = baseline.skills[rootSpec.source];
      if (bucket && Object.prototype.hasOwnProperty.call(bucket, subPath)) {
        return bucket[subPath];
      }
    }
  }
  return null;
}

/**
 * 判断某相对路径是否应从补偿快照/备份扫描中排除。
 *
 * 与既有 `update-transaction.js` 与 `update-backups.test.js` 契约完全对齐：
 * 排除用户资料（`workspace`/`tasks`/`spec`）、工作树（`worktrees`/`worktree`）、
 * 运行态（`.runtime`/`.agents`）、时间戳备份（`.backup-*`）与 Python 字节码缓存。
 *
 * @param {string} candidatePath POSIX 相对路径（允许带尾部 `/`）
 * @returns {boolean} 是否排除
 */
export function shouldExcludeFromBackup(candidatePath) {
  if (typeof candidatePath !== "string" || !candidatePath) return false;
  const normalized = candidatePath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return false;

  if (EXCLUDED_EXACT_PATHS.has(normalized)) return true;

  for (const prefix of EXCLUDED_DIR_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
  }

  // 排除所有 .trellis/.backup-* 历史备份目录（包括 .backup-flower 与时间戳目录）。
  if (normalized.startsWith(".trellis/.backup-")) return true;

  // 排除全部受管平台目录下的并行工作树（如 .claude/worktrees/、.cursor/worktrees/），
  // 避免补偿快照或回滚影响其他活跃 worktree。
  const segments = normalized.split("/");
  if (segments.length >= 2 && segments[1] === "worktrees" && ALL_MANAGED_DIRS.includes(segments[0])) {
    return true;
  }

  // 排除运行时易失 Python 字节码缓存与临时文件。
  if (segments.includes("__pycache__")) return true;
  const leaf = segments[segments.length - 1];
  if (leaf.endsWith(".pyc") || leaf.endsWith(".tmp")) return true;

  return false;
}

/**
 * 读取项目已配置的平台集合（返回旧 `trellis-control.js` 兼容 ID，如 `"claude-code"`、`"codex"`）。
 *
 * 优先依据 `.trellis/.template-hashes.json` 中的受管路径前缀推断，
 * 缺失时回退检查各平台特征文件，零上游依赖。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {Set<string>} 已配置平台 ID 集合
 */
export function getConfiguredPlatforms(projectRoot) {
  const configured = new Set();
  let hashes = {};
  try {
    hashes = readTemplateHashes(projectRoot);
  } catch {
    hashes = {};
  }

  const hashKeys = Object.keys(hashes);
  for (const entry of PLATFORM_DIR_PREFIXES) {
    if (hashKeys.some((key) => entry.prefixes.some((prefix) => key.startsWith(prefix)))) {
      configured.add(entry.id);
    }
  }

  if (configured.size > 0) return configured;

  // 无 template-hashes 证据时回退到磁盘特征探测。
  for (const entry of PLATFORM_DIR_PREFIXES) {
    if (entry.detectFiles.some((rel) => fs.existsSync(path.join(projectRoot, ...rel.split("/"))))) {
      configured.add(entry.id);
    }
  }
  return configured;
}

/**
 * 将平台 ID 归一为 1.0 规范平台名（`claude` / `codex`），忽略非 1.0 一等公民平台。
 *
 * @param {Iterable<string>} rawPlatforms 原始平台名或 CLI flag（如 `--claude` / `claude-code`）
 * @returns {string[]} 去重排序后的 1.0 平台列表
 */
export function normalizeV1Platforms(rawPlatforms) {
  const out = new Set();
  for (const item of rawPlatforms || []) {
    const cleaned = String(item || "").trim().replace(/^--/, "").toLowerCase();
    if (cleaned === "claude" || cleaned === "claude-code") out.add("claude");
    else if (cleaned === "codex") out.add("codex");
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

/**
 * 为 1.0 同步或迁移推导目标项目应启用的 1.0 平台列表；若项目未探测到任何一等公民平台，回退默认双平台。
 *
 * 为什么不能只依赖 `.template-hashes.json` 的 `.codex/` 前缀：
 * 1.0 将 Codex 技能渲染到 `.agents/skills/`，宿主配置 `.codex/hooks.json` 走外科手术合并而不入
 * `.template-hashes.json`；因此需综合哈希前缀与磁盘特征文件判定双平台，确保二次升级 100% 幂等。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string[]} [explicitPlatforms] 显式传入的平台列表
 * @returns {string[]} 1.0 平台列表
 */
export function resolveV1Platforms(projectRoot, explicitPlatforms = []) {
  const explicit = normalizeV1Platforms(explicitPlatforms);
  if (explicit.length > 0) return explicit;

  const detected = new Set(normalizeV1Platforms(getConfiguredPlatforms(projectRoot)));
  let hashes = {};
  try {
    hashes = readTemplateHashes(projectRoot);
  } catch {
    hashes = {};
  }
  const hashKeys = Object.keys(hashes);
  if (
    hashKeys.some((k) => k.startsWith(".claude/"))
    || [".claude/settings.json", ".claude/skills"].some((rel) => fs.existsSync(path.join(projectRoot, ...rel.split("/"))))
  ) {
    detected.add("claude");
  }
  if (
    hashKeys.some((k) => k.startsWith(".codex/") || k.startsWith(".agents/skills/"))
    || [".codex/hooks.json", ".agents/skills"].some((rel) => fs.existsSync(path.join(projectRoot, ...rel.split("/"))))
  ) {
    detected.add("codex");
  }

  return detected.size > 0
    ? [...detected].sort((a, b) => a.localeCompare(b))
    : [...V1_DEFAULT_PLATFORMS];
}

/**
 * 从 M0 冻结基线提取指定平台在旧 `trellis-control.js` 所需的全部受管路径、默认哈希与共享 JSON 片段。
 *
 * @param {string} platform 旧平台 ID（如 `"claude-code"`、`"codex"`）
 * @returns {Array<{path:string,hashes:string[],jsonFragment:string|null}>} 平台受管入口描述
 */
export function collectLegacyPlatformControlEntries(platform) {
  const spec = PLATFORM_DIR_PREFIXES.find((item) => item.id === platform);
  if (!spec) return [];

  const baseline = loadLegacyBaseline();
  const entries = new Map();
  const add = (relPath, prefixedHashes, jsonFragment = null) => {
    let record = entries.get(relPath);
    if (!record) {
      record = { path: relPath, hashes: new Set(), jsonFragment: null };
      entries.set(relPath, record);
    }
    for (const h of prefixedHashes || []) {
      const hex = h.startsWith("sha256:") ? h.slice("sha256:".length) : h;
      if (hex) record.hashes.add(hex);
    }
    if (jsonFragment !== null) record.jsonFragment = jsonFragment;
  };

  // 1. 匹配 files 中属于该平台前缀的文件。
  for (const [relPath, entry] of Object.entries(baseline.files)) {
    if (spec.prefixes.some((prefix) => relPath.startsWith(prefix))) {
      add(relPath, entry.hashes);
    }
  }

  // 2. 匹配 canonicalSkillRoots 中该平台对应的规范 Skill 目录。
  const normalizedName = spec.v1Id || spec.id;
  for (const rootSpec of baseline.canonicalSkillRoots) {
    if (!rootSpec.platforms.includes(normalizedName)) continue;
    const bucket = baseline.skills[rootSpec.source] || {};
    for (const [subPath, entry] of Object.entries(bucket)) {
      add(`${rootSpec.root}/${subPath}`, entry.hashes);
    }
  }

  // 3. 注入不含 `.trellis/` 路径的精确共享 JSON 默认片段。
  const sharedFragments = LEGACY_SHARED_JSON_FRAGMENTS[platform] || {};
  for (const [relPath, fragment] of Object.entries(sharedFragments)) {
    add(relPath, [], JSON.stringify(fragment));
  }

  return [...entries.values()]
    .map((item) => ({
      path: item.path,
      hashes: [...item.hashes].sort(),
      jsonFragment: item.jsonFragment,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
