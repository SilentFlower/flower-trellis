/**
 * Flower Trellis 1.0 许可证与上游依赖清零 CI 门禁。
 *
 * 检查项：
 * 1. `package.json` 零 `@mindfoldhq/*` / `node-pty` 依赖、无 `postinstall`、`bin` 绝不抢占 `trellis`/`tl`；
 * 2. `package-lock.json` 零 `@mindfoldhq/*` / `node-pty` 且零 `AGPL` 依赖；
 * 3. `bin/` 与 `src/` 全部源码模块的 `import` / `require` 语句零 `@mindfoldhq/*` / `node-pty` 引用（不误报注释）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN_PACKAGES = [/^@mindfoldhq\//i, /^node-pty$/i];
const FORBIDDEN_BINS = new Set(["trellis", "tl"]);
const IMPORT_RE = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|import\s*\(|require(?:\.resolve)?\s*\()\s*["']([^"']+)["']/g;

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function listJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name === "node_modules") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(abs));
    else if (entry.isFile() && /\.(?:m?js|cjs)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

const errors = [];

// 1. package.json 检查
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
for (const depField of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
  for (const name of Object.keys(pkg[depField] || {})) {
    if (FORBIDDEN_PACKAGES.some((re) => re.test(name))) {
      errors.push(`package.json ${depField} 仍包含禁止依赖: ${name}`);
    }
  }
}
for (const binName of Object.keys(pkg.bin || {})) {
  if (FORBIDDEN_BINS.has(binName)) {
    errors.push(`package.json bin 严禁抢占全局命令名: ${binName}`);
  }
}
if (pkg.scripts?.postinstall) {
  errors.push(`package.json 仍残留 postinstall 脚本: ${pkg.scripts.postinstall}`);
}

// 2. package-lock.json 依赖与 AGPL 许可证检查
const lockPath = path.join(ROOT, "package-lock.json");
let lockPackages = 0;
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  for (const [pkgKey, meta] of Object.entries(lock.packages || {})) {
    if (!pkgKey) continue;
    lockPackages += 1;
    const pkgName = meta.name || pkgKey.replace(/^node_modules\//, "");
    if (FORBIDDEN_PACKAGES.some((re) => re.test(pkgName)) || pkgKey.includes("@mindfoldhq/") || pkgKey.endsWith("/node-pty")) {
      errors.push(`package-lock.json 仍残留禁止依赖: ${pkgKey}`);
    }
    const licenseStr = typeof meta.license === "string"
      ? meta.license
      : Array.isArray(meta.licenses)
        ? meta.licenses.map((l) => l?.type || l).join(",")
        : "";
    if (/\bAGPL\b/i.test(licenseStr)) {
      errors.push(`package-lock.json 发现 AGPL 许可证依赖: ${pkgKey} (${licenseStr})`);
    }
  }
}

// 3. bin/ 与 src/ 静态模块引用检查（剥离注释，仅查真实 import/require）
const jsFiles = [
  ...listJsFiles(path.join(ROOT, "bin")),
  ...listJsFiles(path.join(ROOT, "src")),
];
for (const abs of jsFiles) {
  const rel = path.relative(ROOT, abs).split(path.sep).join("/");
  const code = stripComments(fs.readFileSync(abs, "utf8"));
  for (const match of code.matchAll(IMPORT_RE)) {
    const spec = match[1];
    if (FORBIDDEN_PACKAGES.some((re) => re.test(spec))) {
      errors.push(`源码仍存在禁止模块导入: ${rel} -> ${spec}`);
    }
  }
}

if (errors.length > 0) {
  console.error("❌ 1.0 许可证与上游清零门禁失败:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `✓ 1.0 许可证与上游清零门禁通过: 零 @mindfoldhq / 零 node-pty / 零 AGPL（lock=${lockPackages} 包，源码=${jsFiles.length} 文件）`,
);
