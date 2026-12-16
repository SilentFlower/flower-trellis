/**
 * 工作区物理只读核对指纹（Git status + 脏/未跟踪文件内容 SHA-256；非 Git 目录全量文件 SHA-256）。
 *
 * 为什么不能只看 `git status --porcelain`：
 * 对已经处于 ` M` 或 `??` 状态的文件再次写入时，状态字母不会变化；
 * 叠加所有脏/未跟踪文件的内容 SHA-256，可 100% 捕获违规二次写入（忽略 `.trellis/.runtime/` 运行态目录）。
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * 抓取项目工作区只读核对指纹。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{kind:"git"|"fs",entries:Record<string,string>}} 指纹对象
 */
export function captureWorkspaceFingerprint(realRoot) {
  const gitTop = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: realRoot,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });

  if (gitTop.status === 0 && gitTop.stdout.trim()) {
    // `git status --porcelain` 输出始终相对 Git 仓库根，子项目/monorepo 必须相对 gitRoot 解析真实路径。
    const gitRoot = fs.realpathSync(gitTop.stdout.trim());
    const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: realRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
    });
    if (statusRes.error || statusRes.status !== 0) {
      const reason = statusRes.error?.message || String(statusRes.stderr || "").trim() || `exit=${statusRes.status}`;
      throw new Error(`工作区只读指纹采集失败（fail-closed，拒绝将超时/错误视为干净工作区）: ${reason}`);
    }
    const entries = {};
    const tokens = statusRes.stdout.split("\0").filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      const statusCode = token.slice(0, 2);
      const relPath = token.slice(3).replaceAll("\\", "/");
      if (statusCode.startsWith("R") || statusCode.startsWith("C")) i += 1;
      if (
        !relPath
        || relPath === ".trellis/.runtime"
        || relPath.startsWith(".trellis/.runtime/")
        || relPath.includes("/.trellis/.runtime/")
      ) {
        continue;
      }
      const abs = path.join(gitRoot, ...relPath.split("/"));
      const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
      const contentHash = stat?.isFile()
        ? crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex")
        : stat?.isSymbolicLink()
          ? `symlink:${fs.readlinkSync(abs)}`
          : "missing";
      entries[relPath] = `${statusCode}:${contentHash}`;
    }
    return { kind: "git", entries };
  }

  const entries = {};
  const walk = (absDir, relDir = "") => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (rel === ".trellis/.runtime" || rel.startsWith(".trellis/.runtime/")) continue;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        entries[rel] = `symlink:${fs.readlinkSync(abs)}`;
      } else if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        entries[rel] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      }
    }
  };
  walk(realRoot);
  return { kind: "fs", entries };
}

/**
 * 对比轮次前后工作区指纹，返回发生漂移的文件相对路径列表。
 *
 * @param {{entries:Record<string,string>}} before 轮次前指纹
 * @param {{entries:Record<string,string>}} after 轮次后指纹
 * @returns {string[]} 漂移路径列表
 */
export function diffWorkspaceFingerprints(before, after) {
  const keys = new Set([...Object.keys(before.entries || {}), ...Object.keys(after.entries || {})]);
  const drifted = [];
  for (const key of keys) {
    if (before.entries?.[key] !== after.entries?.[key]) drifted.push(key);
  }
  return drifted.sort((a, b) => a.localeCompare(b));
}
