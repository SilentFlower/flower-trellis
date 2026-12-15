/**
 * 0.6.14 双平台离线回归 fixture 加载与物化辅助模块。
 *
 * 为什么使用 JSON 快照物化而不是直接把 .trellis/.flower 目录提交到 git：
 * 1. 目标项目中的 `.trellis/.gitignore` 与 `.flower/.gitignore` 会让 git 忽略 `.developer`、`state.json`、`settings.json` 等关键迁移输入；
 * 2. 物化器可在毫秒级把完整 0.6.14 目录树写入任意临时目录，并按需切换 CRLF 或剥离哈希元数据，方便在 M1/M2a/M3 中覆盖跨平台与异常恢复分支。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE_ROOT = path.join(ROOT, "test", "fixtures", "migration-0.6.14");
const SNAPSHOT_PATH = path.join(FIXTURE_ROOT, "project-snapshot.json");
const SCENARIO_MANIFEST_PATH = path.join(FIXTURE_ROOT, "scenario-manifest.json");
const LEGACY_BASELINE_PATH = path.join(ROOT, "src", "migration", "legacy-baseline-0.6.json");

/**
 * 校验并解析目标目录内的安全普通写入路径，拒绝路径穿越与软链逃逸。
 *
 * @param {string} realRoot 已校验的目标目录规范路径
 * @param {string} relPosix POSIX 相对路径
 * @returns {string} 目标目录内的安全绝对路径
 */
function resolveSafeTargetFile(realRoot, relPosix) {
  if (
    typeof relPosix !== "string"
    || !relPosix
    || relPosix.startsWith("/")
    || relPosix.includes("\\")
    || relPosix.includes("\0")
  ) {
    throw new Error(`fixture 相对路径非法: ${relPosix}`);
  }
  const segments = relPosix.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`fixture 相对路径包含越界段: ${relPosix}`);
  }

  let current = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    const isLeaf = i === segments.length - 1;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`fixture 写入路径命中软链，拒绝写入: ${relPosix}`);
      }
      if (!isLeaf && !stat.isDirectory()) {
        throw new Error(`fixture 父路径不是目录: ${relPosix}`);
      }
      if (isLeaf && !stat.isFile()) {
        throw new Error(`fixture 目标路径不是普通文件: ${relPosix}`);
      }
      const realCurrent = fs.realpathSync(current);
      if (realCurrent !== realRoot && !realCurrent.startsWith(`${realRoot}${path.sep}`)) {
        throw new Error(`fixture 路径逃逸目标目录: ${relPosix}`);
      }
    } else if (!isLeaf) {
      fs.mkdirSync(current);
    }
  }
  return current;
}

/**
 * 读取离线 `0.6.14` 项目快照元数据与文件内容映射。
 *
 * @returns {{schemaVersion:number,fixtureId:string,sourceFlowerVersion:string,sourceUpstreamVersion:string,platforms:string[],withStatusline:boolean,license:string,fileCount:number,files:Record<string,string>}} 快照对象
 */
export function loadLegacy0614Snapshot() {
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
}

/**
 * 读取离线 `0.6.14` 回归场景预期清单。
 *
 * @returns {{schemaVersion:number,fixtureId:string,platforms:string[],expectations:object}} 场景断言清单
 */
export function loadLegacy0614ScenarioManifest() {
  return JSON.parse(fs.readFileSync(SCENARIO_MANIFEST_PATH, "utf8"));
}

/**
 * 读取 M0 冻结的 `old` / `0.5` / `0.6.14` 托管路径与默认哈希清单。
 *
 * @returns {object} 冻结基线清单对象
 */
export function loadLegacyBaseline() {
  return JSON.parse(fs.readFileSync(LEGACY_BASELINE_PATH, "utf8"));
}

/**
 * 计算文本或字节在 LF 归一化后的 `sha256:<hex>` 摘要。
 *
 * @param {Buffer|string} input 原始内容
 * @returns {string} 规范化 SHA-256 摘要
 */
export function hashNormalizedLf(input) {
  const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  const normalized = text.replaceAll("\r\n", "\n");
  return `sha256:${crypto.createHash("sha256").update(normalized, "utf8").digest("hex")}`;
}

/**
 * 按冻结基线查询指定项目相对路径对应的已知合法哈希集合。
 *
 * 优先匹配 `files` 精确路径；若路径落在任一 `canonicalSkillRoots` 下，
 * 则按其规范源（`claude` 或 `agents`）查询 `skills` 表。
 *
 * @param {object} baseline `loadLegacyBaseline()` 返回的冻结清单
 * @param {string} relativePosixPath 项目内 POSIX 相对路径
 * @returns {object|null} 匹配到的基线条目；非旧托管文件返回 null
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
 * 将 `0.6.14` 离线快照完整物化到指定目标目录（支持注入自定义快照用于安全边界测试）。
 *
 * @param {string} targetDir 目标项目根目录（若不存在则自动创建，不能为软链）
 * @param {{lineEndings?:"lf"|"crlf",stripTemplateHashes?:boolean,stripFlowerState?:boolean,includePomXml?:boolean,snapshotOverride?:object}} [options] 物化选项
 * @returns {{targetDir:string,fileCount:number,writtenPaths:string[],snapshot:object,scenario:object}} 物化结果
 */
export function materializeLegacy0614Fixture(targetDir, options = {}) {
  const {
    lineEndings = "lf",
    stripTemplateHashes = false,
    stripFlowerState = false,
    includePomXml = true,
    snapshotOverride = null,
  } = options;

  const snapshot = snapshotOverride || loadLegacy0614Snapshot();
  const scenario = loadLegacy0614ScenarioManifest();

  const resolvedRoot = path.resolve(targetDir);
  const rootStat = fs.lstatSync(resolvedRoot, { throwIfNoEntry: false });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`fixture 目标根必须是普通目录: ${resolvedRoot}`);
    }
  } else {
    fs.mkdirSync(resolvedRoot, { recursive: true });
  }
  const realRoot = fs.realpathSync(resolvedRoot);

  const writtenPaths = [];
  for (const [relPosix, rawContent] of Object.entries(snapshot.files)) {
    if (stripTemplateHashes && relPosix === ".trellis/.template-hashes.json") continue;
    if (stripFlowerState && relPosix === ".flower/state.json") continue;
    if (!includePomXml && relPosix === "pom.xml") continue;

    const safeFile = resolveSafeTargetFile(realRoot, relPosix);
    const content = lineEndings === "crlf"
      ? rawContent.replaceAll("\n", "\r\n")
      : rawContent;
    fs.writeFileSync(safeFile, content, "utf8");
    writtenPaths.push(relPosix);
  }

  return {
    targetDir: realRoot,
    fileCount: writtenPaths.length,
    writtenPaths,
    snapshot,
    scenario,
  };
}
