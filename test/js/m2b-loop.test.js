import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  commitLoopTask,
  failLoopTask,
  getLoopStatus,
  nextLoopTask,
  runLoopRedTeam,
  scanUnresolvedOpenQuestions,
  startLoop,
  stopLoop,
} from "../../src/core/loop/index.js";
import { runSessionStartHook } from "../../src/core/runtime/hook.js";
import {
  archiveTask,
  clearCurrentTask,
  completeTask,
  createTask,
  switchTask,
} from "../../src/core/runtime/task.js";
import { canonicalRealpath } from "../../src/core/sync/hash.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "bin", "flower-trellis.js");

function makeTempGitRepo(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realDir = canonicalRealpath(dir);
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: realDir, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout;
  };
  git(["init"]);
  git(["config", "user.email", "loop@example.com"]);
  git(["config", "user.name", "LoopTester"]);
  fs.mkdirSync(path.join(realDir, ".trellis", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(realDir, "README.md"), "# Demo\n", "utf8");
  fs.writeFileSync(path.join(realDir, "wip-staged.js"), "export const s = 1;\n", "utf8");
  fs.writeFileSync(path.join(realDir, "wip-unstaged.js"), "export const u = 1;\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "chore: init"]);
  return { repo: realDir, git };
}

test("M2b Open Questions 扫描器：识别未决问题并过滤已勾选/占位项与代码块内伪标题", () => {
  const prdBlocked = [
    "# Demo PRD",
    "",
    "```md",
    "## Open Questions",
    "- 代码块里的示例不算未决问题",
    "```",
    "",
    "## Open Questions",
    "- [x] 已确认：继续走 MIT",
    "- [ ] 需要确认：默认最大重试次数是 2 还是 3？",
    "### 是否保留旧接口？",
    "- 未决：是否兼容单模块项目",
    "",
    "## Acceptance Criteria",
    "- 全部通过",
  ].join("\n");
  assert.deepEqual(scanUnresolvedOpenQuestions(prdBlocked), [
    "需要确认：默认最大重试次数是 2 还是 3？",
    "是否保留旧接口？",
    "未决：是否兼容单模块项目",
  ]);

  const prdClear = [
    "# Clean PRD",
    "### 待确认问题",
    "- [x] 全部已对齐",
    "- 无",
  ].join("\n");
  assert.deepEqual(scanUnresolvedOpenQuestions(prdClear), []);
});

test("M2b DAG 拓扑与 Open Questions 门禁、脏基线隔离（含预暂存保护）、失败回滚与局部下游阻塞", (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-dag-");

  // 创建外部已完成任务 dep-done（completeTask 默认自动按月归档）并提前提交，验证队列外已归档已完成依赖允许通过
  const extDone = createTask(repo, { slug: "ext-done", title: "External Done" });
  const extCompleted = completeTask(repo, { id: extDone.id });
  assert.equal(extCompleted.archived, true);
  git(["add", extCompleted.path]);
  git(["commit", "-m", "chore: finish external dep"]);

  // 连续用 ftl task new 创建队列内未跟踪任务 A -> B -> C 与独立任务 D（验证不与 protectedBaseline 冲突）
  const taskA = createTask(repo, { slug: "task-a", title: "Task A" });
  const taskB = createTask(repo, { slug: "task-b", title: "Task B" });
  const taskC = createTask(repo, { slug: "task-c", title: "Task C" });
  const taskD = createTask(repo, { slug: "task-d", title: "Task D" });

  // 给 taskA 写入未决 Open Questions
  fs.writeFileSync(
    path.join(repo, taskA.path, "prd.md"),
    "# Task A\n\n## Open Questions\n- 是否需要向后兼容？\n",
    "utf8",
  );

  // 1. Open Questions 门禁拒绝启动（exit 2）
  const blockedStart = startLoop(repo, {
    tasks: [taskA.id, taskB.id],
    dependsOn: [`${taskB.id}:${taskA.id}`],
  });
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.exitCode, 2);
  assert.equal(blockedStart.blockedTasks[0].id, taskA.id);

  // 解决 Open Questions
  fs.writeFileSync(
    path.join(repo, taskA.path, "prd.md"),
    "# Task A\n\n## Open Questions\n- [x] 已确认向后兼容\n",
    "utf8",
  );

  // 2. 成环 DAG 必须被拒绝
  assert.throws(
    () => startLoop(repo, {
      tasks: [taskA.id, taskB.id],
      dependsOn: [`${taskA.id}:${taskB.id}`, `${taskB.id}:${taskA.id}`],
    }),
    /环路/,
  );

  // 3. 在启动前制造 3 类既有脏基线：已暂存改动 + 未暂存改动 + 未跟踪文件
  fs.writeFileSync(path.join(repo, "wip-staged.js"), "export const s = 2;\n", "utf8");
  git(["add", "wip-staged.js"]);
  fs.writeFileSync(path.join(repo, "wip-unstaged.js"), "export const u = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "notes.tmp"), "do not touch\n", "utf8");

  // 给 taskC 在 task.json 中声明 depends_on: [taskB.id]（验证与 CLI --depends-on 合并）
  const taskCJsonPath = path.join(repo, taskC.path, "task.json");
  const taskCMeta = JSON.parse(fs.readFileSync(taskCJsonPath, "utf8"));
  taskCMeta.depends_on = [taskB.id];
  fs.writeFileSync(taskCJsonPath, `${JSON.stringify(taskCMeta, null, 2)}\n`, "utf8");

  // 4. 正常启动（A 依赖外部已完成 ext-done，B 依赖 A，C 依赖 B，D 无依赖）
  const started = startLoop(repo, {
    tasks: [taskB.id, taskA.id, taskC.id, taskD.id],
    dependsOn: [`${taskA.id}:${extDone.id}`, `${taskB.id}:${taskA.id}`],
    maxFixRounds: 1,
  });
  assert.equal(started.ok, true);
  assert.equal(Object.keys(started.state.protectedBaseline).length, 3);
  assert.equal(
    Object.keys(started.state.protectedBaseline).some((p) => p.includes(taskA.id)),
    false,
    "队列内新建任务元数据绝不应进入用户保护基线导致自锁",
  );

  // 5. 按 DAG 拓扑：尽管 B 排在队列第一位，因为依赖 A，所以 next 必须先激活 A
  const n1 = nextLoopTask(repo);
  assert.equal(n1.task.id, taskA.id);
  assert.equal(n1.resumed, false);

  // 6. 上下文压缩续跑：SessionStart Hook 输出活跃任务循环提示，再次 next 幂等返回 A（resumed: true）
  const hookOut = runSessionStartHook({ target: repo });
  assert.match(hookOut.hookSpecificOutput.additionalContext, new RegExp(`活跃任务循环：已完成 0/4；当前=${taskA.id}`));
  const n1Resume = nextLoopTask(repo);
  assert.equal(n1Resume.resumed, true);
  assert.equal(n1Resume.task.id, taskA.id);

  // 7. A 写入自有代码 feat-a.js，然后制造 pre-commit 钩子拒绝提交，验证索引与 task.json 完整回滚且不影响 wip-staged.js
  fs.writeFileSync(path.join(repo, "feat-a.js"), "export const a = 1;\n", "utf8");
  const hookPath = path.join(repo, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.throws(() => commitLoopTask(repo, { message: "feat(a): should rollback" }), /git commit 失败/);
  fs.unlinkSync(hookPath);

  const statusAfterRollback = git(["status", "--porcelain"]);
  assert.match(statusAfterRollback, /^M  wip-staged\.js$/m, "失败回滚必须保留原有预暂存文件");
  assert.match(statusAfterRollback, /^\?\? feat-a\.js$/m, "失败回滚必须清理 git add -N 痕迹");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(repo, taskA.path, "task.json"), "utf8")).status,
    "in_progress",
    "提交失败必须回滚 task.json 状态",
  );

  // 8. A 正常提交：仅提交 feat-a.js，3 个受保护脏基线文件原封不动（包含 wip-staged.js 仍处于暂存态）
  const cmA = commitLoopTask(repo, { message: "feat(a): add feat-a" });
  assert.ok(cmA.commitSha);
  assert.deepEqual(cmA.committedFiles, ["feat-a.js"]);
  const showA = git(["show", "--name-status", "--format=", "HEAD"]).trim();
  assert.equal(showA, "A\tfeat-a.js", "本地 commit-only 严禁把预暂存 wip-staged.js 混进提交");
  const afterAStatus = git(["status", "--porcelain"]);
  assert.match(afterAStatus, /^M  wip-staged\.js$/m);
  assert.match(afterAStatus, /^ M wip-unstaged\.js$/m);
  assert.match(afterAStatus, /^\?\? notes\.tmp$/m);

  // 9. 下一个就绪任务为 B：B 修改 shared-failed.js，先 retry 1 次（仍在预算内），再 retry 超预算转 failed，仅阻塞 C 不阻塞 D
  const n2 = nextLoopTask(repo);
  assert.equal(n2.task.id, taskB.id);
  fs.writeFileSync(path.join(repo, "shared-failed.js"), "export const broken = true;\n", "utf8");

  const retry1 = failLoopTask(repo, { retry: true, reason: "test failure 1" });
  assert.equal(retry1.status, "in_progress");
  assert.equal(retry1.fixRounds, 1);

  const retry2 = failLoopTask(repo, { retry: true, reason: "test failure 2" });
  assert.equal(retry2.status, "failed");
  assert.deepEqual(retry2.blockedDownstream, [taskC.id]);
  assert.deepEqual(retry2.promotedProtected, ["shared-failed.js"]);

  // 10. 独立任务 D 仍可被调度，且若误改失败任务 B 的遗留文件 shared-failed.js 会被基线漂移拦截
  const n3 = nextLoopTask(repo);
  assert.equal(n3.task.id, taskD.id);
  fs.writeFileSync(path.join(repo, "shared-failed.js"), "export const hijacked = true;\n", "utf8");
  fs.writeFileSync(path.join(repo, "feat-d.js"), "export const d = 1;\n", "utf8");
  assert.throws(() => commitLoopTask(repo, { message: "feat(d): should fail drift" }), /受保护脏基线文件发生漂移/);

  // 恢复 shared-failed.js 原内容后，D 正常提交（不包含 shared-failed.js）
  fs.writeFileSync(path.join(repo, "shared-failed.js"), "export const broken = true;\n", "utf8");
  const cmD = commitLoopTask(repo, { message: "feat(d): add feat-d" });
  assert.deepEqual(cmD.committedFiles, ["feat-d.js"]);

  // 11. 再次 next 收敛为 finished_with_blocks（完成 2/4，失败 1，阻塞 1）
  const done = nextLoopTask(repo);
  assert.equal(done.status, "finished_with_blocks");
  assert.equal(done.summary.completed, 2);
  assert.equal(done.summary.failed, 1);
  assert.equal(done.summary.blocked, 1);
  assert.equal(done.summary.commits.length, 2);
});

test("M2b 红队门禁绑定（mode + diff 指纹 + 2 轮硬停损）与真实 CLI 端到端", async (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-rt-");
  const task1 = createTask(repo, { slug: "rt-task", title: "RedTeam Gated Task" });
  // 将 task.json 预先纳入 Git 跟踪，验证提交时自动同步 completed 状态进入提交
  git(["add", task1.path]);
  git(["commit", "-m", "chore: add task1"]);

  const started = startLoop(repo, {
    tasks: [task1.id],
    requireRedTeam: true,
  });
  assert.equal(started.ok, true);
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "core.js"), "export const v = 1;\n", "utf8");

  // 1. 仅过 design 红队 PASS 绝不能替代 diff 红队 PASS
  await runLoopRedTeam(repo, {
    mode: "design",
    runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-design", output: "VERDICT: PASS" }),
  });
  assert.throws(() => commitLoopTask(repo, { message: "feat: premature" }), /尚缺有效的 diff 红队 PASS/);

  // 2. diff 红队返回 REVISE 阻断提交
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-diff-1", output: "VERDICT: REVISE" }),
  });
  assert.throws(() => commitLoopTask(repo, { message: "feat: unfixed revise" }), /最近一次 diff 红队结果/);

  // 3. 修改后第 2 轮 diff 红队 PASS
  fs.writeFileSync(path.join(repo, "core.js"), "export const v = 2;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-diff-2", output: "VERDICT: PASS" }),
  });

  // 4. 第 3 轮 diff 红队触发 2 轮硬停损
  await assert.rejects(
    () => runLoopRedTeam(repo, {
      mode: "diff",
      runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-diff-3", output: "VERDICT: PASS" }),
    }),
    /红队硬停损上限/,
  );

  // 5. 若在 diff PASS 后又篡改代码，指纹过期阻断提交（需显式 --allow-no-red-team 豁免或重审）
  fs.writeFileSync(path.join(repo, "core.js"), "export const v = 3;\n", "utf8");
  assert.equal(getLoopStatus(repo).redTeamStatus, "stale");
  assert.throws(() => commitLoopTask(repo, { message: "feat: stale diff" }), /代码又发生变动/);

  // 恢复至受审版本 v = 2 后，指纹重新匹配，顺利本地提交（并核对实际 Git 提交内 task.json 为 completed）
  fs.writeFileSync(path.join(repo, "core.js"), "export const v = 2;\n", "utf8");
  const cm = commitLoopTask(repo, { message: "feat: pass red-team" });
  assert.ok(cm.committedFiles.includes("core.js"));
  assert.ok(cm.committedFiles.includes(`${task1.path}/task.json`));
  const committedTaskJson = JSON.parse(git(["show", `HEAD:${task1.path}/task.json`]));
  assert.equal(committedTaskJson.status, "completed", "必须真实提交进 Git HEAD，而非仅工作区更新");

  // 6. 真实 CLI 子进程验证 `ftl loop status --json` 与 `ftl loop stop --reset`
  const stCli = spawnSync(process.execPath, [CLI, "loop", "status", "--target", repo, "--json"], {
    encoding: "utf8",
    env: { ...process.env, FLOWER_NO_TELEMETRY: "1" },
  });
  assert.equal(stCli.status, 0, stCli.stderr);
  const stJson = JSON.parse(stCli.stdout);
  assert.equal(stJson.summary.completed, 1);

  const resetCli = spawnSync(process.execPath, [CLI, "loop", "stop", "--reset", "--target", repo, "--json"], {
    encoding: "utf8",
    env: { ...process.env, FLOWER_NO_TELEMETRY: "1" },
  });
  assert.equal(resetCli.status, 0, resetCli.stderr);
  assert.equal(JSON.parse(resetCli.stdout).removed, true);
  assert.equal(stopLoop(repo).status, "none");
});

test("M2b Round 1 红队 10 项 P1 回归：--files 目录拦截、部分提交遗留晋升、Monorepo 边界、损坏 task.json、异步红队竞态、design 不盖 diff REVISE、CLI 缺值与提交后自愈", async (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-r1-");

  // 1. P1-1 & P1-3：--files 禁止传目录绕过基线保护；部分提交遗留文件自动晋升保护防污染 B
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "wip.js"), "export const wip = 1;\n", "utf8");
  git(["add", "src/wip.js"]);
  git(["commit", "-m", "chore: add src/wip"]);
  fs.writeFileSync(path.join(repo, "src", "wip.js"), "export const wip = 2;\n", "utf8");
  git(["add", "src/wip.js"]);

  const tA = createTask(repo, { slug: "part-a", title: "Part A" });
  const tB = createTask(repo, { slug: "part-b", title: "Part B" });
  startLoop(repo, { tasks: [tA.id, tB.id] });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "src", "feat-a.js"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "src", "shared.js"), "export const fromA = 1;\n", "utf8");

  assert.throws(
    () => commitLoopTask(repo, { files: ["src"], message: "feat: bad dir" }),
    /不允许传入目录/,
  );
  // Round2 P1-1 & Codex #5：--files 通配符先被自有改动集合白名单拦截，绝不触碰 Git 或带进 src/wip.js
  assert.throws(
    () => commitLoopTask(repo, { files: ["src/*.js"], message: "feat: bad glob" }),
    /不属于当前任务自有改动范围/,
  );
  assert.match(git(["status", "--porcelain"]), /^M  src\/wip\.js$/m, "通配符失败后受保护文件必须原样保持暂存");

  // 2. P1-7：diff REVISE 后再跑 design PASS 绝不能解除 REVISE 阻断
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-d1", output: "VERDICT: REVISE" }),
  });
  await runLoopRedTeam(repo, {
    mode: "design",
    runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-des", output: "VERDICT: PASS" }),
  });
  assert.throws(
    () => commitLoopTask(repo, { files: ["src/feat-a.js"], message: "feat: should stay blocked" }),
    /最近一次 diff 红队结果/,
  );

  // 显式豁免部分提交 feat-a.js 后，遗留的 src/shared.js 必须晋升为 protectedBaseline
  const partialCommit = commitLoopTask(repo, {
    files: ["src/feat-a.js"],
    message: "feat(a): partial commit",
    allowNoRedTeam: true,
  });
  assert.deepEqual(partialCommit.promotedLeftovers, ["src/shared.js"]);

  // B 若篡改 A 遗留的 src/shared.js，必须触发基线漂移拒提
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "src", "shared.js"), "export const fromB = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "src", "feat-b.js"), "export const b = 1;\n", "utf8");
  assert.throws(
    () => commitLoopTask(repo, { message: "feat(b): should block leftover hijack" }),
    /受保护脏基线文件发生漂移/,
  );
  fs.writeFileSync(path.join(repo, "src", "shared.js"), "export const fromA = 1;\n", "utf8");

  // 3. P1-6 & Round2 P1-6：并发同任务红队被 in-flight 锁拦截；异步红队返回期间被 stop --reset 换新循环不覆写
  const tNew = createTask(repo, { slug: "fresh-loop", title: "Fresh Loop" });
  let resolveSlowRt;
  const slowRtPromise = runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: () => new Promise((resolve) => { resolveSlowRt = resolve; }),
  });
  await assert.rejects(
    () => runLoopRedTeam(repo, {
      mode: "diff",
      runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-dup", output: "VERDICT: PASS" }),
    }),
    /已有正在进行的红队审查/,
  );
  stopLoop(repo, { reset: true });
  const freshStarted = startLoop(repo, { tasks: [tNew.id] });
  const freshLoopId = freshStarted.state.id;
  resolveSlowRt({ exitCode: 0, verdict: "PASS", sessionId: "s-old", output: "VERDICT: PASS" });
  const staleRes = await slowRtPromise;
  assert.equal(staleRes.staleStateIgnored, true);
  assert.equal(getLoopStatus(repo).summary.id, freshLoopId, "旧异步红队绝不能覆盖新启动的循环状态");
  stopLoop(repo, { reset: true });

  // 4. P1-5：损坏的 task.json 立即报错，绝不静默丢弃 depends_on
  const tBad = createTask(repo, { slug: "bad-json", title: "Bad JSON" });
  fs.writeFileSync(path.join(repo, tBad.path, "task.json"), "{ invalid json,", "utf8");
  assert.throws(() => startLoop(repo, { tasks: [tBad.id] }), /任务元数据 JSON 损坏/);

  // 5. P1-4：Monorepo 子目录（--target apps/web）绝不把兄弟目录 apps/api 纳入自动提交
  const monoDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-m2b-mono-"));
  t.after(() => fs.rmSync(monoDir, { recursive: true, force: true }));
  const monoReal = canonicalRealpath(monoDir);
  const mgit = (args) => assert.equal(spawnSync("git", args, { cwd: monoReal, encoding: "utf8" }).status, 0);
  mgit(["init"]);
  mgit(["config", "user.email", "m@e.com"]);
  mgit(["config", "user.name", "M"]);
  const webRoot = path.join(monoReal, "apps", "web");
  const apiRoot = path.join(monoReal, "apps", "api");
  fs.mkdirSync(path.join(webRoot, ".trellis", "tasks"), { recursive: true });
  fs.mkdirSync(apiRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, "index.js"), "export const w = 1;\n", "utf8");
  fs.writeFileSync(path.join(apiRoot, "server.js"), "export const s = 1;\n", "utf8");
  mgit(["add", "."]);
  mgit(["commit", "-m", "init mono"]);

  const webTask = createTask(webRoot, { slug: "web-ui", title: "Web UI" });
  startLoop(webRoot, { tasks: [webTask.id] });
  nextLoopTask(webRoot);
  fs.writeFileSync(path.join(webRoot, "btn.js"), "export const btn = 1;\n", "utf8");
  fs.writeFileSync(path.join(apiRoot, "other.js"), "export const api = 2;\n", "utf8");
  const webCommit = commitLoopTask(webRoot, { message: "feat(web): add btn" });
  assert.deepEqual(webCommit.committedFiles, ["apps/web/btn.js"]);

  // 6. P1-8：CLI 参数缺值（--files "" 与 --max-fix-rounds 缺值后接 --require-red-team）直接拒绝
  const emptyFilesCli = spawnSync(process.execPath, [CLI, "loop", "commit", "--files", "", "--target", webRoot], {
    encoding: "utf8",
    env: { ...process.env, FLOWER_NO_TELEMETRY: "1" },
  });
  assert.notEqual(emptyFilesCli.status, 0);
  assert.match(emptyFilesCli.stderr, /--files 不能为空/);

  const missingNumCli = spawnSync(
    process.execPath,
    [CLI, "loop", "start", webTask.id, "--max-fix-rounds", "--require-red-team", "--target", webRoot],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1" } },
  );
  assert.notEqual(missingNumCli.status, 0);
  assert.match(missingNumCli.stderr, /缺少必填值/);

  // 7. P1-10 & Round2 P1-10 & Codex #6：真实 commitLoopTask 在 git commit 后 state 落盘前崩溃，再次 next 验证 pendingCommit 证据后自愈推进并晋升遗留文件
  const tHeal1 = createTask(webRoot, { slug: "heal-1", title: "Heal 1" });
  const tHeal2 = createTask(webRoot, { slug: "heal-2", title: "Heal 2" });
  stopLoop(webRoot, { reset: true });
  startLoop(webRoot, { tasks: [tHeal1.id, tHeal2.id] });
  nextLoopTask(webRoot);
  fs.writeFileSync(path.join(webRoot, "healed.js"), "export const h = 1;\n", "utf8");
  fs.writeFileSync(path.join(webRoot, "healed-leftover.js"), "export const lo = 1;\n", "utf8");
  assert.throws(
    () => commitLoopTask(webRoot, {
      files: ["healed.js"],
      message: "feat(web): healed partial",
      onAfterGitCommit() {
        throw new Error("simulated crash before loop state flush");
      },
    }),
    /simulated crash before loop state flush/,
  );
  const healedNext = nextLoopTask(webRoot);
  assert.equal(healedNext.task.id, tHeal2.id, "真实 git commit 落盘但 state 未更新时，next 必须验证 pendingCommit 后自愈并推进至下一任务");
  assert.ok(
    getLoopStatus(webRoot).protectedPaths.includes("apps/web/healed-leftover.js"),
    "自愈推进时必须把部分提交遗留文件晋升入保护基线",
  );

  // 8. Round2 P1-5：运行期间 task.json 被改坏，提交前立即拦截绝不覆盖原文件
  fs.writeFileSync(path.join(webRoot, tHeal2.path, "task.json"), "{ corrupted mid-run,", "utf8");
  fs.writeFileSync(path.join(webRoot, "heal2.js"), "export const h2 = 1;\n", "utf8");
  assert.throws(
    () => commitLoopTask(webRoot, { message: "feat(web): should reject corrupt task.json" }),
    /任务元数据 JSON 损坏/,
  );
  assert.equal(
    fs.readFileSync(path.join(webRoot, tHeal2.path, "task.json"), "utf8"),
    "{ corrupted mid-run,",
    "提交拦截后绝不能覆盖用户损坏的原 task.json",
  );

  // 9. runLoopRedTeam 正确透传 open 选项（供 `ftl loop red-team --open` 启动即弹窗实时观测）
  let receivedOpen = null;
  await runLoopRedTeam(webRoot, {
    mode: "design",
    open: true,
    runRedTeamImpl: async (_root, opts) => {
      receivedOpen = opts.open;
      return { ok: true, exitCode: 0, verdict: "PASS", sessionId: "s-open-check", output: "VERDICT: PASS" };
    },
  });
  assert.equal(receivedOpen, true, "runLoopRedTeam 必须将 open 选项透传给 runRedTeam");
});

test("M2b Codex #5/#6 回归：--files 严禁脱离自有审查集合、活跃循环锁定手工任务变更且外部伪造提交不触发自愈", async (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-c56-");
  const t1 = createTask(repo, { slug: "c5-first", title: "First" });
  const t2 = createTask(repo, { slug: "c5-second", title: "Second" });
  fs.writeFileSync(path.join(repo, t1.path, "prd.md"), "# First\n", "utf8");
  fs.writeFileSync(path.join(repo, t2.path, "prd.md"), "# Second\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "chore: seed tasks"]);

  // 1. start → 修改无关文件（落在 start 与 next 之间）→ next → 写任务文件 → diff PASS
  startLoop(repo, {
    tasks: [t1.id, t2.id],
    dependsOn: [`${t2.id}:${t1.id}`],
    requireRedTeam: true,
  });
  fs.writeFileSync(path.join(repo, "unrelated-before-next.txt"), "drift\n", "utf8");
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "task1.js"), "export const t1 = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-c5", output: "VERDICT: PASS" }),
  });

  // Codex #5a：--files 严禁夹带其他队列任务目录文件或不在本任务自有改动集合中的文件。
  fs.writeFileSync(path.join(repo, t2.path, "prd.md"), "# Second edited\n", "utf8");
  assert.throws(
    () => commitLoopTask(repo, { files: ["task1.js", `${t2.path}/prd.md`], message: "feat: smuggle t2 prd" }),
    /禁止通过 --files 提交队列任务元数据文件|不属于当前任务自有改动范围/,
  );
  git(["checkout", "--", `${t2.path}/prd.md`]);

  // Codex #5b：新增未审查文件在 diff PASS 后试图通过 --files 夹带，同样因指纹失效或范围外被拦下。
  fs.writeFileSync(path.join(repo, "unreviewed.js"), "export const bad = 1;\n", "utf8");
  assert.throws(
    () => commitLoopTask(repo, { files: ["task1.js", "unreviewed.js"], message: "feat: smuggle unreviewed" }),
    /发生变动|不属于当前任务自有改动范围/,
  );
  fs.rmSync(path.join(repo, "unreviewed.js"), { force: true });

  // Codex #5c：传入在 start→next 之间产生的无关文件或不在自有集合中的既有已跟踪文件（README.md），均在 Git 写盘前被拒绝。
  assert.throws(
    () => commitLoopTask(repo, { files: ["task1.js", "unrelated-before-next.txt"], message: "feat: smuggle pre-next file" }),
    /不属于当前任务自有改动范围/,
  );
  assert.throws(
    () => commitLoopTask(repo, { files: ["README.md"], message: "feat: commit unrelated tracked file" }),
    /不属于当前任务自有改动范围/,
  );

  // Codex #6a：循环运行期间手工 switch / clear / complete / archive 受管任务全部被 CLI/runtime 阻断。
  assert.throws(() => completeTask(repo, { id: t1.id }), /运行中的 ftl loop/);
  assert.throws(() => switchTask(repo, t2.id), /运行中的 ftl loop/);
  assert.throws(() => clearCurrentTask(repo), /运行中的 ftl loop/);
  assert.throws(() => archiveTask(repo, { id: t1.id }), /运行中的 ftl loop/);

  // Codex #6b：外部手工篡改 task.json 为 completed 并做一笔无关 git commit，绝不能触发自愈推进并放行下游 t2。
  const t1JsonPath = path.join(repo, t1.path, "task.json");
  const originalT1Json = fs.readFileSync(t1JsonPath, "utf8");
  const forged = JSON.parse(originalT1Json);
  forged.status = "completed";
  fs.writeFileSync(t1JsonPath, `${JSON.stringify(forged, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(repo, "forged-unrelated.txt"), "forged\n", "utf8");
  git(["add", "forged-unrelated.txt"]);
  git(["commit", "-m", "chore: external unrelated commit"]);

  const stillOnT1 = nextLoopTask(repo);
  assert.equal(stillOnT1.task.id, t1.id, "缺少 pendingCommit 证据的外部提交绝不能伪造推进循环与放行下游");
  assert.equal(stillOnT1.resumed, true);
  assert.equal(getLoopStatus(repo).tasks.find((x) => x.id === t1.id)?.status, "in_progress");

  // 恢复 task.json 并允许在 ownedFiles 内部精确收缩提交 task1.js。
  fs.writeFileSync(t1JsonPath, originalT1Json, "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-c5-2", output: "VERDICT: PASS" }),
  });
  const okCommit = commitLoopTask(repo, { files: ["task1.js"], message: "feat(t1): exact owned commit" });
  assert.deepEqual(okCommit.committedFiles.sort(), [`${t1.path}/task.json`, "task1.js"]);
  assert.deepEqual(okCommit.promotedLeftovers, []);
  assert.equal(fs.existsSync(path.join(repo, "unrelated-before-next.txt")), true);
});

