import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanForbiddenTemplateFt, scanOutputTemplateMarkdown } from "../../scripts/check-v1-budget.mjs";
import { renderV1Templates } from "../../src/core/sync/templates.js";
import {
  installCommonSkills,
  listSkillCatalog,
  removeCommonSkills,
  syncInstalledCommonSkills,
} from "../../src/lib/skill-catalog.js";
import { flowerVersion } from "../../src/lib/versions.js";
import { materializeLegacy0614Fixture } from "../helpers/migration-0614-fixture.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "bin", "flower-trellis.js");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd || ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      FLOWER_NO_TELEMETRY: "1",
      FLOWER_NO_UPDATE_CHECK: "1",
      ...(options.env || {}),
    },
    timeout: 30_000,
  });
}

test("M2a 14 个核心 ftl-* Skill 预算、触发词与零 .trellis/scripts/ 渲染验证", () => {
  const rendered = renderV1Templates({ platforms: ["claude", "codex"] });
  assert.equal(
    [...rendered.files.keys()].some((p) => p.startsWith(".trellis/scripts/")),
    false,
    "1.0 绝不能渲染任何 .trellis/scripts/ 文件",
  );
  assert.ok(rendered.files.has(".claude/skills/ftl-red-team/SKILL.md"));
  assert.ok(rendered.files.has(".agents/skills/ftl-red-team/SKILL.md"));
  assert.ok(rendered.files.has(".claude/skills/ftl-visualize/templates/template.html"));
  assert.ok(rendered.files.has(".agents/skills/ftl-visualize/templates/template.html"));

  const ftPush = rendered.files.get(".claude/skills/ftl-push/SKILL.md").toString("utf8");
  assert.match(ftPush, /trellis-push/, "ftl-push 必须保留 trellis-push 触发词承接 0.6.14 首次升级");
  assert.match(ftPush, /一次确认默认 `commit \+ push`/, "ftl-push 普通交互必须支持一次确认默认 commit + push");
  assert.match(ftPush, /未确认前、`ftl loop` 自动批跑及批量静默提交场景严禁擅自 `git push`/, "ftl-push 必须守住未确认与自动批跑严禁擅自 push 的安全红线");
  assert.match(ftPush, /git add -f \.trellis\//, "ftl-push 必须禁止因 .gitignore 忽略而强制 git add -f .trellis/");
  assert.match(ftPush, /MERGE_HEAD/, "ftl-push 必须包含已就绪 merge commit 不能带 pathspec 的保护");
  assert.match(ftPush, /仓库清单 \+ 脚本模式/, "ftl-push 必须明确区分 Submodule、仓库清单 Polyrepo 与顶层非 Git 仓多仓模式");
  assert.match(ftPush, /ftl task complete <id>/, "ftl-push 必须在确认后显式绑定已确认任务 ID 执行 ftl task complete <id>");
  // 归档规则按所在步骤分段断言：整篇匹配时，任一步骤的规则被删仍会因别处同名命令而误过。
  const pushStep = (from, to) => {
    const start = ftPush.indexOf(from);
    const end = ftPush.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, `ftl-push 缺少段落:${from}`);
    return ftPush.slice(start, end);
  };
  const precheck = pushStep("### Step 1：", "### Step 2：");
  assert.match(precheck, /```bash[\s\S]*?ftl task list --all --json[\s\S]*?```/, "ftl-push 预检代码块必须用 --all 列出全部未归档任务（含 in_progress 与滞留 completed）");
  const scopeRules = pushStep("### Step 2：", "### Step 3：");
  assert.match(scopeRules, /收尾归档（默认）[\s\S]*?\[上线后验证\]/, "ftl-push 必须明确仅剩非编码观察项时默认收尾自动归档");
  assert.match(scopeRules, /补归档已完成[\s\S]*?ftl task archive <id>/, "ftl-push 必须覆盖滞留 completed 任务的补归档规则");
  assert.match(pushStep("### Step 3：", "### Step 4："), /- \*\*任务归档\*\*：.*收尾归档 <id>.*补归档已完成 <id>.*阶段性保留 <id>/, "ftl-push 提交计划模板必须区分收尾归档、补归档已完成与阶段性保留");
  const archiveGate = pushStep("0. **执行前二次状态复核与收尾任务归档**", "1. **当工作区无无关预暂存文件时**");
  assert.match(archiveGate, /任何归档、暂存或提交写入之前/, "归档结论检查必须覆盖不经过 git add 的提交路径");
  assert.match(archiveGate, /跳过 Step 3 时也不例外/, "直接授权提交时也必须检查归档结论");
  assert.match(archiveGate, /直接授权提交本轮改动.*确属收尾则直接归档/, "直接授权提交时必须自动归档已收尾任务");
  assert.match(archiveGate, /漏写收尾归档.*重新请用户确认一次/, "已展示计划漏写归档时不得自行追加到已确认范围之外");
  assert.match(archiveGate, /ftl task list --all --json[\s\S]*?仍为 `in_progress` 且 `isCurrent` 与预检时一致/, "归档前必须复核目标任务未被另一窗口接手");
  assert.match(archiveGate, /显式执行 `ftl task complete <id>`/, "in_progress 归档必须显式绑定任务 ID");
  assert.match(archiveGate, /仍为 `completed` 后显式执行 `ftl task archive <id>`/, "滞留 completed 补归档必须复核状态并显式绑定任务 ID");
  const receipt = pushStep("5. **未展示过计划时补列清单**", "## 反模式");
  assert.match(receipt, /第一次回复必须补列实际提交清单，不等后续发版或部署结束/, "直接授权跳过计划时，提交后必须立即补列清单");
  assert.match(receipt, /git show --name-status.*逐个文件.*不得只写“N 个文件”/, "补列清单必须取自真实提交并逐个列出文件");

  const ftDiffBrief = rendered.files.get(".claude/skills/ftl-diff-brief/SKILL.md").toString("utf8");
  assert.match(ftDiffBrief, /顶层目录本身非 Git 仓/, "ftl-diff-brief 必须涵盖顶层非 Git 仓多仓遍历口径");

  const ftLoop = rendered.files.get(".claude/skills/ftl-loop/SKILL.md").toString("utf8");
  assert.match(ftLoop, /多仓边界/, "ftl-loop 必须诚实声明单 Git 仓库边界");
  assert.match(ftLoop, /--allow-empty-prd/, "ftl-loop 必须说明空 PRD 门禁及显式豁免参数");
  assert.match(ftLoop, /单任务随提即归档/, "ftl-loop 必须说明单任务提交即归档语义");
  assert.match(ftLoop, /即使仅剩最后一项也务必再跑一次以收敛循环终态/, "ftl-loop 必须在命令清单提醒最后一项提交后再跑一次 ftl loop next 收敛终态");
  assert.match(ftLoop, /chore\(task\): archive completed loop tasks/, "ftl-loop 必须说明终态兜底归档本地提交");

  const ftCheck = rendered.files.get(".claude/skills/ftl-check/SKILL.md").toString("utf8");
  assert.match(ftCheck, /主路径 vs 兜底防线/, "ftl-check 必须包含主路径与兜底防线分栏审视");
  assert.match(ftCheck, /机械引用/, "ftl-check 必须界定局部机械事实漂移与公共契约/Why 注释边界");
  assert.match(ftCheck, /绝非必经步骤/, "ftl-check 必须明确 ftl-full-chain 非必经且不得阻断正常提交流程");
  assert.match(ftCheck, /默认空骨架/, "ftl-check 必须检查活跃任务 prd.md 非空骨架");

  const ftSpec = rendered.files.get(".claude/skills/ftl-spec/SKILL.md").toString("utf8");
  assert.match(ftSpec, /包边界、运行时分层、核心抽象/, "ftl-spec 初始化模式必须包含 6 维度代码反推引导");
  assert.match(ftSpec, /严禁凭包名猜写源码规范/, "ftl-spec 多仓初始化必须禁止对未检出子仓猜写规范");
  assert.match(ftSpec, /严禁复制粘贴造成双份漂移/, "ftl-spec 多仓初始化必须声明子仓自带 spec 时的真源边界");
  assert.match(ftSpec, /可替代性/, "ftl-spec prune 模式必须以可替代性作为删除判据防止静默删丢有效约束");
  assert.match(ftSpec, /原地保留/, "ftl-spec prune 模式对拿不准有效性的条款必须原地保留，严禁擅自删除或归档");
  assert.match(ftSpec, /触发条件.*硬参数.*执行顺序.*禁止项.*例外条件/, "ftl-spec prune 等价精炼必须明确保留关键约束要素");
  assert.match(ftSpec, /严禁.*机械一分为二/, "ftl-spec prune 必须禁止对略超标单主题文档机械切分刷过体积红线");
  assert.match(ftSpec, /落点分工.*guides\//, "ftl-spec 自主更新必须明示跨仓/跨模块文档落 guides/ 的分工");
  assert.match(ftSpec, /guides\/code-reuse-thinking-guide\.md/, "ftl-spec prune 必须明确 0.6 遗留通用思考模板可按可替代性清理");
  assert.match(ftSpec, /顺手清理 Spec 机械病灶/, "ftl-spec 触发时必须覆盖 no-op 场景顺手清理纯机械 Spec 病灶");

  const ftMem = rendered.files.get(".claude/skills/ftl-mem/SKILL.md").toString("utf8");
  assert.match(ftMem, /何时该查 \/ 何时别查/, "ftl-mem 必须提供主动调用与避免滥用场景准则");
  assert.match(ftMem, /不强制落盘/, "ftl-mem 必须明确查询结果按需内化而非强制写盘");
  assert.match(ftMem, /ftl mem sessions/, "ftl-mem 必须包含会话列表命令引导");
  assert.match(ftMem, /ftl mem show/, "ftl-mem 必须包含清洗读取历史对话命令引导");

  const ftUpdate = rendered.files.get(".claude/skills/ftl-update/SKILL.md").toString("utf8");
  assert.match(ftUpdate, /npm publish/, "ftl-update 必须明确与项目发版/npm publish 的负向边界");
  assert.match(ftUpdate, /--manual --force-remote/, "ftl-update 必须指导人工检查强制刷新远端证据");
  assert.match(ftUpdate, /ftl update --dry-run --json/, "ftl-update 必须包含脏工作区与活动任务交集核对流程");
  assert.match(ftUpdate, /spec_health/, "ftl-update 必须核对升级后结构化 spec_health 并同轮衔接 ftl-spec prune");
  assert.match(ftUpdate, /ftl task archive --completed --target <target>/, "ftl-update 必须透传 --target 归档已完成未归档任务");

  const ftRedTeam = rendered.files.get(".claude/skills/ftl-red-team/SKILL.md").toString("utf8");
  assert.match(ftRedTeam, /2 轮/, "ftl-red-team 必须声明最多 2 轮硬停损分诊");
  assert.match(ftRedTeam, /--context/, "ftl-red-team 必须指导第 2 轮透传驳回摘要");
  assert.match(ftRedTeam, /P2 \[BLOAT\]/, "ftl-red-team 必须包含对冗余膨胀的优先删简分诊");
  assert.match(ftRedTeam, /ftl red-team start/, "ftl-red-team 必须指导主 Agent 默认走异步 start 工作流");
  assert.match(ftRedTeam, /ftl red-team wait/, "ftl-red-team 必须指导分段 wait 观测与进度播报");
  assert.match(ftRedTeam, /ftl red-team send/, "ftl-red-team 必须指导主动 send 双向干预通信");
  assert.match(ftRedTeam, /ftl red-team recover/, "ftl-red-team 必须指导一键 recover 自愈与同构同模型降级");

  const redTeamAgent = rendered.files.get(".trellis/agents/red-team.md").toString("utf8");
  assert.match(redTeamAgent, /比例感与反膨胀/, "red-team.md 必须包含反过度防御与反膨胀支柱");
  assert.match(redTeamAgent, /Simplification:/, "red-team.md 必须定义冗余/膨胀发现的 Bloat/Simplification 输出格式");
  assert.match(redTeamAgent, /收敛与时间预算纪律/, "red-team.md 必须包含收敛与时间预算纪律防过度深挖超时");

  // 防回归：内置 Plan Mode 禁令必须同时存在于 workflow.md、agents-block、ftl-design 与 ftl-prd，防止重构静默丢失；
  // 且 ftl-prd 与 ftl-design 必须明示各自正负向触发边界（禁止回退到易误导模型的 ft-plan 命名）。
  const workflowText = rendered.files.get(".trellis/workflow.md").toString("utf8");
  const ftDesign = rendered.files.get(".claude/skills/ftl-design/SKILL.md").toString("utf8");
  const ftPrd = rendered.files.get(".claude/skills/ftl-prd/SKILL.md").toString("utf8");
  assert.equal(rendered.files.has(".claude/skills/ft-plan/SKILL.md"), false, "ft-plan 已更名为 ftl-prd，不应残留旧名");
  assert.match(ftDesign, /实现计划/, "ftl-design 必须承接单任务实现计划与重构规划触发词");
  assert.match(ftDesign, /现有代码行为只是实现证据/, "ftl-design 必须明确区分现有实现证据与产品约束");
  assert.match(ftDesign, /局部组件成功不等于端到端用户操作成功/, "ftl-design 必须要求覆盖关联入口与恢复/迁移交接");
  assert.match(ftDesign, /详设落盘、对话只给一屏「开工 Brief」/, "ftl-design 必须要求详设落盘且面向用户只输出一屏开工 Brief");
  assert.match(ftDesign, /### 开工 Brief：/, "ftl-design 必须提供结构化开工 Brief 对话输出模板");
  assert.match(ftDesign, /无事不填栏、克制加粗/, "ftl-design 必须约束开工 Brief 省略空栏并克制加粗");
  assert.match(ftDesign, /一次性写入 `prd\.md`/, "ftl-design 必须要求落盘设计时一次性补齐空骨架 prd.md 且不做开发期双份同步");
  assert.match(workflowText, /详设落盘 `design\.md`、对话只给一屏「开工 Brief」拍板/, "workflow.md 尺度二必须与 ftl-design 的开工 Brief 拍板口径一致");
  assert.match(workflowText, /默认自动归档.*确认通过当轮主动 `ftl task complete <id>` 归档/, "workflow.md 尺度二必须明确交付默认自动归档与验证通过当轮归档规则");
  assert.match(workflowText, /自然加粗点明对用户的影响，不套表/, "workflow.md 尺度一必须要求对改变用法或拒绝操作的限制自然加粗且不套表");
  assert.match(ftPrd, /ftl-design/, "ftl-prd 必须显式标明普通技术方案/重构计划应走 ftl-design");
  for (const [label, text] of [
    [".trellis/workflow.md", workflowText],
    ["agents-block.md", rendered.agentsBlock],
    ["ftl-design/SKILL.md", ftDesign],
    ["ftl-prd/SKILL.md", ftPrd],
  ]) {
    assert.match(text, /EnterPlanMode/, `${label} 必须声明内置 Plan Mode 禁令（EnterPlanMode）`);
    assert.match(text, /ExitPlanMode/, `${label} 必须声明内置 Plan Mode 禁令（ExitPlanMode）`);
  }
});

test("M2a 6 个 common 垂直工具经主仓内置目录安装、迁移（aliyun-dms-query → aliyun-ops）与 BuiltinSourceProvider 发现", (t) => {
  const target = makeTempDir(t, "flower-m2a-common-");
  fs.mkdirSync(path.join(target, ".claude", "skills", "aliyun-dms-query"), { recursive: true });
  fs.writeFileSync(path.join(target, ".claude", "skills", "aliyun-dms-query", "SKILL.md"), "# Old DMS\n", "utf8");
  fs.mkdirSync(path.join(target, ".agents", "skills", "aliyun-sls-query"), { recursive: true });
  fs.writeFileSync(path.join(target, ".agents", "skills", "aliyun-sls-query", "SKILL.md"), "# Old SLS\n", "utf8");

  // 1. skill-catalog 直接读取 src/builtin-plugins/common-skills/skill-migrations.json 完成旧名迁移
  const synced = syncInstalledCommonSkills(target);
  assert.ok(synced.refreshed.includes("aliyun-ops"));
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/aliyun-ops/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/aliyun-ops/SKILL.md")));
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/aliyun-dms-query")), false);
  assert.equal(fs.existsSync(path.join(target, ".agents/skills/aliyun-sls-query")), false);

  // 2. install / list / remove 闭环
  const installed = installCommonSkills(target, ["humanize-writing"]);
  assert.deepEqual(installed.installed, ["humanize-writing"]);
  const catalog = listSkillCatalog(target);
  assert.equal(catalog.commonSkills.length, 6);
  assert.equal(catalog.commonSkills.find((s) => s.name === "humanize-writing")?.installed, true);
  const removed = removeCommonSkills(target, null, ["humanize-writing"]);
  assert.ok(removed.removed.length >= 2);

  // 3. BuiltinSourceProvider 真实 CLI 安装 flower/common-skills 与 flower/java-maven
  const pluginProj = makeTempDir(t, "flower-m2a-builtin-plugin-");
  const initRes = runCli(["init", "--target", pluginProj, "-y", "--json"]);
  assert.equal(initRes.status, 0, initRes.stderr);

  const addCommon = runCli(["plugin", "add", "flower/common-skills", "--target", pluginProj, "--platform", "claude", "--json"]);
  assert.equal(addCommon.status, 0, `${addCommon.stdout}\n${addCommon.stderr}`);
  assert.ok(fs.existsSync(path.join(pluginProj, ".claude/skills/aliyun-ops/SKILL.md")));

  const addMaven = runCli(["plugin", "add", "flower/java-maven", "--target", pluginProj, "--platform", "claude", "--json"]);
  assert.equal(addMaven.status, 0, `${addMaven.stdout}\n${addMaven.stderr}`);
  assert.ok(fs.existsSync(path.join(pluginProj, ".claude/skills/java-maven/SKILL.md")));
});

test("M2a 默认无开关 CLI 端到端：init、--enhance-only 零核心写入、0.6.14→1.0 迁移与纯 Node CI 双门禁", (t) => {
  // 1. 全新项目 init（无 FLOWER_V1_SYNC 环境变量）+ self-check 识别为 known + up_to_date
  const fresh = makeTempDir(t, "flower-m2a-fresh-");
  const initRes = runCli(["init", "--target", fresh, "-y", "--json"]);
  assert.equal(initRes.status, 0, initRes.stderr);
  const initJson = JSON.parse(initRes.stdout);
  assert.equal(initJson.version, flowerVersion());
  assert.ok(fs.existsSync(path.join(fresh, ".claude/skills/ftl-spec/SKILL.md")));
  assert.ok(fs.existsSync(path.join(fresh, ".agents/skills/ftl-red-team/SKILL.md")));
  assert.equal(fs.existsSync(path.join(fresh, ".trellis/scripts")), false);

  const sc = runCli(["self-check", "--json", "--target", fresh], { env: { FLOWER_NO_NETWORK: "1" } });
  assert.equal(sc.status, 0, sc.stderr);
  const scJson = JSON.parse(sc.stdout);
  assert.equal(scJson.project.flowerVersion, flowerVersion());
  assert.equal(scJson.project.flowerVersionStatus, "known");

  // 2. 0.6.14 项目仅含 flower/skill-garden 锁项时，`--enhance-only --dry-run` 返回 0 且绝不触发核心迁移
  const legacyEnhanceOnly = makeTempDir(t, "flower-m2a-enhance-only-");
  materializeLegacy0614Fixture(legacyEnhanceOnly);
  // 移除离线 fixture 中的虚拟 github 插件，保留已退役的 flower/skill-garden 锁项验证跳过不报错。
  for (const rel of [".flower/plugins.json", ".flower/plugin-lock.json", ".flower/state.json"]) {
    const abs = path.join(legacyEnhanceOnly, rel);
    const data = JSON.parse(fs.readFileSync(abs, "utf8"));
    if (Array.isArray(data.plugins)) data.plugins = data.plugins.filter((p) => p.id === "flower/skill-garden");
    if (Array.isArray(data.roots)) data.roots = data.roots.filter((id) => id === "flower/skill-garden");
    fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }
  const enhOnlyRes = runCli(["update", "--target", legacyEnhanceOnly, "--enhance-only", "--dry-run"]);
  assert.equal(enhOnlyRes.status, 0, enhOnlyRes.stderr);
  assert.equal(
    fs.readFileSync(path.join(legacyEnhanceOnly, ".trellis/.version"), "utf8").trim(),
    "0.6.14",
    "--enhance-only 绝不能触发核心迁移改写版本号",
  );

  // 2b. `ftl update` 绝不覆盖用户改过的内置垂直工具 aliyun-ops，且会无损迁移旧名 aliyun-dms-query
  const customAliyun = "# User Customized aliyun-ops\n";
  fs.writeFileSync(path.join(legacyEnhanceOnly, ".claude/skills/aliyun-ops/SKILL.md"), customAliyun, "utf8");
  fs.rmSync(path.join(legacyEnhanceOnly, ".agents/skills/aliyun-ops"), { recursive: true, force: true });
  fs.mkdirSync(path.join(legacyEnhanceOnly, ".agents/skills/aliyun-dms-query"), { recursive: true });
  fs.writeFileSync(path.join(legacyEnhanceOnly, ".agents/skills/aliyun-dms-query/SKILL.md"), "# Old DMS\n", "utf8");
  const upRes = runCli(["update", "--target", legacyEnhanceOnly, "--force", "--json"]);
  assert.equal(upRes.status, 0, upRes.stderr);
  assert.equal(
    fs.readFileSync(path.join(legacyEnhanceOnly, ".claude/skills/aliyun-ops/SKILL.md"), "utf8"),
    customAliyun,
    "升级绝不能覆盖用户修改过的 aliyun-ops/SKILL.md",
  );
  assert.ok(fs.existsSync(path.join(legacyEnhanceOnly, ".agents/skills/aliyun-ops/SKILL.md")), "旧名 aliyun-dms-query 应无损迁移为 aliyun-ops");
  assert.equal(fs.existsSync(path.join(legacyEnhanceOnly, ".agents/skills/aliyun-dms-query")), false);

  // 3. 1.0 纯 Node CI 双门禁（零 AGPL/零上游 + 体积预算）
  const lic = spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-v1-licenses.mjs")], { encoding: "utf8" });
  assert.equal(lic.status, 0, lic.stderr || lic.stdout);
  const bud = spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-v1-budget.mjs")], { encoding: "utf8" });
  assert.equal(bud.status, 0, bud.stderr || bud.stdout);
});

test("M2a 输出模板渲染守卫精准识别四类折叠缺陷并豁免嵌套代码块", () => {
  const sample = [
    "# Demo Skill",
    "",
    "````markdown",
    "## 正常标题",
    "",
    "- **字段**：值",
    "",
    "```yaml",
    "config:",
    "  nested: true",
    "```",
    "",
    "裸段落第一行",
    "裸段落第二行",
    "",
    "• 伪列表项",
    "",
    "spec:",
    "  key: value",
    "",
    "- `CHK-001` 问题标题",
    "  - 根因：子项",
    "````",
  ].join("\n");

  const findings = scanOutputTemplateMarkdown(sample, "demo/SKILL.md");
  const kinds = findings.map((item) => item.kind);
  assert.deepEqual(kinds, ["bare-paragraph", "bullet-char", "yaml-block", "list-borne-finding"]);
});

test("M2a Codex #9/#10 与工作流/发布/文档一致性守卫", () => {
  // Codex #9：ftl-update 对 self-update / update-all 的预演必须提示带 --force 对齐真实覆写集合。
  const ftUpdate = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-update/SKILL.md"), "utf8");
  assert.match(ftUpdate, /ftl update --force --dry-run --json --target <target>/);
  assert.match(ftUpdate, /高于.*本机 CLI/);

  // Codex #10：release.yml 必须采用全串正则校验合法标签，拒绝含 -beta./-next. 子串的畸形标签。
  const releaseYml = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
  assert.match(releaseYml, /\^v\[0-9\]\+\\.\[0-9\]\+\\.\[0-9\]\+-next\\\.\[0-9\]\+\$/);
  assert.match(releaseYml, /\^v\[0-9\]\+\\.\[0-9\]\+\\.\[0-9\]\+-beta\\\.\[0-9\]\+\$/);
  assert.match(releaseYml, /\^v\[0-9\]\+\\.\[0-9\]\+\\.\[0-9\]\+\$/);

  // 工作流、ftl-design、ftl-loop、README、迁移指南与 ROADMAP 一致性校验。
  const workflow = fs.readFileSync(path.join(ROOT, "templates/workflow.md"), "utf8");
  assert.match(workflow, /待用户一次确认后执行 `git commit \+ push`（无远端或用户指定时仅本地 commit；自动批跑 `ftl loop` 与未确认场景严禁擅自 `git push`）/);
  assert.match(workflow, /--require-red-team/);
  const ftDesign = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-design/SKILL.md"), "utf8");
  assert.match(ftDesign, /ftl red-team start --mode design/);
  assert.match(ftDesign, /ftl red-team wait <jobId>/);
  const ftLoop = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-loop/SKILL.md"), "utf8");
  assert.match(ftLoop, /--require-red-team/);
  assert.match(ftLoop, /人工明确授权时允许 `--force` 放行/);
  assert.match(ftLoop, /单任务显式挂机/);
  assert.match(ftLoop, /ftl loop red-team start --mode diff/);
  assert.match(ftLoop, /ftl loop red-team wait/);
  assert.match(ftLoop, /ftl-check.*ftl-spec/);
  assert.match(workflow, /单任务挂机与多任务 DAG 批跑/);
  assert.match(workflow, /ftl loop red-team start\/wait\/send\/recover/);
  assert.match(ftDesign, /ftl loop red-team start --mode design/);
  assert.match(ftDesign, /\*\*`ftl loop` 例外\*\*：处于活跃 `ftl loop` 中/);
  const ftCheck = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-check/SKILL.md"), "utf8");
  assert.match(ftCheck, /\*\*`ftl loop` 例外\*\*：处于活跃 `ftl loop` 中/);
  assert.match(ftCheck, /改由 `ftl loop commit` 完成精确本地 `commit-only`/);
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /flower-trellis@next/);
  assert.match(readme, /--install-hc` \/ `--no-install-hc` 适用于 `ftl init` 与 `ftl update`/);
  const migrationDoc = fs.readFileSync(path.join(ROOT, "doc/migration-0.6-to-1.0.md"), "utf8");
  assert.match(migrationDoc, /ftl update-all --root \/path\/to\/projects --yes/);
  const roadmap = fs.readFileSync(path.join(ROOT, "ROADMAP.md"), "utf8");
  assert.match(roadmap, /历史设计文档说明/);

  // 模板防裸 ft 正反例校验与动态 wait --timeout / 工作流 3 条防走偏规则守卫。
  assert.deepEqual(
    scanForbiddenTemplateFt("ft help\nft trellis status\nft --claude\nft  update\nft-spec\nft-*"),
    ["ft help", "ft trellis", "ft --claude", "ft  update", "ft-spec", "ft-*"],
  );
  assert.deepEqual(
    scanForbiddenTemplateFt("left shift ftl update ftl-spec ft_project ft-rt-123\nft\nupdate"),
    [],
  );
  assert.match(workflow, /动第一行代码前必须重新发一次 3~5 行对齐并等拍板/);
  assert.match(workflow, /必须实际加载对应 Skill 执行，不得凭记忆口头手操替代/);
  assert.match(workflow, /跨层契约\/迁移\/并发\/大批量改动独立触发 `ftl red-team --mode diff`/);
  assert.match(workflow, /实际\/预估改动超过 150 行生产代码（150 行为复评参考线，按实质风险而非死卡行数）/);
  assert.match(workflow, /若中途扩域，核验时须按 `ftl-check` 复评并决定是否触发 `ftl-red-team`/);
  assert.match(workflow, /写后 Diff 闸口.*可独立触发/);
  assert.match(ftCheck, /触及高风险阈值且尚未跑过 `ftl red-team --mode diff`，不得直接滑入 `ftl-push`/);
  assert.match(ftCheck, /高风险红队判定/);
  assert.match(ftCheck, /严禁在复核 diff 同轮提前并行调用 `ftl-push`/);
  assert.match(ftCheck, /单点小修.*直接不算高风险/);
  assert.match(ftCheck, /150 行生产代码仅为强制复评参考线，不是死卡门槛/);
  assert.match(ftCheck, /跳过\/不用跑红队”优先级最高，直接记 `用户跳过`/);
  assert.match(ftCheck, /既未明确跳过红队也未提前说直接提交/);
  assert.match(ftCheck, /绝不自作主张直接开跑红队卡住用户/);
  assert.match(ftCheck, /小改沾边或拿不准的灰区\*\*一律不擅自开跑\*\*/);
  const ftPush = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-push/SKILL.md"), "utf8");
  assert.match(ftPush, /普通\/小改及已获 `用户跳过` 直接执行/);
  assert.match(ftPush, /对齐 `ftl-check` 红队判定/);
  assert.match(ftPush, /若已有 `用户跳过` 则直接沿用、不再重复追问/);
  assert.match(ftPush, /已获“直接提交”授权时直接沿用授权提交并在提交结果中简述 1 句灰区说明/);
  assert.match(ftPush, /如尚未获明确直接授权，或存在未审重大高风险待确认/);
  assert.match(ftPush, /- \*\*红队审查\*\*：/);
  assert.match(ftPush, /绝不静默隐去红队状态，也绝不对单点小修\/低风险改动乱卡单/);
  const ftRedTeam = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-red-team/SKILL.md"), "utf8");
  assert.match(ftRedTeam, /ftl red-team wait <jobId> --timeout <sec>/);
  assert.match(ftRedTeam, /ftl channel attach <name> --split/);
  assert.match(ftRedTeam, /update_prompt/);
  const ftChannel = fs.readFileSync(path.join(ROOT, "templates/skills/ftl-channel/SKILL.md"), "utf8");
  assert.match(ftChannel, /ftl channel attach --last --split/);
  assert.match(ftDesign, /ftl red-team wait <jobId> --timeout <sec> --json/);
});


