/**
 * 纯 Node.js 零交互依赖的后台远程版本缓存刷新器（供 `ftl hook session-start` 异步 detached 唤起）。
 *
 * 为什么独立于 `update-check.js` / `self-check.js`：
 * 1. `update-check.js` 静态导入 `@inquirer/prompts`（依赖 Node 20.12+），而 `ftl hook` 必须遵守 `engines.node >= 18.17.0`；
 * 2. 后台刷新只负责拉取轻量 `dist-tags` 并写回 `.flower/update-check.tmp`，绝不写入 `lastPromptedAt` 误触发 24 小时提示冷却。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_SKILL_GARDEN_PLUGIN_ID } from "../constants.js";
import { ProjectStore } from "../plugin/state/project-store.js";
import { readManifest, readUpdateCheck, writeUpdateCheck } from "./manifest.js";
import { isRunningViaNpx } from "./runtime-env.js";
import { isRemoteCacheFresh } from "./update-check-cache.js";
import { getUpdateRecommendation } from "./version-compare.js";
import { flowerVersion } from "./versions.js";

const DEFAULT_PKG = "flower-trellis";
const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_TIMEOUT_MS = 4000;

function readProjectEvidenceExists(target) {
  if (readManifest(target)) return true;
  const pluginLock = new ProjectStore(target).readLock();
  if (pluginLock?.plugins?.some(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID) || pluginLock) return true;
  try {
    const versionPath = path.join(target, ".trellis", ".version");
    const stat = fs.lstatSync(versionPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
    const text = fs.readFileSync(versionPath, "utf8").trim();
    return Boolean(text && Number.parseInt(text.split(".")[0], 10) >= 1);
  } catch {
    return false;
  }
}

function parseDistTags(json) {
  if (!json || typeof json !== "object") return null;
  const latest = typeof json.latest === "string" ? json.latest : null;
  const beta = typeof json.beta === "string" ? json.beta : null;
  const next = typeof json.next === "string" ? json.next : null;
  if (!latest && !beta && !next) return null;
  return next ? { latest, beta, next } : { latest, beta };
}

/**
 * 静默刷新目标项目的 `.flower/update-check.tmp` 远端版本缓存（绝不改写提示冷却字段）。
 *
 * @param {string} target 项目根目录
 * @param {{env?:NodeJS.ProcessEnv,now?:Date,timeoutMs?:number,fetchImpl?:Function,registry?:string}} [options] 刷新选项
 * @returns {Promise<{status:string,tags?:{latest:string|null,beta:string|null}|null}>} 刷新结果
 */
export async function refreshProjectUpdateCache(target, options = {}) {
  const env = options.env || process.env;
  if (!target || env.FLOWER_NO_UPDATE_CHECK) return { status: "disabled" };
  if (isRunningViaNpx(import.meta.url)) return { status: "skipped_npx" };

  const absTarget = path.resolve(target);
  if (!fs.existsSync(path.join(absTarget, ".trellis"))) return { status: "not_project" };
  if (!readProjectEvidenceExists(absTarget)) return { status: "no_evidence" };

  const now = options.now instanceof Date ? options.now : new Date();
  const cache = readUpdateCheck(absTarget);
  if (!cache.enabled || cache.policy === "off") return { status: "disabled" };
  if (isRemoteCacheFresh(cache, now)) return { status: "fresh", tags: cache.lastRemote };

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const registry = String(options.registry || DEFAULT_REGISTRY).replace(/\/+$/, "");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  let tags = null;
  try {
    const res = await (options.fetchImpl || fetch)(`${registry}/-/package/${DEFAULT_PKG}/dist-tags`, {
      signal: ac.signal,
      headers: { Accept: "application/json" },
    });
    if (res.ok) {
      tags = parseDistTags(await res.json());
    } else {
      await res.body?.cancel?.();
    }
  } catch {
    tags = null;
  } finally {
    clearTimeout(timer);
  }

  if (!tags) {
    // 写入离线标记并刷新缓存文件 mtime，供 SessionStart 识别 30 分钟失败冷却，避免断网风暴。
    writeUpdateCheck(absTarget, {
      lastStatus: "offline",
      lastErrorCode: "fetch_failed",
    });
    return { status: "offline", tags: null };
  }

  const recommendation = getUpdateRecommendation(flowerVersion(), tags);
  writeUpdateCheck(absTarget, {
    lastCheckedAt: now.toISOString(),
    lastRemote: tags,
    lastStatus: recommendation ? "update_available" : "up_to_date",
    lastErrorCode: null,
  });
  return { status: recommendation ? "update_available" : "up_to_date", tags };
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  const target = process.argv[2];
  const deadline = setTimeout(() => process.exit(0), 10_000);
  try {
    if (target) await refreshProjectUpdateCache(target);
  } catch {
    // 后台刷新不得污染宿主终端或返回非零退出码。
  } finally {
    clearTimeout(deadline);
    process.exit(0);
  }
}
