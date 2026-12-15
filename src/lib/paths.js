import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 包内路径定位。
 *
 * ESM 没有 __dirname,统一用 import.meta.url 推导。本文件位于 <pkg>/src/lib/,
 * 故包根是其上两级目录。
 */
const here = path.dirname(fileURLToPath(import.meta.url)); // .../src/lib

/** flower-trellis 包根目录。 */
export const PKG_ROOT = path.resolve(here, "..", "..");

/** 1.0 单一真相源模板目录。 */
export const TEMPLATES_ROOT = path.join(PKG_ROOT, "templates");

/** 1.0 内置可选插件目录（common-skills / java-maven / flower-plugin-author）。 */
export const BUILTIN_PLUGINS_ROOT = path.join(PKG_ROOT, "src", "builtin-plugins");

/** 原 6 个 common 垂直工具迁入主仓后的规范目录。 */
export const COMMON_SKILLS_ROOT = path.join(BUILTIN_PLUGINS_ROOT, "common-skills");
