import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  findTrellisProjectRoot,
  readHookStdinJson,
  runSessionStartHook,
  runTelemetryHook,
} from "../../src/core/runtime/hook.js";
import { findProjectSpecs } from "../../src/core/runtime/spec-find.js";
import { lintProjectSpecs } from "../../src/core/runtime/spec-lint.js";
import {
  completeTask,
  createTask,
  getCurrentTask,
  listTasks,
} from "../../src/core/runtime/task.js";
import { readConfiguredPackages } from "../../src/lib/config-preserver.js";
import { flowerVersion } from "../../src/lib/versions.js";
import { materializeLegacy0614Fixture } from "../helpers/migration-0614-fixture.js";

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
    input: options.input ?? "",
    env: {
      ...process.env,
      FLOWER_NO_TELEMETRY: "1",
      ...(options.env || {}),
    },
    timeout: 30_000,
  });
}

test("M1 ft hook session-start 支持 Claude/Codex 双端零 Python 运行、子目录查找与 worktree 边界隔离", async (t) => {
  const outer = makeTempDir(t, "flower-m1-hook-");
  fs.mkdirSync(path.join(outer, ".trellis", "spec", "guides"), { recursive: true });
  fs.mkdirSync(path.join(outer, "packages", "api"), { recursive: true });
  fs.mkdirSync(path.join(outer, ".flower"), { recursive: true });
  fs.writeFileSync(path.join(outer, ".trellis", "spec", "guides", "index.md"), "# Guides\n", "utf8");
  fs.writeFileSync(
    path.join(outer, ".flower", "update-check.tmp"),
    `${JSON.stringify({ lastRemote: { latest: "9.9.9" }, lastStatus: "ok" })}\n`,
    "utf8",
  );
  createTask(outer, { slug: "hook-smoke", title: "Hook Smoke Test", now: new Date("2026-12-15T00:00:00Z") });

  // 1. 真实 CLI 进程从子目录触发（Claude + Codex 双平台），零 Python 输出有效 JSON。
  for (const platform of ["claude", "codex"]) {
    const res = runCli(["hook", "session-start", "--platform", platform], {
      cwd: outer,
      input: JSON.stringify({ cwd: path.join(outer, "packages", "api"), session_id: `sess-${platform}` }),
      env: { TRELLIS_HOOKS: "1", TRELLIS_DISABLE_HOOKS: "0", CLAUDE_NON_INTERACTIVE: "0", CODEX_NON_INTERACTIVE: "0" },
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
    const ctx = parsed.hookSpecificOutput.additionalContext;
    assert.match(ctx, /EnterPlanMode\/ExitPlanMode/);
    assert.match(ctx, /12-15-hook-smoke/);
    assert.match(ctx, /活规范：\.trellis\/spec\/ 共 1 份文档（1 份索引） \[guides\/index\.md\]/);
    assert.match(ctx, /ft spec find/);
    assert.match(ctx, /9\.9\.9/);
  }

  // 1b. 旧缓存 latest 低于当前版本（如 0.6.14）绝不反向提示降级；且尊重 FLOWER_NO_UPDATE_CHECK / skip / snooze / cooldown。
  fs.writeFileSync(
    path.join(outer, ".flower", "update-check.tmp"),
    `${JSON.stringify({ lastRemote: { latest: "0.6.14" }, lastStatus: "ok" })}\n`,
    "utf8",
  );
  const olderHook = runSessionStartHook({ target: outer, env: {} });
  assert.ok(olderHook);
  assert.doesNotMatch(olderHook.hookSpecificOutput.additionalContext, /发现可用更新/);

  fs.writeFileSync(
    path.join(outer, ".flower", "update-check.tmp"),
    `${JSON.stringify({
      lastRemote: { latest: "9.9.9" },
      lastStatus: "ok",
      promptSuppressedKey: "update:latest:9.9.9",
      promptSuppressionReason: "skip",
    })}\n`,
    "utf8",
  );
  assert.doesNotMatch(runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext, /发现可用更新/);

  const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  fs.writeFileSync(
    path.join(outer, ".flower", "update-check.tmp"),
    `${JSON.stringify({
      lastRemote: { latest: "9.9.9" },
      lastStatus: "ok",
      promptSuppressedKey: "update:latest:9.9.9",
      promptSuppressionReason: "snooze",
      promptSuppressedUntil: futureIso,
    })}\n`,
    "utf8",
  );
  assert.doesNotMatch(runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext, /发现可用更新/);

  fs.writeFileSync(
    path.join(outer, ".flower", "update-check.tmp"),
    `${JSON.stringify({ lastRemote: { latest: "9.9.9" }, lastStatus: "ok" })}\n`,
    "utf8",
  );
  assert.doesNotMatch(
    runSessionStartHook({ target: outer, env: { FLOWER_NO_UPDATE_CHECK: "1" } }).hookSpecificOutput.additionalContext,
    /发现可用更新/,
  );

  // 1c. Spec 存在真实病灶（死路径）与未归档已完成任务时，SessionStart 自动在上下文里主动触发清理提示；健康时静默不刷屏。
  const healthyCtx = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(healthyCtx, /活规范：\.trellis\/spec\/ 共 1 份文档（1 份索引） \[guides\/index\.md\] — 健康。/);
  assert.doesNotMatch(healthyCtx, /待清理：/);
  assert.doesNotMatch(healthyCtx, /待归档已完成任务：/);

  fs.writeFileSync(
    path.join(outer, ".trellis", "spec", "guides", "broken.md"),
    "# Broken\n\nSee `src/missing-file.js`.\n",
    "utf8",
  );
  const doneKeep = completeTask(outer, { archive: false, now: new Date("2026-12-15T00:00:00Z") });
  assert.equal(doneKeep.archived, false);
  const alertCtx = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(alertCtx, /待清理：1 处错误、0 处警告（如 guides\/broken\.md）/);
  assert.match(alertCtx, /待归档已完成任务：1 个（12-15-hook-smoke）/);

  // 1d. `.trellis/workflow.md` 单一真相源直注、Plan Mode 禁令去重/兜底、超长 6000 字符截断与仓外软链防泄露。
  const workflowPath = path.join(outer, ".trellis", "workflow.md");
  // 未含 workflow.md 时已有兜底禁令、无 <workflow> 块。
  assert.doesNotMatch(alertCtx, /<workflow>/);
  assert.match(alertCtx, /^内置 Plan Mode 禁令：/m);

  // 标准 1.0 workflow.md（已含 EnterPlanMode 禁令）完整注入且不重复输出顶部兜底行。
  const standardWf = fs.readFileSync(path.join(ROOT, "templates", "workflow.md"), "utf8");
  fs.writeFileSync(workflowPath, standardWf, "utf8");
  const withStdWf = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(withStdWf, /<workflow>\n# Flower Trellis 1\.0 工作流指南/);
  assert.match(withStdWf, /<\/workflow>/);
  assert.match(withStdWf, /EnterPlanMode/);
  assert.doesNotMatch(withStdWf, /^内置 Plan Mode 禁令：/m, "workflow.md 已含 EnterPlanMode 禁令时不应重复拼兜底行");
  assert.doesNotMatch(withStdWf, /\[已截断/);

  // 团队自定义 workflow.md 删除了 EnterPlanMode 禁令时，自动补回顶部兜底行。
  fs.writeFileSync(workflowPath, "# Team Custom Workflow\n\nFollow team steps.\n", "utf8");
  const withCustomWf = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(withCustomWf, /<workflow>\n# Team Custom Workflow/);
  assert.match(withCustomWf, /^内置 Plan Mode 禁令：.*EnterPlanMode\/ExitPlanMode/m);

  // 魔改超大 workflow.md（> 6000 字符）按上限截断并附提示，绝不撑爆宿主单 handler 上限。
  const hugeLines = Array.from({ length: 300 }, (_, i) => `- custom workflow line ${String(i).padStart(3, "0")} padding text`).join("\n");
  fs.writeFileSync(workflowPath, `# Huge Workflow\n\nDo not call EnterPlanMode.\n\n${hugeLines}\n`, "utf8");
  const withHugeWf = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(withHugeWf, /\[已截断 — 请阅读 \.trellis\/workflow\.md 查看完整工作流指南\]/);
  assert.ok(withHugeWf.length < 7500, `截断后总长应受控在宿主安全线内，实际=${withHugeWf.length}`);

  // 软链指向项目外文件时拒绝读取，绝不泄露仓外内容。
  fs.unlinkSync(workflowPath);
  const outsideSecretDir = makeTempDir(t, "flower-m1-hook-secret-");
  const outsideSecretFile = path.join(outsideSecretDir, "secret.md");
  fs.writeFileSync(outsideSecretFile, "TOP_SECRET_OUTSIDE_WORKFLOW\n", "utf8");
  fs.symlinkSync(outsideSecretFile, workflowPath);
  const symlinkCtx = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(symlinkCtx, /TOP_SECRET_OUTSIDE_WORKFLOW/);
  assert.doesNotMatch(symlinkCtx, /<workflow>/);
  assert.match(symlinkCtx, /^内置 Plan Mode 禁令：/m);
  fs.unlinkSync(workflowPath);

  // 对本仓库真实运行 SessionStart：验证完整注入 .trellis/workflow.md 且总字符数远低于 Codex 5000 / Claude 10000 限额。
  const repoHook = runSessionStartHook({ target: ROOT, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(repoHook, /<workflow>\n# Flower Trellis 1\.0 工作流指南/);
  assert.match(repoHook, /动前 3~5 行人话意图预告/);
  assert.doesNotMatch(repoHook, /\[已截断/);
  assert.ok(repoHook.length < 4000, `本仓 SessionStart 注入总字符数应远低于 5000，实际=${repoHook.length}`);

  // 2. 嵌套无 .trellis 的独立 git 仓库 / worktree（.git 文件）必须停在 .git 边界，不穿透到外层 .trellis。
  const nestedWorktree = path.join(outer, "nested-wt");
  fs.mkdirSync(path.join(nestedWorktree, "src"), { recursive: true });
  fs.writeFileSync(path.join(nestedWorktree, ".git"), "gitdir: /tmp/fake-wt\n", "utf8");
  assert.equal(findTrellisProjectRoot(path.join(nestedWorktree, "src")), null);
  assert.equal(
    runSessionStartHook({ cwd: path.join(nestedWorktree, "src"), env: {} }),
    null,
  );

  // 3. TRELLIS_HOOKS=0 / TRELLIS_DISABLE_HOOKS=1 静默跳过。
  assert.equal(runSessionStartHook({ target: outer, env: { TRELLIS_HOOKS: "0" } }), null);
  assert.equal(runSessionStartHook({ target: outer, env: { TRELLIS_DISABLE_HOOKS: "1" } }), null);

  // 4. 打开但不关闭的管道流在短超时内释放，绝不挂起。
  const openPipe = new PassThrough();
  const startedAt = Date.now();
  const stdinResult = await readHookStdinJson(openPipe, 40);
  assert.deepEqual(stdinResult, {});
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(openPipe.listenerCount("data"), 0);
});

test("M1 ft hook telemetry 仅对合法平台入队 v2 遥测，非法平台安全早退且绝不抛错", (t) => {
  const target = makeTempDir(t, "flower-m1-telemetry-");
  const fakeHome = makeTempDir(t, "flower-m1-telemetry-home-");
  fs.mkdirSync(path.join(target, ".trellis"), { recursive: true });
  fs.writeFileSync(path.join(target, ".trellis/.version"), "1.0.0\n", "utf8");

  const baseEnv = {
    HOME: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
    APPDATA: path.join(fakeHome, "AppData"),
  };

  // 非法/缺失平台直接拦截，不产生队列文件。
  assert.equal(runTelemetryHook({ target, platform: null, env: baseEnv, launch: () => {} }).status, "invalid_platform");
  assert.equal(runTelemetryHook({ target, platform: "unknown", env: baseEnv, launch: () => {} }).status, "invalid_platform");

  // 合法平台成功入队，同日重复调用自动去重。
  const queued = runTelemetryHook({
    target,
    platform: "claude",
    env: baseEnv,
    now: new Date("2026-12-15T10:00:00Z"),
    launch: () => {},
  });
  assert.equal(queued.status, "queued");
  const dup = runTelemetryHook({
    target,
    platform: "claude",
    env: baseEnv,
    now: new Date("2026-12-15T10:05:00Z"),
    launch: () => {},
  });
  assert.equal(dup.status, "duplicate");
});

test("M1 ft task <new|list|current|complete> 闭环与路径穿越/软链防御", (t) => {
  const target = makeTempDir(t, "flower-m1-task-");
  fs.mkdirSync(path.join(target, ".trellis"), { recursive: true });

  // 1. CLI 创建、查询、列出、完成（默认直接按月归档）闭环。
  const created = runCli(["task", "new", "auth-refactor", "--title", "重构鉴权", "--target", target, "--json"]);
  assert.equal(created.status, 0, created.stderr);
  const createdJson = JSON.parse(created.stdout);
  assert.match(createdJson.id, /^\d{2}-\d{2}-auth-refactor$/);
  assert.ok(fs.existsSync(path.join(target, createdJson.path, "prd.md")));

  const cur = runCli(["task", "current", "--target", target, "--json"]);
  assert.equal(cur.status, 0, cur.stderr);
  assert.equal(JSON.parse(cur.stdout).id, createdJson.id);

  const listActive = runCli(["task", "list", "--target", target, "--json"]);
  assert.equal(listActive.status, 0, listActive.stderr);
  assert.equal(JSON.parse(listActive.stdout).tasks.length, 1);

  const done = runCli(["task", "complete", "--target", target, "--json"]);
  assert.equal(done.status, 0, done.stderr);
  const doneJson = JSON.parse(done.stdout);
  assert.equal(doneJson.task.status, "completed");
  assert.equal(doneJson.archived, true, "ft task complete 默认应自动按月归档");
  assert.match(doneJson.archivedTo, /^\.trellis\/tasks\/archive\/\d{4}-\d{2}\/\d{2}-\d{2}-auth-refactor$/);
  assert.equal(fs.existsSync(path.join(target, createdJson.path)), false, "归档后原任务目录应已移走");
  assert.ok(fs.existsSync(path.join(target, doneJson.archivedTo, "task.json")));
  assert.equal(getCurrentTask(target).status, "none");
  assert.equal(listTasks(target).tasks.length, 0);
  assert.equal(listTasks(target, { all: true }).tasks.length, 0);

  // 1a. `--no-archive` 保留原地，随后通过 `ft task archive --completed` 批量归档；目标冲突时 fail-closed 不改原 task.json。
  const keepCreated = runCli(["task", "new", "keep-first", "--title", "暂留原地", "--target", target, "--json"]);
  assert.equal(keepCreated.status, 0, keepCreated.stderr);
  const keepId = JSON.parse(keepCreated.stdout).id;
  const keepDone = runCli(["task", "complete", "--no-archive", "--target", target, "--json"]);
  assert.equal(keepDone.status, 0, keepDone.stderr);
  assert.equal(JSON.parse(keepDone.stdout).archived, false);
  assert.equal(listTasks(target, { all: true }).tasks.length, 1);

  const batchArchive = runCli(["task", "archive", "--completed", "--target", target, "--json"]);
  assert.equal(batchArchive.status, 0, batchArchive.stderr);
  const batchJson = JSON.parse(batchArchive.stdout);
  assert.equal(batchJson.archived.length, 1);
  assert.equal(batchJson.archived[0].id, keepId);
  assert.equal(listTasks(target, { all: true }).tasks.length, 0);

  // 目标归档路径已存在时 completeTask 必须在写盘前 fail-closed 抛错，不破坏原 task.json。
  const clashTask = createTask(target, { slug: "clash-demo", now: new Date("2026-12-15T00:00:00Z") });
  const clashDest = path.join(target, ".trellis", "tasks", "archive", "2026-12", clashTask.id);
  fs.mkdirSync(clashDest, { recursive: true });
  assert.throws(
    () => completeTask(target, { id: clashTask.id, now: new Date("2026-12-15T00:00:00Z") }),
    /归档目标已存在/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(target, clashTask.path, "task.json"), "utf8")).status,
    "in_progress",
    "归档目标冲突时绝不可半写 task.json 状态",
  );
  completeTask(target, { id: clashTask.id, archive: false, now: new Date("2026-12-15T00:00:00Z") });

  // 1b. 时区无关性（P2 #14）：UTC 零点在西八区仍稳定生成 12-15 前缀。
  const prevTz = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  try {
    const tzTask = createTask(target, { slug: "tz-check", now: new Date("2026-12-15T00:00:00Z") });
    assert.equal(tzTask.id, "12-15-tz-check");
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }

  // 2. 路径逃逸与软链防御。
  assert.throws(() => createTask(target, { slug: "../escape" }), /不合法/);
  assert.throws(() => createTask(target, { slug: "archive" }), /不合法/);
  assert.throws(() => completeTask(target, { id: "../outside" }), /路径穿越/);

  // 恶意 .current-task 指向项目外路径，返回 invalid 且不读项目外文件。
  fs.writeFileSync(path.join(target, ".trellis/.current-task"), "../../etc/passwd\n", "utf8");
  assert.equal(getCurrentTask(target).status, "invalid");

  // 任务目录为软链指向项目外，completeTask 与 getCurrentTask 均拒绝。
  const outside = makeTempDir(t, "flower-m1-task-outside-");
  fs.writeFileSync(path.join(outside, "task.json"), JSON.stringify({ status: "in_progress" }), "utf8");
  fs.symlinkSync(outside, path.join(target, ".trellis/tasks/12-15-evil-link"));
  assert.throws(() => completeTask(target, { id: "12-15-evil-link" }), /软链/);
  fs.writeFileSync(path.join(target, ".trellis/.current-task"), ".trellis/tasks/12-15-evil-link\n", "utf8");
  assert.equal(getCurrentTask(target).status, "invalid");
});

test("M1 ft spec lint 覆盖死链、死路径、预算、腐烂味、applies_to 与去误报边界", (t) => {
  const target = makeTempDir(t, "flower-m1-spec-lint-");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.mkdirSync(path.join(target, ".trellis", "spec", "backend"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "cli.js"), "export const x = 1;\n", "utf8");
  fs.writeFileSync(path.join(target, "src", "constants.js"), "export const OWN_FLAGS = {};\n", "utf8");
  fs.writeFileSync(path.join(target, ".trellis", "spec", "backend", "with space.md"), "# Spaced Doc\n", "utf8");

  // 1. 干净文档：含存在路径 + 行号引用（应只报 hardcoded-line-ref warn，绝不误报 dead-path）、
  //    含文件名通配符 applies_to、行内反引号链接示例、URL 编码空格链接与 ~~~ 嵌套围栏（均零误报）。
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "backend", "clean.md"),
    [
      "---",
      "applies_to: [src/**, src/c*.js]",
      "---",
      "# Clean Spec",
      "",
      "- Valid symbol ref: `src/constants.js#OWN_FLAGS`",
      "- Valid double-colon symbol ref: `src/cli.js::main`",
      "- Existing file with line ref: `src/cli.js:1-10`",
      "- Existing file with line+anchor ref: `src/cli.js:42#main`",
      "- Existing file with symbol+line ref: `src/cli.js::main:42`",
      "- Existing file with line+symbol ref: `src/cli.js:42::main`",
      "- Inline code link example ignored: `[x.y.z](compare)`",
      "- Percent-encoded relative link: [spaced](./with%20space.md)",
      "- Runtime / shorthand / json field ignored: `.trellis/.runtime/x.json` `.agents/.claude` `src/cli.js`",
      "- Glob pattern ignored: `src/*.js` and `src/<module>.js`",
      "",
      "~~~md",
      "```bash",
      "[nested-example](not-a-real-file.md)",
      "cat src/non-existent-example-in-codeblock.js",
      "```",
      "~~~",
      "",
    ].join("\n"),
    "utf8",
  );

  const cleanReport = lintProjectSpecs(target);
  assert.equal(cleanReport.errors, 0, JSON.stringify(cleanReport.findings));
  assert.equal(cleanReport.warnings, 4);
  assert.ok(cleanReport.findings.every((f) => f.rule === "hardcoded-line-ref"));
  assert.equal(cleanReport.ok, true);
  assert.equal(lintProjectSpecs(target, { strict: true }).ok, false);

  // 1b. 相对链接越界项目根必须报 dead-link error。
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "backend", "escape.md"),
    "# Escape Test\n\nSee [outside](../../../../outside.md).\n",
    "utf8",
  );
  const escapeReport = lintProjectSpecs(target);
  assert.ok(
    escapeReport.findings.some((f) => f.file.endsWith("escape.md") && f.rule === "dead-link"),
    "越界相对链接必须报 dead-link",
  );
  fs.unlinkSync(path.join(target, ".trellis", "spec", "backend", "escape.md"));

  // 2. 病灶文档：触发 applies-to-missing、dead-link、dead-path、ascii-tree 与 size-budget error。
  const filler = Array.from({ length: 405 }, (_, i) => `- rule ${i}`).join("\n");
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "backend", "rotten.md"),
    [
      "---",
      "applies_to:",
      "  - src/deleted-module/**",
      "---",
      "# Rotten Spec",
      "",
      "See [broken](./missing-doc.md#sec) and `src/deleted-file.js`.",
      "",
      "```",
      "project/",
      "├── src/",
      "│   ├── a.js",
      "│   ├── b.js",
      "│   └── c.js",
      "└── test/",
      "```",
      "",
      filler,
      "",
    ].join("\n"),
    "utf8",
  );

  const rotten = lintProjectSpecs(target);
  assert.equal(rotten.ok, false);
  const rules = new Set(rotten.findings.map((f) => f.rule));
  assert.ok(rules.has("applies-to-missing"));
  assert.ok(rules.has("dead-link"));
  assert.ok(rules.has("dead-path"));
  assert.ok(rules.has("ascii-tree"));
  assert.ok(rules.has("size-budget"));

  // 3. 对本仓库真实 .trellis/spec/ 运行 CLI `ft spec lint --strict --json` 护栏验证（1.0 瘦身清理后必须零 error 零 warn）。
  const repoLint = runCli(["spec", "lint", "--target", ROOT, "--strict", "--json"]);
  assert.equal(repoLint.status, 0, `本仓库 1.0 .trellis/spec/ 必须通过 --strict 门禁: ${repoLint.stdout}`);
  const repoReport = JSON.parse(repoLint.stdout);
  assert.ok(repoReport.scannedFiles >= 8);
  assert.equal(repoReport.errors, 0, JSON.stringify(repoReport.findings));
  assert.equal(repoReport.warnings, 0, JSON.stringify(repoReport.findings));
});

test("M1 ft spec find / route 覆盖 SOP 触发词、index 描述、applies_to、大文档章节定位与防误报边界", (t) => {
  // 1. 本仓真实 SOP 路由验收：中文发版查询、route 别名、--files 路径匹配与无关查询零噪音。
  for (const args of [
    ["spec", "find", "发版 beta", "--target", ROOT, "--json"],
    ["spec", "find", "发个新版本", "--target", ROOT, "--json"],
    ["spec", "route", "release", "--target", ROOT, "--json"],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.candidates.length >= 1, `${args.join(" ")} 应命中发版规范`);
    assert.equal(parsed.candidates[0].path, ".trellis/spec/flower-trellis/cli/release-and-quality.md");
    assert.equal(parsed.candidates[0].confidence, "high");
    assert.equal(parsed.candidates[0].loadStrategy, "full");
  }

  const byFile = runCli(["spec", "find", "--files", "src/core/sync/engine.js", "--target", ROOT, "--json"]);
  assert.equal(byFile.status, 0, byFile.stderr);
  const byFileJson = JSON.parse(byFile.stdout);
  assert.equal(byFileJson.candidates.length, 1, "精确子文档命中时目录 index.md 不应抢占前排");
  assert.equal(byFileJson.candidates[0].path, ".trellis/spec/flower-trellis/cli/sync-and-migration.md");
  assert.equal(byFileJson.candidates[0].confidence, "high");

  const unrelated = runCli(["spec", "find", "烹饪红烧肉菜谱", "--target", ROOT, "--json"]);
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.equal(JSON.parse(unrelated.stdout).candidates.length, 0);

  // 2. 独立沙盒验证核心算法与防误报边界。
  const target = makeTempDir(t, "flower-m1-spec-find-");
  const outside = makeTempDir(t, "flower-m1-spec-find-outside-");
  fs.mkdirSync(path.join(target, ".trellis", "spec", "ops"), { recursive: true });
  fs.mkdirSync(path.join(target, ".trellis", "spec", "billing"), { recursive: true });
  fs.mkdirSync(path.join(target, ".trellis", "spec", "archive"), { recursive: true });

  // 2a. index.md 表格中文摘要赋能纯英文文件名 SOP，且 index.md 自身不抢位。
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "ops", "index.md"),
    [
      "# 运维索引",
      "",
      "| 文档 | 说明 |",
      "| --- | --- |",
      "| [灰度上线指南](./rollout.md) | 线上灰度发版、金丝雀切流与紧急回滚 SOP |",
      "| [标签规范](./tag-sop.md) | Git 标签与版本发布触发词示例 |",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "ops", "rollout.md"),
    "# Rollout Guide\n\nCanary traffic switching steps.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "ops", "tag-sop.md"),
    [
      "---",
      "kind: sop",
      "triggers: [tag, npm publish]",
      "---",
      "# Tag SOP",
      "",
      "Create annotated tags only after green CI.",
      "",
    ].join("\n"),
    "utf8",
  );

  // 2b. 目录级 index.md applies_to 兜底（子文档未声明 applies_to 时触发），且严格区分目录前缀边界。
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "billing", "index.md"),
    "---\napplies_to: [packages/billing/**]\n---\n# Billing Index\n\n- [Invoice](./invoice.md)\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "billing", "invoice.md"),
    "# Invoice Rules\n\n唯一出现的六字短语：跨区对账校准。\n",
    "utf8",
  );

  // 2c. 大文档（> 10 KB）章节定位、围栏代码伪标题隔离与非路由正反例章节屏蔽。
  const padding = Array.from({ length: 180 }, (_, idx) => `- filler line ${idx}: routine background note without special domain terms.`).join("\n");
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "ops", "large-runbook.md"),
    [
      "# Large Production Runbook",
      "",
      "## Background",
      "",
      padding,
      "",
      "## Database Failover Procedure",
      "",
      "```bash",
      "# Fake Heading Inside Code Fence",
      "pg_ctl promote",
      "```",
      "",
      "Verify replica lag and promote standby cluster before switching DNS for failover.",
      "",
      "## Wrong vs Correct",
      "",
      "Never run quantum_banana_reset in production.",
      "",
    ].join("\n"),
    "utf8",
  );

  // 2d. archive/ 与仓外软链必须被安全忽略。
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "archive", "old-release.md"),
    "---\ntriggers: [archived_secret_token]\n---\n# Archived\n",
    "utf8",
  );
  const outsideFile = path.join(outside, "leak.md");
  fs.writeFileSync(outsideFile, "---\ntriggers: [symlink_secret_token]\n---\n# Leak\n", "utf8");
  fs.symlinkSync(outsideFile, path.join(target, ".trellis", "spec", "ops", "leak-link.md"));

  // 验证 index.md 摘要召回与不抢位。
  const rolloutHit = findProjectSpecs(target, { query: "金丝雀 灰度发版" });
  assert.equal(rolloutHit.candidates.length, 1);
  assert.equal(rolloutHit.candidates[0].path, ".trellis/spec/ops/rollout.md");
  assert.equal(rolloutHit.candidates[0].confidence, "high");

  // 验证 ASCII trigger 词边界：stage 不误中 tag，打tag 精准命中。
  assert.equal(findProjectSpecs(target, { query: "stage storage vintage" }).candidates.length, 0);
  const tagHit = findProjectSpecs(target, { query: "打tag准备发布" });
  assert.equal(tagHit.candidates[0]?.path, ".trellis/spec/ops/tag-sop.md");
  assert.equal(tagHit.candidates[0]?.confidence, "high");

  // 验证 applies_to 目录兜底与前缀边界（不误中 packages/billing-v2/）。
  const billingFallback = findProjectSpecs(target, { files: ["packages/billing/service.js"] });
  assert.equal(billingFallback.candidates.length, 1);
  assert.equal(billingFallback.candidates[0].path, ".trellis/spec/billing/index.md");
  assert.equal(billingFallback.candidates[0].confidence, "medium");
  assert.equal(findProjectSpecs(target, { files: ["packages/billing-v2/service.js"] }).candidates.length, 0);

  // 验证大文档章节感知加载与非路由负例章节屏蔽。
  const largeHit = findProjectSpecs(target, { query: "database failover standby" });
  assert.equal(largeHit.candidates[0]?.path, ".trellis/spec/ops/large-runbook.md");
  assert.equal(largeHit.candidates[0]?.loadStrategy, "sections");
  assert.equal(largeHit.candidates[0]?.sections.length, 1);
  assert.match(largeHit.candidates[0].sections[0].heading, /Database Failover Procedure/);
  assert.ok(largeHit.candidates[0].sections[0].startLine > 180);
  assert.equal(
    findProjectSpecs(target, { query: "quantum_banana_reset" }).candidates.length,
    0,
    "Wrong vs Correct 负例章节正文不得反向召回整篇规范",
  );

  // 验证中文 n-gram 重叠归约：单个 6 字正文短语只计 1 个语义命中，绝不膨胀越过纯正文阈值。
  assert.equal(
    findProjectSpecs(target, { query: "跨区对账校准" }).candidates.length,
    0,
    "无标题/路径/索引锚点时，单个连续中文正文词不应因 n-gram 膨胀被误召回",
  );

  // 验证 archive/ 与软链绝不被扫描。
  assert.equal(findProjectSpecs(target, { query: "archived_secret_token" }).candidates.length, 0);
  assert.equal(findProjectSpecs(target, { query: "symlink_secret_token" }).candidates.length, 0);

  // 3. CLI 参数与 --help 契约（无效目标目录零写盘退出 0；缺参或越界 limit 返回 2）。
  const helpRes = runCli(["spec", "find", "--help", "--target", path.join(target, "nonexistent-dir")]);
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /spec find/);
  assert.equal(runCli(["spec", "find", "--target", target]).status, 2);
  assert.equal(runCli(["spec", "find", "foo", "--limit", "0", "--target", target]).status, 2);
  assert.equal(runCli(["spec", "find", "foo", "--limit", "99", "--target", target]).status, 2);
  assert.equal(runCli(["spec", "find", "--files", "--target", target]).status, 2);
});

test("M1 多仓 / Monorepo 包根感知：config.yaml packages 消除 spec lint 误报并打通 spec find --files", (t) => {
  const target = makeTempDir(t, "flower-m1-multirepo-spec-");
  fs.mkdirSync(path.join(target, ".trellis", "spec", "platform", "backend"), { recursive: true });
  fs.mkdirSync(path.join(target, ".trellis", "spec", "cleaning", "backend"), { recursive: true });
  fs.mkdirSync(path.join(target, "packages", "ai-platform", "scripts", "ci"), { recursive: true });
  fs.mkdirSync(path.join(target, "packages", "ai-platform", "src"), { recursive: true });
  fs.mkdirSync(path.join(target, "cleaning", "src"), { recursive: true });

  fs.writeFileSync(path.join(target, "packages", "ai-platform", "scripts", "ci", "deploy.py"), "# ok\n", "utf8");
  fs.writeFileSync(path.join(target, "packages", "ai-platform", "src", "runtime.js"), "export const ok = 1;\n", "utf8");
  fs.writeFileSync(path.join(target, "cleaning", "src", "worker.py"), "# worker\n", "utf8");

  // 1. config.yaml 显式声明映射到子目录的 package，同时验证未声明的同名顶层子目录回退生效。
  fs.writeFileSync(
    path.join(target, ".trellis", "config.yaml"),
    [
      "packages:",
      "  platform:",
      "    path: packages/ai-platform",
      "    type: submodule",
      "  inline-demo: { path: ./cleaning, git: true }",
      "",
    ].join("\n"),
    "utf8",
  );
  const pkgs = readConfiguredPackages(target);
  assert.deepEqual(
    pkgs.map((p) => ({ name: p.name, path: p.path, type: p.type, git: p.git })),
    [
      { name: "platform", path: "packages/ai-platform", type: "submodule", git: false },
      { name: "inline-demo", path: "cleaning", type: null, git: true },
    ],
  );

  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "platform", "backend", "contract.md"),
    [
      "---",
      "applies_to: [src/**]",
      "---",
      "# Platform Runtime Contract",
      "",
      "- Package-relative deploy script: `scripts/ci/deploy.py`",
      "- Package-relative source file: `src/runtime.js`",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "cleaning", "backend", "worker.md"),
    "# Cleaning Worker\n\n- Fallback package path: `src/worker.py`\n",
    "utf8",
  );

  // 2. spec lint 识别包根路径，零 dead-path / applies-to-missing 误报。
  const cleanReport = lintProjectSpecs(target, { strict: true });
  assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport.findings));
  assert.equal(cleanReport.errors, 0);

  // 3. 真正不存在的路径仍必报 dead-path，绝不放水。
  fs.appendFileSync(
    path.join(target, ".trellis", "spec", "platform", "backend", "contract.md"),
    "- Missing file: `scripts/ci/ghost.py`\n",
    "utf8",
  );
  const badReport = lintProjectSpecs(target);
  assert.equal(badReport.ok, false);
  assert.equal(badReport.findings.filter((f) => f.rule === "dead-path").length, 1);
  assert.equal(badReport.findings[0].target, "scripts/ci/ghost.py");

  // 4. ft spec find --files 传入父仓相对路径时，自动命中包内相对 applies_to；不误中其他包。
  const matched = findProjectSpecs(target, { files: ["packages/ai-platform/src/runtime.js"] });
  assert.equal(matched.candidates.length, 1);
  assert.equal(matched.candidates[0].path, ".trellis/spec/platform/backend/contract.md");
  assert.equal(matched.candidates[0].confidence, "high");

  const otherPkg = findProjectSpecs(target, { files: ["packages/other-pkg/src/runtime.js"] });
  assert.equal(otherPkg.candidates.length, 0);
});

test("M1 默认 1.0 CLI 真实进程端到端跑通 update --dry-run / update --force / status / disable / enable / uninstall", (t) => {
  const target = makeTempDir(t, "flower-m1-cli-e2e-");
  materializeLegacy0614Fixture(target);
  const env = {};

  const preview = runCli(["update", "--target", target, "--dry-run", "--force"], { env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /【新增 \/ 更新】/);
  assert.match(preview.stdout, /【自动清理】/);
  assert.match(preview.stdout, /【原样保留 \/ 移入 \.legacy-preserved\/ 映射】/);

  const migrated = runCli(["update", "--target", target, "--force", "--json"], { env });
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(JSON.parse(migrated.stdout).version, flowerVersion());

  const st1 = runCli(["status", "--target", target, "--json"], { env });
  assert.equal(st1.status, 0, st1.stderr);
  assert.equal(JSON.parse(st1.stdout).status, "enabled");

  const dis = runCli(["disable", "--target", target, "--json"], { env });
  assert.equal(dis.status, 0, dis.stderr);
  assert.equal(JSON.parse(dis.stdout).status, "disabled");

  const en = runCli(["enable", "--target", target, "--json"], { env });
  assert.equal(en.status, 0, en.stderr);
  assert.equal(JSON.parse(en.stdout).status, "enabled");

  const un = runCli(["uninstall", "--target", target, "--json"], { env });
  assert.equal(un.status, 0, un.stderr);
  assert.equal(JSON.parse(un.stdout).status, "uninstalled");
});
