import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../../src/core/channel/process-tree.js";
import {
  commitLoopTask,
  failLoopTask,
  getLoopRedTeamJobStatus,
  getLoopStatus,
  nextLoopTask,
  recoverLoopRedTeamJob,
  runLoopRedTeam,
  scanUnresolvedOpenQuestions,
  sendLoopRedTeamJobMessage,
  startLoop,
  startLoopRedTeamJob,
  stopLoop,
  stopLoopRedTeamJob,
  waitLoopRedTeamJob,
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

/** 创建带有效精炼 prd.md 的任务夹具（用于非空 PRD 门禁场景的常规循环测试）。 */
function createReadyTask(repo, opts) {
  const created = createTask(repo, opts);
  fs.writeFileSync(
    path.join(repo, created.path, "prd.md"),
    `# ${created.task.title}\n\n## Goal\n\n- 完成 ${created.task.title} 核心实现\n\n## Acceptance Criteria\n\n- 对应单测与边界校验通过\n`,
    "utf8",
  );
  return created;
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
  const taskA = createReadyTask(repo, { slug: "task-a", title: "Task A" });
  const taskB = createReadyTask(repo, { slug: "task-b", title: "Task B" });
  const taskC = createReadyTask(repo, { slug: "task-c", title: "Task C" });
  const taskD = createReadyTask(repo, { slug: "task-d", title: "Task D" });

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

  // 6. 上下文压缩续跑：SessionStart Hook 输出活跃任务循环提示，compact 时分流为循环专属提示（绝不引流至 ftl-push 人工确认），再次 next 幂等返回 A（resumed: true）
  const hookOut = runSessionStartHook({ target: repo });
  assert.match(hookOut.hookSpecificOutput.additionalContext, new RegExp(`活跃任务循环：已完成 0/4；当前=${taskA.id}`));
  assert.doesNotMatch(hookOut.hookSpecificOutput.additionalContext, /压缩续跑提示/);

  const compactHookOut = runSessionStartHook({ target: repo, stdinData: { source: "compact" } });
  const compactCtx = compactHookOut.hookSpecificOutput.additionalContext;
  assert.match(compactCtx, /压缩续跑提示（`ftl loop` 自动推进中）/);
  assert.match(compactCtx, /切勿停下等人工确认或转入 `ftl-push`/);
  assert.match(compactCtx, /直接运行 `ftl loop next --json` 断点续跑/);
  assert.match(compactCtx, /跨子仓时保留原 `--target`/);
  assert.match(compactCtx, /本地 `ftl loop commit`/);
  assert.doesNotMatch(compactCtx, /已有有效提交授权/, "活跃 ftl loop 下 compact 不得注入交互态 ftl-push 确认提醒");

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

  // 8. A 正常提交：仅提交 feat-a.js 与当前任务归档文件，3 个受保护脏基线文件原封不动（包含 wip-staged.js 仍处于暂存态）
  const cmA = commitLoopTask(repo, { message: "feat(a): add feat-a" });
  assert.ok(cmA.commitSha);
  assert.equal(cmA.archived, true);
  assert.equal(cmA.archiveCommitted, true);
  assert.deepEqual(
    cmA.committedFiles,
    [`${cmA.archivedTo}/prd.md`, `${cmA.archivedTo}/task.json`, "feat-a.js"].sort(),
  );
  const showA = git(["show", "--name-status", "--format=", "HEAD"]).trim();
  assert.match(showA, /^A\tfeat-a\.js$/m, "本地 commit-only 必须提交自有业务代码");
  assert.doesNotMatch(showA, /wip-staged\.js/, "本地 commit-only 严禁把预暂存 wip-staged.js 混进提交");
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

  // 恢复 shared-failed.js 原内容后，D 正常提交（包含 D 自身归档但不包含 shared-failed.js）
  fs.writeFileSync(path.join(repo, "shared-failed.js"), "export const broken = true;\n", "utf8");
  const cmD = commitLoopTask(repo, { message: "feat(d): add feat-d" });
  assert.equal(cmD.archived, true);
  assert.equal(cmD.archiveCommitted, true);
  assert.deepEqual(
    cmD.committedFiles,
    [`${cmD.archivedTo}/prd.md`, `${cmD.archivedTo}/task.json`, "feat-d.js"].sort(),
  );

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
  const task1 = createReadyTask(repo, { slug: "rt-task", title: "RedTeam Gated Task" });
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

  // 恢复至受审版本 v = 2 后，指纹重新匹配，顺利本地提交（并核对实际 Git 提交内已归档且 task.json 为 completed）
  fs.writeFileSync(path.join(repo, "core.js"), "export const v = 2;\n", "utf8");
  const cm = commitLoopTask(repo, { message: "feat: pass red-team" });
  assert.ok(cm.committedFiles.includes("core.js"));
  assert.equal(cm.archived, true);
  assert.equal(cm.archiveCommitted, true);
  assert.ok(cm.committedFiles.includes(`${task1.path}/task.json`));
  assert.ok(cm.committedFiles.includes(`${cm.archivedTo}/task.json`));
  const committedTaskJson = JSON.parse(git(["show", `HEAD:${cm.archivedTo}/task.json`]));
  assert.equal(committedTaskJson.status, "completed", "必须真实提交进 Git HEAD 归档路径，而非仅工作区更新");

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

  const tA = createReadyTask(repo, { slug: "part-a", title: "Part A" });
  const tB = createReadyTask(repo, { slug: "part-b", title: "Part B" });
  startLoop(repo, { tasks: [tA.id, tB.id], requireRedTeam: true });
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
  const tNew = createReadyTask(repo, { slug: "fresh-loop", title: "Fresh Loop" });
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

  const webTask = createReadyTask(webRoot, { slug: "web-ui", title: "Web UI" });
  startLoop(webRoot, { tasks: [webTask.id] });
  nextLoopTask(webRoot);
  fs.writeFileSync(path.join(webRoot, "btn.js"), "export const btn = 1;\n", "utf8");
  fs.writeFileSync(path.join(apiRoot, "other.js"), "export const api = 2;\n", "utf8");
  const webCommit = commitLoopTask(webRoot, { message: "feat(web): add btn" });
  assert.equal(webCommit.archived, true);
  assert.equal(webCommit.archiveCommitted, true);
  assert.deepEqual(
    webCommit.committedFiles,
    [`apps/web/${webCommit.archivedTo}/prd.md`, `apps/web/${webCommit.archivedTo}/task.json`, "apps/web/btn.js"].sort(),
  );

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
  const tHeal1 = createReadyTask(webRoot, { slug: "heal-1", title: "Heal 1" });
  const tHeal2 = createReadyTask(webRoot, { slug: "heal-2", title: "Heal 2" });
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
  fs.writeFileSync(path.join(repo, t1.path, "prd.md"), "# First\n\n## Goal\n- First goal\n", "utf8");
  fs.writeFileSync(path.join(repo, t2.path, "prd.md"), "# Second\n\n## Goal\n- Second goal\n", "utf8");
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
  assert.equal(okCommit.archived, true);
  assert.equal(okCommit.archiveCommitted, true);
  assert.deepEqual(
    okCommit.committedFiles.sort(),
    [
      `${t1.path}/prd.md`,
      `${t1.path}/task.json`,
      `${okCommit.archivedTo}/prd.md`,
      `${okCommit.archivedTo}/task.json`,
      "task1.js",
    ].sort(),
  );
  assert.deepEqual(okCommit.promotedLeftovers, []);
  assert.equal(fs.existsSync(path.join(repo, "unrelated-before-next.txt")), true);
});

test("M2b 异步红队全链路：start/wait/status/send/recover/stop、轮次防绕过、提示改写、竞态与 --reset 回收", async (t) => {
  const { repo } = makeTempGitRepo(t, "flower-m2b-async-rt-");
  const t1 = createReadyTask(repo, { slug: "async-one", title: "Async RedTeam Task" });
  startLoop(repo, { tasks: [t1.id], requireRedTeam: true });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "feature.js"), "export const v = 1;\n", "utf8");

  // 构造可精确控态的内存作业表模拟真实 red-team-jobs.js 生命周期，覆盖全部状态机路径。
  const jobs = new Map();
  const stoppedIds = [];
  let seq = 0;
  const makeFakeJobsApi = (overrides = {}) => ({
    startRedTeamJob: async (root, opts) => {
      seq += 1;
      const jobId = `rt-fake-${seq}`;
      const snap = {
        jobId,
        projectRoot: root,
        status: "running",
        mode: opts.mode,
        provider: "codex",
        transport: "hc",
        done: false,
        elapsedSec: 5,
        hardTimeoutSec: 600,
        toolCount: 2,
        attachCommand: "ftl channel attach ft-rt-demo --observe",
        attention: {
          kind: "approaching_timeout",
          severity: "high",
          message: "临近超时",
          suggestedAction: "请尽快收口",
          suggestedCommand: `ftl red-team send ${jobId} "收口" --target ${JSON.stringify(root)}`,
        },
        recoveryHint: null,
        result: null,
      };
      jobs.set(jobId, snap);
      return snap;
    },
    getRedTeamJobStatus: (_root, jobId) => {
      const snap = jobs.get(jobId);
      if (!snap) throw new Error(`未找到红队作业状态文件:${jobId}`);
      return { ...snap };
    },
    waitRedTeamJob: async (_root, jobId) => {
      const snap = jobs.get(jobId);
      return { done: Boolean(snap.done), attentionTriggered: Boolean(snap.attention && !snap.done), snapshot: { ...snap } };
    },
    sendRedTeamJobMessage: async (root, jobId, message) => {
      const old = jobs.get(jobId);
      if (old.transport === "hc" && !old.done) {
        return { delivered: true, mode: "hc_send", jobId, snapshot: { ...old, lastMessage: message } };
      }
      old.status = "superseded";
      old.done = true;
      seq += 1;
      const nextId = `rt-fake-${seq}`;
      const nextSnap = {
        ...old,
        jobId: nextId,
        previousJobId: jobId,
        status: "running",
        transport: "headless",
        done: false,
        attention: null,
        recoveryHint: null,
        result: null,
      };
      jobs.set(nextId, nextSnap);
      return { delivered: true, mode: "headless_resume", jobId: nextId, previousJobId: jobId, snapshot: nextSnap };
    },
    recoverRedTeamJob: async (root, jobId, opts) => {
      const old = jobs.get(jobId);
      if (!old.done) {
        old.status = "superseded";
        old.done = true;
      }
      seq += 1;
      const nextId = `rt-fake-${seq}`;
      const nextSnap = {
        jobId: nextId,
        projectRoot: root,
        status: "running",
        mode: old.mode,
        provider: opts.strategy === "homogenous" ? "claude" : "codex",
        transport: opts.strategy === "headless" ? "headless" : "hc",
        done: false,
        elapsedSec: 0,
        hardTimeoutSec: 600,
        toolCount: 0,
        attention: null,
        recoveryHint: null,
        result: null,
      };
      jobs.set(nextId, nextSnap);
      return { strategy: opts.strategy || "auto", previousJobId: jobId, snapshot: nextSnap };
    },
    stopRedTeamJob: (_root, jobId) => {
      stoppedIds.push(jobId);
      const snap = jobs.get(jobId);
      if (snap) {
        snap.status = "stopped";
        snap.done = true;
      }
      return snap ? { ...snap } : { jobId, status: "stopped", done: true };
    },
    ...overrides,
  });

  const api = makeFakeJobsApi();

  // 1. start 启动成功：自愈提示命令改写回 ftl loop red-team，保留 attachCommand，续跑与状态可见 activeRedTeamJob
  const started = await startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: api });
  assert.equal(started.snapshot.jobId, "rt-fake-1");
  assert.match(started.snapshot.attention.suggestedCommand, new RegExp(`^ftl loop red-team send ${t1.id} `));
  assert.equal(started.snapshot.attachCommand, "ftl channel attach ft-rt-demo --observe");
  assert.equal(getLoopStatus(repo).activeRedTeamJob?.jobId, "rt-fake-1");
  assert.equal(nextLoopTask(repo, { redTeamJobsImpl: api }).activeRedTeamJob?.jobId, "rt-fake-1");

  // 2. 进行中严禁并发双开与提前 commit
  await assert.rejects(() => startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: api }), /已有正在进行的红队作业/);
  assert.throws(() => commitLoopTask(repo, { message: "feat: premature", redTeamJobsImpl: api }), /尚有进行中的红队作业/);

  // 3. 心跳 wait 不提前结算；hc_send 保持同 jobId；作业超时失败（verdict=null）结算后不烧轮次且保留 lastRedTeamJobId
  const hb = await waitLoopRedTeamJob(repo, { redTeamJobsImpl: api });
  assert.equal(hb.done, false);
  assert.equal(hb.redTeamRounds, 0);

  const hcSent = await sendLoopRedTeamJobMessage(repo, { message: "请收口", redTeamJobsImpl: api });
  assert.equal(hcSent.mode, "hc_send");
  assert.equal(hcSent.jobId, "rt-fake-1");

  const job1 = jobs.get("rt-fake-1");
  job1.status = "failed";
  job1.done = true;
  job1.transport = "headless";
  job1.sessionId = "sid-timeout-1";
  job1.result = {
    ok: false,
    exitCode: 125,
    verdict: null,
    sessionId: "sid-timeout-1",
    error: "stall_timeout",
    recoveryHint: {
      action: "resume_and_converge",
      summary: "已保留会话，请续接",
      suggestedCommand: "ftl red-team --headless --resume sid-timeout-1",
      resumeCommand: "ftl red-team --headless --resume sid-timeout-1",
    },
  };
  job1.recoveryHint = job1.result.recoveryHint;

  const wTimeout = await waitLoopRedTeamJob(repo, { redTeamJobsImpl: api });
  assert.equal(wTimeout.done, true);
  assert.equal(wTimeout.redTeamRounds, 0, "超时故障（verdict=null）绝不应消耗红队轮次");
  assert.match(wTimeout.snapshot.recoveryHint.suggestedCommand, new RegExp(`^ftl loop red-team send ${t1.id} `));
  assert.equal(getLoopStatus(repo).activeRedTeamJob, null);

  // 4. 超时结算后若代码被改过，拒绝 send 续接旧会话（防指纹错绑）；恢复原代码后 send 无缝换号 headless_resume
  fs.writeFileSync(path.join(repo, "feature.js"), "export const v = 999;\n", "utf8");
  await assert.rejects(
    () => sendLoopRedTeamJobMessage(repo, { message: "输出 VERDICT", redTeamJobsImpl: api }),
    /已发生变化，拒绝通过 send 续接旧会话/,
  );
  fs.writeFileSync(path.join(repo, "feature.js"), "export const v = 1;\n", "utf8");

  const resumedSend = await sendLoopRedTeamJobMessage(repo, { message: "立即输出 VERDICT", redTeamJobsImpl: api });
  assert.equal(resumedSend.mode, "headless_resume");
  assert.equal(resumedSend.jobId, "rt-fake-2");
  assert.equal(getLoopStatus(repo).activeRedTeamJob?.jobId, "rt-fake-2");

  // 5. 作业 2 给出 REVISE 并通过 wait 结算（第 1 轮）；重复 wait 幂等不双计轮次；严禁对 completed REVISE 执行 send/recover 绕过上限
  const job2 = jobs.get("rt-fake-2");
  job2.status = "completed";
  job2.done = true;
  job2.result = { ok: false, exitCode: 2, verdict: "REVISE", sessionId: "sid-2", output: "VERDICT: REVISE" };

  const wRevise1 = await waitLoopRedTeamJob(repo, { redTeamJobsImpl: api });
  assert.equal(wRevise1.done, true);
  assert.equal(wRevise1.redTeamRounds, 1);
  const wReviseAgain = await waitLoopRedTeamJob(repo, { redTeamJobsImpl: api });
  assert.equal(wReviseAgain.redTeamRounds, 1, "重复 wait 绝不能二次递增 redTeamRounds");

  await assert.rejects(
    () => sendLoopRedTeamJobMessage(repo, { message: "改口 PASS", redTeamJobsImpl: api }),
    /已处于终态.*禁止通过 send/,
  );
  await assert.rejects(
    () => recoverLoopRedTeamJob(repo, { strategy: "homogenous", force: true, redTeamJobsImpl: api }),
    /已处于终态.*禁止通过 recover/,
  );

  // 6. 0ms 瞬时终态（双端 Provider 缺失 exit 10）：start 当场结算清空 activeRedTeamJob、不烧轮次，随后 recover 自愈成功
  const instantFailApi = makeFakeJobsApi({
    startRedTeamJob: async (root, opts) => {
      seq += 1;
      const jobId = `rt-fake-${seq}`;
      const snap = {
        jobId,
        projectRoot: root,
        status: "failed",
        mode: opts.mode,
        provider: "codex",
        done: true,
        result: {
          ok: false,
          exitCode: 10,
          verdict: null,
          error: "provider missing",
          recoveryHint: {
            action: "fallback_homogenous",
            summary: "异构缺失",
            suggestedCommand: "ftl red-team --provider claude",
            homogenousCommand: "ftl red-team --provider claude",
          },
        },
        recoveryHint: {
          action: "fallback_homogenous",
          summary: "异构缺失",
          suggestedCommand: "ftl red-team --provider claude",
          homogenousCommand: "ftl red-team --provider claude",
        },
      };
      jobs.set(jobId, snap);
      return snap;
    },
  });
  const instantStart = await startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: instantFailApi });
  assert.equal(instantStart.snapshot.done, true);
  assert.equal(instantStart.redTeamRounds, 1, "0ms 瞬时故障不消耗轮次");
  assert.equal(getLoopStatus(repo).activeRedTeamJob, null, "瞬时终态不应残留在 activeRedTeamJob");
  assert.match(instantStart.snapshot.recoveryHint.suggestedCommand, new RegExp(`^ftl loop red-team recover ${t1.id} --homogenous`));

  const recovered = await recoverLoopRedTeamJob(repo, { strategy: "homogenous", redTeamJobsImpl: api });
  assert.equal(recovered.previousJobId, instantStart.snapshot.jobId);
  assert.equal(getLoopStatus(repo).activeRedTeamJob?.jobId, recovered.snapshot.jobId);

  // 7. 交错 wait + recover 不误清空新作业：wait 旧作业返回 superseded 时不得覆盖已换号的 activeRedTeamJob
  const oldJobId = recovered.snapshot.jobId;
  const interleavedApi = makeFakeJobsApi({
    waitRedTeamJob: async (_root, jobId) => {
      // 模拟等待期间并发触发了 recover 换号，旧作业已 superseded。
      await recoverLoopRedTeamJob(repo, { strategy: "headless", redTeamJobsImpl: api });
      return { done: true, attentionTriggered: false, snapshot: { jobId, status: "superseded", done: true, result: null } };
    },
  });
  await waitLoopRedTeamJob(repo, { redTeamJobsImpl: interleavedApi });
  const afterInterleaveJobId = getLoopStatus(repo).activeRedTeamJob?.jobId;
  assert.ok(afterInterleaveJobId && afterInterleaveJobId !== oldJobId, "交错 wait 返回旧作业终态绝不能误清新换号的 activeRedTeamJob");

  // 8. 主动 stop 红队不消耗轮次、不覆盖既有记录
  const stoppedRt = stopLoopRedTeamJob(repo, { redTeamJobsImpl: api });
  assert.equal(stoppedRt.jobId, afterInterleaveJobId);
  assert.equal(getLoopStatus(repo).activeRedTeamJob, null);
  assert.equal(getLoopStatus(repo).tasks[0].redTeamRounds, 1);

  // 9. 启动窗口竞态：startRedTeamJob await 期间循环被 stop，返回后必须回收新拉起的孤立后台作业
  const raceApi = makeFakeJobsApi({
    startRedTeamJob: async (root, opts) => {
      const snap = await api.startRedTeamJob(root, opts);
      stopLoop(repo, { redTeamJobsImpl: api });
      return snap;
    },
  });
  const raced = await startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: raceApi });
  assert.equal(raced.staleStateIgnored, true);
  assert.ok(stoppedIds.includes(raced.snapshot.jobId), "启动竞态下必须立即回收新拉起的孤立后台红队作业");

  // 10. failLoopTask 与 stopLoop(--reset) 均自动回收活跃红队作业（含 --reset 容忍损坏 state.json）
  const t2 = createReadyTask(repo, { slug: "async-two", title: "Async Cleanup Task" });
  startLoop(repo, { tasks: [t2.id] });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "f2.js"), "export const x = 1;\n", "utf8");
  const s2 = await startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: api });
  failLoopTask(repo, { reason: "构建失败", redTeamJobsImpl: api });
  assert.ok(stoppedIds.includes(s2.snapshot.jobId), "failLoopTask 终态必须回收活跃红队作业");
  assert.equal(nextLoopTask(repo).status, "finished_with_blocks");

  const t3 = createReadyTask(repo, { slug: "async-three", title: "Async Reset Cleanup" });
  startLoop(repo, { tasks: [t3.id] });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "f3.js"), "export const y = 1;\n", "utf8");
  const s3 = await startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: api });
  stopLoop(repo, { reset: true, redTeamJobsImpl: api });
  assert.ok(stoppedIds.includes(s3.snapshot.jobId), "stopLoop --reset 必须在删盘前回收活跃红队作业");

  // 损坏 state.json 时 stop --reset 仍可正常清理不报错
  const statePath = path.join(repo, ".trellis/.runtime/loop/state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "{corrupt json", "utf8");
  assert.equal(stopLoop(repo, { reset: true }).removed, true);
});

test("M2b 红队门禁二分、ftl loop commit --force 真 CLI 放行、位置参数消歧与分命令退出码", async (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-gate-cli-");

  // 场景 A：未启用 --require-red-team 时，diff REVISE 分诊后可直接本地 commit，不硬卡并输出提示
  const tFree = createReadyTask(repo, { slug: "free-triage", title: "Free Triage Task" });
  startLoop(repo, { tasks: [tFree.id] });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "free.js"), "export const ok = true;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-free", output: "VERDICT: REVISE" }),
  });

  const cliFreeCommit = spawnSync(
    process.execPath,
    [CLI, "loop", "commit", "-m", "feat(free): triage dismissed", "--target", repo],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1" } },
  );
  assert.equal(cliFreeCommit.status, 0, cliFreeCommit.stderr);
  assert.match(cliFreeCommit.stdout, /已本地提交任务/);
  assert.match(cliFreeCommit.stdout, /已归档 → \.trellis\/tasks\/archive\//);
  assert.match(cliFreeCommit.stdout, /下一步: ftl loop next/);
  assert.match(cliFreeCommit.stdout, /未启用 --require-red-team 已按分诊放行/);
  const freeHeadFiles = git(["show", "--name-only", "--format=", "HEAD"]).trim().split("\n");
  assert.ok(freeHeadFiles.includes("free.js"));
  assert.ok(freeHeadFiles.some((f) => f.includes(`/archive/`) && f.endsWith(`${tFree.id}/task.json`)));
  assert.equal(nextLoopTask(repo).status, "completed");

  // 场景 B：启用 --require-red-team 时，REVISE 硬阻断；传 --force 真 CLI 成功放行（不再静默忽略 --force）
  const tHard = createReadyTask(repo, { slug: "hard-gate", title: "Hard Gate Task" });
  startLoop(repo, { tasks: [tHard.id], requireRedTeam: true });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "hard.js"), "export const strict = true;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-hard", output: "VERDICT: REVISE" }),
  });

  const cliBlocked = spawnSync(
    process.execPath,
    [CLI, "loop", "commit", "-m", "feat(hard): blocked", "--target", repo],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1" } },
  );
  assert.equal(cliBlocked.status, 1);
  assert.match(cliBlocked.stderr, /--require-red-team/);
  assert.match(cliBlocked.stderr, /--force/);

  const cliForced = spawnSync(
    process.execPath,
    [CLI, "loop", "commit", "-m", "feat(hard): human approved", "--force", "--target", repo],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1" } },
  );
  assert.equal(cliForced.status, 0, cliForced.stderr);
  assert.match(cliForced.stdout, /已本地提交任务/);
  assert.equal(nextLoopTask(repo).status, "completed");

  // 场景 C：真 CLI 位置参数消歧（不传 taskId 直接传 prompt）、0ms 双端缺失退出码 10 与 status 恒返 0
  const tCliRt = createReadyTask(repo, { slug: "cli-async-rt", title: "CLI Async RedTeam" });
  startLoop(repo, { tasks: [tCliRt.id], requireRedTeam: true });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "cli-rt.js"), "export const r = 1;\n", "utf8");

  const noProviderEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: path.join(repo, "__missing_codex__"),
    FLOWER_CHANNEL_CLAUDE_BIN: path.join(repo, "__missing_claude__"),
    FLOWER_NO_TELEMETRY: "1",
    FLOWER_NO_AUTO_INSTALL_HC: "1",
  };

  // 不传 taskId、直接传中文 prompt：不能把 prompt 误当 taskId 报"任务不在当前循环队列中"
  const cliStartMissing = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "start", "--mode", "diff", "--target", repo, "--json", "审查当前任务改动"],
    { encoding: "utf8", env: noProviderEnv },
  );
  assert.equal(cliStartMissing.status, 10, `双端 Provider 缺失时 start 应返回退出码 10: ${cliStartMissing.stderr}`);
  const startJson = JSON.parse(cliStartMissing.stdout);
  assert.equal(startJson.taskId, tCliRt.id);
  assert.equal(startJson.snapshot.result.exitCode, 10);

  // 对已失败（exit 10）作业运行只读 status 必须返回退出码 0（绝不把失败历史误作 status 命令崩溃）
  const cliStatusAfterFail = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "status", "--target", repo, "--json"],
    { encoding: "utf8", env: noProviderEnv },
  );
  assert.equal(cliStatusAfterFail.status, 0, cliStatusAfterFail.stderr);
  const statusJson = JSON.parse(cliStatusAfterFail.stdout);
  assert.equal(statusJson.taskId, tCliRt.id);
  assert.equal(statusJson.snapshot.status, "failed");
  assert.equal(getLoopRedTeamJobStatus(repo).snapshot.status, "failed");
});

test("M2b Diff 红队 Round 1 回归：stop 保留已完成 REVISE、交错 wait 不误杀 recover 新作业、send 报错改写与查询异常不伪造终态", async (t) => {
  const { repo } = makeTempGitRepo(t, "flower-m2b-rt-r1-");
  const { stopRedTeamJob, writeRedTeamJobRecord } = await import("../../src/core/channel/red-team-jobs.js");
  const t1 = createReadyTask(repo, { slug: "r1-guard", title: "Round 1 Guard Task" });
  startLoop(repo, { tasks: [t1.id], requireRedTeam: true });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "export const n = 1;\n", "utf8");

  // 1. P1-1（真实磁盘 stopRedTeamJob + stopLoopRedTeamJob）：首轮 PASS 后，第二轮后台已完成 REVISE，
  //    在 wait 之前调用 stop 必须保留并结算 REVISE，绝不可将其覆写为 stopped 放过硬门禁。
  const jobsRoot = path.join(repo, ".trellis/.runtime/red-team/jobs");
  const createDiskJob = (jobId, record) => {
    const dir = path.join(jobsRoot, jobId);
    fs.mkdirSync(dir, { recursive: true });
    writeRedTeamJobRecord(path.join(dir, "job.json"), {
      schemaVersion: 1,
      jobId,
      projectRoot: repo,
      mode: "diff",
      provider: "codex",
      transport: "headless",
      startedAt: new Date().toISOString(),
      ...record,
    });
  };

  createDiskJob("rt-disk-pass", {
    status: "completed",
    finishedAt: new Date().toISOString(),
    result: { ok: true, exitCode: 0, verdict: "PASS", sessionId: "s-1", output: "VERDICT: PASS" },
  });
  await startLoopRedTeamJob(repo, {
    mode: "diff",
    redTeamJobsImpl: {
      startRedTeamJob: async () => ({
        jobId: "rt-disk-pass",
        projectRoot: repo,
        status: "completed",
        mode: "diff",
        done: true,
        result: { ok: true, exitCode: 0, verdict: "PASS", sessionId: "s-1", output: "VERDICT: PASS" },
      }),
    },
  });
  assert.equal(getLoopStatus(repo).tasks[0].redTeamRounds, 1);

  createDiskJob("rt-disk-revise", {
    status: "running",
    pid: process.pid,
    result: null,
  });
  await startLoopRedTeamJob(repo, {
    mode: "diff",
    redTeamJobsImpl: {
      startRedTeamJob: async () => ({
        jobId: "rt-disk-revise",
        projectRoot: repo,
        status: "running",
        mode: "diff",
        done: false,
        result: null,
      }),
    },
  });

  // 模拟后台作业在 stop 前已落盘 completed REVISE
  createDiskJob("rt-disk-revise", {
    status: "completed",
    finishedAt: new Date().toISOString(),
    result: { ok: false, exitCode: 2, verdict: "REVISE", sessionId: "s-2", output: "VERDICT: REVISE" },
  });
  // 直接调用底层 stopRedTeamJob 也绝不覆写已完成的 status/result
  const diskStopped = stopRedTeamJob(repo, "rt-disk-revise", { reason: "late stop" });
  assert.equal(diskStopped.status, "completed");
  assert.equal(diskStopped.result?.verdict, "REVISE");

  const loopStopped = stopLoopRedTeamJob(repo);
  assert.equal(loopStopped.alreadyFinished, true);
  assert.equal(loopStopped.status, "completed");
  assert.equal(getLoopStatus(repo).tasks[0].redTeamRounds, 2, "已完成的第二轮 REVISE 必须被结算计入轮次");
  assert.throws(
    () => commitLoopTask(repo, { message: "feat: should stay blocked by settled REVISE" }),
    /最近一次 diff 红队结果为 REVISE/,
  );

  // 2. P1-2：真实中窗交错——recover 已将旧作业标 superseded、尚在拉起新作业 await 窗口内时并发 wait，
  //    wait 绝不可提前清空 activeRedTeamJob 导致 recover 误杀自己刚创建的新作业。
  const t2 = createReadyTask(repo, { slug: "r1-interleave", title: "Interleave Guard" });
  stopLoop(repo, { reset: true });
  startLoop(repo, { tasks: [t2.id], requireRedTeam: true });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "app2.js"), "export const m = 1;\n", "utf8");

  const memJobs = new Map();
  const killed = [];
  const memApi = {
    startRedTeamJob: async (root, opts) => {
      const snap = { jobId: "rt-mid-1", projectRoot: root, status: "running", mode: opts.mode, done: false, result: null };
      memJobs.set(snap.jobId, snap);
      return snap;
    },
    getRedTeamJobStatus: (_root, jobId) => ({ ...memJobs.get(jobId) }),
    waitRedTeamJob: async (_root, jobId) => {
      const snap = memJobs.get(jobId);
      return { done: Boolean(snap.done), attentionTriggered: false, snapshot: { ...snap } };
    },
    recoverRedTeamJob: async (root, jobId, opts) => {
      // 模拟底层真实时序：先将旧作业置为 superseded，再在启动新作业 await 窗口内触发另一终端 wait。
      const old = memJobs.get(jobId);
      old.status = "superseded";
      old.done = true;
      await waitLoopRedTeamJob(repo, { redTeamJobsImpl: memApi });
      assert.equal(
        getLoopStatus(repo).activeRedTeamJob?.jobId,
        "rt-mid-1",
        "换号进行中（redTeamInFlightPid 存活）时，wait 看到 superseded 绝不可提前清空旧绑定",
      );
      const next = { jobId: "rt-mid-2", projectRoot: root, status: "running", mode: old.mode, done: false, result: null };
      memJobs.set(next.jobId, next);
      return { strategy: opts.strategy || "headless", previousJobId: jobId, snapshot: next };
    },
    stopRedTeamJob: (_root, jobId) => {
      killed.push(jobId);
      const snap = memJobs.get(jobId);
      if (snap) {
        snap.status = "stopped";
        snap.done = true;
      }
      return { jobId, status: "stopped", done: true };
    },
  };
  await startLoopRedTeamJob(repo, { mode: "diff", redTeamJobsImpl: memApi });
  const recRes = await recoverLoopRedTeamJob(repo, { strategy: "headless", redTeamJobsImpl: memApi });
  assert.equal(recRes.staleStateIgnored, undefined, "recover 不应被并发 wait 误判为状态漂移");
  assert.equal(getLoopStatus(repo).activeRedTeamJob?.jobId, "rt-mid-2");
  assert.deepEqual(killed, [], "新拉起的自愈作业 rt-mid-2 绝不可被误杀");

  // 3. P1-5：无 sessionId 时 send 抛出的恢复引导必须改写为 ftl loop red-team recover
  await assert.rejects(
    () => sendLoopRedTeamJobMessage(repo, {
      message: "催收口",
      redTeamJobsImpl: {
        ...memApi,
        sendRedTeamJobMessage: async () => {
          throw new Error("作业 rt-mid-2 当前没有可写入的活 TUI 终端，请使用 `ftl red-team recover rt-mid-2 --headless` 重启");
        },
      },
    }),
    new RegExp(`ftl loop red-team recover ${t2.id} --headless`),
  );

  // 4. P1-6（真实文件系统故障直穿真实 getRedTeamJobStatus -> readJobRecordOrThrow）：
  //    将 job.json 路径占为目录触发真实 EISDIR（跨 root/非 root 稳定复现非 ENOENT 读取异常），
  //    验证真实底层不将其伪装成“未找到红队作业状态文件”，循环层透传异常且完整保留活跃作业绑定。
  const realIoJobDir = path.join(jobsRoot, "rt-mid-2");
  fs.mkdirSync(path.join(realIoJobDir, "job.json"), { recursive: true });
  assert.throws(
    () => commitLoopTask(repo, { message: "feat: must not bypass on real io error" }),
    (err) => err?.code === "EISDIR",
    "真实非 ENOENT 读取异常必须原样透传而非伪装成记录缺失",
  );
  assert.equal(getLoopStatus(repo).activeRedTeamJob?.jobId, "rt-mid-2", "真实 I/O 异常后必须完整保留活跃作业绑定");
  // 清理伪目录后确认真正缺失（ENOENT）仍可按 exit 11 释放卡死且不放行硬门禁
  fs.rmSync(realIoJobDir, { recursive: true, force: true });
  assert.throws(
    () => commitLoopTask(repo, { message: "feat: missing job settles fail-closed" }),
    /最近一次 diff 红队结果为 未通过/,
  );
  assert.equal(getLoopStatus(repo).activeRedTeamJob, null);

  // 5. Loop red-team `--effort` 透传验证（start / recover 与 CLI 拒绝非支持子命令参数）。
  const receivedEfforts = [];
  const effortApi = {
    startRedTeamJob: async (root, opts) => {
      receivedEfforts.push({ action: "start", effort: opts.effort });
      return { jobId: "rt-eff-1", projectRoot: root, status: "running", mode: opts.mode, done: false, result: null };
    },
    recoverRedTeamJob: async (root, jobId, opts) => {
      receivedEfforts.push({ action: "recover", jobId, effort: opts.effort });
      return {
        strategy: opts.strategy || "headless",
        previousJobId: jobId,
        snapshot: { jobId: "rt-eff-2", projectRoot: root, status: "running", mode: "diff", done: false, result: null },
      };
    },
    stopRedTeamJob: (_root, jobId) => ({ jobId, status: "stopped", done: true }),
    getRedTeamJobStatus: (_root, jobId) => ({ jobId, status: "running", done: false, result: null }),
  };
  await startLoopRedTeamJob(repo, { mode: "diff", effort: "xhigh", force: true, redTeamJobsImpl: effortApi });
  await recoverLoopRedTeamJob(repo, { strategy: "headless", effort: "high", force: true, redTeamJobsImpl: effortApi });
  assert.deepEqual(receivedEfforts, [
    { action: "start", effort: "xhigh" },
    { action: "recover", jobId: "rt-eff-1", effort: "high" },
  ]);
  const badLoopSendEffort = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "send", "--target", repo, "--effort", "high", "继续"],
    {
      encoding: "utf8",
      env: { ...process.env, FLOWER_NO_TELEMETRY: "1", FLOWER_NO_UPDATE_CHECK: "1" },
    },
  );
  assert.equal(badLoopSendEffort.status, 1);
  assert.match(badLoopSendEffort.stderr, /未知 loop red-team send 参数:--effort/);
});

test("M2b 空骨架 PRD 启动门禁、--allow-empty-prd 豁免、已完成免检与 Open Questions 混合阻断", (t) => {
  const { repo } = makeTempGitRepo(t, "flower-m2b-empty-prd-");
  const tEmpty = createTask(repo, { slug: "empty-prd", title: "Empty PRD Task" });
  const tOpenQ = createTask(repo, { slug: "open-q", title: "Open Q Task" });
  fs.writeFileSync(
    path.join(repo, tOpenQ.path, "prd.md"),
    "# Open Q Task\n\n## Goal\n- 目标明确\n\n## Open Questions\n- 是否保留兼容字段？\n",
    "utf8",
  );
  // 历史已完成任务即使 prd.md 为空骨架或残留 Open Questions 也不得误拦
  const tPreDone = createTask(repo, { slug: "pre-done", title: "Pre Done" });
  fs.writeFileSync(
    path.join(repo, tPreDone.path, "prd.md"),
    "# Pre Done\n\n## Open Questions\n- 历史遗留未勾选问题？\n",
    "utf8",
  );
  completeTask(repo, { id: tPreDone.id, archive: false });

  // 1. 纯空骨架 PRD 阻断（exit 2）
  const onlyEmpty = startLoop(repo, { tasks: [tEmpty.id, tPreDone.id] });
  assert.equal(onlyEmpty.ok, false);
  assert.equal(onlyEmpty.exitCode, 2);
  assert.deepEqual(onlyEmpty.emptyPrdTasks, [tEmpty.id]);
  assert.deepEqual(onlyEmpty.blockedTasks, []);

  // 2. 混合阻断：保留 blockedTasks 并增量返回 emptyPrdTasks；真实 CLI 同步打印两组阻断项并返回 exit 2
  const mixedCli = spawnSync(
    process.execPath,
    [CLI, "loop", "start", tOpenQ.id, tEmpty.id, "--target", repo],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1", FLOWER_NO_UPDATE_CHECK: "1" } },
  );
  assert.equal(mixedCli.status, 2);
  assert.match(mixedCli.stderr, new RegExp(tOpenQ.id));
  assert.match(mixedCli.stderr, /是否保留兼容字段/);
  assert.match(mixedCli.stderr, new RegExp(`空骨架/缺失 prd\\.md:.*${tEmpty.id}`));

  const mixedJsonCli = spawnSync(
    process.execPath,
    [CLI, "loop", "start", tOpenQ.id, tEmpty.id, "--target", repo, "--json"],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1", FLOWER_NO_UPDATE_CHECK: "1" } },
  );
  assert.equal(mixedJsonCli.status, 2);
  const mixedPayload = JSON.parse(mixedJsonCli.stdout);
  assert.equal(mixedPayload.blockedTasks[0].id, tOpenQ.id);
  assert.deepEqual(mixedPayload.emptyPrdTasks, [tEmpty.id]);

  // 3. 显式 --allow-empty-prd 放行空骨架任务（历史已完成项亦不被拦）
  const allowedCli = spawnSync(
    process.execPath,
    [CLI, "loop", "start", tEmpty.id, tPreDone.id, "--allow-empty-prd", "--target", repo, "--json"],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1", FLOWER_NO_UPDATE_CHECK: "1" } },
  );
  assert.equal(allowedCli.status, 0, allowedCli.stderr);
  assert.equal(JSON.parse(allowedCli.stdout).ok, true);
});

test("M2b 循环终态兜底归档入库（预完成/历史遗留任务）：已追踪/未追踪/A+AM 暂存任务、.gitignore 防单边删除、hook 失败/超时无损回滚与两类崩溃自愈", async (t) => {
  // 场景 1：混合预完成未归档（已追踪 + 未追踪 + 预暂存 A/AM）+ 失败/阻塞任务 + 无关 wip-staged/unstaged/notes.tmp
  {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-term-arch-");
    const tTracked = createReadyTask(repo, { slug: "tracked-old", title: "Tracked Old" });
    fs.writeFileSync(path.join(repo, tTracked.path, "design.md"), "# Tracked Design\n", "utf8");
    git(["add", tTracked.path]);
    git(["commit", "-m", "chore: track old task"]);
    completeTask(repo, { id: tTracked.id, archive: false });

    const tUntracked = createReadyTask(repo, { slug: "untracked-new", title: "Untracked New" });
    completeTask(repo, { id: tUntracked.id, archive: false });

    const tStaged = createReadyTask(repo, { slug: "staged-am", title: "Staged AM" });
    fs.writeFileSync(path.join(repo, tStaged.path, "design.md"), "# Design v1 (staged)\n", "utf8");
    git(["add", `${tStaged.path}/prd.md`, `${tStaged.path}/design.md`]);
    // 制造 AM 状态：工作区 design.md 继续更新为 v2
    fs.writeFileSync(path.join(repo, tStaged.path, "design.md"), "# Design v2 (worktree)\n", "utf8");
    completeTask(repo, { id: tStaged.id, archive: false });

    const tFail = createReadyTask(repo, { slug: "will-fail", title: "Will Fail" });
    const tBlocked = createReadyTask(repo, { slug: "will-block", title: "Will Block" });

    // 制造 3 类无关脏基线（含预暂存 wip-staged.js）
    fs.writeFileSync(path.join(repo, "wip-staged.js"), "export const s = 9;\n", "utf8");
    git(["add", "wip-staged.js"]);
    fs.writeFileSync(path.join(repo, "wip-unstaged.js"), "export const u = 9;\n", "utf8");
    fs.writeFileSync(path.join(repo, "notes.tmp"), "keep me\n", "utf8");

    const started = startLoop(repo, {
      tasks: [tTracked.id, tUntracked.id, tStaged.id, tFail.id, tBlocked.id],
      dependsOn: [`${tBlocked.id}:${tFail.id}`],
      maxFixRounds: 0,
    });
    assert.equal(started.ok, true);

    nextLoopTask(repo);
    failLoopTask(repo, { reason: "deliberate failure" });

    // 终态跃迁：兜底自动归档 3 个预完成未归档任务并做一笔精确本地提交；失败与阻塞任务留顶层；无关脏文件 100% 不动
    const terminal = nextLoopTask(repo);
    assert.equal(terminal.status, "finished_with_blocks");
    assert.equal(terminal.archiveResult.committed, true);
    assert.equal(terminal.archiveResult.archived.length, 3);
    assert.ok(terminal.archiveResult.commitSha);

    const headSubject = git(["log", "-1", "--format=%s"]).trim();
    assert.equal(headSubject, "chore(task): archive completed loop tasks");
    const headFiles = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).trim().split("\n");
    const archivedStaged = terminal.archiveResult.archived.find((a) => a.id === tStaged.id);
    assert.ok(archivedStaged);
    assert.equal(
      git(["show", `HEAD:${archivedStaged.to}/design.md`]).trim(),
      "# Design v2 (worktree)",
      "归档提交必须入库最新工作区 design.md",
    );
    assert.ok(headFiles.includes(`${tTracked.path}/task.json`), "原已追踪任务路径删除必须纳入归档提交");
    assert.equal(fs.existsSync(path.join(repo, tTracked.path)), false);
    assert.equal(fs.existsSync(path.join(repo, tUntracked.path)), false);
    assert.equal(fs.existsSync(path.join(repo, tStaged.path)), false);
    assert.equal(fs.existsSync(path.join(repo, tFail.path)), true, "失败任务必须留在顶层供排查");
    assert.equal(fs.existsSync(path.join(repo, tBlocked.path)), true, "下游阻塞任务必须留在顶层");

    const statusAfter = git(["status", "--porcelain"]);
    assert.match(statusAfter, /^M  wip-staged\.js$/m, "无关预暂存 wip-staged.js 必须原样保留");
    assert.match(statusAfter, /^ M wip-unstaged\.js$/m, "无关未暂存 wip-unstaged.js 必须原样保留");
    assert.match(statusAfter, /^\?\? notes\.tmp$/m, "无关未跟踪 notes.tmp 必须原样保留");
    assert.doesNotMatch(statusAfter, new RegExp(tStaged.id), "已归档 A/AM 任务不应在索引留下 AD 残留");
    assert.doesNotMatch(statusAfter, new RegExp(tTracked.id), "已归档旧追踪任务工作区与索引应完全干净");
    assert.doesNotMatch(statusAfter, new RegExp(tUntracked.id), "已归档新任务入库后工作区应完全干净");

    // 终态后重复调用 nextLoopTask 必须严格幂等（HEAD 不变、不二次归档或提交）
    const headBeforeRepeat = git(["rev-parse", "HEAD"]).trim();
    const repeat = nextLoopTask(repo);
    assert.equal(repeat.status, "finished_with_blocks");
    assert.equal(repeat.archiveResult.commitSha, headBeforeRepeat);
    assert.equal(git(["rev-parse", "HEAD"]).trim(), headBeforeRepeat);
  }

  // 场景 2：.gitignore 全忽略与部分忽略（部分忽略绝不提交原已追踪文件的单边删除）
  {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-arch-ignore-");
    const tFull = createReadyTask(repo, { slug: "ign-full", title: "Ignored Full" });
    fs.writeFileSync(path.join(repo, ".gitignore"), ".trellis/tasks/\n", "utf8");
    git(["add", ".gitignore"]);
    git(["commit", "-m", "chore: ignore tasks"]);
    completeTask(repo, { id: tFull.id, archive: false });

    assert.equal(startLoop(repo, { tasks: [tFull.id] }).ok, true);
    const headBefore = git(["rev-parse", "HEAD"]).trim();
    const done = nextLoopTask(repo);
    assert.equal(done.status, "completed");
    assert.equal(done.archiveResult.archived.length, 1);
    assert.equal(done.archiveResult.committed, false);
    assert.equal(done.archiveResult.reason, "gitignored");
    assert.equal(git(["rev-parse", "HEAD"]).trim(), headBefore, "被 .gitignore 忽略时绝不可强制 git add -f 提交");

    // 部分忽略：已追踪任务内混入被忽略的 *.secret 文件，归档后不得提交单边删除
    const { repo: repo2, git: git2 } = makeTempGitRepo(t, "flower-m2b-arch-part-ign-");
    const tPartial = createReadyTask(repo2, { slug: "ign-part", title: "Ignored Partial" });
    git2(["add", tPartial.path]);
    fs.writeFileSync(path.join(repo2, ".gitignore"), "*.secret\n", "utf8");
    git2(["add", ".gitignore"]);
    git2(["commit", "-m", "chore: track task and ignore secret"]);
    fs.writeFileSync(path.join(repo2, tPartial.path, "local.secret"), "secret\n", "utf8");
    completeTask(repo2, { id: tPartial.id, archive: false });

    assert.equal(startLoop(repo2, { tasks: [tPartial.id] }).ok, true);
    const headBefore2 = git2(["rev-parse", "HEAD"]).trim();
    const done2 = nextLoopTask(repo2);
    assert.equal(done2.status, "completed");
    assert.equal(done2.archiveResult.committed, false);
    assert.equal(done2.archiveResult.reason, "gitignored");
    assert.equal(git2(["rev-parse", "HEAD"]).trim(), headBefore2, "部分忽略任务绝不可提交原已追踪路径的单边删除");
  }

  // 场景 3：pre-commit hook 拒绝与阻塞超时（无损保留 A/AM 原暂存版本与 wip-staged.js，回滚目录且正常收敛终态）
  if (process.platform !== "win32") {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-arch-hook-");
    const tHook = createReadyTask(repo, { slug: "hook-am", title: "Hook AM" });
    fs.writeFileSync(path.join(repo, tHook.path, "design.md"), "# Staged Blob V1\n", "utf8");
    git(["add", `${tHook.path}/prd.md`, `${tHook.path}/design.md`]);
    fs.writeFileSync(path.join(repo, tHook.path, "design.md"), "# Worktree V2\n", "utf8");
    completeTask(repo, { id: tHook.id, archive: false });

    fs.writeFileSync(path.join(repo, "wip-staged.js"), "export const s = 77;\n", "utf8");
    git(["add", "wip-staged.js"]);

    assert.equal(startLoop(repo, { tasks: [tHook.id] }).ok, true);

    // 3a. pre-commit 钩子拒绝提交
    const hookPath = path.join(repo, ".git", "hooks", "pre-commit");
    fs.writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const doneFail = nextLoopTask(repo);
    fs.unlinkSync(hookPath);

    assert.equal(doneFail.status, "completed", "归档提交被 hook 拒绝后循环必须正常收敛终态，绝不死锁");
    assert.equal(doneFail.archiveResult.committed, false);
    assert.equal(doneFail.archiveResult.reason, "commit_failed");
    assert.equal(doneFail.archiveResult.rolledBack.length, 1);
    assert.equal(fs.existsSync(path.join(repo, tHook.path)), true, "失败回滚必须将目录移回原顶层路径");
    assert.equal(
      git(["show", `:${tHook.path}/design.md`]).trim(),
      "# Staged Blob V1",
      "失败回滚必须 100% 保留原 AM 暂存区 blob 版本",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, tHook.path, "design.md"), "utf8").trim(),
      "# Worktree V2",
      "失败回滚必须保留工作区最新内容",
    );
    assert.match(git(["status", "--porcelain"]), /^M  wip-staged\.js$/m, "失败回滚绝不可影响无关 wip-staged.js");

    // 3b. 阻塞 pre-commit 钩子触发超时回滚（gitCommitTimeoutMs）并整树回收孙进程 sleep
    const { repo: repoTo, git: gitTo } = makeTempGitRepo(t, "flower-m2b-arch-timeout-");
    const tTo = createReadyTask(repoTo, { slug: "hook-timeout", title: "Hook Timeout" });
    completeTask(repoTo, { id: tTo.id, archive: false });
    assert.equal(startLoop(repoTo, { tasks: [tTo.id] }).ok, true);

    const grandchildPidFile = path.join(repoTo, "hook-grandchild.pid");
    const slowHook = path.join(repoTo, ".git", "hooks", "pre-commit");
    fs.writeFileSync(
      slowHook,
      `#!/bin/sh\nsleep 30 &\necho $! > "${grandchildPidFile}"\nwait\n`,
      { mode: 0o755 },
    );
    const doneTimeout = nextLoopTask(repoTo, { gitCommitTimeoutMs: 250 });
    fs.unlinkSync(slowHook);

    assert.equal(doneTimeout.status, "completed");
    assert.equal(doneTimeout.archiveResult.committed, false);
    assert.equal(doneTimeout.archiveResult.reason, "commit_timeout");
    assert.equal(doneTimeout.archiveResult.rolledBack.length, 1);
    assert.equal(fs.existsSync(path.join(repoTo, tTo.path)), true);
    assert.doesNotMatch(gitTo(["status", "--porcelain"]), /archive\//);
    assert.equal(fs.existsSync(grandchildPidFile), true, "pre-commit 钩子应已启动并记录孙进程 PID");
    const grandchildPid = Number.parseInt(fs.readFileSync(grandchildPidFile, "utf8").trim(), 10);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.equal(isPidAlive(grandchildPid), false, "超时回滚必须整树回收 pre-commit 派生的孙进程，绝不留孤儿");
    fs.rmSync(grandchildPidFile, { force: true });
  }

  // 场景 4：两类崩溃自愈、混合忽略批次隔离、并发单执行者保护、原路径忽略层级保护与索引清理失败恢复
  {
    // 4a. 目录搬迁后崩溃 + 活跃并发进程保护：另一存活进程持有 ownerPid 时拒绝抢占，退出后再由重入接管
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-arch-crash-move-");
    const tMove = createReadyTask(repo, { slug: "crash-move", title: "Crash Move" });
    completeTask(repo, { id: tMove.id, archive: false });
    assert.equal(startLoop(repo, { tasks: [tMove.id] }).ok, true);

    assert.throws(
      () => nextLoopTask(repo, {
        onAfterArchiveMove() {
          throw new Error("simulated crash after archive move");
        },
      }),
      /simulated crash after archive move/,
    );
    assert.equal(getLoopStatus(repo).status, "running");

    // 模拟另一活跃进程持有 archive.lock（覆盖首次竞争窗口）与 pendingArchive.ownerPid → 并发 next 必须拒绝接管
    const lockFile = path.join(repo, ".trellis/.runtime/loop/archive.lock");
    const stateFile = path.join(repo, ".trellis/.runtime/loop/state.json");
    const livePeer = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
    t.after(() => { try { livePeer.kill("SIGKILL"); } catch {} });
    fs.writeFileSync(lockFile, `${JSON.stringify({ pid: livePeer.pid, startedAt: new Date().toISOString() })}\n`, "utf8");
    assert.throws(
      () => nextLoopTask(repo),
      /终态归档正由另一进程执行中/,
      "另一存活进程持有 archive.lock 时，并发 next 严禁进入归档",
    );
    fs.unlinkSync(lockFile);

    const rawState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    rawState.pendingArchive.ownerPid = livePeer.pid;
    fs.writeFileSync(stateFile, `${JSON.stringify(rawState, null, 2)}\n`, "utf8");
    assert.throws(
      () => nextLoopTask(repo),
      /终态归档正由另一进程执行中/,
      "另一进程存活持有 pendingArchive 时，并发 next 严禁抢占",
    );
    const peerExit = new Promise((resolve) => livePeer.once("exit", resolve));
    livePeer.kill("SIGKILL");
    await peerExit;
    // 放回已死进程 PID 的陈旧锁，验证自动回收陈旧锁并顺利续完成提交
    fs.writeFileSync(lockFile, `${JSON.stringify({ pid: livePeer.pid, startedAt: new Date().toISOString() })}\n`, "utf8");

    const resumedMove = nextLoopTask(repo);
    assert.equal(resumedMove.status, "completed");
    assert.equal(resumedMove.archiveResult.committed, true);
    assert.equal(fs.existsSync(lockFile), false, "归档完成后必须释放 archive.lock");
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "chore(task): archive completed loop tasks");

    // 4b. 混合批次崩溃自愈 + 索引清理失败保留恢复依据：
    //     任务 A（可提交且有 A 暂存 prd.md）+ 任务 B（含原路径匹配 .trellis/tasks/*/local.secret 的忽略文件且有 AM 暂存 design.md）
    const { repo: repoMix, git: gitMix } = makeTempGitRepo(t, "flower-m2b-arch-mix-crash-");
    fs.writeFileSync(path.join(repoMix, ".gitignore"), ".trellis/tasks/*/local.secret\n", "utf8");
    gitMix(["add", ".gitignore"]);
    gitMix(["commit", "-m", "chore: ignore top-level task secrets"]);

    const tA = createReadyTask(repoMix, { slug: "mix-commit", title: "Mix Commit" });
    gitMix(["add", `${tA.path}/prd.md`]);
    completeTask(repoMix, { id: tA.id, archive: false });

    const tB = createReadyTask(repoMix, { slug: "mix-ignored", title: "Mix Ignored" });
    fs.writeFileSync(path.join(repoMix, tB.path, "design.md"), "# B Staged Blob\n", "utf8");
    gitMix(["add", `${tB.path}/design.md`]);
    fs.writeFileSync(path.join(repoMix, tB.path, "design.md"), "# B Worktree V2\n", "utf8");
    fs.writeFileSync(path.join(repoMix, tB.path, "local.secret"), "top-secret\n", "utf8");
    completeTask(repoMix, { id: tB.id, archive: false });

    assert.equal(startLoop(repoMix, { tasks: [tA.id, tB.id] }).ok, true);

    // 先在提交成功后人为占用 .git/index.lock 触发索引清理失败 → 必须报错并保留 pendingArchive 供重试
    const indexLockPath = path.join(repoMix, ".git", "index.lock");
    let capturedSha = null;
    assert.throws(
      () => nextLoopTask(repoMix, {
        onAfterArchiveCommit({ commitSha }) {
          capturedSha = commitSha;
          fs.writeFileSync(indexLockPath, "locked\n", "utf8");
        },
      }),
      /清理旧暂存索引失败/,
    );
    assert.ok(capturedSha);
    assert.equal(getLoopStatus(repoMix).status, "running", "索引清理失败时必须保留恢复依据而非伪造终态");

    // 释放 index.lock 后，模拟另一终端又推进了一笔独立提交（HEAD 已前进于归档提交之上），
    // 再重跑 nextLoopTask → 必须通过 committedSha 命中 recovered_from_head、仅清理 A 的暂存项、绝不误清 B 且绝不误回滚已提交归档
    fs.unlinkSync(indexLockPath);
    fs.writeFileSync(path.join(repoMix, "extra-after-archive.txt"), "extra\n", "utf8");
    gitMix(["add", "extra-after-archive.txt"]);
    gitMix(["commit", "--only", "-m", "chore: unrelated commit after archive", "--", "extra-after-archive.txt"]);
    const advancedHead = gitMix(["rev-parse", "HEAD"]).trim();
    assert.notEqual(advancedHead, capturedSha);

    const recoveredMix = nextLoopTask(repoMix);
    assert.equal(recoveredMix.status, "completed");
    assert.equal(recoveredMix.archiveResult.committed, true);
    assert.equal(recoveredMix.archiveResult.reason, "recovered_from_head");
    assert.equal(recoveredMix.archiveResult.commitSha, capturedSha);
    assert.deepEqual(recoveredMix.archiveResult.committedTaskIds, [tA.id]);
    assert.equal(gitMix(["rev-parse", "HEAD"]).trim(), advancedHead, "自愈绝不可重复生成提交或破坏前进后的 HEAD");
    assert.equal(fs.existsSync(path.join(repoMix, tA.path)), false, "已提交归档的任务 A 绝不可被误移回顶层");
    const committedFiles = gitMix(["diff-tree", "--no-commit-id", "--name-only", "-r", capturedSha]);
    assert.doesNotMatch(committedFiles, /local\.secret/, "原路径忽略规则 .trellis/tasks/*/local.secret 移入 archive 后绝不可泄露入库");
    assert.doesNotMatch(committedFiles, new RegExp(tB.id), "含忽略文件的任务 B 绝不可混入归档提交");
    assert.doesNotMatch(gitMix(["status", "--porcelain"]), new RegExp(tA.id), "已提交任务 A 的旧暂存新增条目必须已清理");
    assert.equal(
      gitMix(["show", `:${tB.path}/design.md`]).trim(),
      "# B Staged Blob",
      "崩溃恢复绝不可误清未提交任务 B 的原暂存区版本",
    );
  }
});

test("M2b `ftl loop red-team list/ls/help` 与未知子命令防落穿护栏（不误拦真实任务 ID）", async (t) => {
  const { repo } = makeTempGitRepo(t, "flower-m2b-rt-list-guard-");
  const t1 = createTask(repo, { slug: "task-alpha", title: "Alpha" });
  fs.writeFileSync(path.join(repo, t1.path, "prd.md"), "# Alpha\n\n## Goal\n- 实现目标\n", "utf8");
  startLoop(repo, { tasks: [t1.id] });
  nextLoopTask(repo);

  const env = {
    ...process.env,
    FLOWER_NO_TELEMETRY: "1",
    FLOWER_NO_UPDATE_CHECK: "1",
    FLOWER_NO_AUTO_INSTALL_HC: "1",
    FLOWER_NO_HC: "1",
  };

  // 1. `ftl loop red-team list` 与 `ls`（含前置 `--target`/`--json` 位于 `red-team` 之前）纯只读返回，且拒绝 `--task`
  const emptyList = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "list", "--target", repo, "--json"],
    { encoding: "utf8", env },
  );
  assert.equal(emptyList.status, 0, emptyList.stderr);
  assert.equal(JSON.parse(emptyList.stdout).total, 0);

  const prefixTargetBeforeRedTeam = spawnSync(
    process.execPath,
    [CLI, "loop", "--target", repo, "red-team", "list", "--json"],
    { encoding: "utf8", env },
  );
  assert.equal(prefixTargetBeforeRedTeam.status, 0, prefixTargetBeforeRedTeam.stderr);
  assert.equal(JSON.parse(prefixTargetBeforeRedTeam.stdout).total, 0);

  const aliasLs = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "--target", repo, "ls"],
    { encoding: "utf8", env },
  );
  assert.equal(aliasLs.status, 0, aliasLs.stderr);
  assert.match(aliasLs.stdout, /\[loop:red-team\] 当前项目暂无异步红队作业记录/);

  const badListTask = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "list", "--task", t1.id, "--target", repo],
    { encoding: "utf8", env },
  );
  assert.equal(badListTask.status, 1);
  assert.match(badListTask.stderr, /未知 loop red-team list 参数:--task/);

  // 2. `ftl loop red-team help`（含前置 `--json`）正常输出帮助
  for (const helpArgs of [
    ["loop", "red-team", "help"],
    ["loop", "--json", "red-team", "help"],
  ]) {
    const helpRes = spawnSync(process.execPath, [CLI, ...helpArgs], { encoding: "utf8", env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /ftl loop red-team list/);
  }

  // 3. 未知子命令词（含后接真实任务 ID 的拼写错误如 `staus <taskId>` 与前置 `--target`）被直接拦截，不落穿启动审查
  for (const args of [
    ["loop", "red-team", "jobs", "--target", repo],
    ["loop", "red-team", "staus", "--target", repo],
    ["loop", "red-team", "staus", t1.id, "--target", repo],
    ["loop", "--target", repo, "red-team", "staus", t1.id],
    ["loop", "red-team", "recvoer", "--headless", "--target", repo],
    ["loop", "red-team", "recvoer", t1.id, "--headless", "--target", repo],
    ["loop", "red-team", "--target", repo, "cancel", "rt-1"],
  ]) {
    const res = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
    assert.equal(res.status, 1, args.join(" "));
    assert.match(res.stderr, /未知 loop red-team 子命令或任务 ID/, args.join(" "));
  }

  const badJson = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", "jobs", "--all", "--target", repo, "--json"],
    { encoding: "utf8", env },
  );
  assert.equal(badJson.status, 1);
  const badJsonParsed = JSON.parse(badJson.stdout);
  assert.equal(badJsonParsed.ok, false);
  assert.match(badJsonParsed.error, /未知 loop red-team 子命令或任务 ID:jobs/);

  // 4. 传入当前循环队列真实任务 ID 不得被防落穿护栏误拦（应正常进入同步红队路径并跑通桩 Provider）
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-m2b-rt-stub-"));
  t.after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
  const codexStub = path.join(stubDir, "codex-stub.mjs");
  fs.writeFileSync(
    codexStub,
    [
      "process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'loop-guard-sid' }) + '\\n');",
      "process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'VERDICT: PASS' } }) + '\\n');",
    ].join("\n"),
    "utf8",
  );
  const validTaskRes = spawnSync(
    process.execPath,
    [CLI, "loop", "red-team", t1.id, "--target", repo, "--headless", "--provider", "codex", "--json"],
    {
      encoding: "utf8",
      env: {
        ...env,
        FLOWER_CHANNEL_DISABLE_HC: "1",
        FLOWER_CHANNEL_CODEX_BIN: codexStub,
      },
    },
  );
  assert.equal(validTaskRes.status, 0, validTaskRes.stderr);
  assert.doesNotMatch(validTaskRes.stderr, /未知 loop red-team 子命令/);
  const payload = JSON.parse(validTaskRes.stdout);
  assert.equal(payload.taskId, t1.id);
  assert.equal(payload.result?.verdict, "PASS");
});

test("M2b 红队风险细分：revise_modified/failed 独立归类、默认模式不阻断且终态清单显式透出、崩溃自愈保态与严格模式阻断", async (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-rt-visibility-");
  const env = { ...process.env, FLOWER_NO_TELEMETRY: "1", FLOWER_NO_UPDATE_CHECK: "1" };

  // 1. 默认模式：4 项任务分别覆盖 revise_modified（含部分提交）、revise（未改代码）、failed（审查故障后改代码）与 clean PASS
  const tRevMod = createReadyTask(repo, { slug: "rt-rev-mod", title: "Revise Modified" });
  const tRevSame = createReadyTask(repo, { slug: "rt-rev-same", title: "Revise Unchanged" });
  const tFailed = createReadyTask(repo, { slug: "rt-failed", title: "RedTeam Failed" });
  const tPassed = createReadyTask(repo, { slug: "rt-passed", title: "RedTeam Passed" });

  startLoop(repo, { tasks: [tRevMod.id, tRevSame.id, tFailed.id, tPassed.id] });

  // 任务 1：REVISE 后修改代码并仅用 --files 提交部分自有改动，状态必须归为 revise_modified 且不改写 Git commit 消息
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "mod-main.js"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "mod-extra.js"), "export const e = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-rm-1", output: "VERDICT: REVISE" }),
  });
  assert.equal(getLoopStatus(repo).redTeamStatus, "revise");
  fs.writeFileSync(path.join(repo, "mod-main.js"), "export const v = 2;\n", "utf8");
  assert.equal(getLoopStatus(repo).redTeamStatus, "revise_modified");
  const cmRevMod = commitLoopTask(repo, { files: ["mod-main.js"], message: "feat(a): fix after revise" });
  assert.equal(cmRevMod.redTeamStatus, "revise_modified");
  assert.match(cmRevMod.redTeamNotice, /REVISE 后任务改动快照已变化且提交前未再次复核/);
  assert.equal(git(["show", "-s", "--format=%B", "HEAD"]).trim(), "feat(a): fix after revise", "严禁修改用户 Git commit 消息");

  // 任务 2：REVISE 后未改代码，保持 revise（快照未变化）并默认放行
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "same.js"), "export const s = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-rs-1", output: "VERDICT: REVISE" }),
  });
  const cmRevSame = commitLoopTask(repo, { message: "feat(b): triage unchanged revise" });
  assert.equal(cmRevSame.redTeamStatus, "revise");
  assert.match(cmRevSame.redTeamNotice, /状态为 revise（任务改动快照未变化）/);

  // 任务 3：红队超时/故障（verdict=null）后即使代码变动，也必须独立归类为 failed，绝不误标成 revise_modified
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "fail-rt.js"), "export const f = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 124, verdict: null, sessionId: null, error: "timeout" }),
  });
  assert.equal(getLoopStatus(repo).redTeamStatus, "failed");
  fs.writeFileSync(path.join(repo, "fail-rt.js"), "export const f = 2;\n", "utf8");
  assert.equal(getLoopStatus(repo).redTeamStatus, "failed", "无合法裁决的审查故障不得在改代码后误归为 revise_modified");
  const cmFailed = commitLoopTask(repo, { message: "feat(c): commit after rt failure" });
  assert.equal(cmFailed.redTeamStatus, "failed");
  assert.match(cmFailed.redTeamNotice, /异常未产出合法结论（failed）/);

  // 任务 4：diff PASS 后正常提交，无告警
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "clean.js"), "export const ok = true;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 0, verdict: "PASS", sessionId: "s-ok-1", output: "VERDICT: PASS" }),
  });
  const cmPassed = commitLoopTask(repo, { message: "feat(d): clean pass" });
  assert.equal(cmPassed.redTeamStatus, "passed");
  assert.equal(cmPassed.redTeamNotice, null);

  // 校验 `ftl loop status` 与 `ftl loop next` 终态文本与 JSON 精确透出风险标记
  const statusText = spawnSync(process.execPath, [CLI, "loop", "status", "--target", repo], { encoding: "utf8", env });
  assert.equal(statusText.status, 0, statusText.stderr);
  assert.match(statusText.stdout, new RegExp(`${tRevMod.id}.*\\[⚠ red-team:revise_modified\\]`));
  assert.match(statusText.stdout, new RegExp(`${tRevSame.id}.*\\[⚠ red-team:revise\\]`));
  assert.match(statusText.stdout, new RegExp(`${tFailed.id}.*\\[⚠ red-team:failed\\]`));
  assert.doesNotMatch(statusText.stdout, new RegExp(`${tPassed.id}.*⚠`));

  const nextDoneCli = spawnSync(process.execPath, [CLI, "loop", "next", "--target", repo], { encoding: "utf8", env });
  assert.equal(nextDoneCli.status, 0, nextDoneCli.stderr);
  assert.match(nextDoneCli.stdout, new RegExp(`${tRevMod.id}:.*⚠ REVISE 后改动快照已变化，提交前未再次复核`));
  assert.match(nextDoneCli.stdout, new RegExp(`${tRevSame.id}:.*⚠ REVISE（快照未变化，按分诊放行）`));
  assert.match(nextDoneCli.stdout, new RegExp(`${tFailed.id}:.*⚠ 红队审查异常未产出合法结论`));
  assert.doesNotMatch(nextDoneCli.stdout, new RegExp(`${tPassed.id}:.*⚠`));

  const finalStatus = getLoopStatus(repo);
  assert.deepEqual(
    finalStatus.summary.commits.map((c) => ({ id: c.id, redTeamStatus: c.redTeamStatus })),
    [
      { id: tRevMod.id, redTeamStatus: "revise_modified" },
      { id: tRevSame.id, redTeamStatus: "revise" },
      { id: tFailed.id, redTeamStatus: "failed" },
      { id: tPassed.id, redTeamStatus: "passed" },
    ],
  );

  // 2. 崩溃自愈路径（含旧格式无 pendingCommit.redTeamStatus 兜底）：必须完整保留 revise_modified 风险标记
  const tHealA = createReadyTask(repo, { slug: "rt-heal-a", title: "Heal Revise Modified" });
  const tHealB = createReadyTask(repo, { slug: "rt-heal-b", title: "Heal Legacy Pending" });
  stopLoop(repo, { reset: true });
  startLoop(repo, { tasks: [tHealA.id, tHealB.id] });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "heal-a.js"), "export const a = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-ha", output: "VERDICT: REVISE" }),
  });
  fs.writeFileSync(path.join(repo, "heal-a.js"), "export const a = 2;\n", "utf8");
  assert.throws(
    () => commitLoopTask(repo, {
      message: "feat(heal-a): crash after commit",
      onAfterGitCommit() {
        throw new Error("boom before flush A");
      },
    }),
    /boom before flush A/,
  );
  const healedToB = nextLoopTask(repo);
  assert.equal(healedToB.task.id, tHealB.id);
  assert.equal(
    getLoopStatus(repo).summary.commits.find((c) => c.id === tHealA.id)?.redTeamStatus,
    "revise_modified",
    "崩溃自愈后必须完整保留 committedRedTeamStatus=revise_modified",
  );

  // 模拟旧版 state.json 的 pendingCommit 缺失 redTeamStatus 字段，自愈时通过 diffFingerprint 回推仍须精准恢复 revise_modified
  fs.writeFileSync(path.join(repo, "heal-b.js"), "export const b = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-hb", output: "VERDICT: REVISE" }),
  });
  fs.writeFileSync(path.join(repo, "heal-b.js"), "export const b = 2;\n", "utf8");
  assert.throws(
    () => commitLoopTask(repo, {
      message: "feat(heal-b): legacy pending crash",
      onAfterGitCommit() {
        throw new Error("boom before flush B");
      },
    }),
    /boom before flush B/,
  );
  const statePath = path.join(repo, ".trellis", ".runtime", "loop", "state.json");
  const rawState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  delete rawState.tasks[tHealB.id].pendingCommit.redTeamStatus;
  fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2), "utf8");
  const healedDone = nextLoopTask(repo);
  assert.equal(healedDone.status, "completed");
  assert.equal(
    healedDone.summary.commits.find((c) => c.id === tHealB.id)?.redTeamStatus,
    "revise_modified",
    "旧版无 pendingCommit.redTeamStatus 的崩溃自愈仍须通过 diffFingerprint 回推 revise_modified",
  );

  // 3. 严格模式（--require-red-team）：revise_modified 与 failed 必须继续硬阻断，传 --force 放行后终态同样如实记账
  const tStrict = createReadyTask(repo, { slug: "rt-strict", title: "Strict Gate" });
  stopLoop(repo, { reset: true });
  startLoop(repo, { tasks: [tStrict.id], requireRedTeam: true });
  nextLoopTask(repo);
  fs.writeFileSync(path.join(repo, "strict.js"), "export const st = 1;\n", "utf8");
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 2, verdict: "REVISE", sessionId: "s-st-1", output: "VERDICT: REVISE" }),
  });
  fs.writeFileSync(path.join(repo, "strict.js"), "export const st = 2;\n", "utf8");
  assert.throws(
    () => commitLoopTask(repo, { message: "feat(strict): block revise_modified" }),
    /最近一次 diff 红队结果为 REVISE（此后任务改动快照已变化，提交前未再次复核）/,
  );
  await runLoopRedTeam(repo, {
    mode: "diff",
    runRedTeamImpl: async () => ({ exitCode: 124, verdict: null, sessionId: null, error: "timeout" }),
  });
  assert.throws(
    () => commitLoopTask(repo, { message: "feat(strict): block failed" }),
    /最近一次 diff 红队结果为 未通过（作业异常\/未产出合法裁决）/,
  );
  const forcedStrict = commitLoopTask(repo, { message: "feat(strict): force after failed", force: true });
  assert.equal(forcedStrict.redTeamStatus, "failed");
  assert.equal(forcedStrict.redTeamNotice, null);
  assert.equal(getLoopStatus(repo).summary.commits[0].redTeamStatus, "failed");
});

test("M2b 活跃循环下的 SessionStart(compact) 在 <workflow> 顶部注入循环专属续跑提示、子目录保留 --target 且绝不打断自动推进", (t) => {
  const { repo, git } = makeTempGitRepo(t, "flower-m2b-compact-wf-");
  const wfPath = path.join(repo, ".trellis", "workflow.md");
  fs.writeFileSync(wfPath, "# Flower Trellis 1.0 工作流指南\n\nEnterPlanMode 禁令生效。\n", "utf8");
  const subDir = path.join(repo, "packages", "sub");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "README.md"), "# sub\n", "utf8");
  git(["add", ".trellis/workflow.md", "packages/sub/README.md"]);
  git(["commit", "-m", "chore: add workflow and subdir"]);

  const task = createReadyTask(repo, { slug: "compact-loop", title: "Compact Loop Task" });
  const started = startLoop(repo, { tasks: [task.id] });
  assert.equal(started.ok, true);
  nextLoopTask(repo);

  const compactWithWf = runSessionStartHook({
    target: repo,
    stdinData: { source: "COMPACT" },
  }).hookSpecificOutput.additionalContext;
  assert.match(
    compactWithWf,
    /<workflow>\n> \*\*压缩续跑提示（`ftl loop` 自动推进中）\*\*：.*切勿停下等人工确认或转入 `ftl-push`.*ftl loop next --json.*ftl loop commit.*\n\n# Flower Trellis 1\.0 工作流指南/,
  );
  assert.doesNotMatch(compactWithWf, /已有有效提交授权/);

  // 子目录触发 compact 时，提示中的续跑命令必须携带项目根 --target，确保在子目录直接执行也能找到循环。
  const canonicalRepo = fs.realpathSync(repo);
  const subCompactCtx = runSessionStartHook({
    cwd: subDir,
    stdinData: { cwd: subDir, source: "compact" },
  }).hookSpecificOutput.additionalContext;
  const expectedTargetCmd = `ftl loop next --target ${JSON.stringify(canonicalRepo)} --json`;
  assert.ok(subCompactCtx.includes(expectedTargetCmd), `子目录续跑命令应包含 ${expectedTargetCmd}，实际=${subCompactCtx}`);
  assert.match(subCompactCtx, /本地 `ftl loop commit`/);
  // 真实从子目录执行带 --target 的 CLI 续跑命令，验证不会报“当前没有已启动的任务循环”。
  const subResumeCli = spawnSync(
    process.execPath,
    [CLI, "loop", "next", "--target", canonicalRepo, "--json"],
    { cwd: subDir, encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1", FLOWER_NO_UPDATE_CHECK: "1" } },
  );
  assert.equal(subResumeCli.status, 0, subResumeCli.stderr);
  const subResumeData = JSON.parse(subResumeCli.stdout);
  assert.equal(subResumeData.resumed, true);
  assert.equal(subResumeData.task.id, task.id);

  // 停止循环后再触发 compact，应自动切回普通交互态压缩提示。
  stopLoop(repo, { reset: true });
  const afterStopCompact = runSessionStartHook({
    target: repo,
    stdinData: { source: "compact" },
  }).hookSpecificOutput.additionalContext;
  assert.match(
    afterStopCompact,
    /<workflow>\n> \*\*压缩续跑提示\*\*：.*无论压缩前还是压缩后.*已有有效提交授权.*\n\n# Flower Trellis 1\.0 工作流指南/,
  );
  assert.doesNotMatch(afterStopCompact, /压缩续跑提示（`ftl loop` 自动推进中）/);
});

test("M2b 单任务随提即归档全边界：中途停下发版零滞留、AM+原路径忽略(--no-index)、跨任务手工归档隔离、回滚/冲突/合并拦截、并发锁与三类崩溃自愈", async (t) => {
  // 场景 1：3 任务队列中途做完 2 个即去发版（已追踪 + AM 预暂存 + 第 3 个待做），前 2 个在各自 commit 中即已归档入库且零额外归档提交
  {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-inline-mid-");
    const tTracked = createReadyTask(repo, { slug: "mid-tracked", title: "Mid Tracked" });
    fs.writeFileSync(path.join(repo, tTracked.path, "design.md"), "# Mid Design\n", "utf8");
    git(["add", tTracked.path]);
    git(["commit", "-m", "chore: track mid task"]);

    const tStaged = createReadyTask(repo, { slug: "mid-staged-am", title: "Mid Staged AM" });
    fs.writeFileSync(path.join(repo, tStaged.path, "design.md"), "# Staged V1\n", "utf8");
    git(["add", `${tStaged.path}/prd.md`, `${tStaged.path}/design.md`]);
    fs.writeFileSync(path.join(repo, tStaged.path, "design.md"), "# Worktree V2\n", "utf8");

    const tDeferred = createReadyTask(repo, { slug: "mid-deferred", title: "Mid Deferred" });

    fs.writeFileSync(path.join(repo, "wip-staged.js"), "export const s = 9;\n", "utf8");
    git(["add", "wip-staged.js"]);
    fs.writeFileSync(path.join(repo, "notes.tmp"), "untouched\n", "utf8");

    assert.equal(startLoop(repo, { tasks: [tTracked.id, tStaged.id, tDeferred.id] }).ok, true);

    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "f1.js"), "export const f1 = 1;\n", "utf8");
    const cm1 = commitLoopTask(repo, { message: "feat(mid): first task" });
    assert.equal(cm1.archived, true);
    assert.equal(cm1.archiveCommitted, true);
    assert.equal(fs.existsSync(path.join(repo, tTracked.path)), false, "第一个任务提交后必须立即离开顶层");
    assert.equal(fs.existsSync(path.join(repo, cm1.archivedTo, "task.json")), true);
    assert.equal(JSON.parse(git(["show", `HEAD:${cm1.archivedTo}/task.json`])).status, "completed");

    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "f2.js"), "export const f2 = 2;\n", "utf8");
    const cm2 = commitLoopTask(repo, { message: "feat(mid): second task" });
    assert.equal(cm2.archived, true);
    assert.equal(cm2.archiveCommitted, true);
    assert.equal(git(["show", `HEAD:${cm2.archivedTo}/design.md`]).trim(), "# Worktree V2");
    assert.equal(fs.existsSync(path.join(repo, tStaged.path)), false);
    assert.equal(fs.existsSync(path.join(repo, tDeferred.path)), true, "未做的第 3 个任务仍留顶层");

    const statusMid = git(["status", "--porcelain"]);
    assert.match(statusMid, /^M  wip-staged\.js$/m, "无关预暂存 wip-staged.js 必须原样保留");
    assert.match(statusMid, /^\?\? notes\.tmp$/m, "无关未追踪 notes.tmp 必须原样保留");
    assert.doesNotMatch(statusMid, new RegExp(tStaged.id), "已归档 A/AM 任务旧暂存必须清理干净");
    assert.doesNotMatch(statusMid, new RegExp(tTracked.id));

    // 中途停下来发版：此时已完成 2 个任务早已归档入库，不需要额外归档提交；再跑完第 3 个时终态也不产生多余归档提交
    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "f3.js"), "export const f3 = 3;\n", "utf8");
    const cm3 = commitLoopTask(repo, { message: "feat(mid): third task" });
    assert.equal(cm3.archived, true);
    assert.equal(cm3.archiveCommitted, true);
    const headBeforeTerminal = git(["rev-parse", "HEAD"]).trim();
    const terminal = nextLoopTask(repo);
    assert.equal(terminal.status, "completed");
    assert.equal(terminal.archiveResult.reason, "nothing_to_archive");
    assert.equal(git(["rev-parse", "HEAD"]).trim(), headBeforeTerminal, "全部任务随提即归档后终态不应多出额外归档提交");
  }

  // 场景 2（P1-5）：同一文件同时具有 AM 暂存态 + 原路径 .gitignore（.trellis/tasks/*/local.secret），必须由 --no-index 拦截防泄露，且不污染后续任务 t2
  {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-inline-ign-am-");
    const tSecret = createReadyTask(repo, { slug: "secret-am", title: "Secret AM" });
    const tNext = createReadyTask(repo, { slug: "after-secret", title: "After Secret" });

    // 先暂存 local.secret，再补 .gitignore 规则，再修改工作区制造 AM 状态
    fs.writeFileSync(path.join(repo, tSecret.path, "local.secret"), "staged-secret-v1\n", "utf8");
    git(["add", `${tSecret.path}/local.secret`]);
    fs.writeFileSync(path.join(repo, ".gitignore"), ".trellis/tasks/*/local.secret\n", "utf8");
    git(["add", ".gitignore"]);
    git(["commit", "--only", "-m", "chore: ignore top-level task secrets", "--", ".gitignore"]);
    fs.writeFileSync(path.join(repo, tSecret.path, "local.secret"), "worktree-secret-v2\n", "utf8");

    assert.equal(startLoop(repo, { tasks: [tSecret.id, tNext.id] }).ok, true);
    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "safe-code.js"), "export const ok = 1;\n", "utf8");
    const cmSecret = commitLoopTask(repo, { message: "feat: safe code only" });
    assert.equal(cmSecret.archived, true);
    assert.equal(cmSecret.archiveCommitted, false);
    assert.equal(cmSecret.archiveReason, "gitignored");
    assert.deepEqual(cmSecret.committedFiles, ["safe-code.js"]);
    const committed1 = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]);
    assert.doesNotMatch(committed1, /local\.secret/, "AM 暂存且命中原路径 .gitignore 的敏感文件绝不可在移入 archive 后泄露入库");
    assert.equal(git(["show", `:${tSecret.path}/local.secret`]).trim(), "staged-secret-v1", "未入库归档不得擅自清掉原暂存区 blob");

    // 后续任务 tNext 提交时绝不混入 tSecret 仅磁盘归档产生的 archive 目录文件
    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "next-code.js"), "export const n = 2;\n", "utf8");
    const cmNext = commitLoopTask(repo, { message: "feat: next task isolated" });
    assert.equal(cmNext.archived, true);
    assert.equal(cmNext.archiveCommitted, true);
    assert.equal(cmNext.committedFiles.some((f) => f.includes(tSecret.id)), false, "tNext 提交绝不可混入 tSecret 的归档目录");
  }

  // 场景 3（P1-4 + archiveTask 精准锁）：B 活跃期间手工归档已 completed 的 A 放行，且 B 的默认提交与红队指纹绝不混入 A 的归档目录
  {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-inline-cross-arch-");
    const tDone = createReadyTask(repo, { slug: "cross-a", title: "Cross A" });
    completeTask(repo, { id: tDone.id, archive: false });
    const tActive = createReadyTask(repo, { slug: "cross-b", title: "Cross B" });
    const tPending = createReadyTask(repo, { slug: "cross-c", title: "Cross C" });

    assert.equal(startLoop(repo, { tasks: [tDone.id, tActive.id, tPending.id] }).ok, true);
    const nB = nextLoopTask(repo);
    assert.equal(nB.task.id, tActive.id);

    // 活跃任务与 pending 任务仍锁定，但已完成且非当前的 tDone 放行手工归档
    assert.throws(() => archiveTask(repo, { id: tActive.id }), /运行中的 ftl loop/);
    assert.throws(() => archiveTask(repo, { id: tPending.id }), /运行中的 ftl loop/);
    const archivedA = archiveTask(repo, { id: tDone.id });
    assert.match(archivedA.to, new RegExp(`\\.trellis/tasks/archive/\\d{4}-\\d{2}/${tDone.id}$`));

    fs.writeFileSync(path.join(repo, "b-work.js"), "export const b = 1;\n", "utf8");
    const resumedB = nextLoopTask(repo);
    assert.deepEqual(resumedB.ownedFiles, ["b-work.js"], "手工归档 A 的目录绝不可进入 B 的 ownedFiles 或红队指纹");
    const cmB = commitLoopTask(repo, { message: "feat(b): isolated commit" });
    assert.equal(cmB.committedFiles.some((f) => f.includes(tDone.id)), false, "B 提交绝不可夹带 A 的手工归档目录");
    assert.equal(git(["show", "--name-only", "--format=", "HEAD"]).includes(tDone.id), false);
  }

  // 场景 4：pre-commit 拒绝完整回滚（含 AM 暂存 blob）、dest_exists 降级不阻断代码提交、MERGE_HEAD 搬移前拦截与 ftl loop stop 遗留提示
  if (process.platform !== "win32") {
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-inline-rollback-");
    const tRb = createReadyTask(repo, { slug: "rb-am", title: "Rollback AM" });
    fs.writeFileSync(path.join(repo, tRb.path, "design.md"), "# Blob V1\n", "utf8");
    git(["add", `${tRb.path}/prd.md`, `${tRb.path}/design.md`]);
    fs.writeFileSync(path.join(repo, tRb.path, "design.md"), "# Worktree V2\n", "utf8");
    fs.writeFileSync(path.join(repo, "wip-staged.js"), "export const keep = 1;\n", "utf8");
    git(["add", "wip-staged.js"]);

    assert.equal(startLoop(repo, { tasks: [tRb.id] }).ok, true);
    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "rb-feat.js"), "export const rb = 1;\n", "utf8");

    // 4a. MERGE_HEAD 存在时搬移前即拒绝，目录留在顶层不动
    const mergeHeadPath = path.join(repo, ".git", "MERGE_HEAD");
    fs.writeFileSync(mergeHeadPath, `${git(["rev-parse", "HEAD"]).trim()}\n`, "utf8");
    assert.throws(() => commitLoopTask(repo, { message: "feat: during merge" }), /MERGE_HEAD/);
    fs.unlinkSync(mergeHeadPath);
    assert.equal(fs.existsSync(path.join(repo, tRb.path)), true);

    // 4b. pre-commit 拒绝后完整回滚目录、task.json、AM 暂存 blob 与 wip-staged.js
    const hookPath = path.join(repo, ".git", "hooks", "pre-commit");
    fs.writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.throws(() => commitLoopTask(repo, { message: "feat: rejected by hook" }), /git commit 失败/);
    fs.unlinkSync(hookPath);

    assert.equal(fs.existsSync(path.join(repo, tRb.path)), true, "pre-commit 拒绝后任务目录必须移回顶层");
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, tRb.path, "task.json"), "utf8")).status, "in_progress");
    assert.equal(git(["show", `:${tRb.path}/design.md`]).trim(), "# Blob V1", "AM 暂存 blob 必须 100% 保留");
    assert.equal(fs.readFileSync(path.join(repo, tRb.path, "design.md"), "utf8").trim(), "# Worktree V2");
    assert.match(git(["status", "--porcelain"]), /^M  wip-staged\.js$/m);
    assert.doesNotMatch(git(["status", "--porcelain"]), /archive\//);

    // 4c. 归档目标已存在（dest_exists）时降级 archive: false，放行代码提交并在 stop 时给出遗留提醒
    const month = new Date().toISOString().slice(0, 7);
    const clashDir = path.join(repo, ".trellis", "tasks", "archive", month, tRb.id);
    fs.mkdirSync(clashDir, { recursive: true });
    const cmClash = commitLoopTask(repo, { message: "feat: dest clash fallback" });
    assert.equal(cmClash.archived, false);
    assert.equal(cmClash.archiveCommitted, false);
    assert.equal(cmClash.archiveReason, "dest_exists");
    assert.equal(fs.existsSync(path.join(repo, tRb.path)), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, tRb.path, "task.json"), "utf8")).status, "completed");

    const stopCli = spawnSync(process.execPath, [CLI, "loop", "stop", "--target", repo], {
      encoding: "utf8",
      env: { ...process.env, FLOWER_NO_TELEMETRY: "1" },
    });
    assert.equal(stopCli.status, 0, stopCli.stderr);
    assert.match(stopCli.stdout, /仍有 1 项已完成未归档任务/);
    assert.match(stopCli.stdout, /ftl task archive --completed/);
  }

  // 场景 5（P1-1 / P1-2 / P1-3）：并发锁阻塞、提交前硬中断（add -N 后 & unborn HEAD add 后）还原、索引清理失败自愈、无 committedSha 范围自愈与 HEAD 歧义 fail-closed
  {
    // 5a. 提交前硬中断（add -N 后、git commit 前崩溃）+ 并发 archive.lock / ownerPid 保护
    const { repo, git } = makeTempGitRepo(t, "flower-m2b-inline-crash-a-");
    const tCrashA = createReadyTask(repo, { slug: "crash-win-a", title: "Crash Window A" });
    const tPreDoneLock = createReadyTask(repo, { slug: "done-for-lock", title: "Done For Lock" });
    completeTask(repo, { id: tPreDoneLock.id, archive: false });
    assert.equal(startLoop(repo, { tasks: [tCrashA.id, tPreDoneLock.id] }).ok, true);
    nextLoopTask(repo);
    fs.writeFileSync(path.join(repo, "win-a.js"), "export const a = 1;\n", "utf8");

    assert.throws(
      () => commitLoopTask(repo, {
        message: "feat: crash before commit",
        onBeforeGitCommit() {
          throw new Error("simulated SIGKILL after add -N");
        },
      }),
      /simulated SIGKILL after add -N/,
    );
    // 此时目录已移走且 add -N 已写入索引，pendingCommit 留在 state.json
    assert.equal(fs.existsSync(path.join(repo, tCrashA.path)), false);

    // 另一存活进程持有 archive.lock 时，并发 next 与手工 archiveTask 均被拒绝
    const lockFile = path.join(repo, ".trellis/.runtime/loop/archive.lock");
    const stateFile = path.join(repo, ".trellis/.runtime/loop/state.json");
    const livePeer = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
    t.after(() => { try { livePeer.kill("SIGKILL"); } catch {} });
    fs.writeFileSync(lockFile, `${JSON.stringify({ pid: livePeer.pid, startedAt: new Date().toISOString() })}\n`, "utf8");
    assert.throws(() => nextLoopTask(repo), /循环提交或归档正由另一进程执行中/);
    assert.throws(() => archiveTask(repo, { id: tPreDoneLock.id }), /正在执行中/);
    fs.unlinkSync(lockFile);

    // pendingCommit.ownerPid 存活时并发 next 亦拒绝误回滚
    const stA = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    stA.tasks[tCrashA.id].pendingCommit.ownerPid = livePeer.pid;
    fs.writeFileSync(stateFile, `${JSON.stringify(stA, null, 2)}\n`, "utf8");
    assert.throws(() => nextLoopTask(repo), /提交正由另一进程执行中/);

    const peerDone = new Promise((resolve) => livePeer.once("exit", resolve));
    livePeer.kill("SIGKILL");
    await peerDone;

    // 5a-2（P1-5）：刚创建的 0 字节空锁在初始化宽限期内不可被并发进程误删抢占（覆盖 next/fail/stop/archiveTask）
    fs.writeFileSync(lockFile, "", "utf8");
    assert.throws(() => nextLoopTask(repo), /锁初始化中/);
    assert.throws(() => failLoopTask(repo, { reason: "during init lock" }), /锁初始化中/);
    assert.throws(() => stopLoop(repo), /锁初始化中/);
    assert.throws(() => archiveTask(repo, { id: tPreDoneLock.id }), /锁初始化中/);
    assert.equal(fs.existsSync(lockFile), true, "初始化宽限期内的空锁绝不可被并发进程误删");
    fs.unlinkSync(lockFile);

    // 死进程释放后，重跑 nextLoopTask → 确认 HEAD === baseHead，清理 add -N 索引痕迹、移回目录并恢复 in_progress
    const resumedA = nextLoopTask(repo);
    assert.equal(resumedA.resumed, true);
    assert.equal(resumedA.task.id, tCrashA.id);
    assert.equal(fs.existsSync(path.join(repo, tCrashA.path)), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, tCrashA.path, "task.json"), "utf8")).status, "in_progress");
    assert.doesNotMatch(git(["status", "--porcelain"]), /archive\//, "add -N 遗留索引痕迹必须被彻底清理");
    assert.match(git(["status", "--porcelain"]), /^\?\? win-a\.js$/m);

    // 5a-3（P1-4）：活锁同时阻断 failLoopTask / stopLoop / stopLoop(--reset)
    const livePeer2 = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
    t.after(() => { try { livePeer2.kill("SIGKILL"); } catch {} });
    fs.writeFileSync(lockFile, `${JSON.stringify({ pid: livePeer2.pid, startedAt: new Date().toISOString() })}\n`, "utf8");
    assert.throws(() => failLoopTask(repo, { reason: "concurrent fail" }), /循环状态变更正由另一进程执行中/);
    assert.throws(() => stopLoop(repo), /循环状态变更正由另一进程执行中/);
    assert.throws(() => stopLoop(repo, { reset: true }), /循环状态变更正由另一进程执行中/);
    fs.unlinkSync(lockFile);
    const peer2Done = new Promise((resolve) => livePeer2.once("exit", resolve));
    livePeer2.kill("SIGKILL");
    await peer2Done;

    // 5a-4（P1-2）：提交与同步回滚时 index.lock 同时阻塞 git reset → 必须报错并保留 pendingCommit 供解锁后 next 补清索引
    const idxLockA = path.join(repo, ".git", "index.lock");
    assert.throws(
      () => commitLoopTask(repo, {
        message: "feat: rollback index lock fail",
        onBeforeGitCommit() {
          fs.writeFileSync(idxLockA, "locked\n", "utf8");
        },
      }),
      /回滚清理临时索引失败/,
    );
    assert.equal(fs.existsSync(path.join(repo, tCrashA.path)), true, "目录本身仍须先还原回顶层");
    assert.ok(JSON.parse(fs.readFileSync(stateFile, "utf8")).tasks[tCrashA.id].pendingCommit, "索引清理失败时必须保留 pendingCommit");
    fs.unlinkSync(idxLockA);
    const healedIdxA = nextLoopTask(repo);
    assert.equal(healedIdxA.resumed, true);
    assert.equal(healedIdxA.task.id, tCrashA.id);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).tasks[tCrashA.id].pendingCommit, undefined);
    assert.doesNotMatch(git(["status", "--porcelain"]), /archive\//);

    // 5a-5（P1-3 / Round 2 P2）：真实 git commit 落盘后子进程返回非零退出码 → 必须命中 HEAD 二次核验分支直接收尾，绝不误回滚归档
    const cmPostFail = commitLoopTask(repo, {
      message: "feat: commit succeeded before non-zero exit",
      runGitCommitImpl(cwd, args) {
        const real = spawnSync("git", args, { cwd, encoding: "utf8" });
        assert.equal(real.status, 0, real.stderr);
        return { ...real, status: 1, stderr: "simulated post-commit interrupt" };
      },
    });
    assert.equal(cmPostFail.archived, true);
    assert.equal(cmPostFail.archiveCommitted, true);
    assert.equal(fs.existsSync(path.join(repo, tCrashA.path)), false, "HEAD 已落盘时绝不可反向回滚归档目录");
    assert.equal(getLoopStatus(repo).tasks.find((x) => x.id === tCrashA.id)?.status, "completed");

    // 5b（P1-1 / Round 2 P1-1）：无 HEAD（unborn）仓库中业务文件已有 AM 暂存（V1 暂存、V2 工作区）：
    //     覆盖“清单落盘后、git add 前中断”与“git add 后中断”两类窗口，next 均须无损还原 V1 暂存与 V2 工作区
    const unbornDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-m2b-unborn-crash-"));
    t.after(() => fs.rmSync(unbornDir, { recursive: true, force: true }));
    const gitU = (args) => {
      const r = spawnSync("git", args, { cwd: unbornDir, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    gitU(["init"]);
    gitU(["config", "user.name", "Tester"]);
    gitU(["config", "user.email", "tester@example.com"]);
    fs.mkdirSync(path.join(unbornDir, ".trellis"), { recursive: true });
    const tUnborn = createReadyTask(unbornDir, { slug: "unborn-a", title: "Unborn A" });
    assert.equal(startLoop(unbornDir, { tasks: [tUnborn.id] }).ok, true);
    nextLoopTask(unbornDir);
    fs.writeFileSync(path.join(unbornDir, "first.js"), "export const first = 'v1-staged';\n", "utf8");
    gitU(["add", "first.js"]);
    fs.writeFileSync(path.join(unbornDir, "first.js"), "export const first = 'v2-worktree';\n", "utf8");

    // 先验证“git add 后、git commit 前中断”恢复
    assert.throws(
      () => commitLoopTask(unbornDir, {
        message: "feat: initial unborn",
        onBeforeGitCommit() {
          throw new Error("simulated SIGKILL after unborn git add");
        },
      }),
      /simulated SIGKILL after unborn git add/,
    );
    const resumedU = nextLoopTask(unbornDir);
    assert.equal(resumedU.resumed, true);
    assert.equal(resumedU.task.id, tUnborn.id);
    assert.equal(fs.existsSync(path.join(unbornDir, tUnborn.path)), true);
    assert.equal(gitU(["show", ":first.js"]).trim(), "export const first = 'v1-staged';", "无 HEAD 中断恢复必须无损还原原 AM 暂存版本");
    assert.equal(fs.readFileSync(path.join(unbornDir, "first.js"), "utf8").trim(), "export const first = 'v2-worktree';");
    assert.doesNotMatch(gitU(["ls-files"]), /archive\//, "无 HEAD 中断恢复后必须清空临时归档暂存路径");

    // 再验证“恢复清单已落盘但 git add 尚未覆盖 AM 暂存（工作区仍与暂存不同）”窗口：重复恢复不得因 git rm --cached 拒删 AM 而卡死
    const unbornStatePath = path.join(unbornDir, ".trellis/.runtime/loop/state.json");
    const v1Sha = gitU(["ls-files", "--stage", "first.js"]).trim().split(/\s+/)[1];
    const unbornState = JSON.parse(fs.readFileSync(unbornStatePath, "utf8"));
    unbornState.tasks[tUnborn.id].pendingCommit = {
      ownerPid: null,
      commitFiles: ["first.js"],
      message: "feat: pre-add crash",
      baseHead: null,
      committedSha: null,
      unbornAddedPaths: ["first.js"],
      unbornPrevStaged: [{ mode: "100644", sha: v1Sha, path: "first.js" }],
      intentPaths: [],
    };
    fs.writeFileSync(unbornStatePath, `${JSON.stringify(unbornState, null, 2)}\n`, "utf8");
    const resumedPreAdd = nextLoopTask(unbornDir);
    assert.equal(resumedPreAdd.resumed, true);
    assert.equal(gitU(["show", ":first.js"]).trim(), "export const first = 'v1-staged';", "git add 前中断恢复同样不得丢失原 AM 暂存");

    // 随后正常提交一次，验证无 HEAD 仓库也能随提即归档成功
    const cmU = commitLoopTask(unbornDir, { message: "feat: initial unborn ok" });
    assert.equal(cmU.archived, true);
    assert.equal(cmU.archiveCommitted, true);

    // 5c. 索引清理失败 + 外部前进 HEAD 自愈；以及无 committedSha 范围自愈 + 歧义 HEAD 前进 fail-closed
    const { repo: repoC, git: gitC } = makeTempGitRepo(t, "flower-m2b-inline-crash-bc-");
    const tC1 = createReadyTask(repoC, { slug: "crash-c1", title: "Crash C1" });
    const tC2 = createReadyTask(repoC, { slug: "crash-c2", title: "Crash C2" });
    const tC3 = createReadyTask(repoC, { slug: "crash-c3", title: "Crash C3" });
    gitC(["add", `${tC1.path}/prd.md`]);
    assert.equal(startLoop(repoC, { tasks: [tC1.id, tC2.id, tC3.id] }).ok, true);

    nextLoopTask(repoC);
    fs.writeFileSync(path.join(repoC, "c1.js"), "export const c1 = 1;\n", "utf8");
    const idxLockC = path.join(repoC, ".git", "index.lock");
    let c1Sha = null;
    assert.throws(
      () => commitLoopTask(repoC, {
        message: "feat: c1 with staged prd",
        onAfterGitCommit({ commitSha }) {
          c1Sha = commitSha;
          fs.writeFileSync(idxLockC, "locked\n", "utf8");
        },
      }),
      /清理旧任务暂存索引失败/,
    );
    fs.unlinkSync(idxLockC);
    // 外部终端再推一笔提交，再跑 nextLoopTask → 通过 committedSha 精准自愈并清理 tC1 旧暂存
    fs.writeFileSync(path.join(repoC, "ext1.txt"), "ext\n", "utf8");
    gitC(["add", "ext1.txt"]);
    gitC(["commit", "--only", "-m", "chore: external commit 1", "--", "ext1.txt"]);
    const nextC2 = nextLoopTask(repoC);
    assert.equal(nextC2.task.id, tC2.id);
    assert.equal(getLoopStatus(repoC).tasks.find((x) => x.id === tC1.id)?.commitSha, c1Sha);
    assert.doesNotMatch(gitC(["status", "--porcelain"]), new RegExp(tC1.id));

    // tC2：模拟 committedSha 未落盘且另一终端推进 HEAD → 由 baseHead..HEAD 范围扫描精准自愈
    fs.writeFileSync(path.join(repoC, "c2.js"), "export const c2 = 2;\n", "utf8");
    let c2Sha = null;
    assert.throws(
      () => commitLoopTask(repoC, {
        message: "feat: c2 range heal",
        onAfterGitCommit({ commitSha }) {
          c2Sha = commitSha;
          throw new Error("crash before state flush C2");
        },
      }),
      /crash before state flush C2/,
    );
    const statePathC = path.join(repoC, ".trellis/.runtime/loop/state.json");
    const stC2 = JSON.parse(fs.readFileSync(statePathC, "utf8"));
    stC2.tasks[tC2.id].pendingCommit.committedSha = null;
    fs.writeFileSync(statePathC, `${JSON.stringify(stC2, null, 2)}\n`, "utf8");
    fs.writeFileSync(path.join(repoC, "ext2.txt"), "ext2\n", "utf8");
    gitC(["add", "ext2.txt"]);
    gitC(["commit", "--only", "-m", "chore: external commit 2", "--", "ext2.txt"]);

    const nextC3 = nextLoopTask(repoC);
    assert.equal(nextC3.task.id, tC3.id);
    assert.equal(getLoopStatus(repoC).tasks.find((x) => x.id === tC2.id)?.commitSha, c2Sha);

    // tC3：提交前崩溃后，另一终端推进了无关提交使 HEAD !== baseHead 且无匹配提交 → fail-closed 报错，绝不误回滚目录
    fs.writeFileSync(path.join(repoC, "c3.js"), "export const c3 = 3;\n", "utf8");
    let c3ArchivedTo = null;
    assert.throws(
      () => commitLoopTask(repoC, {
        message: "feat: c3 ambiguous",
        onBeforeGitCommit({ archivedTo }) {
          c3ArchivedTo = archivedTo;
          throw new Error("crash before commit C3");
        },
      }),
      /crash before commit C3/,
    );
    fs.writeFileSync(path.join(repoC, "ext3.txt"), "ext3\n", "utf8");
    gitC(["add", "ext3.txt"]);
    gitC(["commit", "--only", "-m", "chore: unrelated commit 3", "--", "ext3.txt"]);
    assert.throws(() => nextLoopTask(repoC), /拒绝自动回滚/);
    assert.equal(fs.existsSync(path.join(repoC, c3ArchivedTo)), true, "歧义状态下绝不可盲目移回归档目录");
    assert.ok(JSON.parse(fs.readFileSync(statePathC, "utf8")).tasks[tC3.id].pendingCommit, "歧义状态下必须保留 pendingCommit");
  }
});







