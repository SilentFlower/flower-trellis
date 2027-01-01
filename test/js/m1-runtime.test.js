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
  shouldScheduleUpdateCacheRefresh,
} from "../../src/core/runtime/hook.js";
import { findProjectSpecs } from "../../src/core/runtime/spec-find.js";
import { lintProjectSpecs } from "../../src/core/runtime/spec-lint.js";
import {
  clearCurrentTask,
  completeTask,
  createTask,
  getCurrentTask,
  isEmptyPrdSkeleton,
  listTasks,
  switchTask,
} from "../../src/core/runtime/task.js";
import { readConfiguredPackages } from "../../src/lib/config-preserver.js";
import { readUpdateCheck } from "../../src/lib/manifest.js";
import { INTERACTIVE_PLATFORMS } from "../../src/lib/pick-platforms.js";
import { refreshProjectUpdateCache } from "../../src/lib/update-check-refresh.js";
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

test("M1 ftl hook session-start 支持 Claude/Codex 双端零 Python 运行、子目录查找与 worktree 边界隔离", async (t) => {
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
    assert.match(ctx, /ftl spec find/);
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
  assert.doesNotMatch(alertCtx, /未归档进行中任务：/);

  // 1c-2. 顶层存在非当前活跃指针指向的 in_progress 任务时，SessionStart 精准输出 1 行提醒，并忽略无 task.json 的 unknown 目录。
  const strandedA = createTask(outer, { slug: "stranded-a", title: "Stranded A", now: new Date("2026-12-16T00:00:00Z") });
  const strandedB = createTask(outer, { slug: "stranded-b", title: "Stranded B", now: new Date("2026-12-16T00:00:00Z") });
  fs.mkdirSync(path.join(outer, ".trellis", "tasks", "12-16-legacy-no-json"), { recursive: true });
  // 当前指针指向 stranded-b 时，仅提醒另一项 stranded-a，绝不误报 unknown 目录或当前任务本身。
  const otherActiveCtx = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(otherActiveCtx, /未归档进行中任务：1 个（12-16-stranded-a）。/);
  assert.doesNotMatch(otherActiveCtx, /12-16-legacy-no-json/);
  // 清空 .current-task 后，两项 in_progress 均被提醒，且清理后恢复静默。
  clearCurrentTask(outer);
  const noPtrCtx = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(noPtrCtx, /当前任务：无。/);
  assert.match(noPtrCtx, /未归档进行中任务：2 个（12-16-stranded-a, 12-16-stranded-b）。/);
  completeTask(outer, { id: strandedA.id, now: new Date("2026-12-16T00:00:00Z") });
  completeTask(outer, { id: strandedB.id, now: new Date("2026-12-16T00:00:00Z") });
  fs.rmSync(path.join(outer, ".trellis", "tasks", "12-16-legacy-no-json"), { recursive: true, force: true });
  const clearedCtx = runSessionStartHook({ target: outer, env: {} }).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(clearedCtx, /未归档进行中任务：/);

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
  // 注意：真实 ROOT 可能正处于活跃 ftl loop 中，因此仅断言循环无关的通用不变量，普通交互态精确文案在独立夹具 outer 验证。
  const repoHook = runSessionStartHook({ target: ROOT, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(repoHook, /<workflow>\n# Flower Trellis 1\.0 工作流指南/);
  assert.match(repoHook, /动前 3~5 行人话意图预告/);
  assert.doesNotMatch(repoHook, /\[已截断/);
  assert.doesNotMatch(repoHook, /压缩续跑提示/, "非 compact 场景不应注入压缩对冲提示");
  assert.ok(repoHook.length < 4000, `本仓 SessionStart 注入总字符数应远低于 5000，实际=${repoHook.length}`);

  const compactRootHook = runSessionStartHook({ target: ROOT, stdinData: { source: "compact" }, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(compactRootHook, /<workflow>\n> \*\*压缩续跑提示.*\n\n# Flower Trellis 1\.0 工作流指南/);
  assert.ok(compactRootHook.length < 4500, `本仓 compact 注入总字符数应远低于 5000，实际=${compactRootHook.length}`);

  // 1e. 独立夹具 outer 上验证 SessionStart(compact) 普通态注入（含标准正文、超长截断、无 workflow 兜底及非 compact 零增量）。
  fs.writeFileSync(workflowPath, standardWf, "utf8");
  for (const source of ["startup", "resume", "clear"]) {
    const nonCompact = runSessionStartHook({ target: outer, stdinData: { source }, env: {} }).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(nonCompact, /压缩续跑提示/, `source=${source} 不应注入压缩续跑提示`);
  }
  const compactStdHook = runSessionStartHook({ target: outer, stdinData: { source: "compact" }, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(compactStdHook, /<workflow>\n> \*\*压缩续跑提示\*\*：.*Do NOT re-execute.*\n\n# Flower Trellis 1\.0 工作流指南/);
  assert.match(compactStdHook, /无论压缩前还是压缩后/);
  assert.match(compactStdHook, /已有有效提交授权且工作区未偏离已确认计划，复核状态后直接收尾/);
  assert.match(compactStdHook, /未展示过计划则提交或推送后补列实际清单/);
  assert.match(compactStdHook, /活跃 `ftl loop` 中保持自动续跑与本地 `ftl loop commit`/);

  // compact + 超长 workflow.md 截断组合：同时保留顶部压缩提示与截断提示，且总长受控。
  fs.writeFileSync(workflowPath, `# Huge Workflow\n\nDo not call EnterPlanMode.\n\n${hugeLines}\n`, "utf8");
  const compactHugeHook = runSessionStartHook({ target: outer, stdinData: { source: "compact" }, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(compactHugeHook, /<workflow>\n> \*\*压缩续跑提示\*\*：.*Do NOT re-execute.*\n\n# Huge Workflow/);
  assert.match(compactHugeHook, /\[已截断 — 请阅读 \.trellis\/workflow\.md 查看完整工作流指南\]/);
  assert.ok(compactHugeHook.length < 7500, `compact + 截断总长应受控在宿主安全线内，实际=${compactHugeHook.length}`);
  fs.unlinkSync(workflowPath);

  // 经真实 CLI stdin 传入 source=compact（无 workflow.md 时亦能兜底注入，绝不静默丢失）。
  const compactCliRes = runCli(["hook", "session-start", "--platform", "claude"], {
    cwd: outer,
    input: JSON.stringify({ cwd: outer, source: "compact", session_id: "sess-compact" }),
    env: { TRELLIS_HOOKS: "1", TRELLIS_DISABLE_HOOKS: "0", CLAUDE_NON_INTERACTIVE: "0" },
  });
  assert.equal(compactCliRes.status, 0, compactCliRes.stderr);
  const compactCliCtx = JSON.parse(compactCliRes.stdout).hookSpecificOutput.additionalContext;
  assert.match(compactCliCtx, /> \*\*压缩续跑提示\*\*：.*Do NOT re-execute/);
  assert.doesNotMatch(compactCliCtx, /<workflow>/);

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

test("M1 ftl hook telemetry 仅对合法平台入队 v2 遥测，非法平台安全早退且绝不抛错", (t) => {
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

test("M1 ftl task <new|list|current|complete> 闭环与路径穿越/软链防御", (t) => {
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
  assert.equal(doneJson.archived, true, "ftl task complete 默认应自动按月归档");
  assert.match(doneJson.archivedTo, /^\.trellis\/tasks\/archive\/\d{4}-\d{2}\/\d{2}-\d{2}-auth-refactor$/);
  assert.equal(fs.existsSync(path.join(target, createdJson.path)), false, "归档后原任务目录应已移走");
  assert.ok(fs.existsSync(path.join(target, doneJson.archivedTo, "task.json")));
  assert.equal(getCurrentTask(target).status, "none");
  assert.equal(listTasks(target).tasks.length, 0);
  assert.equal(listTasks(target, { all: true }).tasks.length, 0);

  // 1a. `--no-archive` 保留原地，随后通过 `ftl task archive --completed` 批量归档；目标冲突时 fail-closed 不改原 task.json。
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

  // 2. `ftl task switch`（别名 `use`）与 `ftl task clear` 闭环及边界校验。
  const taskA = createTask(target, { slug: "task-alpha", title: "任务 A", now: new Date("2026-12-16T00:00:00Z") });
  const taskB = createTask(target, { slug: "task-beta", title: "任务 B", now: new Date("2026-12-16T00:00:00Z") });
  assert.equal(getCurrentTask(target).id, taskB.id);

  const switchedCli = runCli(["task", "switch", taskA.id, "--target", target, "--json"]);
  assert.equal(switchedCli.status, 0, switchedCli.stderr);
  assert.equal(JSON.parse(switchedCli.stdout).id, taskA.id);
  assert.equal(getCurrentTask(target).id, taskA.id);

  const usedCli = runCli(["task", "use", taskB.path, "--target", target, "--json"]);
  assert.equal(usedCli.status, 0, usedCli.stderr);
  assert.equal(getCurrentTask(target).id, taskB.id);

  // 已完结未归档任务不可切换为当前活跃任务。
  assert.throws(() => switchTask(target, { id: clashTask.id }), /已完结/);
  assert.throws(() => switchTask(target, { id: "missing-task" }), /不存在/);
  assert.throws(() => switchTask(target, { id: "archive" }), /路径穿越/);

  const clearedCli = runCli(["task", "clear", "--target", target, "--json"]);
  assert.equal(clearedCli.status, 0, clearedCli.stderr);
  assert.equal(JSON.parse(clearedCli.stdout).cleared, true);
  assert.equal(getCurrentTask(target).status, "none");
  assert.equal(clearCurrentTask(target).cleared, false, "重复 clear 应幂等返回 cleared=false");

  // 指针失效时 SessionStart 应给出 `ftl task clear` / `ftl task switch` 指引，且 `ftl task clear` 可直接清掉坏指针。
  fs.writeFileSync(path.join(target, ".trellis/.current-task"), ".trellis/tasks/12-16-gone\n", "utf8");
  const missingHintCtx = runSessionStartHook({ target, env: {} }).hookSpecificOutput.additionalContext;
  assert.match(missingHintCtx, /ftl task clear/);
  assert.equal(clearCurrentTask(target).cleared, true);

  // 3. 路径逃逸与软链防御。
  assert.throws(() => createTask(target, { slug: "../escape" }), /不合法/);
  assert.throws(() => createTask(target, { slug: "archive" }), /不合法/);
  assert.throws(() => completeTask(target, { id: "../outside" }), /路径穿越/);

  // 恶意 .current-task 指向项目外路径，返回 invalid 且不读项目外文件；`ftl task clear` 可直接清掉。
  fs.writeFileSync(path.join(target, ".trellis/.current-task"), "../../etc/passwd\n", "utf8");
  assert.equal(getCurrentTask(target).status, "invalid");
  assert.equal(clearCurrentTask(target).cleared, true);

  // 任务目录为软链指向项目外，completeTask、switchTask 与 getCurrentTask 均拒绝。
  const outside = makeTempDir(t, "flower-m1-task-outside-");
  fs.writeFileSync(path.join(outside, "task.json"), JSON.stringify({ status: "in_progress" }), "utf8");
  fs.symlinkSync(outside, path.join(target, ".trellis/tasks/12-15-evil-link"));
  assert.throws(() => completeTask(target, { id: "12-15-evil-link" }), /软链/);
  assert.throws(() => switchTask(target, { id: "12-15-evil-link" }), /软链/);
  fs.writeFileSync(path.join(target, ".trellis/.current-task"), ".trellis/tasks/12-15-evil-link\n", "utf8");
  assert.equal(getCurrentTask(target).status, "invalid");
});

test("M1 ftl spec lint 覆盖死链、死路径、预算、腐烂味、applies_to 与去误报边界", (t) => {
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

  // 3. 对本仓库真实 .trellis/spec/ 运行 CLI `ftl spec lint --strict --json` 护栏验证（1.0 瘦身清理后必须零 error 零 warn）。
  const repoLint = runCli(["spec", "lint", "--target", ROOT, "--strict", "--json"]);
  assert.equal(repoLint.status, 0, `本仓库 1.0 .trellis/spec/ 必须通过 --strict 门禁: ${repoLint.stdout}`);
  const repoReport = JSON.parse(repoLint.stdout);
  assert.ok(repoReport.scannedFiles >= 7);
  assert.equal(repoReport.errors, 0, JSON.stringify(repoReport.findings));
  assert.equal(repoReport.warnings, 0, JSON.stringify(repoReport.findings));
});

test("M1 ftl spec find / route 覆盖 SOP 触发词、index 描述、applies_to、大文档章节定位与防误报边界", (t) => {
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

  // 2e. guides/ 下无 frontmatter 文档默认归类为 guide（而非 0.6 旧标签 thinking-guide）。
  fs.mkdirSync(path.join(target, ".trellis", "spec", "guides"), { recursive: true });
  fs.writeFileSync(
    path.join(target, ".trellis", "spec", "guides", "cross-repo-debug.md"),
    "# Cross-Repo Debug Guide\n\nUse trace_id correlation across services when debugging federated RPC failures.\n",
    "utf8",
  );
  const guideHit = findProjectSpecs(target, { query: "cross repo debug federated rpc" });
  assert.equal(guideHit.candidates[0]?.path, ".trellis/spec/guides/cross-repo-debug.md");
  assert.equal(guideHit.candidates[0]?.kind, "guide");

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

  // 4. ftl spec find --files 传入父仓相对路径时，自动命中包内相对 applies_to；不误中其他包。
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

test("M1 SessionStart 纯本地 project_out_of_sync 检测、提示抑制与过期缓存后台静默刷新", async (t) => {
  const dir = makeTempDir(t, "flower-m1-sync-hint-");
  fs.mkdirSync(path.join(dir, ".trellis"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".flower"), { recursive: true });
  const current = flowerVersion();

  // 1. 项目版本落后于本机 CLI → 零网络提示运行 ftl update --dry-run / ftl update，并触发后台缓存刷新。
  const chMatch = current.match(/^(\d+\.\d+\.\d+)-([A-Za-z]+)\.(\d+)$/);
  const behindVersion = chMatch && Number(chMatch[3]) > 0
    ? `${chMatch[1]}-${chMatch[2]}.0`
    : (current.startsWith("1.0.0") ? "1.0.0-beta.0" : "1.0.0");
  fs.writeFileSync(path.join(dir, ".trellis", ".version"), `${behindVersion}\n`, "utf8");
  const refreshCalls = [];
  const laggingHook = runSessionStartHook({
    target: dir,
    env: {},
    launchUpdateRefresh: (root) => refreshCalls.push(root),
  });
  assert.match(
    laggingHook.hookSpecificOutput.additionalContext,
    new RegExp(`当前项目版本（${behindVersion.replace(/\./g, "\\.")}）落后于本机 CLI（${current.replace(/\./g, "\\.")}），可运行 \`ftl update --dry-run\``),
  );
  assert.equal(refreshCalls.length, 1, "缺失缓存且存在版本证据时应触发一次后台刷新");

  // 1b. 同基础版本跨预发布通道 → 明确提示处于不同预发布通道，不误报“落后”。
  // 基础版本必须取自当前版本：写死 1.0.0 时，一旦升到 1.0.1 就变成真正的“落后”而非跨通道。
  const otherChannelVersion = `${current.split("-")[0]}-${current.includes("-next.") ? "beta" : "next"}.0`;
  if (current.includes("-")) {
    fs.writeFileSync(path.join(dir, ".trellis", ".version"), `${otherChannelVersion}\n`, "utf8");
    const crossHook = runSessionStartHook({ target: dir, env: {} });
    assert.match(
      crossHook.hookSpecificOutput.additionalContext,
      new RegExp(`当前项目版本（${otherChannelVersion.replace(/\./g, "\\.")}）与本机 CLI（${current.replace(/\./g, "\\.")}）处于不同预发布通道`),
    );
  }

  // 2. 项目版本高于本机 CLI → 建议升级本机 CLI（ftl self-update），不误导用户降级项目。
  fs.writeFileSync(path.join(dir, ".trellis", ".version"), "9.9.9\n", "utf8");
  const aheadHook = runSessionStartHook({ target: dir, env: {} });
  assert.match(
    aheadHook.hookSpecificOutput.additionalContext,
    /当前项目版本（9\.9\.9）高于本机 CLI.*ftl self-update/,
  );

  // 3. 命中 self-check 同口径的 project promptSuppressedKey（skip）时静默不重复打扰。
  fs.writeFileSync(path.join(dir, ".trellis", ".version"), `${behindVersion}\n`, "utf8");
  const promptKey = `project:flower:${behindVersion}>${current}:trellis:${behindVersion}>${current}`;
  fs.writeFileSync(
    path.join(dir, ".flower", "update-check.tmp"),
    `${JSON.stringify({
      lastCheckedAt: new Date().toISOString(),
      lastRemote: { latest: "0.6.14", beta: current },
      lastStatus: "up_to_date",
      promptSuppressedKey: promptKey,
      promptSuppressionReason: "skip",
    })}\n`,
    "utf8",
  );
  const suppressedHook = runSessionStartHook({
    target: dir,
    env: {},
    launchUpdateRefresh: (root) => refreshCalls.push(root),
  });
  assert.doesNotMatch(suppressedHook.hookSpecificOutput.additionalContext, /当前项目版本/);
  assert.equal(refreshCalls.length, 1, "缓存新鲜时不应重复触发后台刷新");

  // 4. 离线失败写入后的 30 分钟内不得重复触发后台刷新（防断网风暴）。
  fs.rmSync(path.join(dir, ".flower", "update-check.tmp"), { force: true });
  const now = new Date("2026-12-17T03:00:00.000Z");
  const offlineRes = await refreshProjectUpdateCache(dir, {
    env: {},
    now,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(offlineRes.status, "offline");
  const offlineCache = readUpdateCheck(dir);
  assert.equal(offlineCache.lastStatus, "offline");
  assert.equal(
    shouldScheduleUpdateCacheRefresh(dir, offlineCache, true, {}, Date.now()),
    false,
    "刚写入的离线缓存文件 30 分钟内不得再次触发后台刷新",
  );
  assert.equal(
    shouldScheduleUpdateCacheRefresh(dir, offlineCache, true, { FLOWER_NO_UPDATE_CHECK: "1" }, Date.now() + 60 * 60 * 1000),
    false,
  );

  // 5. 后台在线刷新成功后写回远端 tags，且绝不污染 lastPromptedAt 提示冷却字段。
  const onlineRes = await refreshProjectUpdateCache(dir, {
    env: {},
    now,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ latest: "9.8.0", beta: "9.8.0-beta.1" }),
    }),
  });
  assert.equal(onlineRes.status, "update_available");
  const freshCache = readUpdateCheck(dir);
  assert.equal(freshCache.lastRemote?.latest, "9.8.0");
  assert.equal(freshCache.lastPromptedAt, null, "后台静默刷新绝不能提前消耗 24h 提示冷却");
  assert.equal(freshCache.lastPromptedKey, null);
});

test("M1 仓库清单 + 脚本模式（Polyrepo）：未检出包 spec lint 降误报、spec find 路由与 SessionStart 多仓拓扑注入", (t) => {
  const root = makeTempDir(t, "flower-m1-polyrepo-");
  const svcA = path.join(root, "repos", "svc-a");
  fs.mkdirSync(path.join(svcA, ".git"), { recursive: true });
  fs.mkdirSync(path.join(svcA, "src"), { recursive: true });
  fs.writeFileSync(path.join(svcA, "src", "main.js"), "export const a = 1;\n", "utf8");

  fs.mkdirSync(path.join(root, ".trellis", "spec", "svc-a"), { recursive: true });
  fs.mkdirSync(path.join(root, ".trellis", "spec", "svc-b"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".trellis", "config.yaml"),
    [
      "packages:",
      "  svc-a:",
      "    path: repos/svc-a",
      "    git: true",
      "  svc-b:",
      "    path: repos/svc-b",
      "    git: true",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "spec", "svc-a", "index.md"),
    "# svc-a\n\n- 入口：`src/main.js`\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "spec", "svc-b", "index.md"),
    "# svc-b\n\n- [API 规范](./api.md)\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "spec", "svc-b", "api.md"),
    [
      "---",
      "applies_to: [src/**]",
      "---",
      "# svc-b API 规范",
      "",
      "- 参考 [索引](./index.md) 与 `.trellis/config.yaml`",
      "- 未检出子仓源码路径：`src/handler.py`",
      "",
    ].join("\n"),
    "utf8",
  );

  // 1. 未检出声明包 svc-b 跳过包内源码路径报错（--strict 零 error 零 warn），并记录 skippedPackages。
  const report = lintProjectSpecs(root, { strict: true });
  assert.equal(report.ok, true, JSON.stringify(report.findings));
  assert.equal(report.errors, 0);
  assert.equal(report.warnings, 0);
  assert.deepEqual(report.skippedPackages, [{ name: "svc-b", path: "repos/svc-b" }]);

  // CLI 输出携带温和 INFO 提示且返回码为 0。
  const cliLint = runCli(["spec", "lint", "--strict", "--target", root]);
  assert.equal(cliLint.status, 0, cliLint.stderr || cliLint.stdout);
  assert.match(cliLint.stdout, /\[INFO\] 以下声明包尚未检出.*svc-b\(repos\/svc-b\)/);

  // 2. ftl spec find --files 对未检出声明包的逻辑路径依然可命中规范。
  const found = findProjectSpecs(root, { files: ["repos/svc-b/src/handler.py"] });
  assert.equal(found.candidates.length, 1);
  assert.equal(found.candidates[0].path, ".trellis/spec/svc-b/api.md");
  assert.equal(found.candidates[0].confidence, "high");

  // 3. SessionStart 在顶层非 Git 仓工作区中输出多仓拓扑与未检出跳过提示；单仓本仓静默无噪音。
  const polyHook = runSessionStartHook({ target: root, env: {} });
  assert.ok(polyHook);
  assert.match(
    polyHook.hookSpecificOutput.additionalContext,
    /多仓工作区（顶层非 Git 仓）：svc-a\(独立git\), svc-b\(未检出\)。/,
  );
  assert.match(
    polyHook.hookSpecificOutput.additionalContext,
    /健康（1 个未检出包已跳过包内路径核验）/,
  );
  const singleHook = runSessionStartHook({ target: ROOT, env: {} });
  assert.doesNotMatch(singleHook.hookSpecificOutput.additionalContext, /多仓(?:包|工作区)/);

  // 4. 未检出包里的断链（dead-link）与工作区根元文件死路径（.trellis/missing.md）依然必须报 error。
  fs.appendFileSync(
    path.join(root, ".trellis", "spec", "svc-b", "api.md"),
    "- 断链 [broken](./missing.md) 与缺失配置 `.trellis/missing.yaml`\n",
    "utf8",
  );
  const bad = lintProjectSpecs(root);
  assert.equal(bad.ok, false);
  assert.ok(bad.findings.some((f) => f.rule === "dead-link" && f.target === "./missing.md"));
  assert.ok(bad.findings.some((f) => f.rule === "dead-path" && f.target === ".trellis/missing.yaml"));
});

test("M1 1.0 init 平台交互菜单仅含 Claude/Codex 且空 .trellis/spec 给出冷启动反推指引", (t) => {
  assert.deepEqual(
    INTERACTIVE_PLATFORMS.map((item) => item.value),
    ["--claude", "--codex"],
    "交互平台菜单只允许展示 1.0 真实支持的 Claude Code 与 Codex",
  );

  const fresh = makeTempDir(t, "flower-m1-fresh-coldstart-");
  const initRes = runCli(["init", "--target", fresh, "-y", "--no-install-hc"]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
  assert.match(initRes.stdout, /初始化项目规范.*ftl-spec/);

  const hook = runSessionStartHook({ target: fresh, env: {} });
  assert.ok(hook);
  const ctx = hook.hookSpecificOutput.additionalContext;
  assert.match(ctx, /尚未初始化（0 份文档）/);
  assert.match(ctx, /ftl-spec/);
  assert.doesNotMatch(ctx, /共 0 份文档（0 份索引） — 健康/);
});

test("M1 空骨架 PRD 判定与 ftl update --json 结构化 postUpdateHealth 报告", (t) => {
  // 1. isEmptyPrdSkeleton：精准识别默认骨架、空标题/空列表/HTML 注释，不误拦真实精炼目标
  assert.equal(isEmptyPrdSkeleton(""), true);
  assert.equal(isEmptyPrdSkeleton(null), true);
  assert.equal(
    isEmptyPrdSkeleton("# Demo Task\n\n## Goal\n\n- \n\n## Acceptance Criteria\n\n- [ ] \n1. \n<!-- comment\nline2 -->\n"),
    true,
  );
  assert.equal(
    isEmptyPrdSkeleton("# Demo Task\n\n## Goal\n\n- 修复任务归档断链\n"),
    false,
  );

  // 2. ftl task new 生成的默认 prd.md 命中空骨架，写入真实目标后立刻通过
  const root = makeTempDir(t, "flower-m1-post-health-");
  const initRes = runCli(["init", "--target", root, "-y", "--claude", "--no-install-hc"]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
  const created = createTask(root, { slug: "empty-prd-check", title: "Empty PRD Check" });
  const prdPath = path.join(root, created.path, "prd.md");
  assert.equal(isEmptyPrdSkeleton(fs.readFileSync(prdPath, "utf8")), true);
  fs.writeFileSync(prdPath, "# Empty PRD Check\n\n## Goal\n- 实现最小验收闭环\n", "utf8");
  assert.equal(isEmptyPrdSkeleton(fs.readFileSync(prdPath, "utf8")), false);

  // 3. ftl update --json 输出结构化 postUpdateHealth（含 Spec 错误计数与未归档已完成任务列表）
  fs.mkdirSync(path.join(root, ".trellis", "spec", "backend"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".trellis", "spec", "backend", "api.md"),
    "# API\n\n- 死路径 `src/does-not-exist.js` 与断链 [broken](./missing.md)\n",
    "utf8",
  );
  completeTask(root, { id: created.id, archive: false });

  const updRes = runCli(["update", "--target", root, "--claude", "--json", "--no-install-hc", "--no-update-check"]);
  assert.equal(updRes.status, 0, updRes.stderr || updRes.stdout);
  const report = JSON.parse(updRes.stdout);
  assert.ok(report.postUpdateHealth, "ftl update --json 必须包含 postUpdateHealth 字段");
  assert.equal(report.postUpdateHealth.spec.errors >= 2, true);
  assert.ok(report.postUpdateHealth.spec.topFiles.includes("backend/api.md"));
  assert.equal(report.postUpdateHealth.unarchivedCompletedTasks.count, 1);
  assert.deepEqual(report.postUpdateHealth.unarchivedCompletedTasks.ids, [created.id]);
});




