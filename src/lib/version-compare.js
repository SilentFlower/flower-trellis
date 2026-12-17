/**
 * 轻量零依赖版本解析、比较与更新通道推荐工具。
 *
 * 为什么单独从 `update-check.js` 拆出：
 * `ftl hook session-start` / `ftl hook telemetry` 每次宿主会话启动都会被高频触发，
 * 必须保持极速冷启动且严格遵守 `engines.node >= 18.17.0`；若静态导入 `update-check.js`，
 * 会连带拉入 `@inquirer/prompts`（依赖 Node 20.12+ 才提供的 `util.styleText`），导致低版本 Node 直接加载崩溃。
 */

/** 默认 npm 包名。 */
const DEFAULT_PKG = "flower-trellis";

/**
 * 解析项目需要的轻量 semver 版本号。
 *
 * @param {string} version 版本号
 * @returns {{major:number,minor:number,patch:number,prerelease:string[]}|null} 解析结果
 */
export function parseVersion(version) {
  const match = String(version || "")
    .trim()
    .replace(/^v/, "")
    .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * 判断版本号是否为 prerelease。
 *
 * @param {string} version 版本号
 * @returns {boolean} 是否为预发布版本
 */
export function isPrerelease(version) {
  const parsed = parseVersion(version);
  return Boolean(parsed && parsed.prerelease.length);
}

/**
 * 提取版本号所属的预发布通道名（如 `beta`、`next`）；稳定版或无法解析时返回 null。
 *
 * @param {string} version 版本号
 * @returns {string|null} 预发布通道名
 */
export function prereleaseChannel(version) {
  const parsed = parseVersion(version);
  return parsed?.prerelease?.length ? parsed.prerelease[0] : null;
}

/**
 * 比较 prerelease 标识符数组。
 *
 * 同一 base 下，稳定版高于 prerelease；相同 label（如 beta.1 → beta.2）按数值递增比较。
 * 不同 label 之间不做主观排序，返回 0 以避免把 alpha/rc/beta 的跨线比较误判成升级。
 *
 * @param {string[]} aParts A prerelease 标识符
 * @param {string[]} bParts B prerelease 标识符
 * @returns {-1|0|1} 比较结果
 */
function comparePrerelease(aParts, bParts) {
  if (!aParts.length && !bParts.length) return 0;
  if (!aParts.length) return 1;
  if (!bParts.length) return -1;
  if (aParts[0] !== bParts[0]) return 0;

  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const a = aParts[i];
    const b = bParts[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;

    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      const delta = Number(a) - Number(b);
      if (delta !== 0) return delta > 0 ? 1 : -1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a > b ? 1 : -1;
  }
  return 0;
}

/**
 * 比较两个版本号，返回 1 / 0 / -1（a 比 b 新 / 相同 / 旧）。
 *
 * 支持 `major.minor.patch` 与预发布通道使用的 `major.minor.patch-beta.n`。
 *
 * @param {string} a 版本号 A
 * @param {string} b 版本号 B
 * @returns {-1|0|1} 比较结果
 */
export function compareVersions(a, b) {
  const av = parseVersion(a);
  const bv = parseVersion(b);
  if (!av || !bv) return 0;

  for (const key of ["major", "minor", "patch"]) {
    if (av[key] !== bv[key]) return av[key] > bv[key] ? 1 : -1;
  }
  return comparePrerelease(av.prerelease, bv.prerelease);
}

/**
 * 统一判定项目版本与目标（或本机 CLI）版本的五态关系，消除各入口口径冲突。
 *
 * - `equal`：版本字符串完全一致；
 * - `behind`：项目版本低于目标版本；
 * - `ahead`：项目版本高于目标版本（严禁据此反向降级项目）；
 * - `cross_channel`：主次补丁相同但处于不同预发布通道（如 `1.0.0-beta.1` vs `1.0.0-next.1`）；
 * - `unknown`：任一版本号缺失或无法解析。
 *
 * @param {string|null|undefined} projectVersion 项目记录版本
 * @param {string|null|undefined} targetVersion 本机 CLI 或目标版本
 * @returns {"equal"|"behind"|"ahead"|"cross_channel"|"unknown"} 五态版本关系
 */
export function classifyVersionRelation(projectVersion, targetVersion) {
  const proj = typeof projectVersion === "string" ? projectVersion.trim() : "";
  const target = typeof targetVersion === "string" ? targetVersion.trim() : "";
  if (!proj || !target) return "unknown";
  if (proj === target) return "equal";
  const pv = parseVersion(proj);
  const tv = parseVersion(target);
  if (!pv || !tv) return "unknown";
  const cmp = compareVersions(proj, target);
  if (cmp === -1) return "behind";
  if (cmp === 1) return "ahead";
  // 主次补丁相同且字符串不等、compareVersions 返回 0，说明处于不同 prerelease 通道。
  if (pv.prerelease[0] && tv.prerelease[0] && pv.prerelease[0] !== tv.prerelease[0]) {
    return "cross_channel";
  }
  return "unknown";
}

/**
 * 根据当前版本和 npm dist-tags 生成升级推荐。
 *
 * 稳定版只跟随稳定形态的 latest，避免把稳定用户引导到预发布通道；
 * 预发布版先检查更高稳定形态的 latest（用于 GA 发布后平滑回归稳定），
 * 否则严格只跟同通道预发布标签（`next` 只跟 `tags.next`，`beta` 只跟 `tags.beta`），
 * 防止 `next` 与 `beta` 互相串线打扰。
 *
 * @param {string} current 当前安装的 flower-trellis 版本
 * @param {{latest?:string|null,beta?:string|null,next?:string|null}|null} tags npm dist-tags
 * @param {string} [pkg] npm 包名（默认 `flower-trellis`）
 * @returns {{version:string,tag:"latest"|"beta"|"next",command:string}|null} 升级推荐
 */
export function getUpdateRecommendation(current, tags, pkg = DEFAULT_PKG) {
  if (!current || !tags) return null;
  const channel = prereleaseChannel(current);
  const currentIsPrerelease = Boolean(channel);
  const latest = typeof tags.latest === "string" ? tags.latest : null;
  const beta = typeof tags.beta === "string" ? tags.beta : null;
  const next = typeof tags.next === "string" ? tags.next : null;
  const latestIsStable = latest && !isPrerelease(latest);

  if (latestIsStable && compareVersions(latest, current) === 1) {
    return {
      version: latest,
      tag: "latest",
      command: `npm i -g ${pkg}@${latest} --prefer-online`,
    };
  }
  if (channel === "next" && next && compareVersions(next, current) === 1) {
    return {
      version: next,
      tag: "next",
      command: `npm i -g ${pkg}@${next} --prefer-online`,
    };
  }
  if (currentIsPrerelease && channel !== "next" && beta && compareVersions(beta, current) === 1) {
    return {
      version: beta,
      tag: "beta",
      command: `npm i -g ${pkg}@${beta} --prefer-online`,
    };
  }
  return null;
}
