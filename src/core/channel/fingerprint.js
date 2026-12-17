/**
 * 工作区物理只读核对指纹（Git status + 脏/未跟踪文件内容 SHA-256 + 脏子模块/配置子仓递归指纹；非 Git 目录全量文件 SHA-256）。
 *
 * 为什么不能只看 `git status --porcelain`：
 * 1. 对已经处于 ` M` 或 `??` 状态的文件再次写入时，状态字母不会变化；
 * 2. 对已经处于 ` M` 状态的 Git Submodule 或独立子仓，父仓 `git status` 只报告子模块目录本身，
 *    叠加递归采集子仓 `HEAD` 与内部脏/未跟踪文件 SHA-256，才能 100% 捕获多仓场景下的违规二次写入（忽略 `.trellis/.runtime/`）。
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readConfiguredPackages } from "../../lib/config-preserver.js";
import {
  IGNORED_BUILD_CACHE_DIRS,
  discoverNestedGitRepos,
  hasUsableGitMarker,
  parseGitmodules,
} from "../../lib/workspace-packages.js";
import { canonicalRealpath, isWithinRoot } from "../sync/hash.js";

function isRuntimePath(relPath) {
  return (
    !relPath
    || relPath === ".trellis/.runtime"
    || relPath.startsWith(".trellis/.runtime/")
    || relPath.includes("/.trellis/.runtime/")
  );
}

function readGitHeadSha(repoDir) {
  const res = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`工作区子仓 HEAD 指纹采集失败（fail-closed）: ${res.error.message}`);
  }
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : "unborn";
}

function collectGitRepoEntries({ repoCwd, repoGitRoot, keyPrefix, entries, visitedGitRoots }) {
  const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: repoCwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
  if (statusRes.error || statusRes.status !== 0) {
    const reason = statusRes.error?.message || String(statusRes.stderr || "").trim() || `exit=${statusRes.status}`;
    throw new Error(`工作区只读指纹采集失败（fail-closed，拒绝将超时/错误视为干净工作区）: ${reason}`);
  }

  const tokens = statusRes.stdout.split("\0").filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const statusCode = token.slice(0, 2);
    const rawRelPath = token.slice(3).replaceAll("\\", "/");
    if (statusCode.startsWith("R") || statusCode.startsWith("C")) i += 1;
    const cleanRelPath = rawRelPath.replace(/\/+$/, "");
    if (isRuntimePath(cleanRelPath)) continue;

    const entryKey = keyPrefix ? `${keyPrefix}/${cleanRelPath}` : cleanRelPath;
    const abs = path.join(repoGitRoot, ...cleanRelPath.split("/"));
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });

    if (stat?.isFile()) {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      entries[entryKey] = `${statusCode}:${digest}`;
    } else if (stat?.isSymbolicLink()) {
      entries[entryKey] = `${statusCode}:symlink:${fs.readlinkSync(abs)}`;
    } else if (stat?.isDirectory()) {
      // Git Submodule 或嵌套 Git 仓库在父仓 `git status` 中仅以目录项出现，必须深入采集其 HEAD 与内部脏文件哈希。
      if (hasUsableGitMarker(abs)) {
        const subReal = canonicalRealpath(abs);
        const subHead = readGitHeadSha(subReal);
        entries[entryKey] = `${statusCode}:gitrepo:${subHead}`;
        if (!visitedGitRoots.has(subReal)) {
          visitedGitRoots.add(subReal);
          collectGitRepoEntries({
            repoCwd: subReal,
            repoGitRoot: subReal,
            keyPrefix: entryKey,
            entries,
            visitedGitRoots,
          });
        }
      } else {
        entries[entryKey] = `${statusCode}:dir`;
      }
    } else {
      entries[entryKey] = `${statusCode}:missing`;
    }
  }
}

/**
 * 补充采集项目内的独立 Git 子仓与未在父仓 `git status` 现身的子模块（覆盖 `.gitignore` 忽略、
 * `ignore = dirty` 子模块、以及顶层本身非 Git 仓的仓库清单 + 脚本多仓工作区）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} baseRoot 相对键基准根目录（顶层为 Git 仓时取 gitRoot，否则取 realRoot）
 * @param {Record<string, string>} entries 输出指纹映射
 * @param {Set<string>} visitedGitRoots 已采集 Git 根集合（原地去重防重复扫描）
 * @param {string} statusPrefix 状态前缀（父仓 Git 模式为 `"  :"`，非 Git 顶层为空串）
 * @returns {void}
 */
function collectExtraNestedGitRepos(realRoot, baseRoot, entries, visitedGitRoots, statusPrefix) {
  const candidateRelPaths = new Set();
  for (const pkg of readConfiguredPackages(realRoot)) candidateRelPaths.add(pkg.path);
  for (const sub of parseGitmodules(realRoot)) candidateRelPaths.add(sub.path);
  for (const nested of discoverNestedGitRepos(realRoot, { maxDepth: 2 })) candidateRelPaths.add(nested.path);

  const ordered = [...candidateRelPaths].sort((a, b) => a.localeCompare(b));
  for (const rel of ordered) {
    const pkgAbs = path.resolve(realRoot, ...rel.split("/"));
    const pkgStat = fs.lstatSync(pkgAbs, { throwIfNoEntry: false });
    if (!pkgStat || pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) continue;
    const pkgReal = canonicalRealpath(pkgAbs);
    if (!isWithinRoot(realRoot, pkgReal) || visitedGitRoots.has(pkgReal)) continue;
    if (!hasUsableGitMarker(pkgReal)) continue;

    visitedGitRoots.add(pkgReal);
    const pkgPrefix = path.relative(baseRoot, pkgReal).replaceAll("\\", "/");
    const subHead = readGitHeadSha(pkgReal);
    entries[pkgPrefix] = `${statusPrefix}gitrepo:${subHead}`;
    collectGitRepoEntries({
      repoCwd: pkgReal,
      repoGitRoot: pkgReal,
      keyPrefix: pkgPrefix,
      entries,
      visitedGitRoots,
    });
  }
}

/**
 * 抓取项目工作区只读核对指纹（含主仓 HEAD、脏 Git Submodule、`.trellis/config.yaml` 声明子仓与非 Git 顶层多仓工作区）。
 *
 * @param {string} targetRoot 项目根目录路径
 * @returns {{kind:"git"|"polyrepo"|"fs",head?:string,entries:Record<string,string>}} 指纹对象
 */
export function captureWorkspaceFingerprint(targetRoot) {
  const realRoot = canonicalRealpath(path.resolve(targetRoot));
  const gitTop = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: realRoot,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });

  if (gitTop.status === 0 && gitTop.stdout.trim()) {
    // `git status --porcelain` 输出始终相对 Git 仓库根，子项目/monorepo 必须相对规范 gitRoot 解析真实路径。
    const gitRoot = canonicalRealpath(gitTop.stdout.trim());
    const head = readGitHeadSha(gitRoot);
    const entries = {};
    const visitedGitRoots = new Set([gitRoot]);

    collectGitRepoEntries({
      repoCwd: realRoot,
      repoGitRoot: gitRoot,
      keyPrefix: "",
      entries,
      visitedGitRoots,
    });

    collectExtraNestedGitRepos(realRoot, gitRoot, entries, visitedGitRoots, "  :");

    return { kind: "git", head, entries };
  }

  // 顶层本身非 Git 仓（仓库清单 + 脚本聚合适配）：优先对内部独立子仓走 Git status + HEAD 轻量采集，
  // 顶层其余散落文件走跳过构建产物目录的轻量遍历，避免在大仓 `target/`/`dist/`/`.venv/` 上卡慢。
  const entries = {};
  const visitedGitRoots = new Set();
  collectExtraNestedGitRepos(realRoot, realRoot, entries, visitedGitRoots, "");

  const walk = (absDir, relDir = "") => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || IGNORED_BUILD_CACHE_DIRS.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (rel === ".trellis/.runtime" || rel.startsWith(".trellis/.runtime/")) continue;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        entries[rel] = `symlink:${fs.readlinkSync(abs)}`;
      } else if (entry.isDirectory()) {
        const dirReal = canonicalRealpath(abs);
        if (visitedGitRoots.has(dirReal)) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        entries[rel] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      }
    }
  };
  walk(realRoot);
  return { kind: visitedGitRoots.size > 0 ? "polyrepo" : "fs", entries };
}

/**
 * 对比轮次前后工作区指纹，返回发生漂移的文件相对路径列表（含主仓 HEAD 变化 `.git/HEAD`）。
 *
 * @param {{head?:string,entries:Record<string,string>}} before 轮次前指纹
 * @param {{head?:string,entries:Record<string,string>}} after 轮次后指纹
 * @returns {string[]} 漂移路径列表
 */
export function diffWorkspaceFingerprints(before, after) {
  const keys = new Set([...Object.keys(before.entries || {}), ...Object.keys(after.entries || {})]);
  const drifted = [];
  if (typeof before.head === "string" && typeof after.head === "string" && before.head !== after.head) {
    drifted.push(".git/HEAD");
  }
  for (const key of keys) {
    if (before.entries?.[key] !== after.entries?.[key]) drifted.push(key);
  }
  return drifted.sort((a, b) => a.localeCompare(b));
}
