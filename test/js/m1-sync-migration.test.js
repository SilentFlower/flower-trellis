import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseToml } from "smol-toml";
import {
  disableV1Project,
  enableV1Project,
  inspectV1Control,
} from "../../src/core/sync/control.js";
import {
  initProject,
  uninstallProject,
  updateProject,
} from "../../src/core/sync/engine.js";
import { computeNormalizedSha256 } from "../../src/core/sync/hash.js";
import { V1_HOST_HOOK_COMMANDS } from "../../src/core/sync/host-config.js";
import {
  loadLegacyBaseline,
  shouldExcludeFromBackup,
} from "../../src/core/sync/managed-scopes.js";
import { readChannelAndRedTeamConfig } from "../../src/core/channel/config.js";
import {
  captureConfigPreserveSnapshot,
  normalizeLegacyChannelBlock,
  readConfiguredPackages,
  restoreConfigPreserveSnapshot,
  V1_PRESERVED_TOP_LEVEL_KEYS,
} from "../../src/lib/config-preserver.js";
import { flowerVersion } from "../../src/lib/versions.js";
import { ProjectStore } from "../../src/plugin/state/project-store.js";
import {
  buildLegacy0614FixtureBaseline as buildFixtureBaseline,
  loadLegacy0614ScenarioManifest,
  materializeLegacy0614Fixture,
} from "../helpers/migration-0614-fixture.js";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshotDirectoryFingerprint(root) {
  const out = {};
  const walk = (absCur, relCur = "") => {
    for (const entry of fs.readdirSync(absCur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relCur ? `${relCur}/${entry.name}` : entry.name;
      const abs = path.join(absCur, entry.name);
      if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(abs, rel);
      } else if (entry.isFile()) {
        out[rel] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

function makeTemplatesFixture(t) {
  const tplRoot = makeTempDir(t, "flower-m1-tpl-");
  fs.cpSync(path.resolve("templates"), tplRoot, { recursive: true });
  for (const skillName of ["ftl-spec", "ftl-push"]) {
    const skillDir = path.join(tplRoot, "skills", skillName);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: ${skillName} skill\n---\n\n# ${skillName}\n`,
      "utf8",
    );
  }
  return tplRoot;
}

test("M1 迁移 --dry-run 零写盘且输出完整三栏预览", (t) => {
  const target = makeTempDir(t, "flower-m1-dryrun-");
  materializeLegacy0614Fixture(target);
  const before = snapshotDirectoryFingerprint(target);

  const preview = updateProject(target, { dryRun: true, force: true, baseline: buildFixtureBaseline() });
  assert.equal(preview.status, "dry-run");
  assert.equal(preview.migratedFrom, "0.6.14");
  assert.ok(preview.addedOrUpdated.includes(".trellis/workflow.md"));
  assert.ok(preview.addedOrUpdated.includes(".trellis/agents/red-team.md"));
  assert.ok(preview.deleted.includes(".trellis/scripts/auto_loop.py"));
  assert.ok(preview.deleted.includes(".claude/agents/trellis-implement.md"));
  assert.ok(preview.deleted.includes(".codex/agents/trellis-implement.toml"));
  assert.deepEqual(
    preview.preservedOrArchived.archived.map((item) => item.from).sort(),
    [
      ".claude/skills/trellis-push/SKILL.md",
      ".trellis/config.yaml",
      ".trellis/scripts/task.py",
      ".trellis/workflow.md",
      ".trellis/workspace/dev/index.md",
      ".trellis/workspace/dev/journal-1.md",
      ".trellis/workspace/index.md",
    ],
  );
  assert.ok(
    preview.warnings.some((w) => w.includes("workflow_state") && w.includes(".trellis/.legacy-preserved/")),
    "含白名单外旧顶层键的 config.yaml 必须在预览中告警并展示归档",
  );
  assert.deepEqual(preview.retiredPlugins, ["flower/skill-garden"]);
  assert.deepEqual(preview.keptExternalPlugins, ["acme/custom-plugin"]);
  assert.deepEqual(preview.transferredCommonSkills, ["aliyun-ops"]);
  assert.deepEqual(preview.pluginHints, ["flower/java-maven"]);

  assert.deepEqual(snapshotDirectoryFingerprint(target), before, "--dry-run 绝不能改写磁盘任何字节");
});

test("M1 全量 0.6.14 → 1.0 迁移（含 --force 强传）保魔改、清旧物、零 scripts、退旧锁、幂等重跑", (t) => {
  const target = makeTempDir(t, "flower-m1-migrate-");
  const scenario = loadLegacy0614ScenarioManifest();
  const tplRoot = makeTemplatesFixture(t);
  const fixtureBaseline = buildFixtureBaseline();
  materializeLegacy0614Fixture(target);

  const untouchedBefore = new Map(
    scenario.expectations.mustPreserveUntouched.map((rel) => [
      rel,
      fs.readFileSync(path.join(target, rel)),
    ]),
  );
  const modifiedBefore = new Map(
    scenario.expectations.mustArchiveToLegacyPreservedEvenWithForce.map((rel) => [
      rel,
      fs.readFileSync(path.join(target, rel)),
    ]),
  );
  const workspaceBefore = new Map(
    scenario.expectations.mustArchiveLegacyWorkspace.map((rel) => [
      rel,
      fs.readFileSync(path.join(target, rel)),
    ]),
  );

  const report = updateProject(target, { force: true, templatesRoot: tplRoot, baseline: fixtureBaseline });
  assert.equal(report.status, "updated");
  assert.equal(report.migratedFrom, "0.6.14");
  assert.equal(fs.readFileSync(path.join(target, ".trellis/.version"), "utf8").trim(), flowerVersion());

  for (const [rel, expectedBuf] of untouchedBefore) {
    assert.deepEqual(fs.readFileSync(path.join(target, rel)), expectedBuf, `神圣白名单被改动: ${rel}`);
  }
  for (const [rel, expectedBuf] of modifiedBefore) {
    const archivedPath = path.join(target, ".trellis", ".legacy-preserved", ...rel.split("/"));
    assert.ok(fs.existsSync(archivedPath), `魔改文件未归档: ${rel}`);
    assert.deepEqual(fs.readFileSync(archivedPath), expectedBuf, `归档文件内容损坏: ${rel}`);
  }
  for (const [rel, expectedBuf] of workspaceBefore) {
    const archivedPath = path.join(target, ".trellis", ".legacy-preserved", ...rel.split("/"));
    assert.ok(fs.existsSync(archivedPath), `旧 workspace 文件未归档: ${rel}`);
    assert.deepEqual(fs.readFileSync(archivedPath), expectedBuf, `归档 workspace 文件内容损坏: ${rel}`);
    assert.equal(fs.existsSync(path.join(target, rel)), false, `旧 workspace 原文件应已移除: ${rel}`);
  }
  assert.equal(fs.existsSync(path.join(target, ".trellis/workspace")), false, "旧 .trellis/workspace 归档清空后应移除原目录");

  const newWorkflow = fs.readFileSync(path.join(target, ".trellis/workflow.md"), "utf8");
  assert.ok(Buffer.byteLength(newWorkflow, "utf8") <= 6 * 1024, "1.0 workflow.md 必须 <= 6 KB");
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/trellis-push/SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/task.py")), false);

  for (const rel of scenario.expectations.mustDeleteUnmodifiedSamples) {
    assert.equal(fs.existsSync(path.join(target, rel)), false, `旧托管文件未删除: ${rel}`);
  }
  assert.equal(fs.existsSync(path.join(target, ".trellis/scripts")), false, ".trellis/scripts 必须归零");
  assert.ok(fs.existsSync(path.join(target, ".trellis/agents/red-team.md")));
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ftl-spec/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/ftl-spec/SKILL.md")));

  for (const [hostRel, snippets] of Object.entries(scenario.expectations.mustSurgicallyPreserveHostEntries)) {
    const text = fs.readFileSync(path.join(target, hostRel), "utf8");
    for (const snippet of snippets) {
      assert.ok(text.includes(snippet), `宿主文件 ${hostRel} 丢失用户自定义配置: ${snippet}`);
    }
  }
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(target, ".claude/settings.json"), "utf8"));
  assert.equal(claudeSettings.statusLine, undefined);
  assert.doesNotMatch(JSON.stringify(claudeSettings), /flower_session_start\.py|inject-subagent-context\.py|flower_confirmation_hook\.py/);
  assert.match(JSON.stringify(claudeSettings.hooks.SessionStart), /ftl hook session-start --platform claude/);
  assert.match(JSON.stringify(claudeSettings.hooks.SessionStart), /ftl hook telemetry --platform claude/);

  const codexHooks = JSON.parse(fs.readFileSync(path.join(target, ".codex/hooks.json"), "utf8"));
  assert.equal(codexHooks.hooks.SubagentStart, undefined);
  assert.equal(codexHooks.hooks.Interrupt, undefined);
  assert.match(JSON.stringify(codexHooks.hooks.SessionStart), /ftl hook session-start --platform codex/);

  const mcpJson = JSON.parse(fs.readFileSync(path.join(target, ".mcp.json"), "utf8"));
  assert.equal(mcpJson.mcpServers.flower_confirmation_deadbeef, undefined);
  assert.ok(mcpJson.mcpServers.flower_confirmation_12345678);
  assert.ok(mcpJson.mcpServers.my_team_db);

  const store = new ProjectStore(target);
  assert.deepEqual(store.readPlugins().plugins.map((p) => p.id), ["acme/custom-plugin"]);
  assert.deepEqual(store.readLock().roots, ["acme/custom-plugin"]);
  assert.deepEqual(store.readLock().plugins.map((p) => p.id), ["acme/custom-plugin"]);
  assert.deepEqual(store.readState().plugins.map((p) => p.id), ["acme/custom-plugin"]);

  assert.ok(fs.existsSync(path.join(target, ".claude/skills/aliyun-ops/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/aliyun-ops/SKILL.md")));

  // 幂等重跑
  const afterFirst = snapshotDirectoryFingerprint(target);
  const second = updateProject(target, { templatesRoot: tplRoot });
  assert.equal(second.migratedFrom, null);
  assert.equal(second.changed, 0);
  assert.deepEqual(snapshotDirectoryFingerprint(target), afterFirst);

  // 升至 1.0 后若用户主动通过 ftl mem note 创建新 .trellis/workspace/ 笔记，常规 1.0 升级绝不可归档或删除。
  const noteRel = ".trellis/workspace/dev/notes.md";
  const noteAbs = path.join(target, noteRel);
  fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
  fs.writeFileSync(noteAbs, "- 2026-12-16 1.0 note\n", "utf8");
  const third = updateProject(target, { force: true, templatesRoot: tplRoot });
  assert.equal(third.migratedFrom, null);
  assert.equal(third.preservedOrArchived.archived.length, 0);
  assert.equal(fs.readFileSync(noteAbs, "utf8"), "- 2026-12-16 1.0 note\n");

  // 软链 .trellis/workspace 在 0.6→1.0 迁移中必须跳过归档并告警，绝不触碰外部目录。
  const symlinkProj = makeTempDir(t, "flower-m1-ws-symlink-");
  const externalWs = makeTempDir(t, "flower-m1-ws-external-");
  fs.writeFileSync(path.join(externalWs, "shared-journal.md"), "# shared\n", "utf8");
  materializeLegacy0614Fixture(symlinkProj);
  fs.rmSync(path.join(symlinkProj, ".trellis", "workspace"), { recursive: true, force: true });
  fs.symlinkSync(externalWs, path.join(symlinkProj, ".trellis", "workspace"), process.platform === "win32" ? "junction" : "dir");
  const symlinkReport = updateProject(symlinkProj, { force: true, templatesRoot: tplRoot, baseline: fixtureBaseline });
  assert.equal(symlinkReport.status, "updated");
  assert.ok(symlinkReport.warnings.some((w) => w.includes(".trellis/workspace")));
  assert.equal(fs.readFileSync(path.join(externalWs, "shared-journal.md"), "utf8"), "# shared\n");
  assert.equal(fs.lstatSync(path.join(symlinkProj, ".trellis", "workspace")).isSymbolicLink(), true);
});

test("M1 P0 防线：旧 .template-hashes.json 误录用户自建文件与 state.patches.resultHash 均绝不误删", (t) => {
  const target = makeTempDir(t, "flower-m1-p0-guards-");
  materializeLegacy0614Fixture(target);

  // 1. 模拟 0.6.14 template-hash 误将用户自建 .trellis/scripts/custom.py 录入 .template-hashes.json。
  const customContent = "# user custom script\nprint('keep me')\n";
  fs.writeFileSync(path.join(target, ".trellis/scripts/custom.py"), customContent, "utf8");
  const thPath = path.join(target, ".trellis/.template-hashes.json");
  const th = JSON.parse(fs.readFileSync(thPath, "utf8"));
  th.hashes[".trellis/scripts/custom.py"] = crypto.createHash("sha256").update(customContent).digest("hex");
  fs.writeFileSync(thPath, `${JSON.stringify(th, null, 2)}\n`, "utf8");

  // 2. 模拟用户改完 workflow.md 后被 0.6 补丁写入 state.patches[].resultHash。
  const wfText = fs.readFileSync(path.join(target, ".trellis/workflow.md"), "utf8");
  const userPatchedHash = computeNormalizedSha256(wfText);
  const statePath = path.join(target, ".flower/state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  for (const patch of state.plugins.find((p) => p.id === "flower/skill-garden").patches) {
    if (patch.target === ".trellis/workflow.md") patch.resultHash = userPatchedHash;
  }
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

  // 使用生产默认真实冻结基线（不注入 fixture override）。
  const report = updateProject(target, { force: true });
  assert.equal(fs.readFileSync(path.join(target, ".trellis/scripts/custom.py"), "utf8"), customContent, "用户自建脚本绝不能被删除");
  assert.equal(report.deleted.includes(".trellis/scripts/custom.py"), false);
  assert.ok(
    report.preservedOrArchived.archived.some((item) => item.from === ".trellis/workflow.md"),
    "state.patches.resultHash 命中但偏离冻结基线的文件必须归档",
  );
  const archivedWf = fs.readFileSync(path.join(target, ".trellis/.legacy-preserved/.trellis/workflow.md"), "utf8");
  assert.match(archivedWf, /Team Custom Workflow Rule/);
});

test("M1 迁移真边界：绝不拿旧 .template-hashes.json 覆盖用户自建 red-team.md，且不覆盖外部插件目录", (t) => {
  const tplRoot = makeTemplatesFixture(t);
  const customRedTeam = "# My Team Custom Red Team Checklist\n- Always verify billing invariants.\n";
  const extSkillContent = "# External Plugin Owned ftl-spec\n";

  // 1. 无 --force：用户自建 .trellis/agents/red-team.md（即便被 0.6.14 录入 .template-hashes.json）也原样保留。
  const targetKeep = makeTempDir(t, "flower-m1-redteam-keep-");
  materializeLegacy0614Fixture(targetKeep);
  fs.writeFileSync(path.join(targetKeep, ".trellis/agents/red-team.md"), customRedTeam, "utf8");
  const thKeepPath = path.join(targetKeep, ".trellis/.template-hashes.json");
  const thKeep = JSON.parse(fs.readFileSync(thKeepPath, "utf8"));
  thKeep.hashes[".trellis/agents/red-team.md"] = crypto.createHash("sha256").update(customRedTeam).digest("hex");
  fs.writeFileSync(thKeepPath, `${JSON.stringify(thKeep, null, 2)}\n`, "utf8");

  const keepReport = updateProject(targetKeep, { force: false, templatesRoot: tplRoot, baseline: buildFixtureBaseline() });
  assert.equal(
    fs.readFileSync(path.join(targetKeep, ".trellis/agents/red-team.md"), "utf8"),
    customRedTeam,
    "无 --force 迁移时绝不能拿旧哈希覆盖用户自建 red-team.md",
  );
  assert.ok(keepReport.preservedOrArchived.kept.includes(".trellis/agents/red-team.md"));

  // 2. 有 --force：用户自建 red-team.md 必须先归档至 .legacy-preserved/ 再写 1.0 新模板；
  //    第三方外部插件 kind:directory 独占的 .claude/skills/ftl-spec 即便传 --force 也绝不覆盖。
  const targetForce = makeTempDir(t, "flower-m1-redteam-force-");
  materializeLegacy0614Fixture(targetForce);
  fs.writeFileSync(path.join(targetForce, ".trellis/agents/red-team.md"), customRedTeam, "utf8");
  const thForcePath = path.join(targetForce, ".trellis/.template-hashes.json");
  const thForce = JSON.parse(fs.readFileSync(thForcePath, "utf8"));
  thForce.hashes[".trellis/agents/red-team.md"] = crypto.createHash("sha256").update(customRedTeam).digest("hex");
  fs.writeFileSync(thForcePath, `${JSON.stringify(thForce, null, 2)}\n`, "utf8");

  fs.mkdirSync(path.join(targetForce, ".claude/skills/ftl-spec"), { recursive: true });
  fs.writeFileSync(path.join(targetForce, ".claude/skills/ftl-spec/SKILL.md"), extSkillContent, "utf8");
  const statePath = path.join(targetForce, ".flower/state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.plugins.find((p) => p.id === "acme/custom-plugin").paths.push({
    path: ".claude/skills/ftl-spec",
    kind: "directory",
    ownership: "exclusive",
    hash: "sha256:4444444444444444444444444444444444444444444444444444444444444444",
  });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

  const forceReport = updateProject(targetForce, { force: true, templatesRoot: tplRoot, baseline: buildFixtureBaseline() });
  assert.equal(
    fs.readFileSync(path.join(targetForce, ".trellis/.legacy-preserved/.trellis/agents/red-team.md"), "utf8"),
    customRedTeam,
    "--force 迁移时必须先归档用户自建 red-team.md",
  );
  assert.match(fs.readFileSync(path.join(targetForce, ".trellis/agents/red-team.md"), "utf8"), /# 技术红队角色/);
  assert.equal(
    fs.readFileSync(path.join(targetForce, ".claude/skills/ftl-spec/SKILL.md"), "utf8"),
    extSkillContent,
    "第三方外部插件独占目录绝不可被 1.0 模板覆盖",
  );
  assert.ok(forceReport.preservedOrArchived.kept.includes(".claude/skills/ftl-spec/SKILL.md"));
});

test("M1 保护边界：外部插件目录所有权、引号 YAML 键、严格配置恢复、平台 worktrees 排除与 Cursor/组合 Hook", (t) => {
  // 1. 平台 worktrees 排除
  assert.equal(shouldExcludeFromBackup(".claude/worktrees/wt-1/a.js"), true);
  assert.equal(shouldExcludeFromBackup(".cursor/worktrees/wt-2/b.js"), true);
  assert.equal(shouldExcludeFromBackup(".trellis/worktrees/wt-3"), true);

  // 2. 引号顶层 YAML 键保留 + strict 模式不吞异常
  const cfgTarget = makeTempDir(t, "flower-m1-yaml-quoted-");
  fs.mkdirSync(path.join(cfgTarget, ".trellis"), { recursive: true });
  fs.writeFileSync(
    path.join(cfgTarget, ".trellis/config.yaml"),
    '"packages":\n  api:\n    path: packages/api\n\'red_team\':\n  max_rounds: 3\n',
    "utf8",
  );
  const snap = captureConfigPreserveSnapshot(cfgTarget, { keys: V1_PRESERVED_TOP_LEVEL_KEYS });
  assert.deepEqual(snap.entries.map((e) => e.key), ["packages", "red_team"]);
  fs.writeFileSync(path.join(cfgTarget, ".trellis/config.yaml"), "session_auto_commit: false\n", "utf8");
  const restored = restoreConfigPreserveSnapshot(cfgTarget, snap, { keys: V1_PRESERVED_TOP_LEVEL_KEYS, strict: true });
  assert.deepEqual(restored.keys, ["packages", "red_team"]);

  // 3. 外部插件目录所有权 + Cursor 扁平 Hook + 组合 ftl hook 不误删
  const target = makeTempDir(t, "flower-m1-p1-combo-");
  materializeLegacy0614Fixture(target);

  // 外部插件以 kind: "directory" 独占 .claude/skills/trellis-release
  const statePath = path.join(target, ".flower/state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const acme = state.plugins.find((p) => p.id === "acme/custom-plugin");
  acme.paths.push({
    path: ".claude/skills/trellis-release",
    kind: "directory",
    ownership: "exclusive",
    hash: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
  });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  const releaseBefore = fs.readFileSync(path.join(target, ".claude/skills/trellis-release/SKILL.md"), "utf8");

  // 注入 Cursor 扁平 Hook 配置
  fs.mkdirSync(path.join(target, ".cursor"), { recursive: true });
  fs.writeFileSync(
    path.join(target, ".cursor/hooks.json"),
    `${JSON.stringify({
      hooks: {
        sessionStart: [
          { command: "python3 .cursor/hooks/session-start.py" },
          { command: "node scripts/my-cursor-hook.mjs" },
        ],
      },
    }, null, 2)}\n`,
    "utf8",
  );

  // 注入包含 ftl hook 前缀但属于用户拼接的自定义 Claude Hook
  const claudeSettingsPath = path.join(target, ".claude/settings.json");
  const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  claudeSettings.hooks.SessionStart.push({
    matcher: "startup|resume|clear|compact",
    hooks: [{ type: "command", command: "ft hook telemetry --platform claude && echo custom", timeout: 5 }],
  });
  fs.writeFileSync(claudeSettingsPath, `${JSON.stringify(claudeSettings, null, 2)}\n`, "utf8");

  updateProject(target, { force: true, baseline: buildFixtureBaseline() });

  assert.equal(
    fs.readFileSync(path.join(target, ".claude/skills/trellis-release/SKILL.md"), "utf8"),
    releaseBefore,
    "第三方插件 kind:directory 独占目录绝不能被迁移删移",
  );
  const cursorAfter = JSON.parse(fs.readFileSync(path.join(target, ".cursor/hooks.json"), "utf8"));
  assert.deepEqual(cursorAfter.hooks.sessionStart, [{ command: "node scripts/my-cursor-hook.mjs" }]);

  const claudeAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  assert.match(JSON.stringify(claudeAfter.hooks.SessionStart), /ft hook telemetry --platform claude && echo custom/);
});

test("M1 剥离元数据 + CRLF 模式下仍能依托真实冻结基线安全清理与归档", (t) => {
  const target = makeTempDir(t, "flower-m1-crlf-bare-");
  const scenario = loadLegacy0614ScenarioManifest();
  materializeLegacy0614Fixture(target, {
    lineEndings: "crlf",
    stripTemplateHashes: true,
    stripFlowerState: true,
  });

  // 故意不注入 fixtureBaseline，直接用生产默认真实冻结基线验证 24 个真实 MIT 文件！
  const report = updateProject(target, { force: true });
  assert.equal(report.status, "updated");
  for (const rel of scenario.expectations.realMitBaselineBackedPaths) {
    assert.equal(fs.existsSync(path.join(target, rel)), false, `无元数据 CRLF 下未删除冻结基线文件: ${rel}`);
  }
  assert.ok(fs.existsSync(path.join(target, ".trellis/.legacy-preserved/.claude/skills/trellis-push/SKILL.md")));
});

test("M1 注错原子回滚：含 .trellis/.backup-flower 与 .legacy-preserved 均逐字节恢复调用前状态", (t) => {
  const fixtureBaseline = buildFixtureBaseline();
  const stages = ["before-delete", "before-host-write", "before-template-write", "before-retire-plugins"];
  for (const failStage of stages) {
    const target = makeTempDir(t, `flower-m1-rollback-${failStage}-`);
    materializeLegacy0614Fixture(target);

    fs.mkdirSync(path.join(target, ".trellis/.backup-flower/.trellis"), { recursive: true });
    fs.writeFileSync(path.join(target, ".trellis/.backup-flower/.trellis/workflow.md"), "# Original Backup\n", "utf8");
    fs.writeFileSync(path.join(target, ".trellis/workflow.md.bak"), "# Legacy Inline Bak\n", "utf8");
    fs.writeFileSync(
      path.join(target, ".trellis/.flower-manifest.json"),
      `${JSON.stringify({ flowerVersion: "0.6.14", variant: "0.6", updateCheck: { policy: "notify" } }, null, 2)}\n`,
      "utf8",
    );

    const before = snapshotDirectoryFingerprint(target);
    let injected = false;
    assert.throws(
      () => updateProject(target, {
        force: true,
        baseline: fixtureBaseline,
        onStep(step) {
          if (step === failStage && !injected) {
            injected = true;
            throw new Error(`injected-failure:${failStage}`);
          }
        },
      }),
      new RegExp(`injected-failure:${failStage}`),
    );
    assert.equal(injected, true);
    assert.deepEqual(snapshotDirectoryFingerprint(target), before, `在 ${failStage} 注错回滚后未能逐字节复原`);
  }
});

test("M1 存在第三方插件依赖 flower/skill-garden 时 fail-closed 阻断且零写盘", (t) => {
  const target = makeTempDir(t, "flower-m1-dep-block-");
  materializeLegacy0614Fixture(target);

  const lockPath = path.join(target, ".flower/plugin-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.plugins.find((p) => p.id === "acme/custom-plugin").dependencies = {
    "flower/skill-garden": "0.6.14",
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");

  const before = snapshotDirectoryFingerprint(target);
  assert.throws(() => updateProject(target, { force: true }), /acme\/custom-plugin/);
  assert.deepEqual(snapshotDirectoryFingerprint(target), before);
});

test("M1 1.0 init → disable/enable 注错回滚 + 冲突归档 → uninstall 全生命周期闭环", (t) => {
  const target = makeTempDir(t, "flower-m1-lifecycle-");
  const tplRoot = makeTemplatesFixture(t);

  fs.mkdirSync(path.join(target, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(target, ".claude/settings.json"),
    `${JSON.stringify({ env: { USER_KEEP: "yes" } }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(target, "AGENTS.md"), "# My Team Rules\n", "utf8");

  initProject(target, { templatesRoot: tplRoot, developer: "alice" });
  fs.writeFileSync(path.join(target, ".trellis/spec/my-rule.md"), "# User Spec\n", "utf8");

  // 1. disable 中途注错必须原子回滚
  const beforeDisable = snapshotDirectoryFingerprint(target);
  assert.throws(
    () => disableV1Project(target, {
      onStep(step) {
        if (step === "before-disable-host") throw new Error("disable-mid-fail");
      },
    }),
    /disable-mid-fail/,
  );
  assert.deepEqual(snapshotDirectoryFingerprint(target), beforeDisable, "disable 中途失败未原子回滚");
  assert.equal(inspectV1Control(target).status, "enabled");

  // 2. 正常 disable
  disableV1Project(target);
  assert.equal(inspectV1Control(target).status, "disabled");

  // 3. 停用期间用户重建单个 Skill（drifted）→ 拒绝直接再停用、无 --force 的 enable 拒绝覆盖
  fs.mkdirSync(path.join(target, ".claude/skills/ftl-spec"), { recursive: true });
  fs.writeFileSync(path.join(target, ".claude/skills/ftl-spec/SKILL.md"), "# User Recreated Spec\n", "utf8");
  assert.equal(inspectV1Control(target).status, "drifted");
  assert.throws(() => disableV1Project(target, { force: true }), /drifted/);
  assert.throws(() => enableV1Project(target, { templatesRoot: tplRoot }), /已被用户修改或新建/);

  // 4. enable --force 中途注错必须原子回滚（连同归档副本一起回滚）
  const beforeEnable = snapshotDirectoryFingerprint(target);
  assert.throws(
    () => enableV1Project(target, {
      force: true,
      templatesRoot: tplRoot,
      onStep(step) {
        if (step === "before-enable-host") throw new Error("enable-mid-fail");
      },
    }),
    /enable-mid-fail/,
  );
  assert.deepEqual(snapshotDirectoryFingerprint(target), beforeEnable, "enable 中途失败未原子回滚");

  // 5. enable --force：归档用户新建文件至 .legacy-preserved/ 并完整恢复 ftl-spec 与 ftl-push
  const enabled = enableV1Project(target, { force: true, templatesRoot: tplRoot });
  assert.equal(enabled.status, "enabled");
  assert.ok(fs.existsSync(path.join(target, ".trellis/.legacy-preserved/.claude/skills/ftl-spec/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ftl-spec/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ftl-push/SKILL.md")));

  // 6. uninstall
  fs.appendFileSync(path.join(target, ".trellis/workflow.md"), "\n## Custom Note\n");
  const uninstalled = uninstallProject(target);
  assert.equal(uninstalled.status, "uninstalled");
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/ftl-spec/SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/ftl-push/SKILL.md")), false);
  assert.ok(fs.existsSync(path.join(target, ".trellis/workflow.md")));
  assert.ok(fs.existsSync(path.join(target, ".trellis/spec/my-rule.md")));
});

test("M1 .codex/config.toml 清理严格保留用户配置与被引用会话变量", (t) => {
  const target = makeTempDir(t, "flower-m1-codex-toml-");
  materializeLegacy0614Fixture(target);

  const tomlPath = path.join(target, ".codex/config.toml");
  const tomlWithLegacy = [
    fs.readFileSync(tomlPath, "utf8").trimEnd(),
    "",
    "[mcp_servers.flower_confirmation_abcd1234]",
    'command = "node"',
    'args = ["/tmp/x/confirmation-mcp.js"]',
    "enabled = true",
    "",
    "[mcp_servers.flower_confirmation_abcd1234.env]",
    'FLOWER_CONFIRMATION_SESSION = "sess-to-remove"',
    "",
    "[shell_environment_policy.set]",
    'FLOWER_CONFIRMATION_SESSION = "sess-to-remove"',
    'TEAM_KEEP_VAR = "ok"',
    "",
  ].join("\n");
  fs.writeFileSync(tomlPath, tomlWithLegacy, "utf8");

  updateProject(target, { force: true, baseline: buildFixtureBaseline() });
  const parsed = parseToml(fs.readFileSync(tomlPath, "utf8"));
  assert.equal(parsed.mcp_servers?.flower_confirmation_abcd1234, undefined);
  assert.equal(parsed.shell_environment_policy?.set?.FLOWER_CONFIRMATION_SESSION, undefined);
  assert.equal(parsed.shell_environment_policy?.set?.TEAM_KEEP_VAR, "ok");
  assert.equal(parsed.model, "gpt-5.4");
  assert.equal(parsed.profiles?.my_custom?.approval_policy, "on-request");
});

test("M1 真实 BUG 回归：旧版禁止 init/uninstall/启停、停用态阻断 update/uninstall、旧缓存清理、ZCode/链式 Hook、0600 权限与删后回滚", (t) => {
  // 1. 0.6.14 项目禁止直接 init / uninstall / 1.0 disable / 1.0 enable
  const legacyDir = makeTempDir(t, "flower-m1-legacy-guard-");
  materializeLegacy0614Fixture(legacyDir);
  const beforeLegacy = snapshotDirectoryFingerprint(legacyDir);
  assert.throws(() => initProject(legacyDir), /旧版项目/);
  assert.throws(() => uninstallProject(legacyDir), /旧版项目/);
  assert.throws(() => disableV1Project(legacyDir, { force: true }), /旧版项目/);
  assert.throws(() => enableV1Project(legacyDir), /旧版项目/);
  assert.deepEqual(snapshotDirectoryFingerprint(legacyDir), beforeLegacy);

  // 2. ZCode hooks.events 嵌套清理 + 0600 .mcp.json 权限保留 + 链式旧 Hook 保留 + 无 manifest 场景旧缓存迁移并删除
  fs.chmodSync(path.join(legacyDir, ".mcp.json"), 0o600);
  fs.writeFileSync(
    path.join(legacyDir, ".trellis/.flower-update-check.tmp"),
    `${JSON.stringify({ lastStatus: "ok", lastRemote: { latest: "0.6.14" } })}\n`,
    "utf8",
  );
  const claudeSettingsPath = path.join(legacyDir, ".claude/settings.json");
  const claudeBefore = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  claudeBefore.hooks.SessionStart.push({
    matcher: "startup",
    hooks: [{ type: "command", command: "python3 .claude/hooks/session-start.py && node scripts/team-init.mjs", timeout: 10 }],
  });
  fs.writeFileSync(claudeSettingsPath, `${JSON.stringify(claudeBefore, null, 2)}\n`, "utf8");
  fs.mkdirSync(path.join(legacyDir, ".zcode"), { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, ".zcode/config.json"),
    `${JSON.stringify({
      hooks: {
        enabled: true,
        events: {
          SessionStart: [
            { matcher: "startup", hooks: [{ type: "command", command: "python3 .zcode/hooks/session-start.py" }] },
            { matcher: "startup", hooks: [{ type: "command", command: "node scripts/my-zcode-hook.mjs" }] },
          ],
        },
      },
    }, null, 2)}\n`,
    "utf8",
  );
  updateProject(legacyDir, { force: true, baseline: buildFixtureBaseline() });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(legacyDir, ".mcp.json")).mode & 0o777, 0o600, ".mcp.json 应保留 0600 权限");
  }
  assert.equal(fs.existsSync(path.join(legacyDir, ".trellis/.flower-update-check.tmp")), false, "旧缓存迁移后必须删除");
  assert.ok(fs.existsSync(path.join(legacyDir, ".flower/update-check.tmp")), "旧缓存必须迁移至 .flower/update-check.tmp");
  assert.match(fs.readFileSync(claudeSettingsPath, "utf8"), /node scripts\/team-init\.mjs/, "带 shell 链的自定义旧 Hook 必须保留");
  const zcodeAfter = JSON.parse(fs.readFileSync(path.join(legacyDir, ".zcode/config.json"), "utf8"));
  assert.equal(zcodeAfter.hooks.events.SessionStart.length, 1);
  assert.equal(zcodeAfter.hooks.events.SessionStart[0].hooks[0].command, "node scripts/my-zcode-hook.mjs");

  // 3. disabled 态阻断 update 与 uninstall（保护 ft-detached 中用户魔改 Skill 不丢失）；enable 后卸载在删盘后再注错验证真实补偿回滚
  const v1Dir = makeTempDir(t, "flower-m1-disabled-uninstall-");
  const tplRoot = makeTemplatesFixture(t);
  initProject(v1Dir, { templatesRoot: tplRoot });
  fs.appendFileSync(path.join(v1Dir, ".claude/skills/ftl-spec/SKILL.md"), "\n# User Edited Skill\n");
  disableV1Project(v1Dir, { force: true });
  assert.throws(() => updateProject(v1Dir, { templatesRoot: tplRoot }), /disabled/);
  assert.throws(() => uninstallProject(v1Dir), /disabled/);

  enableV1Project(v1Dir, { templatesRoot: tplRoot });
  assert.match(fs.readFileSync(path.join(v1Dir, ".claude/skills/ftl-spec/SKILL.md"), "utf8"), /User Edited Skill/);

  // 在已删除托管文件后的 before-uninstall-host 阶段注错，验证已删除文件被完整回滚恢复。
  const beforeUninstall = snapshotDirectoryFingerprint(v1Dir);
  let deletedCount = 0;
  assert.throws(
    () => uninstallProject(v1Dir, {
      onStep(step) {
        if (step === "before-uninstall-delete") deletedCount += 1;
        if (step === "before-uninstall-host") throw new Error("uninstall-after-delete-fail");
      },
    }),
    /uninstall-after-delete-fail/,
  );
  assert.ok(deletedCount >= 2, "必须在真实删除多个文件后触发回滚");
  assert.deepEqual(snapshotDirectoryFingerprint(v1Dir), beforeUninstall, "uninstall 删盘后注错未原子回滚");

  // 正常卸载：未改托管 Skill 删除，用户改过的 ftl-spec 原样保留
  uninstallProject(v1Dir);
  assert.equal(fs.existsSync(path.join(v1Dir, ".claude/skills/ftl-push/SKILL.md")), false);
  assert.match(fs.readFileSync(path.join(v1Dir, ".claude/skills/ftl-spec/SKILL.md"), "utf8"), /User Edited Skill/);
});

test("M1 1.0→1.x 模板改名退场：未修改旧 Skill 自动删净空目录、魔改保护与 --force 归档、单平台互不误伤", (t) => {
  const target = makeTempDir(t, "flower-m1-v1-retire-");
  const tplV1 = makeTemplatesFixture(t);
  fs.mkdirSync(path.join(tplV1, "skills", "ft-old"), { recursive: true });
  fs.writeFileSync(path.join(tplV1, "skills", "ft-old", "SKILL.md"), "# Old Skill v1\n", "utf8");

  initProject(target, { templatesRoot: tplV1, platforms: ["claude", "codex"] });
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ft-old/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/ft-old/SKILL.md")));

  // 准备新版模板：ft-old 更名为 ft-new。
  const tplV2 = makeTemplatesFixture(t);
  fs.mkdirSync(path.join(tplV2, "skills", "ft-new"), { recursive: true });
  fs.writeFileSync(path.join(tplV2, "skills", "ft-new", "SKILL.md"), "# New Skill v2\n", "utf8");

  // 1. 单平台（仅 claude）升级：只清 .claude/skills/ft-old，绝不触碰 .agents/skills/ft-old。
  const claudeOnly = updateProject(target, { templatesRoot: tplV2, platforms: ["claude"] });
  assert.ok(claudeOnly.deleted.includes(".claude/skills/ft-old/SKILL.md"));
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/ft-old")), false, "旧空目录必须一并清理");
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ft-new/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/ft-old/SKILL.md")), "单平台升级绝不能误删另一平台文件");

  // 2. 用户改过 .agents/skills/ft-old/SKILL.md：无 --force 保留，有 --force 归档至 .legacy-preserved/ 再移除。
  const userEdited = "# Old Skill v1\n\nTeam customization.\n";
  fs.writeFileSync(path.join(target, ".agents/skills/ft-old/SKILL.md"), userEdited, "utf8");

  const keepRes = updateProject(target, { templatesRoot: tplV2, platforms: ["claude", "codex"] });
  assert.ok(keepRes.preservedOrArchived.kept.includes(".agents/skills/ft-old/SKILL.md"));
  assert.equal(fs.readFileSync(path.join(target, ".agents/skills/ft-old/SKILL.md"), "utf8"), userEdited);

  const forceRes = updateProject(target, { templatesRoot: tplV2, platforms: ["claude", "codex"], force: true });
  assert.ok(
    forceRes.preservedOrArchived.archived.some((item) => item.from === ".agents/skills/ft-old/SKILL.md"),
    "--force 必须先归档魔改的已退役 Skill",
  );
  assert.equal(fs.existsSync(path.join(target, ".agents/skills/ft-old")), false);
  assert.equal(
    fs.readFileSync(path.join(target, ".trellis/.legacy-preserved/.agents/skills/ft-old/SKILL.md"), "utf8"),
    userEdited,
  );
});

test("M1 Codex .codex/config.toml 自动补默认值、严格保留用户显式覆盖、单平台隔离与损坏容错", (t) => {
  const tpl = makeTemplatesFixture(t);

  // 1. 仅 --claude 绝不创建 .codex/config.toml。
  const claudeOnly = makeTempDir(t, "flower-m1-toml-claude-");
  initProject(claudeOnly, { templatesRoot: tpl, platforms: ["claude"] });
  assert.equal(fs.existsSync(path.join(claudeOnly, ".codex/config.toml")), false);

  // 2. 新建 --codex 自动写入默认值，二次 update 100% 幂等。
  const codexFresh = makeTempDir(t, "flower-m1-toml-fresh-");
  initProject(codexFresh, { templatesRoot: tpl, platforms: ["codex"] });
  const freshToml = parseToml(fs.readFileSync(path.join(codexFresh, ".codex/config.toml"), "utf8"));
  assert.deepEqual(freshToml.project_doc_fallback_filenames, ["AGENTS.md"]);
  assert.equal(freshToml.features?.default_mode_request_user_input, true);

  const dryAgain = updateProject(codexFresh, { templatesRoot: tpl, platforms: ["codex"], dryRun: true });
  assert.equal(dryAgain.changed, 0);

  // 3. 已有 .codex/config.toml 显式设置了 default_mode_request_user_input = false 与自定义表：只补缺失项、绝不覆盖用户值。
  const codexCustom = makeTempDir(t, "flower-m1-toml-custom-");
  fs.mkdirSync(path.join(codexCustom, ".codex"), { recursive: true });
  const customRaw = [
    "# Team Codex config",
    'model = "gpt-5.4"',
    "",
    "# Keep explicit false",
    "[features]",
    "default_mode_request_user_input = false",
    "custom_flag = true",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(codexCustom, ".codex/config.toml"), customRaw, "utf8");
  initProject(codexCustom, { templatesRoot: tpl, platforms: ["codex"] });
  const mergedRaw = fs.readFileSync(path.join(codexCustom, ".codex/config.toml"), "utf8");
  const mergedToml = parseToml(mergedRaw);
  assert.deepEqual(mergedToml.project_doc_fallback_filenames, ["AGENTS.md"]);
  assert.equal(mergedToml.features?.default_mode_request_user_input, false, "用户显式 false 绝不能被覆盖为 true");
  assert.equal(mergedToml.features?.custom_flag, true);
  assert.equal(mergedToml.model, "gpt-5.4");
  assert.match(mergedRaw, /# Team Codex config/);
  assert.match(mergedRaw, /# Keep explicit false/);

  // 4. 损坏 TOML 必须 fail-closed 保留原文件并输出 warning。
  const codexBroken = makeTempDir(t, "flower-m1-toml-broken-");
  fs.mkdirSync(path.join(codexBroken, ".codex"), { recursive: true });
  const brokenRaw = "[features\nbroken = true\n";
  fs.writeFileSync(path.join(codexBroken, ".codex/config.toml"), brokenRaw, "utf8");
  const brokenReport = initProject(codexBroken, { templatesRoot: tpl, platforms: ["codex"] });
  assert.equal(fs.readFileSync(path.join(codexBroken, ".codex/config.toml"), "utf8"), brokenRaw);
  assert.ok(brokenReport.warnings.some((w) => w.includes(".codex/config.toml")));
});

test("M1 ftl init 多仓自动探测：自动识别 .gitmodules 与 1~2 级独立子仓、重名消歧、跳过构建缓存且二次 update 幂等", (t) => {
  const tpl = makeTemplatesFixture(t);

  // 1. 单仓初始化不写 packages 段，detectedPackages 为空。
  const single = makeTempDir(t, "flower-m1-init-single-");
  const singleReport = initProject(single, { templatesRoot: tpl, platforms: ["claude"] });
  assert.deepEqual(singleReport.detectedPackages, []);
  assert.deepEqual(readConfiguredPackages(single), []);

  // 2. 多仓混合（submodule + 重名 2 级独立子仓 + node_modules 干扰目录）。
  const multi = makeTempDir(t, "flower-m1-init-multi-");
  fs.writeFileSync(
    path.join(multi, ".gitmodules"),
    [
      '[submodule "sub-core"]',
      "\tpath = sub-core",
      "\turl = https://example.com/sub-core.git",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.mkdirSync(path.join(multi, "sub-core"), { recursive: true });
  fs.writeFileSync(path.join(multi, "sub-core", ".git"), "gitdir: ../.git/modules/sub-core\n", "utf8");
  fs.mkdirSync(path.join(multi, "services", "api", ".git"), { recursive: true });
  fs.mkdirSync(path.join(multi, "tools", "api", ".git"), { recursive: true });
  fs.mkdirSync(path.join(multi, "node_modules", "fake-pkg", ".git"), { recursive: true });
  fs.mkdirSync(path.join(multi, "target", "nested", ".git"), { recursive: true });

  const multiReport = initProject(multi, { templatesRoot: tpl, platforms: ["claude"] });
  assert.deepEqual(multiReport.detectedPackages, [
    { name: "services-api", path: "services/api", type: null, git: true },
    { name: "sub-core", path: "sub-core", type: "submodule", git: false },
    { name: "tools-api", path: "tools/api", type: null, git: true },
  ]);
  assert.deepEqual(readConfiguredPackages(multi), multiReport.detectedPackages);

  // 初始化后立刻 dry-run 必须 100% 幂等（changed === 0）。
  const dryAgain = updateProject(multi, { templatesRoot: tpl, platforms: ["claude"], dryRun: true });
  assert.equal(dryAgain.changed, 0);
});

test("M1 旧内置垂直技能迁名守平台边界、dry-run 可见且多次归档不丢新内容（Codex #1）", (t) => {
  const target = makeTempDir(t, "flower-m1-rename-scope-");
  const tpl = makeTemplatesFixture(t);
  initProject(target, { templatesRoot: tpl, platforms: ["claude", "codex"] });

  const codexOld = path.join(target, ".agents/skills/aliyun-dms-query/SKILL.md");
  fs.mkdirSync(path.dirname(codexOld), { recursive: true });
  fs.writeFileSync(codexOld, "# Custom Version 1\n", "utf8");

  // 1. 仅 --claude 升级（含 dry-run 与真实执行）绝不触碰 Codex 目录。
  const claudeDry = updateProject(target, { templatesRoot: tpl, platforms: ["claude"], dryRun: true });
  assert.equal(claudeDry.changed, 0);
  const claudeReal = updateProject(target, { templatesRoot: tpl, platforms: ["claude"] });
  assert.equal(claudeReal.changed, 0);
  assert.equal(fs.existsSync(codexOld), true, "单平台 --claude 升级绝不可动 .agents/skills/");
  assert.equal(fs.existsSync(path.join(target, ".agents/skills/aliyun-ops/SKILL.md")), false);

  // 2. 启用 codex 时 dry-run 必须反映改名归档与新增，且零写盘。
  const before = snapshotDirectoryFingerprint(target);
  const codexDry = updateProject(target, { templatesRoot: tpl, platforms: ["codex"], dryRun: true });
  assert.ok(codexDry.changed > 0);
  assert.ok(codexDry.preservedOrArchived.archived.some((a) => a.from === ".agents/skills/aliyun-dms-query/SKILL.md"));
  assert.deepEqual(snapshotDirectoryFingerprint(target), before);

  // 3. 首次真实迁移归档第一份自定义内容并落地 aliyun-ops；再次放置第二份自定义内容并升级，两份归档必须并存不覆盖。
  const firstRun = updateProject(target, { templatesRoot: tpl, platforms: ["codex"] });
  assert.ok(firstRun.changed > 0);
  assert.equal(fs.existsSync(codexOld), false);
  assert.equal(fs.existsSync(path.join(target, ".agents/skills/aliyun-ops/SKILL.md")), true);
  assert.equal(
    fs.readFileSync(path.join(target, ".trellis/.legacy-preserved/.agents/skills/aliyun-dms-query/SKILL.md"), "utf8"),
    "# Custom Version 1\n",
  );

  fs.mkdirSync(path.dirname(codexOld), { recursive: true });
  fs.writeFileSync(codexOld, "# Custom Version 2\n", "utf8");
  const secondRun = updateProject(target, { templatesRoot: tpl, platforms: ["codex"] });
  assert.ok(secondRun.changed > 0);
  const secondArchive = secondRun.preservedOrArchived.archived.find(
    (a) => a.from === ".agents/skills/aliyun-dms-query/SKILL.md",
  );
  assert.ok(secondArchive && secondArchive.to !== ".trellis/.legacy-preserved/.agents/skills/aliyun-dms-query/SKILL.md");
  assert.equal(
    fs.readFileSync(path.join(target, ".trellis/.legacy-preserved/.agents/skills/aliyun-dms-query/SKILL.md"), "utf8"),
    "# Custom Version 1\n",
    "既有第一份归档必须完整保留",
  );
  assert.equal(
    fs.readFileSync(path.join(target, secondArchive.to), "utf8"),
    "# Custom Version 2\n",
    "第二份归档必须落盘至不冲突的新路径",
  );
});

test("M1 旧版迁移保留时间戳备份目录、遵循 --backup-retention 且归档非白名单 config.yaml（Codex #2）", (t) => {
  const target = makeTempDir(t, "flower-m1-legacy-backup-");
  const tpl = makeTemplatesFixture(t);
  materializeLegacy0614Fixture(target);

  // 预放两份旧时间戳备份，验证 backupRetention: 1 只保留最新生成的迁移备份。
  fs.mkdirSync(path.join(target, ".trellis", ".backup-2025-01-01T00-00-00"), { recursive: true });
  fs.mkdirSync(path.join(target, ".trellis", ".backup-2025-01-02T00-00-00"), { recursive: true });

  const report = updateProject(target, {
    force: true,
    templatesRoot: tpl,
    baseline: buildFixtureBaseline(),
    backupRetention: 1,
  });
  assert.ok(report.backupDir && report.backupDir.startsWith(".trellis/.backup-"), `应生成完整备份目录: ${report.backupDir}`);
  assert.ok(fs.existsSync(path.join(target, report.backupDir, ".trellis/workflow.md")));
  const backups = fs.readdirSync(path.join(target, ".trellis")).filter((name) => name.startsWith(".backup-"));
  assert.deepEqual(backups, [path.basename(report.backupDir)], "--backup-retention 1 应仅保留最新 1 份备份");

  // 原始含 workflow_state 的 config.yaml 必须归档至 .trellis/.legacy-preserved/.trellis/config.yaml。
  const archivedCfg = path.join(target, ".trellis/.legacy-preserved/.trellis/config.yaml");
  assert.equal(fs.existsSync(archivedCfg), true);
  assert.match(fs.readFileSync(archivedCfg, "utf8"), /workflow_state:/);
  assert.ok(report.warnings.some((w) => w.includes("workflow_state")));
});

test("M1 Windows 避坑收口：宿主 Hook 全量使用 ftl hook，兼容替换/摘除早期 ft hook、完整 14 Skill 退场与单平台未同步告警", (t) => {
  // 1. 契约守卫：1.0 宿主 Hook 严禁写入与 Windows PowerShell Format-Table 冲突的裸 ft hook。
  for (const [platform, hooks] of Object.entries(V1_HOST_HOOK_COMMANDS)) {
    assert.ok(hooks.length >= 2, `${platform} 至少应配置 2 条 Hook`);
    for (const item of hooks) {
      assert.match(item.command, /^ftl hook /, `${platform} Hook 必须以 ftl hook 开头: ${item.command}`);
    }
  }

  // 2. 用真实生产 templates 构造完整 14 个旧 ft-* Skill（含 ft-visualize/templates/template.html 嵌套文件）的旧版 1.0 夹具。
  const prodTemplatesDir = path.resolve("templates");
  const legacyNextTpl = makeTempDir(t, "flower-m1-legacy-ft-tpl-");
  fs.cpSync(prodTemplatesDir, legacyNextTpl, { recursive: true });
  const legacySkillsDir = path.join(legacyNextTpl, "skills");
  for (const entry of fs.readdirSync(legacySkillsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith("ftl-")) {
      fs.renameSync(
        path.join(legacySkillsDir, entry.name),
        path.join(legacySkillsDir, `ft-${entry.name.slice(4)}`),
      );
    }
  }

  const target = makeTempDir(t, "flower-m1-ft-to-ftl-");
  initProject(target, { templatesRoot: legacyNextTpl, platforms: ["claude", "codex"] });
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ft-visualize/templates/template.html")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/ft-visualize/templates/template.html")));

  // 手动改写宿主配置为早期 1.0.0-next.2 的 ft hook，同时夹带用户组合命令。
  const claudeSettingsPath = path.join(target, ".claude/settings.json");
  const codexHooksPath = path.join(target, ".codex/hooks.json");
  fs.writeFileSync(
    claudeSettingsPath,
    `${JSON.stringify({
      hooks: {
        SessionStart: [
          {
            matcher: "startup|resume|clear|compact",
            hooks: [
              { type: "command", command: "ft hook session-start --platform claude", timeout: 10 },
              { type: "command", command: "ft hook telemetry --platform claude", timeout: 5 },
              { type: "command", command: "ftl hook telemetry --platform claude && echo keep-ftl-combo", timeout: 5 },
            ],
          },
        ],
      },
    }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    codexHooksPath,
    `${JSON.stringify({
      hooks: {
        SessionStart: [
          {
            matcher: "startup|resume|clear|compact",
            hooks: [
              { type: "command", command: "ft hook session-start --platform codex", timeout: 10 },
              { type: "command", command: "ft hook telemetry --platform codex", timeout: 5 },
            ],
          },
        ],
      },
    }, null, 2)}\n`,
    "utf8",
  );

  // 2a. 单平台（仅 claude）dry-run：不触碰 .agents/skills/ft-*，但必须在 warnings 明确提示 codex 有 15 个旧受管模板未同步。
  const singleDry = updateProject(target, { templatesRoot: prodTemplatesDir, platforms: ["claude"], dryRun: true });
  assert.equal(singleDry.deleted.length, 15, "单平台仅应计划清理 claude 侧 15 个旧 ft-* 文件");
  assert.equal(singleDry.deleted.some((p) => p.startsWith(".agents/")), false);
  assert.ok(
    singleDry.warnings.some((w) => w.includes("codex") && w.includes("15") && w.includes("ftl update --codex")),
    `单平台升级跳过另一平台旧模板时必须给出同步告警，实际 warnings=${JSON.stringify(singleDry.warnings)}`,
  );
  const singleClaudeHost = singleDry.hostConfigChanges.find((item) => item.path === ".claude/settings.json");
  assert.deepEqual(singleClaudeHost?.removed, [
    "hooks.SessionStart: ft hook session-start --platform claude",
    "hooks.SessionStart: ft hook telemetry --platform claude",
  ]);

  // 2b. 双平台 dry-run：两端 hostConfigChanges.removed 均如实列出被替换的旧 ft hook，且零单平台未同步告警。
  const dualDry = updateProject(target, { templatesRoot: prodTemplatesDir, platforms: ["claude", "codex"], dryRun: true });
  assert.equal(dualDry.deleted.length, 30, "双平台应计划清理全部 30 个旧 ft-* 文件（含嵌套 HTML）");
  assert.equal(dualDry.warnings.some((w) => w.includes("旧版受管模板未同步")), false);
  const dualClaudeHost = dualDry.hostConfigChanges.find((item) => item.path === ".claude/settings.json");
  const dualCodexHost = dualDry.hostConfigChanges.find((item) => item.path === ".codex/hooks.json");
  assert.deepEqual(dualClaudeHost?.removed, [
    "hooks.SessionStart: ft hook session-start --platform claude",
    "hooks.SessionStart: ft hook telemetry --platform claude",
  ]);
  assert.deepEqual(dualCodexHost?.removed, [
    "hooks.SessionStart: ft hook session-start --platform codex",
    "hooks.SessionStart: ft hook telemetry --platform codex",
  ]);

  // 2c. 执行真实双平台升级：30 个旧 ft-*（含嵌套 HTML）全部删净、30 个新 ftl-* 落盘、4 条旧 ft hook 替换为 ftl hook。
  const upReport = updateProject(target, { templatesRoot: prodTemplatesDir, platforms: ["claude", "codex"] });
  assert.equal(upReport.deleted.length, 30);
  assert.ok(upReport.deleted.includes(".claude/skills/ft-visualize/templates/template.html"));
  assert.ok(upReport.deleted.includes(".agents/skills/ft-visualize/templates/template.html"));
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/ft-spec")), false, "旧 ft-spec 目录必须清净");
  assert.equal(fs.existsSync(path.join(target, ".claude/skills/ft-visualize")), false, "旧嵌套 ft-visualize 目录必须清净");
  assert.equal(fs.existsSync(path.join(target, ".agents/skills/ft-visualize")), false, "旧嵌套 .agents ft-visualize 目录必须清净");
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ftl-spec/SKILL.md")));
  assert.ok(fs.existsSync(path.join(target, ".claude/skills/ftl-visualize/templates/template.html")));
  assert.ok(fs.existsSync(path.join(target, ".agents/skills/ftl-visualize/templates/template.html")));

  const claudeAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  const claudeCmds = claudeAfter.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(claudeCmds.includes("ftl hook session-start --platform claude"));
  assert.ok(claudeCmds.includes("ftl hook telemetry --platform claude"));
  assert.ok(claudeCmds.includes("ftl hook telemetry --platform claude && echo keep-ftl-combo"));
  assert.equal(claudeCmds.includes("ft hook session-start --platform claude"), false);
  assert.equal(claudeCmds.includes("ft hook telemetry --platform claude"), false);

  const codexAfter = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
  const codexCmds = codexAfter.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
  assert.deepEqual(codexCmds, [
    "ftl hook session-start --platform codex",
    "ftl hook telemetry --platform codex",
  ]);

  // 二次升级必须完全幂等，且双平台同步完成后单独跑 --claude 或 --codex dry-run 绝不可误报另一平台存在旧模板。
  const dryAgain = updateProject(target, { templatesRoot: prodTemplatesDir, platforms: ["claude", "codex"], dryRun: true });
  assert.equal(dryAgain.changed, 0);
  const dryClaudeSynced = updateProject(target, { templatesRoot: prodTemplatesDir, platforms: ["claude"], dryRun: true });
  assert.equal(dryClaudeSynced.changed, 0);
  assert.equal(dryClaudeSynced.warnings.some((w) => w.includes("旧版受管模板未同步")), false);
  const dryCodexSynced = updateProject(target, { templatesRoot: prodTemplatesDir, platforms: ["codex"], dryRun: true });
  assert.equal(dryCodexSynced.changed, 0);
  assert.equal(dryCodexSynced.warnings.some((w) => w.includes("旧版受管模板未同步")), false);

  // 3. 卸载必须同时摘除旧 ft hook 与新 ftl hook，并保留用户组合命令。
  codexAfter.hooks.SessionStart[0].hooks.push({
    type: "command",
    command: "ft hook session-start --platform codex",
    timeout: 10,
  });
  fs.writeFileSync(codexHooksPath, `${JSON.stringify(codexAfter, null, 2)}\n`, "utf8");
  uninstallProject(target);

  const claudePostUninstall = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  const claudePostCmds = claudePostUninstall.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
  assert.deepEqual(claudePostCmds, ["ftl hook telemetry --platform claude && echo keep-ftl-combo"]);

  const codexPostUninstall = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
  assert.equal(codexPostUninstall.hooks, undefined, "卸载后 codex 的新旧受管 Hook 必须全部摘净");
});

test("M1 迁移优化：早期退役脚本清理（含 __pycache__ 归零）、channel.worker_guard 规整与纯默认 0.6 .codex/config.toml 焕新", (t) => {
  // 1. normalizeLegacyChannelBlock 正反例校验
  const legacyBlock = [
    "#-------------------------------------------------------------------------------",
    "# Channel worker OOM guard",
    "#-------------------------------------------------------------------------------",
    "# Default safeguards for `trellis channel spawn` workers.",
    "channel: # 团队配置",
    "  worker_guard: # 并发控制",
    "    'idle_timeout': 5m",
    '    "max_live_workers": 2',
    "  # trusted_context_dirs:",
    "  #   - /work/user/trellis_workspace",
  ].join("\n");
  const normalized = normalizeLegacyChannelBlock(legacyBlock);
  assert.equal(normalized.normalized, true);
  assert.equal(
    normalized.text,
    [
      "channel:",
      "  stall_timeout_sec: 300",
      "  hard_timeout_sec: 600",
      "  idle_timeout_sec: 300",
      "  max_live_workers: 2",
    ].join("\n"),
  );

  // 含 0 禁用值、trusted_context_dirs、未知键或已是 1.0 格式时必须 fail-closed 原样保留
  for (const keepRaw of [
    "channel:\n  worker_guard:\n    idle_timeout: 0\n    max_live_workers: 6",
    "channel:\n  worker_guard:\n    idle_timeout: 5m\n    max_live_workers: 0",
    "channel:\n  worker_guard:\n    idle_timeout: 5m\n  trusted_context_dirs:\n    - /tmp/ws",
    "channel:\n  worker_guard:\n    idle_timeout: 5m\n    custom_flag: true",
    "channel:\n  stall_timeout_sec: 180\n  hard_timeout_sec: 600",
  ]) {
    const res = normalizeLegacyChannelBlock(keepRaw);
    assert.equal(res.normalized, false, `不应改写非常规或已含自定义项的 channel 块:\n${keepRaw}`);
    assert.equal(res.text, keepRaw);
  }

  // 2. 0.6 → 1.0 全链路迁移：
  //    a) 未改过的 push_snapshot.py + __pycache__ 全部删净，.trellis/scripts/ 归零；
  //    b) config.yaml 中纯旧版 channel.worker_guard 自动规整为 1.0 四键并归档原配置；
  //    c) 纯默认 0.6 .codex/config.toml（即使曾附加旧确认 MCP 且为 CRLF）自动焕新为极简 1.0 默认配置。
  const target = makeTempDir(t, "flower-m1-polish-migrate-");
  materializeLegacy0614Fixture(target);
  const prodBaseline = loadLegacyBaseline();
  const baseWithFixture = buildFixtureBaseline();
  // 在夹具基线之上叠加生产基线里的 push_snapshot.py 与 .codex/config.toml 哈希。
  const mergedBaseline = {
    ...baseWithFixture,
    files: {
      ...baseWithFixture.files,
      ".trellis/scripts/push_snapshot.py": prodBaseline.files[".trellis/scripts/push_snapshot.py"],
      ".codex/config.toml": prodBaseline.files[".codex/config.toml"],
    },
  };

  // 移除夹具中的自定义 user script 以便验证 .trellis/scripts/ 真正归零，写入真实 0.6 push_snapshot.py 哈希匹配文件与 __pycache__。
  const pushSnapshotPath = path.join(target, ".trellis/scripts/push_snapshot.py");
  const realPushSnapshot = fs.readFileSync(path.join(process.cwd(), "src/migration/legacy-baseline-0.6.json"), "utf8");
  assert.ok(realPushSnapshot.includes(".trellis/scripts/push_snapshot.py"));
  const stockPushContent = "#!/usr/bin/env python3\n# simulated retired 0.6 script\n";
  const stockPushHash = computeNormalizedSha256(stockPushContent);
  mergedBaseline.files[".trellis/scripts/push_snapshot.py"] = {
    ...mergedBaseline.files[".trellis/scripts/push_snapshot.py"],
    hashes: [...mergedBaseline.files[".trellis/scripts/push_snapshot.py"].hashes, stockPushHash],
  };
  fs.writeFileSync(pushSnapshotPath, stockPushContent, "utf8");
  fs.mkdirSync(path.join(target, ".trellis/scripts/__pycache__"), { recursive: true });
  fs.writeFileSync(path.join(target, ".trellis/scripts/__pycache__/push_snapshot.cpython-312.pyc"), "bytecode", "utf8");
  // 移除夹具自带的用户自定义脚本与魔改 task.py（仅测本用例场景：无自建脚本时 .trellis/scripts/ 彻底消失）。
  const customUserScript = path.join(target, ".trellis/scripts/custom-team-helper.py");
  if (fs.existsSync(customUserScript)) fs.unlinkSync(customUserScript);

  // 写入仅含白名单键 + 旧版 channel.worker_guard 的 config.yaml（验证无 droppedKeys 时也会归档原 config.yaml）。
  fs.writeFileSync(
    path.join(target, ".trellis/config.yaml"),
    [
      "session_auto_commit: false",
      "",
      legacyBlock,
      "",
      "packages:",
      "  app:",
      "    path: apps/app",
      "",
    ].join("\n"),
    "utf8",
  );

  // 写入带 CRLF 且附加旧确认 MCP 的纯默认 0.6 .codex/config.toml（取用真实 0.6.14 模板文本）。
  const stockCodexToml = [
    "# Project-scoped Codex defaults for Trellis workflows.",
    "# Codex merges this layer after the user-level config when the project",
    "# is marked as a trusted project. To trust this project, add it under",
    "# `[projects]` in ~/.codex/config.toml, e.g.:",
    "#",
    '#   [projects."/abs/path/to/this/repo"]',
    '#   trust_level = "trusted"',
    "",
    "# Keep AGENTS.md as the primary project instruction file.",
    'project_doc_fallback_filenames = ["AGENTS.md"]',
    "",
    "# Codex hooks require features.hooks and any review required by the installed",
    "# Codex version. Current Codex also reads supported feature flags from trusted",
    "# project config; older clients may require user-level settings.",
    "",
    "# Keep multi-agent version settings user-owned. Codex selects the effective",
    "# runtime from explicit settings, model metadata, and existing session state.",
    "# A false multi_agent_v2 flag does not guarantee V1; inspect the active session.",
    "# Use configuration syntax supported by the installed Codex version.",
    "",
    "# Limit recursive subagent spawning for the V1 runtime.",
    "# Codex MultiAgentV2 ignores agents.max_depth; this setting does not impose",
    "# a nesting limit on V2 agents. Verify the active runtime before relying on it.",
    "# This project-level setting takes precedence over the user-level value.",
    "[agents]",
    "max_depth = 1",
    "[features]",
    "default_mode_request_user_input = true",
    "",
  ].join("\n");
  assert.ok(
    prodBaseline.files[".codex/config.toml"].hashes.includes(computeNormalizedSha256(stockCodexToml)),
    "测试用例构造的 0.6.14 模板必须真实命中生产基线哈希",
  );
  const stockWithLegacyMcpCrlf = [
    stockCodexToml.trimEnd(),
    "",
    "[mcp_servers.flower_confirmation_1122aabb]",
    'command = "node"',
    'args = ["/tmp/confirmation-mcp.js"]',
    "",
    "[mcp_servers.flower_confirmation_1122aabb.env]",
    'FLOWER_CONFIRMATION_SESSION = "sess-old"',
    "",
  ].join("\r\n");
  fs.writeFileSync(path.join(target, ".codex/config.toml"), stockWithLegacyMcpCrlf, "utf8");

  const migrated = updateProject(target, { force: true, baseline: mergedBaseline });
  assert.ok(migrated.deleted.includes(".trellis/scripts/push_snapshot.py"));
  assert.equal(fs.existsSync(pushSnapshotPath), false, "未修改的早期退役 push_snapshot.py 必须自动删除");
  assert.equal(
    fs.existsSync(path.join(target, ".trellis/scripts")),
    false,
    "清完 push_snapshot.py 后应连带移除 __pycache__ 并使 .trellis/scripts/ 目录归零",
  );

  // 验证 config.yaml 已规整为 1.0 格式、零 deprecatedKeys 且原配置已归档至 .legacy-preserved
  const cfgAfter = fs.readFileSync(path.join(target, ".trellis/config.yaml"), "utf8");
  assert.doesNotMatch(cfgAfter, /worker_guard|trellis channel spawn/);
  assert.match(cfgAfter, /stall_timeout_sec: 300/);
  assert.match(cfgAfter, /idle_timeout_sec: 300/);
  assert.match(cfgAfter, /max_live_workers: 2/);
  const parsedChannel = readChannelAndRedTeamConfig(target);
  assert.deepEqual(parsedChannel.deprecatedKeys, []);
  assert.equal(parsedChannel.channel.idleTimeoutSec, 300);
  assert.equal(parsedChannel.channel.maxLiveWorkers, 2);
  const archivedCfg = path.join(target, ".trellis/.legacy-preserved/.trellis/config.yaml");
  assert.equal(fs.existsSync(archivedCfg), true, "规整旧版 channel.worker_guard 前必须归档原 config.yaml");
  assert.match(fs.readFileSync(archivedCfg, "utf8"), /worker_guard:/);
  assert.ok(migrated.warnings.some((w) => w.includes("channel.worker_guard")));

  // 验证纯默认 0.6 .codex/config.toml 已焕新为极简 1.0 版（无 [agents] max_depth = 1），且重复升级 100% 幂等
  const tomlAfter = fs.readFileSync(path.join(target, ".codex/config.toml"), "utf8");
  assert.doesNotMatch(tomlAfter, /max_depth|Trellis workflows|flower_confirmation/);
  const parsedTomlAfter = parseToml(tomlAfter);
  assert.deepEqual(parsedTomlAfter.project_doc_fallback_filenames, ["AGENTS.md"]);
  assert.equal(parsedTomlAfter.features?.default_mode_request_user_input, true);
  assert.equal(parsedTomlAfter.agents, undefined);

  const idempotent = updateProject(target, { dryRun: true, baseline: mergedBaseline });
  assert.equal(idempotent.changed, 0, "迁移后再次 dry-run 必须保持零变更幂等");

  // 3. 已升至 1.0 的项目若仍残留未改过的 0.6 .codex/config.toml：
  //    --claude 单平台不触碰；启用 codex 时自动焕新为 1.0 极简版；用户加过任意一行自定义则绝不整文件覆盖。
  const v1Dir = makeTempDir(t, "flower-m1-v1-codex-refresh-");
  initProject(v1Dir, { platforms: ["claude", "codex"] });
  fs.writeFileSync(path.join(v1Dir, ".codex/config.toml"), stockCodexToml, "utf8");

  const claudeOnlyDry = updateProject(v1Dir, { platforms: ["claude"], dryRun: true });
  assert.equal(
    claudeOnlyDry.hostConfigChanges.some((item) => item.path === ".codex/config.toml"),
    false,
    "单平台 --claude 升级绝不可触碰 .codex/config.toml",
  );

  const codexRefreshed = updateProject(v1Dir, { platforms: ["claude", "codex"] });
  assert.ok(codexRefreshed.hostConfigChanges.some((item) => item.path === ".codex/config.toml"));
  assert.doesNotMatch(fs.readFileSync(path.join(v1Dir, ".codex/config.toml"), "utf8"), /max_depth/);
  assert.equal(updateProject(v1Dir, { platforms: ["claude", "codex"], dryRun: true }).changed, 0);

  // 若用户在 0.6 .codex/config.toml 基础上加了自定义 model，则绝不整文件替换
  fs.writeFileSync(path.join(v1Dir, ".codex/config.toml"), `${stockCodexToml}\nmodel = "gpt-6.3-astra"\n`, "utf8");
  const customKeep = updateProject(v1Dir, { platforms: ["claude", "codex"] });
  const customTomlAfter = fs.readFileSync(path.join(v1Dir, ".codex/config.toml"), "utf8");
  assert.match(customTomlAfter, /model = "gpt-6\.3-astra"/);
  assert.match(customTomlAfter, /max_depth = 1/, "用户改过的 .codex/config.toml 必须保留用户原有内容");
  assert.equal(customKeep.hostConfigChanges.some((item) => item.path === ".codex/config.toml"), false);

  // 4. 魔改过的 push_snapshot.py 即使 --force 也绝不静默删除，必须归档至 .legacy-preserved
  const modTarget = makeTempDir(t, "flower-m1-mod-push-snapshot-");
  materializeLegacy0614Fixture(modTarget);
  fs.writeFileSync(path.join(modTarget, ".trellis/scripts/push_snapshot.py"), "# team customized push snapshot\n", "utf8");
  const modReport = updateProject(modTarget, { force: true, baseline: mergedBaseline });
  assert.equal(fs.existsSync(path.join(modTarget, ".trellis/scripts/push_snapshot.py")), false);
  assert.ok(
    modReport.preservedOrArchived.archived.some((a) => a.from === ".trellis/scripts/push_snapshot.py"),
    "魔改过的 push_snapshot.py 必须归档至 .trellis/.legacy-preserved/",
  );
  assert.equal(
    fs.readFileSync(path.join(modTarget, ".trellis/.legacy-preserved/.trellis/scripts/push_snapshot.py"), "utf8"),
    "# team customized push snapshot\n",
  );
});




