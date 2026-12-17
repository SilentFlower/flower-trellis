/**
 * 1.0 单一真相源模板加载与平台渲染器。
 *
 * 为什么禁止向 `.trellis/scripts/` 输出：
 * 1.0 全部 Hook、Task 与 Spec 体检能力由纯 Node.js `ftl` CLI 直接提供，
 * 业务项目 `.trellis/scripts/` 必须保持 `0 KB`，彻底消除 Python 环境与跨平台兼容坑。
 */
import fs from "node:fs";
import path from "node:path";
import { PKG_ROOT } from "../../lib/paths.js";
import { assertSafeRelativePath } from "./hash.js";
import { normalizeV1Platforms, V1_DEFAULT_PLATFORMS } from "./managed-scopes.js";

const DEFAULT_TEMPLATES_ROOT = path.join(PKG_ROOT, "templates");

/**
 * 递归列出目录中的所有普通文件（排除隐藏临时文件与 `__pycache__`）。
 *
 * @param {string} root 待遍历根目录
 * @param {string} [base] 相对路径基准
 * @returns {Array<{rel:string,abs:string}>} 排序后的文件列表
 */
function walkTemplateFiles(root, base = root) {
  if (!fs.existsSync(root)) return [];
  const results = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name === ".DS_Store") continue;
    const full = path.join(root, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`模板源包含软链:${full}`);
    }
    if (stat.isDirectory()) {
      results.push(...walkTemplateFiles(full, base));
    } else if (stat.isFile() && !entry.name.endsWith(".pyc")) {
      const rel = path.relative(base, full).split(path.sep).join("/");
      results.push({ rel, abs: full });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * 按已启用平台渲染 1.0 单一真相源模板为项目内目标路径与字节内容映射。
 *
 * @param {{platforms?:string[],templatesRoot?:string}} [options] 渲染选项
 * @returns {{files:Map<string,Buffer>,agentsBlock:string,defaultConfigYaml:string,platforms:string[]}} 渲染结果
 */
export function renderV1Templates(options = {}) {
  const templatesRoot = options.templatesRoot
    ? path.resolve(options.templatesRoot)
    : DEFAULT_TEMPLATES_ROOT;
  if (!fs.existsSync(templatesRoot) || !fs.statSync(templatesRoot).isDirectory()) {
    throw new Error(`1.0 模板目录不存在:${templatesRoot}`);
  }

  const normalized = normalizeV1Platforms(options.platforms);
  const platforms = normalized.length > 0 ? normalized : [...V1_DEFAULT_PLATFORMS];
  const files = new Map();

  const readRequired = (rel) => {
    const filePath = path.join(templatesRoot, ...rel.split("/"));
    if (!fs.existsSync(filePath)) {
      throw new Error(`缺少必需的 1.0 模板文件:${rel}`);
    }
    return fs.readFileSync(filePath);
  };

  // 1. 始终渲染精简核心骨架（workflow.md + red-team 角色卡）。
  files.set(".trellis/workflow.md", readRequired("workflow.md"));
  files.set(".trellis/agents/red-team.md", readRequired("agents/red-team.md"));

  // 2. 读取默认 config.yaml 与 AGENTS.md 管理块正文（由同步引擎按合并策略落盘）。
  const defaultConfigYaml = readRequired("config.yaml").toString("utf8");
  const agentsBlock = readRequired("agents-block.md").toString("utf8").trim();

  // 3. 若模板根存在 skills/ 目录，按已启用平台同步渲染至 .claude/skills/ 与 .agents/skills/。
  const skillsDir = path.join(templatesRoot, "skills");
  if (fs.existsSync(skillsDir)) {
    const skillFiles = walkTemplateFiles(skillsDir);
    const roots = [];
    if (platforms.includes("claude")) roots.push(".claude/skills");
    if (platforms.includes("codex")) roots.push(".agents/skills");
    for (const root of roots) {
      for (const item of skillFiles) {
        const targetRel = `${root}/${item.rel}`;
        assertSafeRelativePath(targetRel, "模板渲染目标");
        files.set(targetRel, fs.readFileSync(item.abs));
      }
    }
  }

  // 4. 硬守卫：1.0 模板渲染绝不允许写入 .trellis/scripts/。
  for (const rel of files.keys()) {
    if (rel === ".trellis/scripts" || rel.startsWith(".trellis/scripts/")) {
      throw new Error(`1.0 禁止向业务仓 .trellis/scripts/ 写入框架脚本:${rel}`);
    }
  }

  return {
    files,
    agentsBlock,
    defaultConfigYaml,
    platforms,
  };
}
