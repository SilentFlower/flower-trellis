import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import {
  hashNormalizedLf,
  loadLegacy0614ScenarioManifest,
  loadLegacy0614Snapshot,
  loadLegacyBaseline,
  lookupLegacyBaselineEntry,
  materializeLegacy0614Fixture,
} from "../helpers/migration-0614-fixture.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TRELLIS_CLI = path.join(ROOT, "node_modules", "@mindfoldhq", "trellis", "bin", "trellis.js");
const INVENTORY_DOC = path.join(ROOT, "doc", "v1.0-module-inventory.md");
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const IMPORT_RE = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|import\s*\(|require(?:\.resolve)?\s*\()\s*["']([^"']+)["']/g;

/**
 * 创建测试结束时自动回收的临时目录。
 *
 * @param {import("node:test").TestContext} t 测试上下文
 * @param {string} prefix 目录前缀
 * @returns {string} 临时目录路径
 */
function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 递归列出目录内所有非缓存文件的 POSIX 相对路径。
 *
 * @param {string} root 根目录
 * @param {string} [base] 基准路径
 * @returns {string[]} 排序后的相对路径列表
 */
function listFiles(root, base = root) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "__pycache__") continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, base));
    } else if (entry.isFile() && !entry.name.endsWith(".pyc")) {
      out.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return out.sort();
}

test("M0 冻结基线清单完整覆盖旧 Skill/old 回退/worktree/4 Subagent/Hook/scripts 与宿主所有权规则", () => {
  const baseline = loadLegacyBaseline();
  assert.equal(baseline.schemaVersion, 1);
  assert.equal(baseline.frozenFrom.flowerVersion, "0.6.14");
  assert.equal(baseline.frozenFrom.upstreamTrellisVersion, "0.6.14");
  assert.deepEqual(baseline.retiredBuiltinPlugins, ["flower/skill-garden"]);

  // 1. 所有 files 与 skills 项都必须带非空、合法的 sha256 哈希。
  for (const [bucketName, bucket] of [
    ["files", baseline.files],
    ["skills.claude", baseline.skills.claude],
    ["skills.agents", baseline.skills.agents],
  ]) {
    assert.ok(Object.keys(bucket).length > 0, `${bucketName} 不能为空`);
    for (const [rel, entry] of Object.entries(bucket)) {
      assert.ok(Array.isArray(entry.hashes) && entry.hashes.length > 0, `${bucketName}:${rel} 缺少哈希`);
      for (const h of entry.hashes) {
        assert.match(h, SHA256_RE, `${bucketName}:${rel} 哈希格式非法: ${h}`);
      }
    }
  }

  // 2. 所有标记 surgical-clean 的宿主文件都必须在 hostConfigCleanupRules 中存在对应规则。
  for (const [rel, entry] of Object.entries(baseline.files)) {
    if (entry.actionOnUnmodified === "surgical-clean") {
      assert.ok(
        Object.prototype.hasOwnProperty.call(baseline.hostConfigCleanupRules, rel),
        `surgical-clean 文件缺少 hostConfigCleanupRules 定义: ${rel}`,
      );
    }
  }

  // 3. 确认 MCP/Marketplace/Hook 清理规则必须携带完整结构化所有权谓词，不能仅靠名称正则。
  const mcpRule = baseline.hostConfigCleanupRules[".mcp.json"];
  assert.ok(mcpRule.legacyMcpOwnership.allowedKeys.includes("command"));
  assert.deepEqual(mcpRule.legacyMcpOwnership.requiredKeys, ["command", "args", "env"]);
  assert.equal(mcpRule.legacyMcpOwnership.argsLength, 1);
  assert.deepEqual(mcpRule.legacyMcpOwnership.envExactKeys, ["FLOWER_CONFIRMATION_SESSION"]);
  assert.equal(mcpRule.legacyMcpOwnership.envValueType, "nonEmptyString");
  assert.equal(mcpRule.preserveIfJsonNotLosslesslyRewritable, true);

  const claudeRule = baseline.hostConfigCleanupRules[".claude/settings.json"];
  assert.equal(claudeRule.legacyConfirmHookOwnership.exactHookDeepEqual, true);
  assert.deepEqual(claudeRule.legacyConfirmHookOwnership.groupAllowedKeys, ["matcher", "hooks"]);
  assert.deepEqual(claudeRule.legacyConfirmHookOwnership.events.PreToolUse.exactHook, {
    type: "command",
    command: "ftl confirm hook",
    timeout: 2,
    if: "Bash(ftl confirm *)",
  });
  assert.equal(claudeRule.legacyMarketplaceOwnership.sourceType, "directory");
  assert.equal(claudeRule.legacyMarketplaceOwnership.pluginKeyPrefix, "flower-confirmation@");
  assert.equal(claudeRule.legacyMarketplaceOwnership.requiresEnabledPluginBoolean, true);
  assert.equal(claudeRule.preserveIfJsonNotLosslesslyRewritable, true);

  const codexTomlRule = baseline.hostConfigCleanupRules[".codex/config.toml"];
  assert.equal(codexTomlRule.legacyMcpOwnership.envValueType, "nonEmptyString");
  assert.equal(codexTomlRule.removeEnvRequiresValueEqualsRemovedMcpSession, true);
  assert.equal(codexTomlRule.removeEnvOnlyIfUnreferencedByRetainedMcpServers, true);

  // 4. 历史备份路径与元数据处置必须与源码真实路径一致。
  assert.ok(baseline.legacyMetadataFiles.includes(".trellis/workflow.md.bak"));
  assert.ok(baseline.legacyMetadataFiles.includes(".trellis/.backup-flower"));
  assert.equal(baseline.legacyMetadataFiles.includes(".trellis/workflow.md.flower-bak"), false);
  assert.equal(baseline.managedMetadataDispositions[".trellis/.template-hashes.json"], "replace-with-1.0-hashes");
  assert.equal(baseline.managedMetadataDispositions[".trellis/.version"], "update-to-1.0.0");
  assert.ok(
    baseline.files[".trellis/workflow.md"].sources.includes("enhancements-0.5-injected"),
    ".trellis/workflow.md 必须覆盖 0.5 注入态哈希",
  );

  // 5. 关键历史项点检（含 old 变体 Claude 回退投影、18 平台 trellis-worktree、旧 .pi/skills 根与 4 Subagent）。
  const mustExist = [
    ".claude/agents/trellis-implement.md",
    ".claude/agents/trellis-check.md",
    ".claude/agents/trellis-check-all.md",
    ".claude/agents/trellis-research.md",
    ".codex/agents/trellis-implement.toml",
    ".codex/agents/trellis-check.toml",
    ".codex/agents/trellis-check-all.toml",
    ".codex/agents/trellis-research.toml",
    ".trellis/agents/implement.md",
    ".trellis/agents/check.md",
    ".trellis/agents/check-all.md",
    ".claude/hooks/session-start.py",
    ".claude/hooks/inject-workflow-state.py",
    ".claude/hooks/inject-subagent-context.py",
    ".claude/hooks/statusline.py",
    ".codex/hooks/session-start.py",
    ".codex/hooks/inject-workflow-state.py",
    ".codex/hooks/inject-subagent-context.py",
    ".trellis/scripts/task.py",
    ".trellis/scripts/auto_loop.py",
    ".trellis/scripts/maven_verify.py",
    ".trellis/scripts/flower_session_start.py",
    ".trellis/scripts/flower_update_hook.py",
    ".trellis/scripts/flower_telemetry_hook.py",
    ".trellis/scripts/flower_confirmation_hook.py",
    ".trellis/scripts/flower_confirmation_runtime/runtime.py",
    ".trellis/scripts/confirmation.py",
    ".trellis/scripts/worktree_setup.py",
    ".claude/skills/trellis-meta/SKILL.md",
    ".claude/skills/trellis-route/SKILL.md",
    ".claude/skills/trellis-analyze-task/SKILL.md",
    ".claude/skills/analyze-task/SKILL.md",
    ".claude/skills/check-all/SKILL.md",
    ".claude/skills/plan-version/SKILL.md",
    ".claude/commands/trellis/analyze-task.md",
    ".agents/skills/trellis-verify-prd/SKILL.md",
    ".cursor/skills/trellis-meta/SKILL.md",
    ".pi/skills/trellis-route/SKILL.md",
    ".reasonix/skills/trellis-implement/SKILL.md",
    ".claude/skills/trellis-worktree/SKILL.md",
    ".agents/skills/trellis-worktree/SKILL.md",
    ".cursor/skills/trellis-worktree/SKILL.md",
    ".pi/skills/trellis-worktree/SKILL.md",
  ];
  for (const rel of mustExist) {
    assert.ok(lookupLegacyBaselineEntry(baseline, rel), `基线缺少关键旧托管路径: ${rel}`);
  }

  // 5b. 已退役 0.6 Skill（trellis-worktree）必须包含 POSIX 与两种 Windows 命令物化共 3 个哈希。
  for (const wtRel of [".claude/skills/trellis-worktree/SKILL.md", ".agents/skills/trellis-worktree/SKILL.md"]) {
    const wtEntry = lookupLegacyBaselineEntry(baseline, wtRel);
    assert.deepEqual(wtEntry.hashes, [
      "sha256:07ff36fec19aa0df8e75827635a560b6994acb4771a833b58c5a41db6e5a9a44",
      "sha256:3a622feb884b23d143b2e945979655b9c172d07e41a358ffaaef1bbec0ff57f1",
      "sha256:4260cf958aa0686ebd95db2c368d2ca13319f5b3d70395dbc8baf360dcebdfe9",
    ], `${wtRel} 必须包含全部 3 个真实命令变体哈希`);
  }

  // 6. 防过度授权：原样复制的文件（Flower Python 资产、confirmation.md、0.5/old Skill）
  //    把 python3 篡改为 python 后，绝不能命中冻结基线哈希。
  const snapshot = loadLegacy0614Snapshot();
  for (const rawCopiedRel of [
    ".trellis/scripts/flower_session_start.py",
    ".trellis/scripts/confirmation.md",
  ]) {
    const rawContent = snapshot.files[rawCopiedRel];
    assert.ok(rawContent.includes("python3"), `${rawCopiedRel} 应包含 python3`);
    const edited = rawContent.replaceAll("python3", "python");
    assert.notEqual(edited, rawContent);
    const entry = lookupLegacyBaselineEntry(baseline, rawCopiedRel);
    assert.equal(
      entry.hashes.includes(hashNormalizedLf(edited)),
      false,
      `篡改原样复制文件 ${rawCopiedRel} 中的 python3 -> python 绝不能命中冻结基线`,
    );
  }
  const legacy05SkillSample = path.join(ROOT, "enhancements", "0.5", ".claude", "skills", "trellis-push", "SKILL.md");
  if (fs.existsSync(legacy05SkillSample)) {
    const text05 = fs.readFileSync(legacy05SkillSample, "utf8");
    if (text05.includes("python3")) {
      const edited05 = text05.replaceAll("python3", "python");
      const entry05 = lookupLegacyBaselineEntry(baseline, ".claude/skills/trellis-push/SKILL.md");
      assert.equal(
        entry05.hashes.includes(hashNormalizedLf(edited05)),
        false,
        "篡改 0.5 原样复制 Skill 中的 python3 -> python 绝不能命中冻结基线",
      );
    }
  }

  // 7. java-maven 提示与 common 6 工具迁移保留。
  assert.equal(lookupLegacyBaselineEntry(baseline, ".trellis/scripts/maven_verify.py")?.pluginHint, "flower/java-maven");
  assert.equal(lookupLegacyBaselineEntry(baseline, ".claude/skills/trellis-maven-verify/SKILL.md")?.pluginHint, "flower/java-maven");
  assert.deepEqual(
    Object.keys(baseline.commonVerticalSkills.skills).sort(),
    ["aliyun-ops", "craft-rpa", "craft-slides", "humanize-writing", "open-idea", "torrent-analyze"],
  );
  for (const [name, spec] of Object.entries(baseline.commonVerticalSkills.skills)) {
    assert.equal(spec.disposition, "transfer-to-builtin-optional-plugin", name);
    assert.ok(Object.keys(spec.claude).length > 0 && Object.keys(spec.agents).length > 0, name);
  }
});

test("M0 离线 0.6.14 回归 fixture 可脱离上游秒级复现全部双平台场景并拦截路径逃逸/软链", (t) => {
  const baseline = loadLegacyBaseline();
  const snapshot = loadLegacy0614Snapshot();
  const scenario = loadLegacy0614ScenarioManifest();
  assert.equal(snapshot.license, "MIT");
  assert.equal(snapshot.fileCount, Object.keys(snapshot.files).length);

  // 1. 常规 LF 物化校验
  const target = makeTempDir(t, "flower-m0-fixture-lf-");
  const result = materializeLegacy0614Fixture(target);
  assert.equal(result.fileCount, snapshot.fileCount);
  assert.equal(fs.readFileSync(path.join(target, ".trellis/.version"), "utf8").trim(), "0.6.14");

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(target, ".claude/settings.json"), "utf8"));
  const codexHooks = JSON.parse(fs.readFileSync(path.join(target, ".codex/hooks.json"), "utf8"));
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(target, ".mcp.json"), "utf8"));
  const codexToml = parseToml(fs.readFileSync(path.join(target, ".codex/config.toml"), "utf8"));
  const pluginsJson = JSON.parse(fs.readFileSync(path.join(target, ".flower/plugins.json"), "utf8"));
  const stateJson = JSON.parse(fs.readFileSync(path.join(target, ".flower/state.json"), "utf8"));
  const templateHashes = JSON.parse(fs.readFileSync(path.join(target, ".trellis/.template-hashes.json"), "utf8")).hashes;

  assert.equal(claudeSettings.env.MY_TEAM_FLAG, "keep-me");
  assert.ok(codexHooks.hooks.SubagentStart.length > 0);
  assert.ok(mcpConfig.mcpServers.flower_confirmation_deadbeef);
  assert.ok(mcpConfig.mcpServers.flower_confirmation_12345678);
  assert.ok(mcpConfig.mcpServers.my_team_db);
  assert.equal(codexToml.model, "gpt-5.4");
  assert.equal(codexToml.profiles.my_custom.approval_policy, "on-request");
  assert.deepEqual(pluginsJson.plugins.map((p) => p.id), ["flower/skill-garden", "acme/custom-plugin"]);

  for (const group of [
    scenario.expectations.mustPreserveUntouched,
    scenario.expectations.mustArchiveToLegacyPreservedEvenWithForce,
    scenario.expectations.mustDeleteUnmodifiedSamples,
    scenario.expectations.realMitBaselineBackedPaths,
  ]) {
    for (const rel of group) {
      assert.ok(fs.existsSync(path.join(target, rel)), `fixture 缺失场景文件: ${rel}`);
    }
  }
  for (const [hostRel, snippets] of Object.entries(scenario.expectations.mustSurgicallyPreserveHostEntries)) {
    const text = fs.readFileSync(path.join(target, hostRel), "utf8");
    for (const snippet of snippets) {
      assert.ok(text.includes(snippet), `fixture 宿主配置 ${hostRel} 缺少自定义内容: ${snippet}`);
    }
  }

  // 3 处用户修改过的旧托管文件必须同时偏离 template-hashes、state 与冻结基线。
  const sgState = stateJson.plugins.find((p) => p.id === "flower/skill-garden");
  const sgPathHash = new Map(sgState.paths.map((p) => [p.path, p.hash]));
  const sgPatchHash = new Map(sgState.patches.map((p) => [p.target, p.resultHash]));
  for (const modRel of scenario.expectations.mustArchiveToLegacyPreservedEvenWithForce) {
    const actualHash = hashNormalizedLf(fs.readFileSync(path.join(target, modRel), "utf8"));
    const baselineEntry = lookupLegacyBaselineEntry(baseline, modRel);
    assert.ok(baselineEntry, `魔改样本应属于旧托管路径: ${modRel}`);
    assert.equal(baselineEntry.hashes.includes(actualHash), false, `魔改样本不应命中冻结基线哈希: ${modRel}`);
    assert.notEqual(`sha256:${templateHashes[modRel]}`, actualHash, `魔改样本不应命中 template-hashes: ${modRel}`);
    assert.notEqual(sgPathHash.get(modRel), actualHash, `魔改样本不应命中 state.paths: ${modRel}`);
    assert.notEqual(sgPatchHash.get(modRel), actualHash, `魔改样本不应命中 state.patches: ${modRel}`);
  }

  // 2. 剥离 .template-hashes.json 与 .flower/state.json + CRLF 物化后，真实 MIT 资产仍直接命中冻结基线。
  const crlfTarget = makeTempDir(t, "flower-m0-fixture-crlf-");
  materializeLegacy0614Fixture(crlfTarget, {
    lineEndings: "crlf",
    stripTemplateHashes: true,
    stripFlowerState: true,
  });
  assert.equal(fs.existsSync(path.join(crlfTarget, ".trellis/.template-hashes.json")), false);
  assert.equal(fs.existsSync(path.join(crlfTarget, ".flower/state.json")), false);
  for (const rel of scenario.expectations.realMitBaselineBackedPaths) {
    const raw = fs.readFileSync(path.join(crlfTarget, rel), "utf8");
    const hash = hashNormalizedLf(raw);
    const entry = lookupLegacyBaselineEntry(baseline, rel);
    assert.ok(entry?.hashes.includes(hash), `无元数据 CRLF 模式下 ${rel} 未命中冻结基线哈希`);
  }

  // 3. 安全边界：物化器必须拒绝路径穿越与父目录软链。
  const safeTarget = makeTempDir(t, "flower-m0-fixture-safe-");
  assert.throws(
    () => materializeLegacy0614Fixture(safeTarget, { snapshotOverride: { files: { "../outside.txt": "escape" } } }),
    /越界段/,
  );
  const outsideDir = makeTempDir(t, "flower-m0-fixture-outside-");
  fs.symlinkSync(outsideDir, path.join(safeTarget, ".trellis"));
  assert.throws(
    () => materializeLegacy0614Fixture(safeTarget, { snapshotOverride: { files: { ".trellis/escaped.txt": "escape" } } }),
    /软链/,
  );
});

test("M0 冻结基线与离线 fixture 与真实 0.6.14 双平台初始化（POSIX 与 Windows python）100% 对齐", async (t) => {
  const applyEnhancementsPath = path.join(ROOT, "src", "lib", "apply-enhancements.js");
  if (!fs.existsSync(TRELLIS_CLI) || !fs.existsSync(applyEnhancementsPath)) {
    t.skip("M2a 移除上游 @mindfoldhq/trellis 或旧强化引擎后跳过实时对照校验");
    return;
  }
  const { applyEnhancements } = await import("../../src/lib/apply-enhancements.js");

  const baseline = loadLegacyBaseline();
  const snapshot = loadLegacy0614Snapshot();
  const nonManagedExact = new Set([
    ".gitattributes",
    ".trellis/.developer",
    ".trellis/.gitignore",
    ".trellis/.template-hashes.json",
    ".trellis/.version",
  ]);
  const nonManagedPrefixes = [".flower/", ".trellis/spec/", ".trellis/tasks/", ".trellis/workspace/"];

  for (const pythonCmd of ["python3", "python"]) {
    const target = makeTempDir(t, `flower-m0-live-0614-${pythonCmd}-`);
    const initResult = spawnSync(
      process.execPath,
      [TRELLIS_CLI, "init", "--claude", "--codex", "--with-statusline", "--yes", "--no-monorepo", "--user", "m0-verify"],
      {
        cwd: target,
        encoding: "utf8",
        env: { ...process.env, FLOWER_NO_TELEMETRY: "1", TRELLIS_PYTHON_CMD: pythonCmd },
        timeout: 90_000,
      },
    );
    assert.equal(initResult.status, 0, initResult.stderr || initResult.stdout);

    const origLog = console.log;
    console.log = () => {};
    try {
      applyEnhancements(target, { variant: "0.6" });
    } finally {
      console.log = origLog;
    }

    const liveFiles = listFiles(target).filter(
      (rel) => !nonManagedExact.has(rel) && !nonManagedPrefixes.some((p) => rel.startsWith(p)),
    );

    for (const rel of liveFiles) {
      if (pythonCmd === "python3") {
        assert.ok(Object.prototype.hasOwnProperty.call(snapshot.files, rel), `离线 fixture 遗漏真实 0.6.14 路径: ${rel}`);
      }
      const entry = lookupLegacyBaselineEntry(baseline, rel);
      assert.ok(entry, `冻结基线遗漏真实 0.6.14 路径 (${pythonCmd}): ${rel}`);
      const content = fs.readFileSync(path.join(target, rel), "utf8");
      const lfHash = hashNormalizedLf(content);
      assert.ok(entry.hashes.includes(lfHash), `冻结基线未命中真实落盘哈希 (${pythonCmd}): ${rel}`);
    }
  }
});

test("M0 模块处置清单无重复、清单 A 零直接依赖上游/清单 C，且在 0.6.14 基线上 100% 覆盖 bin/ 与 src/", () => {
  const markdown = fs.readFileSync(INVENTORY_DOC, "utf8");
  const mainBody = markdown.split("## 附：非 `src/` 仓级清理与迁移清单")[0];
  const sections = mainBody.split(/^## 清单 /m).slice(1);
  assert.equal(sections.length, 3, "doc/v1.0-module-inventory.md 必须包含清单 A/B/C 三个分区");

  const bucketByFile = new Map();
  const duplicates = [];
  for (const sec of sections) {
    const bucket = sec[0];
    for (const match of sec.matchAll(/^\|\s*`((?:bin|src)\/[^`]+)`\s*\|/gm)) {
      const rel = match[1];
      if (bucketByFile.has(rel)) duplicates.push(rel);
      bucketByFile.set(rel, bucket);
    }
  }
  assert.deepEqual(duplicates, [], `清单存在重复路径: ${duplicates.join(", ")}`);

  // 无论处于 M0 还是 M1/M2a，清单 A 中现存的 JS 模块严禁直接导入 @mindfoldhq/trellis、node-pty 或任何清单 C 模块。
  const illegalEdges = [];
  for (const [rel, bucket] of bucketByFile) {
    if (bucket !== "A" || !/\.(m?js|cjs)$/.test(rel)) continue;
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    for (const match of src.matchAll(IMPORT_RE)) {
      const spec = match[1];
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("@mindfoldhq/") || spec === "node-pty") {
        illegalEdges.push(`${rel} -> ${spec}`);
      } else if (spec.startsWith(".")) {
        const resolved = path.normalize(path.join(path.dirname(rel), spec)).split(path.sep).join("/");
        if (bucketByFile.get(resolved) === "C") {
          illegalEdges.push(`${rel} -> ${resolved} (清单 C)`);
        }
      }
    }
  }
  assert.deepEqual(illegalEdges, [], `清单 A 出现非法直接依赖: ${illegalEdges.join("; ")}`);

  // 仅在仍处于 0.6.14 M0 基线（未新增 src/core/ 且尚未删上游）时校验与源码树严格 1:1 相等。
  if (fs.existsSync(TRELLIS_CLI) && !fs.existsSync(path.join(ROOT, "src", "core"))) {
    const actual = [
      ...listFiles(path.join(ROOT, "bin"), ROOT),
      ...listFiles(path.join(ROOT, "src"), ROOT),
    ].sort();
    const missing = actual.filter((f) => !bucketByFile.has(f));
    const extra = [...bucketByFile.keys()].filter((f) => !actual.includes(f));
    assert.deepEqual(missing, [], `doc/v1.0-module-inventory.md 遗漏文件: ${missing.join(", ")}`);
    assert.deepEqual(extra, [], `doc/v1.0-module-inventory.md 包含不存在文件: ${extra.join(", ")}`);
  }
});
