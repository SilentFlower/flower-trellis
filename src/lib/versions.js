import fs from "node:fs";
import path from "node:path";
import { PKG_ROOT } from "./paths.js";

/**
 * 读取 flower-trellis 自身版本(来自包根 package.json)。
 * @returns {string}
 */
export function flowerVersion() {
  const p = path.join(PKG_ROOT, "package.json");
  return JSON.parse(fs.readFileSync(p, "utf8")).version;
}

/**
 * 返回兼容的 Trellis 协议版本号。
 *
 * 1.0 起彻底解除对 `@mindfoldhq/trellis` 包的运行时解析依赖；
 * 为保持 `self-check` / `update-all` / `telemetry` 下游 JSON 字段向后兼容，
 * 直接返回 `flowerVersion()`（0.6.14 与 1.0.0 语义均完全一致）。
 * @returns {string}
 */
export function trellisVersion() {
  return flowerVersion();
}
