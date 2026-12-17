/**
 * 1.0 同步与迁移核心的哈希、安全路径与原子写入基础模块。
 *
 * 为什么独立封装：
 * 1. 取代上游 `@mindfoldhq/trellis/dist/utils/template-hash.js`，实现 100% MIT 净室自研；
 * 2. 统一 `.trellis/.template-hashes.json`（__version: 2，64 位小写 hex）与
 *    `legacy-baseline-0.6.json` / `.flower/state.json`（`sha256:<hex>`）双口径 LF 归一化；
 * 3. 在所有文件读写/移动/删除入口强制逐级拒绝软链与路径逃逸。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TEMPLATE_HASHES_REL = ".trellis/.template-hashes.json";
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * 判断候选真实路径是否位于项目根目录边界内。
 *
 * @param {string} realRoot 项目根目录规范路径
 * @param {string} candidate 候选规范路径
 * @returns {boolean} 是否在边界内
 */
export function isWithinRoot(realRoot, candidate) {
  const rel = path.relative(realRoot, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 返回跨平台规范化真实路径（Windows 上优先使用 `fs.realpathSync.native` 展开 8.3 短路径 `RUNNER~1`，
 * macOS 上统一将 `/var`、`/tmp` 展开为 `/private/var`、`/private/tmp`）。
 *
 * @param {string} targetPath 目标路径
 * @returns {string} 规范化真实路径
 */
export function canonicalRealpath(targetPath) {
  const realpathFn = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
  return realpathFn(targetPath);
}

/**
 * 校验并断言目标项目根为存在的普通目录，返回其规范真实路径。
 *
 * @param {string} projectRoot 项目根目录路径
 * @returns {string} 规范化真实目录路径
 */
export function assertOrdinaryProjectRoot(projectRoot) {
  const resolved = path.resolve(projectRoot);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`项目根目录必须是普通目录:${resolved}`);
  }
  return canonicalRealpath(resolved);
}

/**
 * 校验项目内 POSIX 相对路径不含绝对路径、反斜杠、空段、`..` 或 NUL。
 *
 * @param {string} relativePath 待校验相对路径
 * @param {string} [label] 错误上下文标签
 * @returns {string} 校验通过的原相对路径
 */
export function assertSafeRelativePath(relativePath, label = "受管路径") {
  if (
    typeof relativePath !== "string"
    || !relativePath
    || path.isAbsolute(relativePath)
    || relativePath.startsWith("/")
    || relativePath.includes("\\")
    || relativePath.includes("\0")
  ) {
    throw new Error(`${label}不合法:${relativePath}`);
  }
  const segments = relativePath.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`${label}包含非法路径段:${relativePath}`);
  }
  return relativePath;
}

/**
 * 逐级检查父目录与目标路径，拒绝软链和越界逃逸，返回绝对路径。
 *
 * @param {string} realRoot 已校验的项目根真实路径
 * @param {string} relativePath POSIX 相对路径
 * @param {{ensureParents?:boolean,expectKind?:"file"|"directory"|"any"}} [options] 校验选项
 * @returns {string} 项目边界内的安全绝对路径
 */
export function resolveSafeProjectPath(realRoot, relativePath, options = {}) {
  const safe = assertSafeRelativePath(relativePath);
  const { ensureParents = false, expectKind = "any" } = options;
  const segments = safe.split("/");
  let current = realRoot;

  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    const isLeaf = i === segments.length - 1;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`受管路径包含软链，拒绝操作:${safe}`);
      }
      if (!isLeaf && !stat.isDirectory()) {
        throw new Error(`父路径不是普通目录:${safe}`);
      }
      if (isLeaf && expectKind === "file" && !stat.isFile()) {
        throw new Error(`目标路径不是普通文件:${safe}`);
      }
      if (isLeaf && expectKind === "directory" && !stat.isDirectory()) {
        throw new Error(`目标路径不是普通目录:${safe}`);
      }
      const realCurrent = canonicalRealpath(current);
      if (!isWithinRoot(realRoot, realCurrent)) {
        throw new Error(`受管路径逃逸项目根:${safe}`);
      }
    } else if (!isLeaf) {
      if (ensureParents) {
        fs.mkdirSync(current);
      } else {
        // 缺失父目录后剩余子路径尚未落盘，只需静态确认拼接路径不逃逸。
        const target = path.resolve(realRoot, ...segments);
        if (!isWithinRoot(realRoot, target)) {
          throw new Error(`受管路径逃逸项目根:${safe}`);
        }
        return target;
      }
    }
  }
  return current;
}

/**
 * 将 UTF-8 文本按 LF 归一化后计算 64 位小写 SHA-256 hex（兼容 `.trellis/.template-hashes.json`）。
 *
 * @param {string|Buffer} content 文本或字节内容
 * @returns {string} 64 位小写 hex 摘要
 */
export function computeTemplateHash(content) {
  const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
  const normalized = text.replace(/\r\n/g, "\n");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * 计算带 `sha256:` 前缀的 LF 归一化文本哈希（兼容 `legacy-baseline-0.6.json`）。
 *
 * @param {string|Buffer} content 文本或字节内容
 * @returns {string} `sha256:<hex>` 摘要
 */
export function computeNormalizedSha256(content) {
  return `sha256:${computeTemplateHash(content)}`;
}

/**
 * 计算原始字节的 `sha256:<hex>` 摘要（用于二进制文件或精确字节比对）。
 *
 * @param {Buffer|string} content 原始字节
 * @returns {string} `sha256:<hex>` 摘要
 */
export function computeRawSha256(content) {
  return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

/**
 * 安全计算文件哈希：若文件为 UTF-8 文本则使用 LF 归一化摘要，二进制（含 NUL 字节）使用原始字节摘要。
 *
 * @param {Buffer} buffer 文件原始字节
 * @returns {{hex:string,prefixed:string,isBinary:boolean}} 哈希结果
 */
export function hashFileBuffer(buffer) {
  const isBinary = buffer.includes(0);
  const hex = isBinary
    ? crypto.createHash("sha256").update(buffer).digest("hex")
    : computeTemplateHash(buffer);
  return {
    hex,
    prefixed: `sha256:${hex}`,
    isBinary,
  };
}

/**
 * 通过同目录临时文件 + `fsync` + `rename` 原子写入文件。
 *
 * 未显式指定 `mode` 时，若目标普通文件已存在则沿用其原有权限位（避免放宽 `0600` 敏感配置权限），
 * 新建文件默认使用 `0o644`。
 *
 * @param {string} targetFile 目标文件绝对路径
 * @param {Buffer|string} content 写入内容
 * @param {number|null} [mode] 显式文件权限位；缺省或 null 时沿用已有文件权限（新建默认 0o644）
 * @returns {void}
 */
export function atomicWriteFile(targetFile, content, mode = null) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true });
  const existingStat = mode === null ? fs.lstatSync(targetFile, { throwIfNoEntry: false }) : null;
  const effectiveMode = mode !== null
    ? mode
    : (existingStat?.isFile() ? (existingStat.mode & 0o777) : 0o644);
  const tempPath = path.join(
    dir,
    `.${path.basename(targetFile)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let fd = null;
  try {
    fd = fs.openSync(tempPath, "wx", effectiveMode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, targetFile);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 保留主写入异常。
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // 临时文件可能未创建或已移除。
    }
    throw error;
  }
}

/**
 * 读取项目 `.trellis/.template-hashes.json`；缺失返回空对象，损坏抛出清晰错误。
 *
 * @param {string} projectRoot 项目根目录
 * @returns {Record<string, string>} 相对路径到 64 位 hex SHA-256 映射
 */
export function readTemplateHashes(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const filePath = resolveSafeProjectPath(realRoot, TEMPLATE_HASHES_REL, { expectKind: "file" });
  if (!fs.existsSync(filePath)) return {};
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (
    !raw
    || typeof raw !== "object"
    || raw.__version !== 2
    || !raw.hashes
    || typeof raw.hashes !== "object"
    || Array.isArray(raw.hashes)
  ) {
    throw new Error(`模板哈希文件结构无效:${TEMPLATE_HASHES_REL}`);
  }
  const hashes = {};
  for (const [rel, hex] of Object.entries(raw.hashes)) {
    assertSafeRelativePath(rel, "模板哈希键");
    if (typeof hex !== "string" || !HEX_SHA256_RE.test(hex)) {
      throw new Error(`模板哈希值无效:${rel}`);
    }
    hashes[rel] = hex;
  }
  return hashes;
}

/**
 * 原子写入 `.trellis/.template-hashes.json`（键按稳定字典序排列）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {Record<string, string>} hashes 相对路径到 64 位 hex SHA-256 映射
 * @returns {void}
 */
export function writeTemplateHashes(projectRoot, hashes) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const filePath = resolveSafeProjectPath(realRoot, TEMPLATE_HASHES_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  const sorted = Object.fromEntries(
    Object.keys(hashes)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => {
        assertSafeRelativePath(key, "模板哈希键");
        const value = hashes[key];
        if (typeof value !== "string" || !HEX_SHA256_RE.test(value)) {
          throw new Error(`模板哈希值无效:${key}`);
        }
        return [key, value];
      }),
  );
  const body = `${JSON.stringify({ __version: 2, hashes: sorted }, null, 2)}\n`;
  atomicWriteFile(filePath, body, 0o644);
}
