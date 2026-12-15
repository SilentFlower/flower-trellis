/**
 * Flower Trellis 1.0 框架体积与防膨胀硬预算 CI 门禁。
 *
 * 硬性红线：
 * 1. `templates/workflow.md` ≤ 6 KB；
 * 2. `templates/skills/` 精准包含 14 个 `ft-*` 核心 Skill，且总字节数 ≤ 140 KB；
 * 3. `ft-push/SKILL.md` frontmatter `description` 保留 `trellis-push` 触发词；
 * 4. `renderV1Templates` 产出零 `.trellis/scripts/` 文件。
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
  "ft-break-loop",
  "ft-channel",
  "ft-check",
  "ft-design",
  "ft-diff-brief",
  "ft-full-chain",
  "ft-loop",
  "ft-mem",
  "ft-plan",
  "ft-push",
  "ft-red-team",
  "ft-spec",
  "ft-update",
  "ft-visualize",
];

function dirByteSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirByteSize(abs);
    else if (entry.isFile()) total += fs.statSync(abs).size;
  }
  return total;
}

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

for (const name of actualSkills) {
  const skillMd = path.join(skillsRoot, name, "SKILL.md");
  if (!fs.existsSync(skillMd)) {
    errors.push(`缺少 SKILL.md: templates/skills/${name}/SKILL.md`);
    continue;
  }
  const meta = parseSkillFrontmatter(fs.readFileSync(skillMd, "utf8"));
  if (meta.name !== name) errors.push(`SKILL.md frontmatter name 不匹配: ${name} -> ${meta.name}`);
  if (!meta.description) errors.push(`SKILL.md frontmatter description 为空: ${name}`);
  if (name === "ft-push" && !String(meta.description || "").includes("trellis-push")) {
    errors.push("ft-push description 必须保留 trellis-push 触发词以承接 0.6.14 首次升级提示");
  }
}

const rendered = renderV1Templates({ platforms: ["claude", "codex"] });
for (const rel of rendered.files.keys()) {
  if (rel === ".trellis/scripts" || rel.startsWith(".trellis/scripts/")) {
    errors.push(`1.0 渲染产出禁止写入 .trellis/scripts/: ${rel}`);
  }
}

if (errors.length > 0) {
  console.error("❌ 1.0 体积与防膨胀预算门禁失败:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `✓ 1.0 预算门禁通过: workflow.md=${wfBytes} B (≤6 KB), 14 ft-* skills=${(totalSkillBytes / 1024).toFixed(1)} KB (≤140 KB), .trellis/scripts/=0 B`,
);
