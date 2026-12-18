/**
 * Flower Trellis 1.0 自有模板同步、5 步事务迁移与卸载引擎。
 *
 * 硬性安全不变量：
 * 1. `--dry-run` 严格零写盘，返回【新增/更新】【自动清理】【保留/归档】三栏预览；
 * 2. 严禁用 `.flower/state.json` 的 `patches[].resultHash` 授权删除（防误删 0.6 用户改后打补丁文件）；
 * 3. `--force` 仅表示非交互执行，用户修改过的文件一律原子归档至 `.trellis/.legacy-preserved/`，绝不静默丢弃；
 * 4. 任何写盘前通过 `createUpdateSnapshot` + `extendUpdateSnapshot` 覆盖全部计划触达路径，异常即原子回滚；
 * 5. 退役 `flower/skill-garden` 前检查第三方反向依赖并通过 `ProjectStore` Ajv 预校验；
 * 6. 业务仓 `.trellis/scripts/` 始终保持 `0 KB`。
 */
import fs from "node:fs";
import path from "node:path";
import { LEGACY_SKILL_GARDEN_PLUGIN_ID } from "../../constants.js";
import {
  captureConfigPreserveSnapshot,
  listTopLevelKeys,
  restoreConfigPreserveSnapshot,
  V1_PRESERVED_TOP_LEVEL_KEYS,
} from "../../lib/config-preserver.js";
import { copyPath } from "../../lib/fs-utils.js";
import { planLegacyManifestMigration } from "../../lib/manifest.js";
import { describeInstalledCommonSkillSync } from "../../lib/skill-catalog.js";
import {
  normalizeUpdateBackupRetention,
  pruneUpdateBackups,
  snapshotUpdateBackups,
} from "../../lib/update-backups.js";
import {
  createUpdateSnapshot,
  disposeUpdateSnapshot,
  extendUpdateSnapshot,
  restoreUpdateSnapshot,
} from "../../lib/update-transaction.js";
import { classifyVersionRelation } from "../../lib/version-compare.js";
import { flowerVersion } from "../../lib/versions.js";
import {
  detectWorkspacePackages,
  formatPackagesConfigBlock,
} from "../../lib/workspace-packages.js";
import {
  validatePluginLock,
  validatePluginsFile,
  validatePluginState,
} from "../../plugin/schemas/project-files.js";
import { ProjectStore } from "../../plugin/state/project-store.js";
import {
  assertOrdinaryProjectRoot,
  assertSafeRelativePath,
  atomicWriteFile,
  computeTemplateHash,
  hashFileBuffer,
  readTemplateHashes,
  resolveSafeProjectPath,
  writeTemplateHashes,
} from "./hash.js";
import { planHostConfigStrip, planHostConfigSync } from "./host-config.js";
import {
  ALL_MANAGED_DIRS,
  loadLegacyBaseline,
  lookupLegacyBaselineEntry,
  resolveV1Platforms,
} from "./managed-scopes.js";
import { renderV1Templates } from "./templates.js";

const LEGACY_PRESERVED_ROOT = ".trellis/.legacy-preserved";
const V1_CONTROL_STATE_REL = ".flower/ft-control.json";
const LEGACY_CONTROL_STATE_REL = ".flower/trellis-control.json";

function targetV1Version() {
  const ver = flowerVersion();
  const major = Number.parseInt(String(ver).split(".")[0], 10);
  return Number.isFinite(major) && major >= 1 ? ver : "1.0.0";
}

function assertNotDisabled(realRoot, actionLabel) {
  if (fs.existsSync(resolveSafeProjectPath(realRoot, V1_CONTROL_STATE_REL, { expectKind: "file" }))) {
    throw new Error(`项目当前处于 disabled 状态，请先执行 enable 恢复后再${actionLabel}`);
  }
  if (fs.existsSync(resolveSafeProjectPath(realRoot, LEGACY_CONTROL_STATE_REL, { expectKind: "file" }))) {
    throw new Error(`项目处于旧版 disabled 状态（${LEGACY_CONTROL_STATE_REL}），请先使用 0.6.x enable 恢复后再${actionLabel}`);
  }
}

function rollbackSnapshotOrThrow(snapshot, label, error) {
  const recovery = restoreUpdateSnapshot(snapshot);
  if (recovery.ok) {
    disposeUpdateSnapshot(snapshot);
    throw error;
  }
  const compError = new Error(
    `${label}失败且回滚不完整:${error.message};未恢复 ${recovery.failedPaths.length} 个路径;快照:${recovery.manifestPath}`,
    { cause: error },
  );
  compError.code = "UPDATE_COMPENSATION_INCOMPLETE";
  compError.details = recovery;
  throw compError;
}

/** 绝不可作为旧垃圾删除或覆盖的用户神圣根路径。 */
const SACRED_EXACT_PATHS = new Set([
  ".trellis/.developer",
  ".trellis/.gitignore",
  ".gitattributes",
]);
const SACRED_PREFIXES = [
  ".trellis/spec/",
  ".trellis/tasks/",
  ".trellis/workspace/",
  ".trellis/.legacy-preserved/",
  ".trellis/.runtime/",
];

/**
 * 判断路径是否属于用户神圣保护白名单。
 *
 * @param {string} relPosix POSIX 相对路径
 * @returns {boolean} 是否神圣不可触碰
 */
function isSacredUserPath(relPosix) {
  if (SACRED_EXACT_PATHS.has(relPosix)) return true;
  return SACRED_PREFIXES.some((prefix) => relPosix.startsWith(prefix));
}

/**
 * 读取项目 `.trellis/.version`（去除首尾空白）；缺失返回 null。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {string|null} 版本字符串
 */
export function readProjectVersion(realRoot) {
  const versionPath = resolveSafeProjectPath(realRoot, ".trellis/.version", { expectKind: "file" });
  if (!fs.existsSync(versionPath)) return null;
  const text = fs.readFileSync(versionPath, "utf8").trim();
  return text || null;
}

/**
 * 判断项目是否需要触发 `0.5.x` / `0.6.x` → `1.0.0` 迁移。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{isLegacy:boolean,fromVersion:string|null}} 迁移判定结果
 */
export function detectLegacyMigration(realRoot) {
  const version = readProjectVersion(realRoot);
  if (version) {
    const major = Number.parseInt(version.split(".")[0], 10);
    if (Number.isFinite(major) && major < 1) {
      return { isLegacy: true, fromVersion: version };
    }
  }
  const legacyManifest = resolveSafeProjectPath(realRoot, ".trellis/.flower-manifest.json", { expectKind: "file" });
  if (fs.existsSync(legacyManifest)) {
    return { isLegacy: true, fromVersion: version || "0.5.x" };
  }
  const store = new ProjectStore(realRoot);
  const pluginsFile = store.readPlugins();
  const lock = store.readLock();
  const state = store.readState();
  const hasSkillGarden = pluginsFile.plugins.some(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID)
    || Boolean(lock?.plugins.some(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID))
    || Boolean(state?.plugins.some(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID));
  if (hasSkillGarden) {
    return { isLegacy: true, fromVersion: version || "0.6.x" };
  }
  return { isLegacy: false, fromVersion: version };
}

/**
 * 递归列出某受管目录下全部普通文件（跳过软链、易失缓存与神圣目录）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} dirRel 受管目录 POSIX 相对路径
 * @returns {string[]} 排序后的 POSIX 相对路径列表
 */
function listManagedFilesUnder(realRoot, dirRel) {
  const absDir = path.join(realRoot, ...dirRel.split("/"));
  const rootStat = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  const results = [];
  const walk = (absCurrent, relCurrent) => {
    for (const entry of fs.readdirSync(absCurrent, { withFileTypes: true })) {
      if (entry.name === "__pycache__" || entry.name.endsWith(".pyc")) continue;
      const relChild = `${relCurrent}/${entry.name}`;
      if (isSacredUserPath(relChild) || isSacredUserPath(`${relChild}/`)) continue;
      if (relChild.startsWith(".trellis/.backup-")) continue;
      const absChild = path.join(absCurrent, entry.name);
      const stat = fs.lstatSync(absChild);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(absChild, relChild);
      else if (stat.isFile()) results.push(relChild);
    }
  };
  walk(absDir, dirRel);
  return results.sort((a, b) => a.localeCompare(b));
}

/**
 * 扫描项目内所有第三方外部 Plugin 拥有的精确路径与目录子树前缀（绝不可被 1.0 迁移误删）。
 *
 * 为什么必须支持 `kind === "directory"` 前缀：
 * `transaction-writer.js` 会为部分插件登记目录级独占所有权（如 `.claude/skills/foo`），
 * 仅做精确文件路径匹配会漏保护目录下的 `SKILL.md` 等子文件。
 *
 * @param {object|null} state `.flower/state.json` 解析对象
 * @returns {{externalPluginIds:string[],protectedExactPaths:Set<string>,protectedDirPrefixes:string[]}} 保护描述
 */
function collectExternalPluginProtection(state) {
  const externalPluginIds = [];
  const protectedExactPaths = new Set();
  const protectedDirPrefixes = [];
  for (const plugin of state?.plugins || []) {
    if (plugin.id === LEGACY_SKILL_GARDEN_PLUGIN_ID) continue;
    externalPluginIds.push(plugin.id);
    for (const entry of plugin.paths || []) {
      const normalized = entry.path.replace(/\/+$/, "");
      protectedExactPaths.add(normalized);
      if (entry.kind === "directory") {
        protectedDirPrefixes.push(`${normalized}/`);
      }
    }
  }
  return {
    externalPluginIds: externalPluginIds.sort((a, b) => a.localeCompare(b)),
    protectedExactPaths,
    protectedDirPrefixes,
  };
}

/**
 * 判断某相对路径是否受外部 Plugin 精确路径或目录所有权保护。
 *
 * @param {string} relPosix POSIX 相对路径
 * @param {{protectedExactPaths:Set<string>,protectedDirPrefixes:string[]}} protection 保护描述
 * @returns {boolean} 是否受保护
 */
function isProtectedByExternalPlugin(relPosix, protection) {
  if (protection.protectedExactPaths.has(relPosix)) return true;
  return protection.protectedDirPrefixes.some((prefix) => relPosix.startsWith(prefix));
}

/**
 * 检测项目内已启用的 6 个原 `common` 垂直工具（1.0 迁移时原样保留续管，绝不清理）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {object} baseline 冻结基线
 * @returns {{skills:string[],protectedPrefixes:string[]}} 已启用垂直工具清单与保护前缀
 */
function detectCommonVerticalSkills(realRoot, baseline) {
  const found = new Set();
  const protectedPrefixes = [];
  const commonNames = Object.keys(baseline.commonVerticalSkills?.skills || {});
  for (const name of commonNames) {
    for (const root of [".claude/skills", ".agents/skills"]) {
      const relDir = `${root}/${name}`;
      const absDir = path.join(realRoot, ...relDir.split("/"));
      const stat = fs.lstatSync(absDir, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
        found.add(name);
        protectedPrefixes.push(`${relDir}/`);
      }
    }
  }
  return {
    skills: [...found].sort((a, b) => a.localeCompare(b)),
    protectedPrefixes,
  };
}

function listSourceFilesRecursively(sourceRoot, relBase = "") {
  const out = [];
  if (!fs.existsSync(sourceRoot)) return out;
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "__pycache__" || entry.name === ".DS_Store") continue;
    const abs = path.join(sourceRoot, entry.name);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (stat.isDirectory()) out.push(...listSourceFilesRecursively(abs, rel));
    else if (stat.isFile() && !entry.name.endsWith(".pyc")) out.push({ rel, abs });
  }
  return out;
}

function belongsToEnabledPlatform(relPath, enabledPlatforms) {
  if (relPath.startsWith(".claude/")) return enabledPlatforms.includes("claude");
  if (relPath.startsWith(".agents/") || relPath.startsWith(".codex/")) return enabledPlatforms.includes("codex");
  return true;
}

function formatBackupTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

function allocateBackupDirRel(realRoot) {
  const now = new Date();
  for (let offsetSec = 0; offsetSec < 60; offsetSec += 1) {
    const candidate = `.trellis/.backup-${formatBackupTimestamp(new Date(now.getTime() + offsetSec * 1000))}`;
    if (!fs.existsSync(path.join(realRoot, ...candidate.split("/")))) {
      return candidate;
    }
  }
  return `.trellis/.backup-${formatBackupTimestamp(new Date(now.getTime() + 60_000))}`;
}

/**
 * 规划 0.6 旧名内置垂直工具（如 `aliyun-dms-query` → `aliyun-ops`）的事务内迁移计划。
 *
 * 严格遵守单平台过滤、`--dry-run` 预览可见与 `resolveArchiveDestination` 重名防丢归档，
 * 绝不越界触碰未选定平台，也绝不覆盖用户已经自定义过的目标目录或已有归档副本。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string[]} enabledPlatforms 当前启用平台
 * @param {Set<string>} reservedArchivePaths 本轮已预留归档目标
 * @returns {{writes:Array<{path:string,content:Buffer}>,archives:Array<{from:string,to:string,content:Buffer,removeSource:boolean}>,oldDirs:string[]}} 迁名计划
 */
function planLegacyCommonSkillRenames(realRoot, enabledPlatforms, reservedArchivePaths) {
  const writes = [];
  const archives = [];
  const oldDirs = [];
  const { refreshes, removedTargets } = describeInstalledCommonSkillSync(realRoot);

  for (const item of refreshes) {
    if (!belongsToEnabledPlatform(item.target, enabledPlatforms)) continue;
    const dstAbs = resolveSafeProjectPath(realRoot, item.target, { expectKind: "directory" });
    if (fs.existsSync(dstAbs)) continue;
    for (const srcFile of listSourceFilesRecursively(item.source)) {
      const targetRel = `${item.target}/${srcFile.rel}`;
      assertSafeRelativePath(targetRel, "旧垂直技能迁移目标");
      writes.push({ path: targetRel, content: fs.readFileSync(srcFile.abs) });
    }
  }

  for (const oldRel of new Set(removedTargets)) {
    if (!belongsToEnabledPlatform(oldRel, enabledPlatforms)) continue;
    const oldAbs = resolveSafeProjectPath(realRoot, oldRel, { expectKind: "directory" });
    const stat = fs.lstatSync(oldAbs, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    oldDirs.push(oldRel);
    for (const fileRel of listFilesRecursivelyStrict(realRoot, oldRel)) {
      const buf = fs.readFileSync(path.join(realRoot, ...fileRel.split("/")));
      const archiveTo = resolveArchiveDestination(realRoot, fileRel, buf, reservedArchivePaths);
      archives.push({ from: fileRel, to: archiveTo, content: buf, removeSource: true });
    }
  }

  return { writes, archives, oldDirs };
}

/**
 * 计算归档到 `.trellis/.legacy-preserved/<rel>` 的防撞目标路径。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} relPosix 原相对路径
 * @param {Buffer} sourceBuf 源文件字节
 * @param {Set<string>} reserved 本轮已预留的归档目标路径
 * @returns {string} 归档目标相对路径
 */
function resolveArchiveDestination(realRoot, relPosix, sourceBuf, reserved) {
  const baseTarget = `${LEGACY_PRESERVED_ROOT}/${relPosix}`;
  const isAvailableOrIdentical = (candidate) => {
    if (reserved.has(candidate)) return false;
    const abs = path.join(realRoot, ...candidate.split("/"));
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) return true;
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    return fs.readFileSync(abs).equals(sourceBuf);
  };

  if (isAvailableOrIdentical(baseTarget)) {
    reserved.add(baseTarget);
    return baseTarget;
  }
  for (let suffix = 1; suffix <= 999; suffix += 1) {
    const candidate = `${baseTarget}.${suffix}`;
    if (isAvailableOrIdentical(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
  throw new Error(`归档目标路径冲突过多:${baseTarget}`);
}

/**
 * 预校验并规划从 `.flower/{plugins,plugin-lock,state}.json` 中安全退役 `flower/skill-garden`。
 *
 * 若有第三方插件在 `plugin-lock.json` 中显式依赖 `flower/skill-garden`，立即 fail-closed 抛错。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{retiredPlugins:string[],keptExternalPlugins:string[],nextPlugins:object|null,nextLock:object|null,nextState:object|null}} 退役规划
 */
function planSkillGardenRetirement(realRoot) {
  const store = new ProjectStore(realRoot);
  const pluginsFile = store.readPlugins();
  const lock = store.readLock();
  const state = store.readState();

  const retired = new Set();
  const keptExternal = new Set();

  for (const item of pluginsFile.plugins || []) {
    if (item.id === LEGACY_SKILL_GARDEN_PLUGIN_ID) retired.add(item.id);
    else keptExternal.add(item.id);
  }
  for (const item of lock?.plugins || []) {
    if (item.id === LEGACY_SKILL_GARDEN_PLUGIN_ID) retired.add(item.id);
    else keptExternal.add(item.id);
  }
  for (const item of state?.plugins || []) {
    if (item.id === LEGACY_SKILL_GARDEN_PLUGIN_ID) retired.add(item.id);
    else keptExternal.add(item.id);
  }

  if (retired.size === 0) {
    return {
      retiredPlugins: [],
      keptExternalPlugins: [...keptExternal].sort((a, b) => a.localeCompare(b)),
      nextPlugins: null,
      nextLock: null,
      nextState: null,
    };
  }

  // P1 防线：检查是否存在第三方插件显式依赖 flower/skill-garden，存在即 fail-closed 阻断。
  if (lock) {
    const dependents = lock.plugins
      .filter((plugin) => (
        plugin.id !== LEGACY_SKILL_GARDEN_PLUGIN_ID
        && Object.prototype.hasOwnProperty.call(plugin.dependencies || {}, LEGACY_SKILL_GARDEN_PLUGIN_ID)
      ))
      .map((plugin) => plugin.id)
      .sort((a, b) => a.localeCompare(b));
    if (dependents.length > 0) {
      throw new Error(
        `以下外部 Plugin 仍依赖已退役的 ${LEGACY_SKILL_GARDEN_PLUGIN_ID}，拒绝自动迁移:${dependents.join(", ")}`,
      );
    }
  }

  const nextPlugins = fs.existsSync(path.join(realRoot, ".flower", "plugins.json"))
    ? validatePluginsFile({
      ...pluginsFile,
      plugins: pluginsFile.plugins.filter((item) => item.id !== LEGACY_SKILL_GARDEN_PLUGIN_ID),
    })
    : null;

  const nextLock = lock
    ? validatePluginLock({
      ...lock,
      roots: lock.roots.filter((id) => id !== LEGACY_SKILL_GARDEN_PLUGIN_ID),
      plugins: lock.plugins.filter((item) => item.id !== LEGACY_SKILL_GARDEN_PLUGIN_ID),
    })
    : null;

  const nextState = state
    ? validatePluginState({
      ...state,
      plugins: state.plugins.filter((item) => item.id !== LEGACY_SKILL_GARDEN_PLUGIN_ID),
    })
    : null;

  return {
    retiredPlugins: [...retired].sort((a, b) => a.localeCompare(b)),
    keptExternalPlugins: [...keptExternal].sort((a, b) => a.localeCompare(b)),
    nextPlugins,
    nextLock,
    nextState,
  };
}

/**
 * 自底向上清理因删除旧托管文件而变空的受管子目录（绝不删除项目根或 `.trellis` 根）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string[]} deletedFiles 本轮删除的文件相对路径列表
 * @returns {void}
 */
function pruneEmptyManagedDirectories(realRoot, deletedFiles) {
  const protectedRoots = new Set([".", ".trellis", ".flower", ".claude", ".codex", ".agents"]);
  const candidateDirs = new Set();

  for (const rel of deletedFiles) {
    let dir = path.posix.dirname(rel);
    while (dir && dir !== "." && !protectedRoots.has(dir)) {
      candidateDirs.add(dir);
      dir = path.posix.dirname(dir);
    }
  }

  // 先删深层目录，再删浅层父目录。
  const sortedDirs = [...candidateDirs].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const dirRel of sortedDirs) {
    const absDir = path.join(realRoot, ...dirRel.split("/"));
    const stat = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;

    // 若目录内仅剩 Python 字节码缓存目录 __pycache__（非软链），清理后再移除空目录。
    const entries = fs.readdirSync(absDir);
    if (entries.length === 1 && entries[0] === "__pycache__") {
      const pycacheAbs = path.join(absDir, "__pycache__");
      const pycacheStat = fs.lstatSync(pycacheAbs, { throwIfNoEntry: false });
      if (pycacheStat && !pycacheStat.isSymbolicLink() && pycacheStat.isDirectory()) {
        fs.rmSync(pycacheAbs, { recursive: true, force: true });
      }
    }
    if (fs.readdirSync(absDir).length === 0) {
      fs.rmdirSync(absDir);
    }
  }
}

/**
 * 列出某历史备份目录（如 `.trellis/.backup-flower`）下的全部普通文件供归档。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} relDir 备份目录相对路径
 * @returns {string[]} 相对路径列表
 */
function listFilesRecursivelyStrict(realRoot, relDir) {
  const absDir = resolveSafeProjectPath(realRoot, relDir, { expectKind: "directory" });
  if (!fs.existsSync(absDir)) return [];
  const out = [];
  const walk = (absCur, relCur) => {
    for (const entry of fs.readdirSync(absCur, { withFileTypes: true })) {
      const relChild = `${relCur}/${entry.name}`;
      const absChild = resolveSafeProjectPath(realRoot, relChild);
      const stat = fs.lstatSync(absChild);
      if (stat.isDirectory()) walk(absChild, relChild);
      else if (stat.isFile()) out.push(relChild);
    }
  };
  walk(absDir, relDir);
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * 规划旧版（0.5.x / 0.6.x）`.trellis/workspace/` 历史日记的归档清单。
 *
 * 为什么遇到软链或特殊文件时跳过归档并告警，而不是抛错中断迁移：
 * 早期 0.6 项目允许用户把 `.trellis/workspace` 软链到外部共享目录（`auto_trust_trellis_symlinks`），
 * 跳过软链既可保护外部目标不被删除，也可避免 `update-transaction` 快照扫描因软链阻断核心升级。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{files:string[],includeWorkspaceScope:boolean,removeEmptyDir:boolean,warning:string|null}} 归档规划
 */
function planLegacyWorkspaceArchive(realRoot) {
  const wsAbs = path.join(realRoot, ".trellis", "workspace");
  const rootStat = fs.lstatSync(wsAbs, { throwIfNoEntry: false });
  if (!rootStat) {
    return { files: [], includeWorkspaceScope: false, removeEmptyDir: false, warning: null };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      files: [],
      includeWorkspaceScope: false,
      removeEmptyDir: false,
      warning: ".trellis/workspace 为软链或非普通目录，跳过自动归档以保护外部目标",
    };
  }

  const files = [];
  const walk = (absCur, relCur) => {
    for (const entry of fs.readdirSync(absCur, { withFileTypes: true })) {
      const relChild = `${relCur}/${entry.name}`;
      const absChild = path.join(absCur, entry.name);
      const stat = fs.lstatSync(absChild);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        return relChild;
      }
      if (stat.isDirectory()) {
        const unsafe = walk(absChild, relChild);
        if (unsafe) return unsafe;
      } else {
        files.push(relChild);
      }
    }
    return null;
  };

  const unsafePath = walk(wsAbs, ".trellis/workspace");
  if (unsafePath) {
    return {
      files: [],
      includeWorkspaceScope: false,
      removeEmptyDir: false,
      warning: `.trellis/workspace 内含软链或特殊文件（${unsafePath}），跳过自动归档以保护原目录`,
    };
  }
  files.sort((a, b) => a.localeCompare(b));
  return {
    files,
    includeWorkspaceScope: true,
    removeEmptyDir: files.length === 0,
    warning: null,
  };
}

/**
 * 递归移除目标目录下所有空子目录（仅操作普通目录，绝不跨越软链）。
 *
 * @param {string} absDir 目录绝对路径
 * @returns {boolean} 处理后目录本身是否为空并可移除
 */
function removeEmptyDirectoryTree(absDir) {
  const stat = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childAbs = path.join(absDir, entry.name);
    const childStat = fs.lstatSync(childAbs, { throwIfNoEntry: false });
    if (childStat && !childStat.isSymbolicLink() && childStat.isDirectory()) {
      removeEmptyDirectoryTree(childAbs);
    }
  }
  if (fs.readdirSync(absDir).length === 0) {
    fs.rmdirSync(absDir);
    return true;
  }
  return false;
}

/**
 * 初始化全新 1.0 项目（零 Python、零上游依赖、支持 `--dry-run`）。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{platforms?:string[],dryRun?:boolean,templatesRoot?:string,developer?:string|null}} [options] 初始化选项
 * @returns {object} 初始化结果与三栏摘要
 */
export function initProject(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const legacy = detectLegacyMigration(realRoot);
  if (legacy.isLegacy) {
    throw new Error(`检测到旧版项目（${legacy.fromVersion || "0.6.x"}），请执行 update 完成迁移，禁止直接 init 覆盖`);
  }
  assertNotDisabled(realRoot, "初始化");
  const dryRun = options.dryRun === true;
  const platforms = resolveV1Platforms(realRoot, options.platforms);
  const rendered = renderV1Templates({ platforms, templatesRoot: options.templatesRoot });
  const hostPlan = planHostConfigSync(realRoot, {
    platforms: rendered.platforms,
    agentsBlock: rendered.agentsBlock,
    cleanLegacy: false,
  });

  const existingHashes = readTemplateHashes(realRoot);
  const addedOrUpdated = [];
  const kept = [];
  const fileWrites = [];
  const nextHashes = { ...existingHashes };

  for (const [rel, buf] of rendered.files) {
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    const newHex = computeTemplateHash(buf);
    if (!fs.existsSync(abs)) {
      fileWrites.push({ path: rel, content: buf });
      addedOrUpdated.push(rel);
      nextHashes[rel] = newHex;
    } else {
      const currentHash = hashFileBuffer(fs.readFileSync(abs));
      if (currentHash.hex === newHex) {
        nextHashes[rel] = newHex;
      } else if (existingHashes[rel] === currentHash.hex) {
        fileWrites.push({ path: rel, content: buf });
        addedOrUpdated.push(rel);
        nextHashes[rel] = newHex;
      } else {
        kept.push(rel);
      }
    }
  }

  // 默认 .trellis/config.yaml 仅在缺失时写入；若探测到多仓/子模块拓扑则自动生成 packages 声明。
  const configAbs = resolveSafeProjectPath(realRoot, ".trellis/config.yaml", { expectKind: "file" });
  const detectedPackages = !fs.existsSync(configAbs) ? detectWorkspacePackages(realRoot) : [];
  if (!fs.existsSync(configAbs)) {
    const initialConfigYaml = detectedPackages.length > 0
      ? `${rendered.defaultConfigYaml.trimEnd()}\n\n${formatPackagesConfigBlock(detectedPackages)}\n`
      : rendered.defaultConfigYaml;
    fileWrites.push({ path: ".trellis/config.yaml", content: Buffer.from(initialConfigYaml, "utf8") });
    addedOrUpdated.push(".trellis/config.yaml");
    nextHashes[".trellis/config.yaml"] = computeTemplateHash(initialConfigYaml);
  }

  // .trellis/.gitignore 仅在缺失时写入。
  const trellisGitignoreAbs = resolveSafeProjectPath(realRoot, ".trellis/.gitignore", { expectKind: "file" });
  const defaultTrellisGitignore = ".developer\n.current-task\n.runtime/\n.backup-*\n*.tmp\n";
  if (!fs.existsSync(trellisGitignoreAbs)) {
    fileWrites.push({ path: ".trellis/.gitignore", content: Buffer.from(defaultTrellisGitignore, "utf8") });
    addedOrUpdated.push(".trellis/.gitignore");
  }

  for (const hw of hostPlan.writes) {
    if (!addedOrUpdated.includes(hw.path)) addedOrUpdated.push(hw.path);
  }

  if (!dryRun) {
    const snapshot = createUpdateSnapshot(realRoot);
    try {
      const touchPaths = [
        ...fileWrites.map((item) => item.path),
        ...hostPlan.writes.map((item) => item.path),
        ...(options.developer ? [".trellis/.developer"] : []),
        ".trellis/.template-hashes.json",
        ".trellis/.version",
      ];
      extendUpdateSnapshot(snapshot, [...new Set(touchPaths)]);

      fs.mkdirSync(path.join(realRoot, ".trellis", "spec"), { recursive: true });
      fs.mkdirSync(path.join(realRoot, ".trellis", "tasks"), { recursive: true });
      for (const item of fileWrites) {
        const abs = resolveSafeProjectPath(realRoot, item.path, { ensureParents: true, expectKind: "file" });
        atomicWriteFile(abs, item.content, 0o644);
      }
      for (const hw of hostPlan.writes) {
        const abs = resolveSafeProjectPath(realRoot, hw.path, { ensureParents: true, expectKind: "file" });
        atomicWriteFile(abs, hw.content);
      }
      if (options.developer) {
        const devAbs = resolveSafeProjectPath(realRoot, ".trellis/.developer", { ensureParents: true, expectKind: "file" });
        if (!fs.existsSync(devAbs)) {
          atomicWriteFile(devAbs, `name=${String(options.developer).trim()}\n`, 0o644);
        }
      }
      writeTemplateHashes(realRoot, nextHashes);
      const versionAbs = resolveSafeProjectPath(realRoot, ".trellis/.version", { ensureParents: true, expectKind: "file" });
      atomicWriteFile(versionAbs, `${targetV1Version()}\n`, 0o644);
      disposeUpdateSnapshot(snapshot);
    } catch (error) {
      rollbackSnapshotOrThrow(snapshot, "1.0 初始化", error);
    }
  }

  return {
    status: dryRun ? "dry-run" : "initialized",
    version: targetV1Version(),
    platforms: rendered.platforms,
    addedOrUpdated: addedOrUpdated.sort((a, b) => a.localeCompare(b)),
    deleted: [],
    preservedOrArchived: {
      kept: kept.sort((a, b) => a.localeCompare(b)),
      archived: [],
    },
    hostConfigChanges: hostPlan.writes.map(({ path: p, removed, added }) => ({ path: p, removed, added })),
    detectedPackages,
    warnings: hostPlan.warnings,
  };
}

/**
 * 判断项目是否包含 Maven 工程特征（根目录或一层子目录存在 `pom.xml`）。
 *
 * 为什么不能仅凭 0.6 基线中存在未修改的 `trellis-maven-verify` 或历史 `.runtime/maven-verification` 目录就提示装回：
 * 1. 0.6.14 曾把 `trellis-maven-verify` 全量灌入所有技术栈仓库（含 JS/Python/Rust）；
 * 2. 非 Java 仓若曾试跑带 `--output` 的探测，也会创建 `.runtime/maven-verification` 目录。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {boolean} 是否具备 Maven 工程特征
 */
function hasMavenProject(realRoot) {
  if (fs.existsSync(path.join(realRoot, "pom.xml"))) return true;
  try {
    for (const entry of fs.readdirSync(realRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (fs.existsSync(path.join(realRoot, entry.name, "pom.xml"))) return true;
    }
  } catch {
    // 忽略目录遍历异常，回退为 false。
  }
  return false;
}

/**
 * 升级项目至 1.0.0（自动识别 `0.5.x` / `0.6.x` 执行 5 步事务迁移，支持 `--dry-run` 与注错原子回滚）。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{dryRun?:boolean,force?:boolean,platforms?:string[],backupRetention?:number,templatesRoot?:string,onStep?:(step:string,detail?:object)=>void}} [options] 升级选项
 * @returns {object} 三栏预览或升级报告
 */
export function updateProject(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  assertNotDisabled(realRoot, "升级");
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const backupRetention = normalizeUpdateBackupRetention(options.backupRetention);
  const onStep = typeof options.onStep === "function" ? options.onStep : null;

  const migration = detectLegacyMigration(realRoot);
  const platforms = resolveV1Platforms(realRoot, options.platforms);
  const baseline = options.baseline || loadLegacyBaseline();
  const rendered = renderV1Templates({ platforms, templatesRoot: options.templatesRoot });
  const existingHashes = readTemplateHashes(realRoot);

  const store = new ProjectStore(realRoot);
  const state = store.readState();
  const externalProtection = collectExternalPluginProtection(state);
  const commonVertical = detectCommonVerticalSkills(realRoot, baseline);
  const retirementPlan = migration.isLegacy
    ? planSkillGardenRetirement(realRoot)
    : {
      retiredPlugins: [],
      keptExternalPlugins: externalProtection.externalPluginIds,
      nextPlugins: null,
      nextLock: null,
      nextState: null,
    };

  const sgState = state?.plugins?.find(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID) || null;
  const sgPathHashes = new Map(
    (sgState?.paths || [])
      .filter((entry) => entry.kind === "file")
      .map((entry) => [entry.path, entry.hash]),
  );
  // 注意：sgPatchTargets 仅用于识别候选路径与排除整文件白名单，绝不采用 patches[].resultHash 授权删除！
  const sgPatchTargets = new Set((sgState?.patches || []).map((entry) => entry.target));

  const hostConfigSet = new Set(Object.keys(baseline.hostConfigCleanupRules || {}));
  const reservedArchivePaths = new Set();

  const deletes = [];
  const archives = []; // { from, to, content, removeSource }
  const kept = [];
  const fileWrites = [];
  const addedOrUpdated = [];
  const pluginHints = new Set();
  const warnings = [];

  const mavenProject = hasMavenProject(realRoot);
  // 检查是否需要给出 flower/java-maven 可选插件装回提示（仅 Maven 仓或魔改过旧 maven 验证文件时提示）。
  if (mavenProject) {
    pluginHints.add("flower/java-maven");
  }

  // ===== 阶段规划（纯只读）：收集旧托管垃圾与魔改归档计划 =====
  const replacedByMigration = new Set();
  if (migration.isLegacy) {
    const candidateFiles = new Set();
    for (const dir of ALL_MANAGED_DIRS) {
      for (const rel of listManagedFilesUnder(realRoot, dir)) {
        candidateFiles.add(rel);
      }
    }

    for (const rel of [...candidateFiles].sort((a, b) => a.localeCompare(b))) {
      if (isSacredUserPath(rel)) continue;
      if (rel === ".trellis/.template-hashes.json" || rel === ".trellis/.version") continue;
      if (rel === ".trellis/.flower-manifest.json" || rel === ".trellis/.flower-update-check.tmp") continue;
      if (rel === ".trellis/workflow.md.bak") continue;
      if (hostConfigSet.has(rel)) continue;
      if (isProtectedByExternalPlugin(rel, externalProtection)) continue;
      if (commonVertical.protectedPrefixes.some((prefix) => rel.startsWith(prefix))) continue;

      // P0 防线：严禁仅凭旧 `.template-hashes.json` 把用户自建文件（如 .trellis/scripts/custom.py）
      // 误判为旧托管垃圾！仅识别冻结基线路径或 flower/skill-garden 显式归属路径。
      const baselineEntry = lookupLegacyBaselineEntry(baseline, rel);
      const isKnownLegacy = Boolean(
        baselineEntry
        || sgPathHashes.has(rel)
        || sgPatchTargets.has(rel),
      );
      if (!isKnownLegacy) continue;

      const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
      const buf = fs.readFileSync(abs);
      const actualHash = hashFileBuffer(buf);

      // P0 核心防线：严格可信未修改判定——绝不采信旧 `.template-hashes.json`（旧版可能录入过用户磁盘文件）
      // 与 `state.json` 的 `patches[].resultHash`（可能包含用户先改后打补丁的内容）。
      // 仅允许命中同路径冻结基线哈希，或命中未被叠加补丁的 `flower/skill-garden` 整文件投影哈希。
      const matchesBaseline = Boolean(baselineEntry?.hashes?.includes(actualHash.prefixed));
      const matchesUnpatchedSgPath = sgPathHashes.get(rel) === actualHash.prefixed && !sgPatchTargets.has(rel);
      const isTrustedUnmodified = matchesBaseline || matchesUnpatchedSgPath;

      if (baselineEntry?.pluginHint) {
        if (baselineEntry.pluginHint !== "flower/java-maven" || mavenProject || !isTrustedUnmodified) {
          pluginHints.add(baselineEntry.pluginHint);
        }
      }

      if (isTrustedUnmodified) {
        if (rel === ".trellis/workflow.md") {
          replacedByMigration.add(rel);
        } else {
          deletes.push(rel);
        }
      } else {
        // 即使传入 --force 也绝不静默删改，一律归档到 .trellis/.legacy-preserved/。
        const archiveTo = resolveArchiveDestination(realRoot, rel, buf, reservedArchivePaths);
        archives.push({
          from: rel,
          to: archiveTo,
          content: buf,
          removeSource: rel !== ".trellis/workflow.md",
        });
        if (rel === ".trellis/workflow.md") {
          replacedByMigration.add(rel);
        }
      }
    }

    // 处理历史备份文件 .trellis/workflow.md.bak 与 .trellis/.backup-flower 目录（完整归档不丢失）。
    const legacyWfBakAbs = resolveSafeProjectPath(realRoot, ".trellis/workflow.md.bak", { expectKind: "file" });
    if (fs.existsSync(legacyWfBakAbs)) {
      const buf = fs.readFileSync(legacyWfBakAbs);
      const archiveTo = resolveArchiveDestination(realRoot, ".trellis/workflow.md.bak", buf, reservedArchivePaths);
      archives.push({ from: ".trellis/workflow.md.bak", to: archiveTo, content: buf, removeSource: true });
    }
    const legacyBackupFlowerAbs = resolveSafeProjectPath(realRoot, ".trellis/.backup-flower", { expectKind: "directory" });
    if (fs.existsSync(legacyBackupFlowerAbs)) {
      for (const rel of listFilesRecursivelyStrict(realRoot, ".trellis/.backup-flower")) {
        const buf = fs.readFileSync(path.join(realRoot, ...rel.split("/")));
        const archiveTo = resolveArchiveDestination(realRoot, rel, buf, reservedArchivePaths);
        archives.push({ from: rel, to: archiveTo, content: buf, removeSource: true });
      }
    }
  }

  // 旧版（0.5.x / 0.6.x）历史 .trellis/workspace/ 日记在升 1.0 时统一归档至 .trellis/.legacy-preserved/；
  // 1.0 常规升级与卸载仍通过 SACRED_USER_PREFIXES 保护用户主动 `ftl mem note` 创建的新笔记。
  const legacyWorkspacePlan = migration.isLegacy
    ? planLegacyWorkspaceArchive(realRoot)
    : { files: [], includeWorkspaceScope: false, removeEmptyDir: false, warning: null };
  if (legacyWorkspacePlan.warning) {
    warnings.push(legacyWorkspacePlan.warning);
  }
  for (const rel of legacyWorkspacePlan.files) {
    const buf = fs.readFileSync(path.join(realRoot, ...rel.split("/")));
    const archiveTo = resolveArchiveDestination(realRoot, rel, buf, reservedArchivePaths);
    archives.push({ from: rel, to: archiveTo, content: buf, removeSource: true });
  }

  // 旧 .trellis/.flower-manifest.json / .flower-update-check.tmp 迁移与清理计划。
  const legacyManifestWrites = planLegacyManifestMigration(realRoot);
  if (migration.isLegacy) {
    const oldCacheRel = ".trellis/.flower-update-check.tmp";
    const oldCacheAbs = resolveSafeProjectPath(realRoot, oldCacheRel, { expectKind: "file" });
    if (fs.existsSync(oldCacheAbs)) {
      const hasPlannedCache = legacyManifestWrites.some((w) => w.path === ".flower/update-check.tmp");
      const newCacheAbs = resolveSafeProjectPath(realRoot, ".flower/update-check.tmp", { expectKind: "file" });
      if (!hasPlannedCache && !fs.existsSync(newCacheAbs)) {
        let parsedCache;
        try {
          parsedCache = JSON.parse(fs.readFileSync(oldCacheAbs, "utf8"));
        } catch (error) {
          throw new Error(`旧 update-check cache 损坏，拒绝丢失迁移证据:${oldCacheRel}`, { cause: error });
        }
        if (!parsedCache || typeof parsedCache !== "object" || Array.isArray(parsedCache)) {
          throw new Error(`旧 update-check cache 格式非法，拒绝丢失迁移证据:${oldCacheRel}`);
        }
        legacyManifestWrites.push({
          path: ".flower/update-check.tmp",
          content: Buffer.from(`${JSON.stringify(parsedCache, null, 2)}\n`, "utf8"),
        });
      }
      legacyManifestWrites.push({ path: oldCacheRel, content: null });
    }
  }

  // 宿主配置文件外科手术清理 + 1.0 极简 ftl hook 写入计划。
  const hostPlan = planHostConfigSync(realRoot, {
    platforms: rendered.platforms,
    agentsBlock: rendered.agentsBlock,
    cleanLegacy: migration.isLegacy,
    baseline,
  });
  warnings.push(...hostPlan.warnings);

  // 1.0 模板文件写入与三方哈希合并计划。
  const nextHashes = {};
  for (const [rel, buf] of rendered.files) {
    // 第三方外部插件独占的文件/目录绝不可被 1.0 模板覆盖（即便传 --force 亦保留）。
    if (isProtectedByExternalPlugin(rel, externalProtection)) {
      kept.push(rel);
      warnings.push(`路径归属第三方外部插件，跳过写入 1.0 模板:${rel}`);
      continue;
    }

    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    const newHex = computeTemplateHash(buf);
    const exists = fs.existsSync(abs);

    if (!exists || replacedByMigration.has(rel)) {
      fileWrites.push({ path: rel, content: buf });
      addedOrUpdated.push(rel);
      nextHashes[rel] = newHex;
      continue;
    }

    const currentBuf = fs.readFileSync(abs);
    const currentHash = hashFileBuffer(currentBuf);
    if (currentHash.hex === newHex) {
      nextHashes[rel] = newHex;
      continue;
    }

    // 仅在非迁移态（1.0 → 1.x 正常升级）采信 .template-hashes.json 自动更新；
    // 0.6 → 1.0 迁移时绝不拿不可信的旧哈希覆盖用户已自建的同名文件（如 .trellis/agents/red-team.md）。
    if (!migration.isLegacy && existingHashes[rel] === currentHash.hex) {
      fileWrites.push({ path: rel, content: buf });
      addedOrUpdated.push(rel);
      nextHashes[rel] = newHex;
      continue;
    }

    // 已有文件与 1.0 新模板不同：无 --force 保留不动；有 --force 必先归档再写新模板。
    if (force) {
      const archiveTo = resolveArchiveDestination(realRoot, rel, currentBuf, reservedArchivePaths);
      archives.push({ from: rel, to: archiveTo, content: currentBuf, removeSource: false });
      fileWrites.push({ path: rel, content: buf });
      addedOrUpdated.push(rel);
      nextHashes[rel] = newHex;
    } else {
      kept.push(rel);
      if (!migration.isLegacy && existingHashes[rel]) nextHashes[rel] = existingHashes[rel];
    }
  }

  // 1.0 → 1.x 常规升级中，若上一版模板受管文件在新版已更名或移除（例如 Skill 改名），
  // 仅针对当前启用平台作用域按三方哈希安全退场，避免残留僵尸模板，同时绝不误删另一平台或用户魔改文件。
  if (!migration.isLegacy) {
    let allPlatformFiles = null;
    const skippedRetiredByPlatform = new Map();
    for (const [rel, expectedHex] of Object.entries(existingHashes)) {
      if (rendered.files.has(rel) || rel === ".trellis/config.yaml") continue;
      if (isSacredUserPath(rel) || isProtectedByExternalPlugin(rel, externalProtection)) continue;
      if (
        (rel.startsWith(".claude/") && !rendered.platforms.includes("claude"))
        || (rel.startsWith(".agents/") && !rendered.platforms.includes("codex"))
      ) {
        nextHashes[rel] = expectedHex;
        // 必须对照全平台最新模板集合判断另一平台文件是否真的已退役/改名，避免双平台已同步后单平台升级误报。
        if (!allPlatformFiles) {
          allPlatformFiles = renderV1Templates({
            platforms: ["claude", "codex"],
            templatesRoot: options.templatesRoot,
          }).files;
        }
        if (!allPlatformFiles.has(rel)) {
          const otherPlatform = rel.startsWith(".claude/") ? "claude" : "codex";
          const otherAbs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
          if (fs.existsSync(otherAbs)) {
            if (!skippedRetiredByPlatform.has(otherPlatform)) skippedRetiredByPlatform.set(otherPlatform, []);
            skippedRetiredByPlatform.get(otherPlatform).push(rel);
          }
        }
        continue;
      }

      const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
      if (!fs.existsSync(abs)) continue;

      const currentBuf = fs.readFileSync(abs);
      const currentHash = hashFileBuffer(currentBuf);
      if (currentHash.hex === expectedHex) {
        deletes.push(rel);
      } else if (force) {
        const archiveTo = resolveArchiveDestination(realRoot, rel, currentBuf, reservedArchivePaths);
        archives.push({ from: rel, to: archiveTo, content: currentBuf, removeSource: true });
      } else {
        kept.push(rel);
        nextHashes[rel] = expectedHex;
      }
    }
    // 共享工作流（.trellis/workflow.md / AGENTS.md）已切换新名，单平台升级仍守目录隔离边界，但主动告警引导同步另一平台。
    for (const [otherPlatform, skippedFiles] of skippedRetiredByPlatform) {
      warnings.push(
        `检测到 ${otherPlatform} 平台仍有 ${skippedFiles.length} 个旧版受管模板未同步（例如 ${skippedFiles[0]}），而共享工作流已更新；如需同步请运行 \`ftl update --${otherPlatform}\` 或 \`ftl update\``,
      );
    }
  }

  // 事务内规划旧名内置垂直工具迁移（如 aliyun-dms-query → aliyun-ops）：严守单平台范围、dry-run 预览与防重名归档。
  const commonRenamePlan = planLegacyCommonSkillRenames(realRoot, rendered.platforms, reservedArchivePaths);
  for (const w of commonRenamePlan.writes) {
    fileWrites.push(w);
    addedOrUpdated.push(w.path);
  }
  for (const a of commonRenamePlan.archives) {
    archives.push(a);
  }

  // 捕获 .trellis/config.yaml 用户保留配置段（1.0 白名单）；0.6 迁移时自动将纯旧版 `channel.worker_guard`
  // 规整为 1.0 格式，并在存在白名单外顶层字段或发生格式规整时先无损归档原文件再重写。
  const configSnapshot = captureConfigPreserveSnapshot(realRoot, {
    keys: V1_PRESERVED_TOP_LEVEL_KEYS,
    normalizeLegacyChannel: migration.isLegacy,
  });
  const configAbs = resolveSafeProjectPath(realRoot, ".trellis/config.yaml", { expectKind: "file" });
  let shouldWriteConfig = false;
  if (!fs.existsSync(configAbs) || migration.isLegacy) {
    shouldWriteConfig = true;
    addedOrUpdated.push(".trellis/config.yaml");
    if (migration.isLegacy && fs.existsSync(configAbs)) {
      const rawConfigBuf = fs.readFileSync(configAbs);
      const droppedKeys = listTopLevelKeys(rawConfigBuf.toString("utf8"))
        .filter((k) => !V1_PRESERVED_TOP_LEVEL_KEYS.includes(k));
      const migratedChannelKeys = configSnapshot.migratedKeys || [];
      if (droppedKeys.length > 0 || migratedChannelKeys.length > 0) {
        const archiveTo = resolveArchiveDestination(realRoot, ".trellis/config.yaml", rawConfigBuf, reservedArchivePaths);
        archives.push({ from: ".trellis/config.yaml", to: archiveTo, content: rawConfigBuf, removeSource: false });
        if (droppedKeys.length > 0) {
          warnings.push(`.trellis/config.yaml 含白名单外顶层配置（${droppedKeys.join(", ")}），原配置已归档至 ${archiveTo}`);
        } else {
          warnings.push(`.trellis/config.yaml 旧版 ${migratedChannelKeys.join(", ")} 已规整为 1.0 格式，原配置已归档至 ${archiveTo}`);
        }
      }
    }
  }

  for (const hw of hostPlan.writes) {
    if (!addedOrUpdated.includes(hw.path)) addedOrUpdated.push(hw.path);
  }
  for (const mw of legacyManifestWrites) {
    if (mw.content === null) {
      if (!deletes.includes(mw.path)) deletes.push(mw.path);
    } else if (!addedOrUpdated.includes(mw.path)) {
      addedOrUpdated.push(mw.path);
    }
  }

  // 已安装的可选插件不再重复给出安装提示。
  const installedPluginIds = new Set([
    ...(retirementPlan.keptExternalPlugins || []),
    ...(store.readPlugins()?.plugins || []).map(({ id }) => id),
  ]);
  for (const id of installedPluginIds) {
    pluginHints.delete(id);
  }

  // 计算结果对象（--dry-run 与真实执行统一口径，含 `.trellis/.version` 真实版本变化）。
  const nextVersion = targetV1Version();
  const versionPathAbs = resolveSafeProjectPath(realRoot, ".trellis/.version", { expectKind: "file" });
  const previousVersion = fs.existsSync(versionPathAbs)
    ? fs.readFileSync(versionPathAbs, "utf8").trim() || null
    : null;
  const versionRelation = classifyVersionRelation(previousVersion, nextVersion);
  const versionChanged = previousVersion !== nextVersion;
  if (versionChanged && !addedOrUpdated.includes(".trellis/.version")) {
    addedOrUpdated.push(".trellis/.version");
  }
  if (!migration.isLegacy && versionRelation === "ahead") {
    warnings.push(`当前项目版本（${previousVersion}）高于本机 CLI（${nextVersion}），继续写入将把项目版本改为 ${nextVersion}，建议先运行 \`ftl self-update\` 升级本机 CLI`);
  } else if (!migration.isLegacy && versionRelation === "cross_channel") {
    warnings.push(`当前项目版本（${previousVersion}）与本机 CLI（${nextVersion}）处于不同预发布通道`);
  }

  let savedBackupDir = null;
  const buildReport = (status) => ({
    status,
    version: nextVersion,
    previousVersion,
    versionRelation,
    migratedFrom: migration.isLegacy ? migration.fromVersion : null,
    platforms: rendered.platforms,
    addedOrUpdated: [...new Set(addedOrUpdated)].sort((a, b) => a.localeCompare(b)),
    deleted: [...new Set(deletes)].sort((a, b) => a.localeCompare(b)),
    preservedOrArchived: {
      kept: [...new Set(kept)].sort((a, b) => a.localeCompare(b)),
      archived: archives
        .map(({ from, to }) => ({ from, to }))
        .sort((a, b) => a.from.localeCompare(b.from)),
    },
    hostConfigChanges: hostPlan.writes.map(({ path: p, removed, added }) => ({ path: p, removed, added })),
    retiredPlugins: retirementPlan.retiredPlugins,
    keptExternalPlugins: retirementPlan.keptExternalPlugins,
    transferredCommonSkills: commonVertical.skills,
    pluginHints: [...pluginHints].sort((a, b) => a.localeCompare(b)),
    backupDir: savedBackupDir,
    warnings,
    changed: fileWrites.length + hostPlan.writes.length + deletes.length + archives.length
      + (shouldWriteConfig ? 1 : 0) + retirementPlan.retiredPlugins.length
      + (legacyWorkspacePlan.removeEmptyDir ? 1 : 0)
      + (versionChanged ? 1 : 0),
  });

  if (dryRun) {
    return buildReport("dry-run");
  }

  // ===== 真实事务执行（Step 1 ~ Step 4 + 异常全量原子回滚） =====
  const backupBefore = backupRetention > 0 ? snapshotUpdateBackups(realRoot) : null;
  const snapshot = createUpdateSnapshot(realRoot);
  try {
    // P0 防线：首次任何写盘前，强制将所有计划触达的排除源（如 .backup-flower / 旧 workspace）、归档目标与新增宿主纳入快照。
    const plannedTouchPaths = [
      ...archives.map((item) => item.from),
      ...archives.map((item) => item.to),
      ...deletes,
      ...fileWrites.map((item) => item.path),
      ...hostPlan.writes.map((item) => item.path),
      ...legacyManifestWrites.map((item) => item.path),
      ...commonRenamePlan.oldDirs,
      ...(fs.existsSync(path.join(realRoot, ".trellis", ".backup-flower")) ? [".trellis/.backup-flower"] : []),
      ...(legacyWorkspacePlan.includeWorkspaceScope ? [".trellis/workspace"] : []),
      ...(archives.length > 0 ? [LEGACY_PRESERVED_ROOT] : []),
      ".trellis/config.yaml",
      ".trellis/.template-hashes.json",
      ".trellis/.version",
    ];
    extendUpdateSnapshot(snapshot, [...new Set(plannedTouchPaths)]);
    onStep?.("snapshot-ready", { count: plannedTouchPaths.length });

    // Step 3a: 先落盘全部魔改归档副本（保留原文件权限位，原文件待副本 fsync 后再删）。
    for (const item of archives) {
      onStep?.("before-archive", { from: item.from, to: item.to });
      const srcAbs = resolveSafeProjectPath(realRoot, item.from, { expectKind: "file" });
      const srcStat = fs.lstatSync(srcAbs, { throwIfNoEntry: false });
      const archiveMode = srcStat?.isFile() ? (srcStat.mode & 0o777) : 0o644;
      const destAbs = resolveSafeProjectPath(realRoot, item.to, { ensureParents: true, expectKind: "file" });
      atomicWriteFile(destAbs, item.content, archiveMode);
      if (item.removeSource && fs.existsSync(srcAbs)) {
        fs.unlinkSync(srcAbs);
      }
    }

    // Step 3b: 删除未修改的旧托管垃圾文件并清理空目录。
    for (const rel of deletes) {
      onStep?.("before-delete", { path: rel });
      const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    }
    const removedForPrune = [
      ...deletes,
      ...archives.filter((item) => item.removeSource).map((item) => item.from),
    ];
    pruneEmptyManagedDirectories(realRoot, removedForPrune);
    for (const oldDirRel of commonRenamePlan.oldDirs) {
      const oldDirAbs = resolveSafeProjectPath(realRoot, oldDirRel, { expectKind: "directory" });
      if (fs.existsSync(oldDirAbs)) removeEmptyDirectoryTree(oldDirAbs);
    }
    // 若 .trellis/.backup-flower 或旧 .trellis/workspace 已全部归档清空，移除空目录树。
    const backupFlowerAbs = path.join(realRoot, ".trellis", ".backup-flower");
    if (fs.existsSync(backupFlowerAbs)) {
      removeEmptyDirectoryTree(backupFlowerAbs);
    }
    if (legacyWorkspacePlan.includeWorkspaceScope) {
      removeEmptyDirectoryTree(path.join(realRoot, ".trellis", "workspace"));
    }

    // Step 3c: 执行旧 manifest 迁移写入与删除。
    for (const mw of legacyManifestWrites) {
      onStep?.("before-legacy-manifest", { path: mw.path });
      const abs = resolveSafeProjectPath(realRoot, mw.path, { ensureParents: mw.content !== null, expectKind: "file" });
      if (mw.content === null) {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } else {
        atomicWriteFile(abs, mw.content, 0o600);
      }
    }

    // Step 3d: 宿主配置文件外科手术写入（沿用既有文件权限位，避免放宽 0600 敏感凭据文件）。
    for (const hw of hostPlan.writes) {
      onStep?.("before-host-write", { path: hw.path });
      const abs = resolveSafeProjectPath(realRoot, hw.path, { ensureParents: true, expectKind: "file" });
      atomicWriteFile(abs, hw.content);
    }

    // Step 4a: 写入 1.0 精简骨架文件。
    for (const item of fileWrites) {
      onStep?.("before-template-write", { path: item.path });
      const abs = resolveSafeProjectPath(realRoot, item.path, { ensureParents: true, expectKind: "file" });
      atomicWriteFile(abs, item.content, 0o644);
    }

    // Step 4b: 写入默认 config.yaml 并以 strict 模式无损恢复用户 1.0 白名单配置段（失败触发事务回滚）。
    if (shouldWriteConfig) {
      onStep?.("before-config-write", { path: ".trellis/config.yaml" });
      atomicWriteFile(configAbs, rendered.defaultConfigYaml, 0o644);
      restoreConfigPreserveSnapshot(realRoot, configSnapshot, {
        keys: V1_PRESERVED_TOP_LEVEL_KEYS,
        strict: true,
      });
    }
    if (fs.existsSync(configAbs)) {
      nextHashes[".trellis/config.yaml"] = computeTemplateHash(fs.readFileSync(configAbs, "utf8"));
    }

    // Step 4c: 原子退役 .flower/* 中的 flower/skill-garden 记录，保留外部插件。
    if (retirementPlan.retiredPlugins.length > 0) {
      onStep?.("before-retire-plugins", { retired: retirementPlan.retiredPlugins });
      if (retirementPlan.nextPlugins) store.writePlugins(retirementPlan.nextPlugins);
      if (retirementPlan.nextLock) store.writeLock(retirementPlan.nextLock);
      if (retirementPlan.nextState) store.writeState(retirementPlan.nextState);
    }

    // Step 4d: 落盘新基线哈希与 1.0 版本号；0.5/0.6 → 1.0 重大迁移在提交前落盘可手工拷回的时间戳整仓备份。
    onStep?.("before-finalize", { version: nextVersion });
    writeTemplateHashes(realRoot, nextHashes);
    const versionAbs = resolveSafeProjectPath(realRoot, ".trellis/.version", { ensureParents: true, expectKind: "file" });
    atomicWriteFile(versionAbs, `${nextVersion}\n`, 0o644);

    if (migration.isLegacy && fs.existsSync(snapshot.dataRoot)) {
      const backupRel = allocateBackupDirRel(realRoot);
      const backupDestAbs = resolveSafeProjectPath(realRoot, backupRel, { ensureParents: true, expectKind: "directory" });
      copyPath(snapshot.dataRoot, backupDestAbs);
      savedBackupDir = backupRel;
    }

    disposeUpdateSnapshot(snapshot);
  } catch (error) {
    rollbackSnapshotOrThrow(snapshot, "1.0 升级", error);
  }

  // 备份轮转严格在事务提交成功后执行。
  if (backupRetention > 0 && backupBefore) {
    pruneUpdateBackups(realRoot, {
      retention: backupRetention,
      beforeSnapshot: backupBefore,
      dryRun: false,
    });
  }

  return buildReport("updated");
}

/**
 * 干净卸载 1.0 托管资产（按 `.trellis/.template-hashes.json` 删未改文件、保留用户修改与 spec/tasks/workspace、摘除 ftl hook）。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{dryRun?:boolean}} [options] 卸载选项
 * @returns {object} 卸载预览或结果
 */
export function uninstallProject(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const legacy = detectLegacyMigration(realRoot);
  if (legacy.isLegacy) {
    throw new Error(`检测到旧版项目（${legacy.fromVersion || "0.6.x"}），禁止直接执行 1.0 卸载（避免误删旧宿主配置）；请先迁移至 1.0 或使用对应版本卸载`);
  }
  // 停用态可能暂存着用户改过的 Skill 备份，禁止直接卸载以免永久丢失；统一先 enable 恢复再卸载。
  assertNotDisabled(realRoot, "卸载");
  const dryRun = options.dryRun === true;
  const onStep = typeof options.onStep === "function" ? options.onStep : null;
  const hashes = readTemplateHashes(realRoot);
  const hostConfigSet = new Set(Object.keys(loadLegacyBaseline().hostConfigCleanupRules || {}));
  const hostStrip = planHostConfigStrip(realRoot);

  const deletes = [];
  const kept = [];
  const warnings = [...hostStrip.warnings];

  for (const [rel, expectedHex] of Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b))) {
    assertSafeRelativePath(rel);
    if (isSacredUserPath(rel)) continue;
    // 宿主配置文件只允许外科手术摘除 Hook/受管块，绝不允许整文件删除。
    if (hostConfigSet.has(rel)) {
      kept.push(rel);
      continue;
    }
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    if (!fs.existsSync(abs)) continue;
    const currentHash = hashFileBuffer(fs.readFileSync(abs));
    if (currentHash.hex === expectedHex) {
      deletes.push(rel);
    } else {
      kept.push(rel);
    }
  }

  // 元数据 .template-hashes.json 与 .version 随卸载清理。
  for (const metaRel of [".trellis/.template-hashes.json", ".trellis/.version"]) {
    const abs = resolveSafeProjectPath(realRoot, metaRel, { expectKind: "file" });
    if (fs.existsSync(abs)) deletes.push(metaRel);
  }

  if (!dryRun) {
    const snapshot = createUpdateSnapshot(realRoot);
    try {
      const touchPaths = [...deletes, ...hostStrip.writes.map((item) => item.path)];
      extendUpdateSnapshot(snapshot, [...new Set(touchPaths)]);

      for (const rel of deletes) {
        onStep?.("before-uninstall-delete", { path: rel });
        const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      }
      pruneEmptyManagedDirectories(realRoot, deletes);
      for (const hw of hostStrip.writes) {
        onStep?.("before-uninstall-host", { path: hw.path });
        const abs = resolveSafeProjectPath(realRoot, hw.path, { expectKind: "file" });
        atomicWriteFile(abs, hw.content);
      }
      disposeUpdateSnapshot(snapshot);
    } catch (error) {
      rollbackSnapshotOrThrow(snapshot, "1.0 卸载", error);
    }
  }

  return {
    status: dryRun ? "dry-run" : "uninstalled",
    deleted: deletes.sort((a, b) => a.localeCompare(b)),
    preserved: kept.sort((a, b) => a.localeCompare(b)),
    hostConfigChanges: hostStrip.writes.map(({ path: p, removed }) => ({ path: p, removed })),
    warnings,
  };
}
