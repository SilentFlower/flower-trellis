/**
 * Flower Trellis 1.0 框架体积、防膨胀与对话输出模板渲染硬预算 CI 门禁。
 *
 * 硬性红线：
 * 1. `templates/workflow.md` ≤ 6 KB；
 * 2. `templates/skills/` 精准包含 14 个 `ftl-*` 核心 Skill，且总字节数 ≤ 140 KB；
 * 3. `ftl-push/SKILL.md` frontmatter `description` 保留 `trellis-push` 触发词；
 * 4. `renderV1Templates` 产出零 `.trellis/scripts/` 文件；
 * 5. Skill 中的 `` ```markdown `` 对话输出模板无终端/GFM 折叠缺陷（连续裸段落、`•` 伪列表、未包 YAML、列表承载编号条目）；
 * 6. 1.0 渲染模板（workflow / agents-block / config / 14 个 Skill）零残留裸 `ft <cmd>` 与旧 `ft-*` 名称（防 Windows PowerShell `Format-Table` 别名碰撞）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderV1Templates } from "../src/core/sync/templates.js";
import { parseSkillFrontmatter } from "../src/lib/skill-catalog.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_WORKFLOW_BYTES = 6 * 1024;
const MAX_SKILLS_TOTAL_BYTES = 140 * 1024;
const EXPECTED_SKILLS = [
  "ftl-break-loop",
  "ftl-channel",
  "ftl-check",
  "ftl-design",
  "ftl-diff-brief",
  "ftl-full-chain",
  "ftl-loop",
  "ftl-mem",
  "ftl-prd",
  "ftl-push",
  "ftl-red-team",
  "ftl-spec",
  "ftl-update",
  "ftl-visualize",
];

// 防止模板中手滑写回与 Windows PowerShell `Format-Table` 冲突的裸 `ft` 命令或已更名的旧 `ft-*` Skill 名称。
const FORBIDDEN_TEMPLATE_FT_RE = /(?<![A-Za-z0-9_])ft(?:[ \t]+(?:init|update|uninstall|status|enable|disable|self-check|self-update|update-all|plugin|telemetry|channel|red-team|loop|mem|hook|task|spec|update-check|skill|trellis|help|-v|--version|-h|--help|-y|--yes|-f|--force|--dry-run|--claude|--codex|--target|--json|--install-hc|--no-install-hc|--no-update-check|<|\[init\])|-(?:break-loop|channel|check|design|diff-brief|full-chain|loop|mem|prd|push|red-team|spec|update|visualize|\*))/g;

/**
 * 扫描模板正文是否残留裸 `ft` CLI 命令或已更名的旧 `ft-*` Skill 名称。
 *
 * @param {string} text 待扫描文本
 * @returns {string[]} 命中的违规片段列表
 */
export function scanForbiddenTemplateFt(text) {
  return [...String(text || "").matchAll(FORBIDDEN_TEMPLATE_FT_RE)].map((m) => m[0]);
}

const OUTPUT_TEMPLATE_HINTS = {
  "bare-paragraph": "连续裸段落行会在终端/GFM 中折叠成一整段，请改用 `- **字段**：值` 列表项",
  "bullet-char": "`•` 不是 Markdown 列表标记，请改用 `- `",
  "yaml-block": "YAML 结构需包进 ```yaml 代码块，否则缩进塌陷",
  "list-borne-finding": "带嵌套字段的编号条目会被渲染器压平糊成一段，请改用 `#### <ID>` 标题承载",
};

/**
 * 扫描单个 Skill 文档内的 `` ```markdown `` 输出模板块，检测四类终端/GFM 渲染折叠缺陷。
 *
 * 为什么需要此守卫：
 * 连续裸段落、`•` 伪列表、未包 YAML 与列表承载编号条目在源码里看似整齐，但 GFM 与 Claude Code
 * 终端渲染器会将软换行折叠或压平列表留白，导致输出糊成一团；嵌套代码块（如 `` ```yaml ``）会原样保留，自动跳过。
 *
 * @param {string} content Markdown 文档原文
 * @param {string} relPath 用于报错定位的相对路径
 * @returns {Array<{file:string,line:number,kind:string,lines:string[]}>} 缺陷列表
 */
export function scanOutputTemplateMarkdown(content, relPath) {
  const lines = String(content || "").replace(/\r\n/g, "\n").split("\n");
  const findings = [];
  let inTemplate = false;
  let templateFence = 0;
  let nestedFence = 0;
  let run = [];

  const flushRun = () => {
    if (run.length >= 2) {
      const texts = run.map((item) => item.text);
      const looksLikeYaml = /:\s*$/.test(texts[0])
        && run.slice(1).some((item) => /^\s+\S+:/.test(item.raw));
      findings.push({
        file: relPath,
        line: run[0].line,
        kind: looksLikeYaml ? "yaml-block" : "bare-paragraph",
        lines: texts,
      });
    }
    run = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const lineNo = i + 1;
    const fence = raw.match(/^\s*(`{3,})(\S*)/);

    if (fence) {
      const width = fence[1].length;
      const lang = fence[2];
      if (!inTemplate) {
        if (lang === "markdown") {
          inTemplate = true;
          templateFence = width;
          nestedFence = 0;
          run = [];
        }
        continue;
      }
      if (nestedFence) {
        if (width >= nestedFence && !lang) nestedFence = 0;
        continue;
      }
      if (width >= templateFence && !lang) {
        flushRun();
        inTemplate = false;
      } else {
        flushRun();
        nestedFence = width;
      }
      continue;
    }

    if (!inTemplate || nestedFence) continue;
    if (!raw.trim()) {
      flushRun();
      continue;
    }
    if (/^\s*•/.test(raw)) {
      flushRun();
      findings.push({ file: relPath, line: lineNo, kind: "bullet-char", lines: [raw.trim()] });
      continue;
    }

    const idItem = raw.match(/^(\s*)(?:[-*+]|\d+[.)])\s*(?:\[[ x]\]\s*)?(?:\*\*)?`?([A-Z][A-Z0-9]*-\d+)`?/);
    if (idItem) {
      const indent = idItem[1].length;
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      const nested = j < lines.length ? lines[j].match(/^(\s*)-\s/) : null;
      if (nested && nested[1].length > indent) {
        flushRun();
        findings.push({ file: relPath, line: lineNo, kind: "list-borne-finding", lines: [raw.trim()] });
        continue;
      }
    }

    if (/^\s*([-*+>|#]|\d+[.)])/.test(raw)) {
      flushRun();
      continue;
    }
    run.push({ line: lineNo, text: raw.trim(), raw });
  }

  flushRun();
  return findings;
}

function dirByteSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirByteSize(abs);
    else if (entry.isFile()) total += fs.statSync(abs).size;
  }
  return total;
}

/**
 * 执行 1.0 体积预算与模板渲染契约全量校验。
 *
 * @returns {{ok:boolean,wfBytes:number,totalSkillBytes:number,templateFindings:object[],errors:string[]}} 检查汇总
 */
export function runV1BudgetCheck() {
  const errors = [];

  const wfPath = path.join(ROOT, "templates", "workflow.md");
  const wfBytes = fs.existsSync(wfPath) ? fs.statSync(wfPath).size : -1;
  if (wfBytes < 0 || wfBytes > MAX_WORKFLOW_BYTES) {
    errors.push(`templates/workflow.md 超出预算或缺失: ${wfBytes} B（上限 ${MAX_WORKFLOW_BYTES} B）`);
  }

  const skillsRoot = path.join(ROOT, "templates", "skills");
  const actualSkills = fs.existsSync(skillsRoot)
    ? fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : [];

  if (JSON.stringify(actualSkills) !== JSON.stringify(EXPECTED_SKILLS)) {
    errors.push(`templates/skills/ 与 14 个核心 Skill 清单不一致: actual=[${actualSkills.join(", ")}]`);
  }

  const totalSkillBytes = fs.existsSync(skillsRoot) ? dirByteSize(skillsRoot) : 0;
  if (totalSkillBytes > MAX_SKILLS_TOTAL_BYTES) {
    errors.push(`14 个核心 Skill 总体积超预算: ${totalSkillBytes} B（上限 ${MAX_SKILLS_TOTAL_BYTES} B）`);
  }

  const templateFindings = [];
  for (const name of actualSkills) {
    const skillMd = path.join(skillsRoot, name, "SKILL.md");
    if (!fs.existsSync(skillMd)) {
      errors.push(`缺少 SKILL.md: templates/skills/${name}/SKILL.md`);
      continue;
    }
    const content = fs.readFileSync(skillMd, "utf8");
    const meta = parseSkillFrontmatter(content);
    if (meta.name !== name) errors.push(`SKILL.md frontmatter name 不匹配: ${name} -> ${meta.name}`);
    if (!meta.description) errors.push(`SKILL.md frontmatter description 为空: ${name}`);
    if (name === "ftl-push" && !String(meta.description || "").includes("trellis-push")) {
      errors.push("ftl-push description 必须保留 trellis-push 触发词以承接 0.6.14 首次升级提示");
    }
    const findings = scanOutputTemplateMarkdown(content, `templates/skills/${name}/SKILL.md`);
    for (const item of findings) {
      templateFindings.push(item);
      errors.push(
        `输出模板渲染缺陷 [${item.kind}] ${item.file}:${item.line} (${item.lines[0].slice(0, 60)}) → ${OUTPUT_TEMPLATE_HINTS[item.kind]}`,
      );
    }
  }

  const rendered = renderV1Templates({ platforms: ["claude", "codex"] });
  const textArtifacts = [
    ["templates/agents-block.md", rendered.agentsBlock],
    ["templates/config.yaml", rendered.defaultConfigYaml],
  ];
  for (const [rel, buf] of rendered.files) {
    if (rel === ".trellis/scripts" || rel.startsWith(".trellis/scripts/")) {
      errors.push(`1.0 渲染产出禁止写入 .trellis/scripts/: ${rel}`);
    }
    if (!rel.endsWith(".html") && !rel.startsWith(".agents/skills/")) {
      textArtifacts.push([rel, buf.toString("utf8")]);
    }
  }
  for (const [label, text] of textArtifacts) {
    const matches = scanForbiddenTemplateFt(text);
    if (matches.length > 0) {
      errors.push(`模板含与 Windows PowerShell 冲突的裸 ft 命令或旧 ft-* 名称 (${label}): ${matches.slice(0, 5).join(", ")}`);
    }
  }

  return { ok: errors.length === 0, wfBytes, totalSkillBytes, templateFindings, errors };
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  const result = runV1BudgetCheck();
  if (!result.ok) {
    console.error("❌ 1.0 体积与模板预算门禁失败:");
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `✓ 1.0 预算门禁通过: workflow.md=${result.wfBytes} B (≤6 KB), 14 ftl-* skills=${(result.totalSkillBytes / 1024).toFixed(1)} KB (≤140 KB), output-templates=0 缺陷, .trellis/scripts/=0 B`,
  );
}
