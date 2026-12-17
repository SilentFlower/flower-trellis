/**
 * M3（1.0.0-beta.1）自动化回归测试：
 * 1. `flower/java-maven` 迁移提示精准去误报（非 Java 0.6 仓与空探测目录不提示；根/子目录 `pom.xml` 或魔改旧脚本才提示；已安装不再重复提示）；
 * 2. `ftl plugin add flower/java-maven` 端到端投影与跨版本升级重放（旧 1.0.0 精确锁 + 旧内容摘要可经 `ftl update` 无损升级至 1.0.1 并刷新技能路径）；
 * 3. 默认零插件 1.0 项目可持久化 `lastRemote` 缓存，且 `hook.js` 不引入 `@inquirer/prompts` 静态依赖（保证 Node 18.17+ 兼容）；
 * 4. `maven_verify.py` 忽略 `.flower/` 与 `.codex/` 变动，且测试以 `-B` 运行绝不污染源码目录 `__pycache__`。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { updateProject } from "../../src/core/sync/engine.js";
import { readUpdateCheck } from "../../src/lib/manifest.js";
import { BUILTIN_PLUGINS_ROOT } from "../../src/lib/paths.js";
import { buildSelfCheck } from "../../src/lib/self-check.js";
import { PluginApplicationService } from "../../src/plugin/application-service.js";
import { hashDirectoryIfExists } from "../../src/plugin/install/content-hash.js";
import { BuiltinSourceProvider } from "../../src/plugin/sources/builtin-provider.js";
import { LocalSourceProvider } from "../../src/plugin/sources/local-provider.js";
import { SourceRegistry } from "../../src/plugin/sources/source-registry.js";
import { ProjectStore } from "../../src/plugin/state/project-store.js";
import {
  buildLegacy0614FixtureBaseline,
  materializeLegacy0614Fixture,
} from "../helpers/migration-0614-fixture.js";

const ROOT = path.resolve(".");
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
      FLOWER_NO_AUTO_INSTALL_HC: "1",
      ...(options.env || {}),
    },
    timeout: 60_000,
  });
}

function detectPythonRunner() {
  for (const [cmd, prefixArgs] of [
    ["python3", ["-B"]],
    ["python", ["-B"]],
    ["py", ["-3", "-B"]],
  ]) {
    const check = spawnSync(cmd, [...prefixArgs, "--version"], { encoding: "utf8" });
    if (check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`)) {
      return { cmd, prefixArgs };
    }
  }
  return null;
}

test("M3 迁移提示去误报：非 Java 0.6.14 仓与历史 maven-verification 目录不提示，子目录 pom.xml 与魔改旧脚本才提示", (t) => {
  const baseline = buildLegacy0614FixtureBaseline();

  // 1. 非 Java 0.6.14 仓（无 pom.xml 且旧 trellis-maven-verify 未魔改）不提示 flower/java-maven。
  const nonJava = makeTempDir(t, "flower-m3-non-java-");
  materializeLegacy0614Fixture(nonJava, { includePomXml: false });
  // 即便存在空或历史探测产生的 .trellis/.runtime/maven-verification 目录也不误报。
  fs.mkdirSync(path.join(nonJava, ".trellis", ".runtime", "maven-verification"), { recursive: true });
  fs.writeFileSync(path.join(nonJava, ".trellis", ".runtime", "maven-verification", "probe.json"), "{}\n", "utf8");
  const nonJavaPreview = updateProject(nonJava, { dryRun: true, force: true, baseline });
  assert.deepEqual(nonJavaPreview.pluginHints, [], "非 Java 仓不应误报 flower/java-maven 提示");

  // 2. 子目录存在 pom.xml（如前后端分离 monorepo backend/pom.xml）应提示 flower/java-maven。
  fs.mkdirSync(path.join(nonJava, "backend"), { recursive: true });
  fs.writeFileSync(path.join(nonJava, "backend", "pom.xml"), "<project/>\n", "utf8");
  const monorepoPreview = updateProject(nonJava, { dryRun: true, force: true, baseline });
  assert.deepEqual(monorepoPreview.pluginHints, ["flower/java-maven"]);

  // 3. 无 pom.xml 但用户魔改过旧 .trellis/scripts/maven_verify.py 时仍提示装回。
  fs.rmSync(path.join(nonJava, "backend"), { recursive: true, force: true });
  fs.appendFileSync(path.join(nonJava, ".trellis", "scripts", "maven_verify.py"), "\n# user custom\n", "utf8");
  const customizedPreview = updateProject(nonJava, { dryRun: true, force: true, baseline });
  assert.deepEqual(customizedPreview.pluginHints, ["flower/java-maven"]);
});

test("M3 flower/java-maven 端到端与跨版本重放：旧 1.0.0 精确锁 + 旧内容经 ftl update 无损升至 1.0.1 并刷新脚本路径", (t) => {
  const target = makeTempDir(t, "flower-m3-java-e2e-");
  fs.writeFileSync(path.join(target, "pom.xml"), "<project><modelVersion>4.0.0</modelVersion></project>\n", "utf8");

  const initRes = runCli(["init", "--target", target, "-y", "--json"]);
  assert.equal(initRes.status, 0, `${initRes.stdout}\n${initRes.stderr}`);

  // 安装前 update --dry-run 提示 flower/java-maven。
  const beforeAdd = runCli(["update", "--target", target, "--dry-run", "--no-update-check", "--json"]);
  assert.equal(beforeAdd.status, 0, `${beforeAdd.stdout}\n${beforeAdd.stderr}`);
  assert.deepEqual(JSON.parse(beforeAdd.stdout).pluginHints, ["flower/java-maven"]);

  // 安装官方可选插件 flower/java-maven。
  const addRes = runCli(["plugin", "add", "flower/java-maven", "--target", target, "--json"]);
  assert.equal(addRes.status, 0, `${addRes.stdout}\n${addRes.stderr}`);

  const scriptRel = ".flower/content/flower/java-maven/scripts/maven_verify.py";
  const scriptAbs = path.join(target, scriptRel);
  assert.ok(fs.existsSync(scriptAbs), "必须投影脚本到 .flower/content/flower/java-maven/scripts/maven_verify.py");
  assert.equal(fs.existsSync(path.join(target, ".trellis", "scripts")), false, "业务仓 .trellis/scripts/ 必须保持 0 KB");

  for (const skillDir of [".claude/skills/java-maven", ".agents/skills/java-maven"]) {
    const skillMd = fs.readFileSync(path.join(target, skillDir, "SKILL.md"), "utf8");
    assert.match(skillMd, /^name:\s*java-maven$/m, `${skillDir}/SKILL.md frontmatter name 应为 java-maven`);
    assert.ok(skillMd.includes(scriptRel), `${skillDir}/SKILL.md 必须引用 1.0 投影脚本路径`);
    assert.equal(skillMd.includes(".trellis/scripts/maven_verify.py"), false, `${skillDir}/SKILL.md 不得残留 0.6 脚本路径`);

    const contractMd = fs.readFileSync(path.join(target, skillDir, "references", "evidence-contract.md"), "utf8");
    assert.ok(contractMd.includes(scriptRel), "evidence-contract.md 必须引用 1.0 投影脚本路径");
    assert.equal(contractMd.includes(".trellis/scripts/maven_verify.py"), false);

    const openaiYaml = fs.readFileSync(path.join(target, skillDir, "agents", "openai.yaml"), "utf8");
    assert.ok(openaiYaml.includes("$java-maven"));
  }

  // 模拟 1.0.0-alpha.2 时代安装的旧锁（精确锁 1.0.0 + 旧摘要 + 旧 SKILL.md 指向 .trellis/scripts/maven_verify.py）。
  const pluginsPath = path.join(target, ".flower", "plugins.json");
  const lockPath = path.join(target, ".flower", "plugin-lock.json");
  const statePath = path.join(target, ".flower", "state.json");
  const claudeSkillPath = path.join(target, ".claude", "skills", "java-maven", "SKILL.md");

  const staleSkillContent = "---\nname: trellis-maven-verify\n---\npython3 ./.trellis/scripts/maven_verify.py plan\n";
  const staleSkillHash = `sha256:${crypto.createHash("sha256").update(staleSkillContent, "utf8").digest("hex")}`;
  fs.writeFileSync(claudeSkillPath, staleSkillContent, "utf8");

  const pluginsJson = JSON.parse(fs.readFileSync(pluginsPath, "utf8"));
  pluginsJson.plugins = pluginsJson.plugins.map((entry) => (
    entry.id === "flower/java-maven" ? { ...entry, version: "1.0.0" } : entry
  ));
  fs.writeFileSync(pluginsPath, `${JSON.stringify(pluginsJson, null, 2)}\n`, "utf8");

  const lockJson = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lockJson.plugins = lockJson.plugins.map((entry) => (
    entry.id === "flower/java-maven"
      ? { ...entry, version: "1.0.0", integrity: `sha256:${"0".repeat(64)}` }
      : entry
  ));
  fs.writeFileSync(lockPath, `${JSON.stringify(lockJson, null, 2)}\n`, "utf8");

  const stateJson = JSON.parse(fs.readFileSync(statePath, "utf8"));
  for (const entry of stateJson.plugins) {
    if (entry.id !== "flower/java-maven") continue;
    entry.version = "1.0.0";
    for (const p of entry.paths || []) {
      if (p.path === ".claude/skills/java-maven/SKILL.md") p.hash = staleSkillHash;
      if (p.kind === "directory" && p.path === ".claude/skills/java-maven") {
        p.hash = hashDirectoryIfExists(path.join(target, ".claude", "skills", "java-maven"));
      }
    }
  }
  fs.writeFileSync(statePath, `${JSON.stringify(stateJson, null, 2)}\n`, "utf8");

  // 执行真实 ftl update --json：必须刷新内置插件至 1.0.1、放宽精确锁、零告警、更新 SKILL.md 且不重复提示。
  const afterUpgrade = runCli(["update", "--target", target, "--no-update-check", "--json"]);
  assert.equal(afterUpgrade.status, 0, `${afterUpgrade.stdout}\n${afterUpgrade.stderr}`);
  const afterJson = JSON.parse(afterUpgrade.stdout);
  assert.deepEqual(afterJson.warnings, [], `跨版本内置插件重放不应失败告警: ${JSON.stringify(afterJson.warnings)}`);
  assert.deepEqual(afterJson.pluginHints, [], "已安装 flower/java-maven 后不应重复提示");

  const refreshedLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(refreshedLock.plugins.find((p) => p.id === "flower/java-maven")?.version, "1.0.1");
  const refreshedPlugins = JSON.parse(fs.readFileSync(pluginsPath, "utf8"));
  assert.equal(refreshedPlugins.plugins.find((p) => p.id === "flower/java-maven")?.version, "^1.0.1");
  const refreshedSkill = fs.readFileSync(claudeSkillPath, "utf8");
  assert.ok(refreshedSkill.includes(scriptRel), "跨版本重放后必须把旧 SKILL.md 刷新为 1.0 脚本路径");
  assert.equal(refreshedSkill.includes(".trellis/scripts/maven_verify.py"), false);
  assert.ok(fs.existsSync(scriptAbs), "ftl update 重放后必须保持插件脚本完整");
  assert.ok(afterJson.changed > 0, "重放实际修改了插件文件时 changed 计数应体现变更");

  // 补充边界 1：用户显式指定的版本范围上限（如 <=1.0.0）绝不可被 refreshBuiltins 静默改写为 ^1.0.1。
  const pinnedTarget = makeTempDir(t, "flower-m3-pinned-range-");
  const pinInit = runCli(["init", "--target", pinnedTarget, "-y", "--json"]);
  assert.equal(pinInit.status, 0, pinInit.stderr);
  const pinStore = new ProjectStore(pinnedTarget);
  pinStore.writePlugins({
    schemaVersion: 1,
    plugins: [{ id: "flower/java-maven", source: "flower", version: "<=1.0.0" }],
  });
  const pinRegistry = new SourceRegistry([
    new BuiltinSourceProvider({ id: "flower", root: BUILTIN_PLUGINS_ROOT }),
  ]);
  const pinService = new PluginApplicationService(pinnedTarget, { registry: pinRegistry, store: pinStore });
  assert.throws(
    () => pinService.replay({ refreshBuiltins: true, dryRun: true }),
    (err) => err?.code === "PLUGIN_DEPENDENCY_CONFLICT",
    "显式范围 <=1.0.0 必须保持原约束拒绝升级到 1.0.1，而非静默改写为 ^1.0.1",
  );
  assert.equal(
    pinStore.readPlugins().plugins[0].version,
    "<=1.0.0",
    "显式范围声明绝不能被改写",
  );

  // 补充边界 2：团队插件传递依赖 flower/java-maven@^1.0.0 时，旧锁 1.0.0 也能经 refreshBuiltins 平滑刷新到 1.0.1。
  const transTarget = makeTempDir(t, "flower-m3-transitive-builtin-");
  const transInit = runCli(["init", "--target", transTarget, "-y", "--json"]);
  assert.equal(transInit.status, 0, transInit.stderr);
  const teamDir = path.join(transTarget, "local-plugins", "team-java");
  fs.mkdirSync(path.join(teamDir, "skills", "team-helper"), { recursive: true });
  fs.writeFileSync(
    path.join(teamDir, "skills", "team-helper", "SKILL.md"),
    "---\nname: team-helper\ndescription: team helper\n---\n# team\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(teamDir, "plugin.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      id: "team-java",
      name: "Team Java",
      version: "1.0.0",
      compatibility: { flower: ">=1.0.0-0 <2.0.0" },
      dependencies: { "flower/java-maven": "^1.0.0" },
      capabilities: { profile: "standard", required: ["content.skills"] },
      content: {
        skills: [{ name: "team-helper", path: "skills/team-helper", version: "1.0.0", description: "team" }],
      },
    }, null, 2)}\n`,
    "utf8",
  );
  const transStore = new ProjectStore(transTarget);
  const transRegistry = new SourceRegistry([
    new BuiltinSourceProvider({ id: "flower", root: BUILTIN_PLUGINS_ROOT }),
    new LocalSourceProvider({ id: "acme", projectRoot: transTarget, references: ["local-plugins/team-java"] }),
  ]);
  const transService = new PluginApplicationService(transTarget, { registry: transRegistry, store: transStore });
  transService.add({ id: "acme/team-java", version: "1.0.0", platforms: ["claude"] });
  // 把 lock 中的传递内置插件改回旧 1.0.0 摘要，模拟跨版本升级前状态。
  const transLock = transStore.readLock();
  for (const entry of transLock.plugins) {
    if (entry.id === "flower/java-maven") {
      entry.version = "1.0.0";
      entry.integrity = `sha256:${"0".repeat(64)}`;
    }
  }
  transStore.writeLock(transLock);
  const transReplayed = transService.replay({ refreshBuiltins: true, dryRun: true });
  assert.equal(transReplayed.ok, true);
  assert.equal(
    transReplayed.graph.plugins.find((p) => p.id === "flower/java-maven")?.version,
    "1.0.1",
    "传递依赖中的内置插件应在上游 ^1.0.0 约束下平滑刷新到 1.0.1",
  );
});

test("M3 1.0 零插件项目可落盘 lastRemote 缓存且 hook.js 保持轻量零交互依赖", async (t) => {
  // 1. 静态检查 hook.js 不直接依赖含 @inquirer/prompts 的 update-check.js，确保 Node 18.17+ 兼容。
  const hookSource = fs.readFileSync(path.join(ROOT, "src", "core", "runtime", "hook.js"), "utf8");
  assert.equal(hookSource.includes("update-check.js"), false, "hook.js 不得静态导入 update-check.js");
  assert.equal(hookSource.includes("@inquirer/prompts"), false, "hook.js 不得导入交互依赖");

  // 2. 全新 1.0 零插件项目运行 `ftl update --dry-run`（不传 --no-update-check）严格零写盘，不得创建 .flower/。
  const fresh = makeTempDir(t, "flower-m3-cache-");
  const initRes = runCli(["init", "--target", fresh, "-y", "--json"]);
  assert.equal(initRes.status, 0, `${initRes.stdout}\n${initRes.stderr}`);
  assert.equal(fs.existsSync(path.join(fresh, ".flower")), false);

  const dryRunRes = runCli(["update", "--target", fresh, "--dry-run"]);
  assert.equal(dryRunRes.status, 0, `${dryRunRes.stdout}\n${dryRunRes.stderr}`);
  assert.equal(fs.existsSync(path.join(fresh, ".flower")), false, "--dry-run 不得因版本探测创建 .flower/ 目录或缓存文件");

  // 3. 全新 1.0 零插件项目调用 buildSelfCheck 时可持久化 lastRemote 到 .flower/update-check.tmp。
  assert.equal(fs.existsSync(path.join(fresh, ".flower", "plugin-lock.json")), false);

  const check = await buildSelfCheck(fresh, {
    writeCache: true,
    forceRemote: true,
    fetchTags: async () => ({ latest: "99.0.0", beta: "1.0.0-beta.9" }),
    fetchMetadata: async () => ({ tags: { latest: "99.0.0", beta: "1.0.0-beta.9" }, releaseNotesByVersion: {} }),
  });
  assert.equal(check.status, "update_available");
  assert.equal(check.recommendation?.version, "99.0.0");
  const cached = readUpdateCheck(fresh);
  assert.deepEqual(cached.lastRemote, { latest: "99.0.0", beta: "1.0.0-beta.9" });
});

test("M3 maven_verify.py 忽略 .flower/ 与 .codex/ 变更且测试不生成 __pycache__", (t) => {
  const py = detectPythonRunner();
  if (!py) {
    t.skip("当前环境未安装 Python 3");
    return;
  }

  const repo = makeTempDir(t, "flower-m3-maven-script-");
  const pom = [
    "<project>",
    "  <modelVersion>4.0.0</modelVersion>",
    "  <groupId>com.example</groupId>",
    "  <artifactId>demo-app</artifactId>",
    "  <version>1.0.0</version>",
    "  <packaging>jar</packaging>",
    "</project>",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(repo, "pom.xml"), pom, "utf8");
  fs.mkdirSync(path.join(repo, "src", "main", "java"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "main", "java", "App.java"), "class App {}\n", "utf8");

  const git = (args) => {
    const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} 失败: ${res.stderr}`);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);

  // 仅新增 1.0 框架/插件文件（.flower/ 与 .codex/），不应被识别为业务模块变更。
  fs.mkdirSync(path.join(repo, ".flower", "content", "flower", "java-maven", "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".flower", "plugins.json"), "{}\n", "utf8");
  fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".codex", "hooks.json"), "{}\n", "utf8");

  const scriptDir = path.join(ROOT, "src", "builtin-plugins", "java-maven", "scripts");
  const scriptPath = path.join(scriptDir, "maven_verify.py");
  const probe = spawnSync(py.cmd, [
    ...py.prefixArgs,
    "-c",
    [
      "import importlib.util, json, pathlib, sys",
      `spec = importlib.util.spec_from_file_location('mv', ${JSON.stringify(scriptPath)})`,
      "mod = importlib.util.module_from_spec(spec); sys.modules['mv'] = mod; spec.loader.exec_module(mod)",
      `root = pathlib.Path(${JSON.stringify(repo)})`,
      "modules = [mod.MavenModule(path='.', pom=root / 'pom.xml', group_id='com.example', artifact_id='demo-app', version='1.0.0', packaging='jar')]",
      "changed = mod._changed_paths(root, root)",
      "selected, wide = mod._changed_modules(changed, root, root, modules)",
      "print(json.dumps({'changed': changed, 'selected': selected, 'wide': wide}))",
    ].join("; "),
  ], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(probe.status, 0, probe.stderr);
  const parsed = JSON.parse(probe.stdout);
  assert.ok(parsed.changed.includes(".flower/plugins.json"));
  assert.ok(parsed.changed.includes(".codex/hooks.json"));
  assert.deepEqual(parsed.selected, [], "仅变更 .flower/ 与 .codex/ 时不应误选根 Maven 模块");
  assert.deepEqual(parsed.wide, []);
  assert.equal(fs.existsSync(path.join(scriptDir, "__pycache__")), false, "运行单测不得在内置插件目录生成 __pycache__");
});
