/**
 * 零依赖多仓 / Submodule / Polyrepo（仓库清单 + 脚本）工作区拓扑发现与状态检查工具。
 *
 * 为什么独立封装共享模块：
 * `ftl init` 自动探测、`ftl hook session-start` 拓扑注入、`ftl spec lint` 未检出包降误报、
 * 以及 `ftl red-team` 物理只读指纹（含顶层非 Git 聚合工作区）都需要一致的多仓边界判断；
 * 统一以 `.trellis/config.yaml` 的 `packages` 为权威声明，并在未声明时通过 `.gitmodules`
 * 与 1~2 级嵌套 `.git` 目录兜底探测，无需耦合各团队私有仓库清单/同步脚本格式。
 */
import fs from "node:fs";
import path from "node:path";
import { canonicalRealpath, isWithinRoot } from "../core/sync/hash.js";
import { readConfiguredPackages } from "./config-preserver.js";

/** 跳过高频构建产物与虚拟环境目录，防止多仓扫描与非 Git 指纹遍历卡慢。 */
export const IGNORED_BUILD_CACHE_DIRS = Object.freeze(new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  ".venv",
  "venv",
  "__pycache__",
  ".gradle",
  ".next",
  ".nuxt",
  ".cache",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  ".turbo",
  "coverage",
]));

const YAML_RESERVED_RE = /^(?:true|false|null|yes|no|on|off|~)$/i;
const SAFE_YAML_BARE_RE = /^[A-Za-z0-9._/-]+$/;

function normalizeRelPosix(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!cleaned || path.isAbsolute(cleaned) || cleaned.split("/").includes("..")) {
    return null;
  }
  return cleaned;
}

/**
 * 判断目录是否包含可真实使用的 `.git` 标记（普通 `.git/` 目录，或指向真实存在目录的 `gitdir:` 文件）。
 *
 * 为什么不把所有 `.git` 普通文件无条件当成真实仓库：
 * 单元测试或残缺环境可能存在指向无效路径的 `gitdir:` 占位文件；校验目标存在可避免误判或触发无意义失败。
 *
 * @param {string} dirAbs 已规范化的目录绝对路径
 * @returns {boolean} 是否为可用 Git 仓库根目录
 */
export function hasUsableGitMarker(dirAbs) {
  const gitPath = path.join(dirAbs, ".git");
  const stat = fs.lstatSync(gitPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return false;
  if (stat.isDirectory()) return true;
  if (!stat.isFile()) return false;

  try {
    const raw = fs.readFileSync(gitPath, "utf8").slice(0, 1024);
    const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/m);
    if (!match?.[1]) return false;
    const resolved = path.resolve(dirAbs, match[1]);
    return fs.existsSync(resolved);
  } catch {
    return false;
  }
}

/**
 * 解析项目根 `.gitmodules` 中的 Git Submodule 声明（拒绝软链与仓外路径）。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {Array<{path:string,type:"submodule",git:false}>} 去重并排序后的子模块声明列表
 */
export function parseGitmodules(realRoot) {
  const filePath = path.join(realRoot, ".gitmodules");
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return [];

  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const paths = new Set();
  let inSubmodule = false;
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      inSubmodule = /^\[\s*submodule\b/i.test(trimmed);
      continue;
    }
    if (!inSubmodule) continue;
    const match = trimmed.match(/^path\s*=\s*(.+)$/i);
    if (!match) continue;
    const rel = normalizeRelPosix(match[1]);
    if (rel) paths.add(rel);
  }

  return [...paths]
    .sort((a, b) => a.localeCompare(b))
    .map((relPath) => ({ path: relPath, type: "submodule", git: false }));
}

/**
 * 扫描项目根下 1~`maxDepth` 级目录中的嵌套独立 Git 仓库（默认仅认 `.git/` 普通目录，不把临时 worktree 误判为 polyrepo）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{maxDepth?:number,includeGitFiles?:boolean}} [options] 扫描选项
 * @returns {Array<{path:string,absPath:string}>} 按相对路径排序的独立子仓列表
 */
export function discoverNestedGitRepos(realRoot, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : 2;
  const includeGitFiles = options.includeGitFiles === true;
  const found = [];

  const walk = (absDir, relDir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || entry.name === "vendor" || IGNORED_BUILD_CACHE_DIRS.has(entry.name)) {
        continue;
      }
      if (!entry.isDirectory()) continue;

      const childAbs = path.join(absDir, entry.name);
      const childStat = fs.lstatSync(childAbs, { throwIfNoEntry: false });
      if (!childStat || childStat.isSymbolicLink() || !childStat.isDirectory()) continue;

      const childReal = canonicalRealpath(childAbs);
      if (!isWithinRoot(realRoot, childReal) || childReal === realRoot) continue;

      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const gitStat = fs.lstatSync(path.join(childReal, ".git"), { throwIfNoEntry: false });
      const isGitRepo = Boolean(
        gitStat && !gitStat.isSymbolicLink() && (
          gitStat.isDirectory() || (includeGitFiles && hasUsableGitMarker(childReal))
        ),
      );
      if (isGitRepo) {
        found.push({ path: childRel, absPath: childReal });
        continue;
      }

      if (depth < maxDepth) {
        walk(childReal, childRel, depth + 1);
      }
    }
  };

  walk(realRoot, "", 1);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

function assignUniquePackageNames(entries) {
  const baseCounts = new Map();
  for (const item of entries) {
    const base = path.posix.basename(item.path);
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }

  const used = new Set();
  return entries.map((item) => {
    const base = path.posix.basename(item.path);
    let candidate = (baseCounts.get(base) || 0) > 1 ? item.path.replaceAll("/", "-") : base;
    if (used.has(candidate)) {
      let suffix = 2;
      while (used.has(`${candidate}-${suffix}`)) suffix += 1;
      candidate = `${candidate}-${suffix}`;
    }
    used.add(candidate);
    return {
      name: candidate,
      path: item.path,
      type: item.type || null,
      git: Boolean(item.git),
    };
  });
}

/**
 * 自动探测当前工作区中的多仓 / Submodule 拓扑（合并 `.gitmodules` 与 1~2 级独立 `.git/` 子仓）。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {Array<{name:string,path:string,type:"submodule"|null,git:boolean}>} 自动探测到的包声明列表
 */
export function detectWorkspacePackages(realRoot) {
  const byPath = new Map();
  for (const sub of parseGitmodules(realRoot)) {
    byPath.set(sub.path, { path: sub.path, type: "submodule", git: false });
  }
  for (const repo of discoverNestedGitRepos(realRoot, { maxDepth: 2 })) {
    if (!byPath.has(repo.path)) {
      byPath.set(repo.path, { path: repo.path, type: null, git: true });
    }
  }
  const ordered = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  return assignUniquePackageNames(ordered);
}

function formatYamlScalar(value) {
  const text = String(value);
  if (SAFE_YAML_BARE_RE.test(text) && !YAML_RESERVED_RE.test(text)) {
    return text;
  }
  return JSON.stringify(text);
}

/**
 * 将自动探测到的包列表格式化为可写入 `.trellis/config.yaml` 的标准 `packages:` 配置段。
 *
 * @param {Array<{name:string,path:string,type?:string|null,git?:boolean}>} packages 包声明列表
 * @returns {string} YAML 配置块（空数组返回空串）
 */
export function formatPackagesConfigBlock(packages) {
  if (!Array.isArray(packages) || packages.length === 0) return "";
  const lines = [
    "# Auto-detected multi-repo / submodule packages",
    "packages:",
  ];
  for (const pkg of packages) {
    lines.push(`  ${formatYamlScalar(pkg.name)}:`);
    lines.push(`    path: ${formatYamlScalar(pkg.path)}`);
    if (pkg.type) {
      lines.push(`    type: ${formatYamlScalar(pkg.type)}`);
    } else if (pkg.git) {
      lines.push("    git: true");
    }
  }
  return lines.join("\n");
}

/**
 * 解析项目完整多仓包拓扑及各包当前在磁盘上的实时检出状态。
 *
 * 优先以 `.trellis/config.yaml` 的 `packages` 为权威声明；若未声明，则回退到 `.gitmodules`
 * 与 1~2 级独立 `.git/` 子仓自动探测（单仓项目返回空列表，保持零噪音）。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{source:"config"|"detected"|"none",packages:Array<{name:string,path:string,type:string|null,git:boolean,absPath:string|null,exists:boolean,hasGit:boolean,kind:"missing"|"submodule"|"git"|"dir"}>}} 拓扑与实时状态
 */
export function resolveWorkspacePackages(realRoot) {
  const configured = readConfiguredPackages(realRoot);
  const rawList = configured.length > 0 ? configured : detectWorkspacePackages(realRoot);
  const source = configured.length > 0 ? "config" : (rawList.length > 0 ? "detected" : "none");

  const packages = rawList.map((pkg) => {
    const absCandidate = path.resolve(realRoot, ...pkg.path.split("/"));
    const stat = fs.lstatSync(absCandidate, { throwIfNoEntry: false });
    let absPath = null;
    let exists = false;
    if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
      const realPkg = canonicalRealpath(absCandidate);
      if (isWithinRoot(realRoot, realPkg) && realPkg !== realRoot) {
        absPath = realPkg;
        exists = true;
      }
    }
    const hasGit = exists && hasUsableGitMarker(absPath);
    let kind;
    if (!exists) kind = "missing";
    else if (pkg.type === "submodule") kind = "submodule";
    else if (pkg.git || hasGit) kind = "git";
    else kind = "dir";

    return {
      name: pkg.name,
      path: pkg.path,
      type: pkg.type || null,
      git: Boolean(pkg.git),
      absPath,
      exists,
      hasGit,
      kind,
    };
  });

  return { source, packages };
}
