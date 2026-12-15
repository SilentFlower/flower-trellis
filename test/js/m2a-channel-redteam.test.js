import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildProviderInvocation } from "../../src/core/channel/adapters.js";
import { isPidAlive } from "../../src/core/channel/process-tree.js";
import { runRedTeam } from "../../src/core/channel/red-team.js";
import {
  createChannel,
  getChannelStatus,
  interruptWorker,
  killChannel,
  listChannels,
  listMessages,
  pruneChannels,
  sendToWorker,
  spawnWorker,
  waitChannel,
  watchChannel,
} from "../../src/core/channel/runner.js";
import { getChannelMetaPath } from "../../src/core/channel/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "bin", "flower-trellis.js");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 在临时目录生成离线 Provider 替身脚本（同时支持 Codex JSONL 与 Claude stream-json 协议）。
 *
 * @param {string} dir 临时目录
 * @returns {{codexStub:string,claudeStub:string,recordFile:string}} 替身路径与调用记录文件
 */
function createProviderStubs(dir) {
  const recordFile = path.join(dir, "stub-calls.jsonl");
  const counterFile = path.join(dir, "stub-counter.json");
  const stubSource = (provider) => `
import fs from "node:fs";
import path from "node:path";

const provider = ${JSON.stringify(provider)};
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, "utf8");
const recordFile = process.env.STUB_RECORD_FILE;
const counterFile = process.env.STUB_COUNTER_FILE;
const mode = process.env["STUB_" + provider.toUpperCase() + "_MODE"] || process.env.STUB_MODE || "pass";
const isResume = provider === "codex" ? args.includes("resume") : args.includes("--resume");

let count = 0;
if (counterFile) {
  try { count = JSON.parse(fs.readFileSync(counterFile, "utf8"))[provider] || 0; } catch {}
  count += 1;
  let all = {};
  try { all = JSON.parse(fs.readFileSync(counterFile, "utf8")); } catch {}
  all[provider] = count;
  fs.writeFileSync(counterFile, JSON.stringify(all));
}
if (recordFile) {
  fs.appendFileSync(recordFile, JSON.stringify({ provider, args, isResume, count, stdinChars: stdinText.length, stdinPreview: stdinText.slice(0, 120) }) + "\\n");
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sid = "sess-" + provider + "-001";
const emitSession = () => {
  if (provider === "codex") emit({ type: "thread.started", thread_id: sid });
  else emit({ type: "system", session_id: sid });
};
const emitTool = (tool, detail) => {
  if (provider === "codex") emit({ type: "item.started", item: { type: "command_execution", name: tool, command: detail } });
  else emit({ type: "assistant", message: { content: [{ type: "tool_use", name: tool, input: { path: detail } }] } });
};
const emitFinal = (text) => {
  if (provider === "codex") emit({ type: "item.completed", item: { type: "agent_message", text } });
  else emit({ type: "result", session_id: sid, result: text });
};

emitSession();

if (mode === "auth_fail") {
  process.stderr.write("HTTP 401 Unauthorized: invalid API key\\n");
  process.exit(1);
}
if (mode === "rate_limit_always" || (mode === "rate_limit_once" && count === 1)) {
  process.stderr.write("HTTP 429 rate limit exceeded\\n");
  process.exit(1);
}
if (mode === "crash") {
  process.stderr.write("fatal segmentation error\\n");
  process.exit(1);
}
if (mode === "stall") {
  emitTool("Read", "src/hanging-tool.js");
  process.stderr.write("waiting on stuck MCP server...\\n");
  setInterval(() => {}, 10000);
} else if (mode === "hard_timeout") {
  let n = 0;
  setInterval(() => {
    n += 1;
    emitTool("Read", "src/file-" + n + ".js");
  }, 80);
} else if (mode === "dirty_overwrite") {
  const targetFile = process.env.STUB_DIRTY_FILE;
  if (targetFile) fs.appendFileSync(targetFile, "\\n// unauthorized write by readonly worker\\n");
  emitFinal("Looks clean.\\nVERDICT: PASS");
} else if (mode === "missing_verdict_then_pass") {
  if (!isResume) {
    emitTool("Read", "src/index.js");
    emitFinal("Found zero blockers. Everything looks fine.");
  } else {
    emitFinal("VERDICT: PASS");
  }
} else if (mode === "always_invalid_verdict") {
  emitFinal("Still no structured verdict line here.");
} else if (mode === "revise") {
  emitTool("Read", "src/app.js");
  emitFinal("- P1: example real issue\\nVERDICT: REVISE");
} else if (mode === "echo_context") {
  const hasCtx = stdinText.includes("REJECTED_FROM_R1");
  emitFinal((hasCtx ? "SAW_CONTEXT" : "NO_CONTEXT") + "\\nVERDICT: PASS");
} else {
  emitTool("Read", "src/index.js");
  emitFinal("All checks clean (" + provider + ", resume=" + isResume + ").\\nVERDICT: PASS");
}
`;

  const codexStub = path.join(dir, "stub-codex.mjs");
  const claudeStub = path.join(dir, "stub-claude.mjs");
  fs.writeFileSync(codexStub, stubSource("codex"), "utf8");
  fs.writeFileSync(claudeStub, stubSource("claude"), "utf8");
  return { codexStub, claudeStub, recordFile, counterFile };
}

function readStubCalls(recordFile) {
  if (!fs.existsSync(recordFile)) return [];
  return fs.readFileSync(recordFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function initGitRepo(dir) {
  spawnSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  spawnSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

test("M2a adapter 参数契约：Codex --sandbox/-C 严守位于 resume 之前且无 --ephemeral；Claude 使用 --tools 限制只读", () => {
  const codexFresh = buildProviderInvocation({
    provider: "codex",
    cwd: "/repo",
    readOnly: true,
    model: "gpt-5.4",
    env: { FLOWER_CHANNEL_CODEX_BIN: "/bin/codex" },
  });
  assert.deepEqual(codexFresh.args, [
    "exec", "--sandbox", "read-only", "-C", "/repo", "--json", "--skip-git-repo-check", "--model", "gpt-5.4", "-",
  ]);
  assert.equal(codexFresh.args.includes("--ephemeral"), false);

  const codexResume = buildProviderInvocation({
    provider: "codex",
    cwd: "/repo",
    readOnly: true,
    resumeSessionId: "sess-123",
    env: { FLOWER_CHANNEL_CODEX_BIN: "/bin/codex" },
  });
  const sandboxIdx = codexResume.args.indexOf("--sandbox");
  const cdIdx = codexResume.args.indexOf("-C");
  const resumeIdx = codexResume.args.indexOf("resume");
  assert.ok(sandboxIdx > 0 && sandboxIdx < resumeIdx, "--sandbox 必须在 resume 之前");
  assert.ok(cdIdx > 0 && cdIdx < resumeIdx, "-C 必须在 resume 之前");
  assert.equal(codexResume.args[resumeIdx + 1], "sess-123");

  const claudeRo = buildProviderInvocation({
    provider: "claude",
    cwd: "/repo",
    readOnly: true,
    model: "opus",
    resumeSessionId: "c-456",
    env: { FLOWER_CHANNEL_CLAUDE_BIN: "/bin/claude" },
  });
  assert.ok(claudeRo.args.includes("--tools"));
  assert.ok(claudeRo.args.includes("Read,Glob,Grep,LS"));
  assert.ok(claudeRo.args.includes("--disallowedTools"));
  assert.ok(claudeRo.args.includes("--resume"));
  assert.ok(claudeRo.args.includes("c-456"));
});

test("M2a ft red-team 覆盖：异构互审、对端不可用自动降级、双端不可用 exit 10、--model 覆写与 --context 透传", async (t) => {
  const project = makeTempDir(t, "flower-m2a-rt-basic-");
  const stubsDir = makeTempDir(t, "flower-m2a-stubs-");
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubsDir);
  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. Claude 宿主默认优先调异构 Codex + 透传 --model 与 --context
  const r1 = await runRedTeam(project, {
    host: "claude",
    mode: "diff",
    model: "gpt-5.4",
    context: "REJECTED_FROM_R1: keep chained hook",
    prompt: "Audit diff",
    env: { ...baseEnv, STUB_MODE: "echo_context" },
  });
  assert.equal(r1.exitCode, 0);
  assert.equal(r1.verdict, "PASS");
  assert.equal(r1.provider, "codex");
  assert.equal(r1.fallbackUsed, false);
  assert.match(r1.output, /SAW_CONTEXT/);
  const calls1 = readStubCalls(recordFile);
  assert.ok(calls1[0].args.includes("--model"));
  assert.ok(calls1[0].args.includes("gpt-5.4"));

  // 2. Codex 不可用时自动降级为 Claude 独立只读上下文
  const r2 = await runRedTeam(project, {
    host: "claude",
    mode: "design",
    prompt: "Audit design",
    env: { ...baseEnv, FLOWER_CHANNEL_DISABLE_CODEX: "1", STUB_MODE: "revise" },
  });
  assert.equal(r2.exitCode, 2);
  assert.equal(r2.verdict, "REVISE");
  assert.equal(r2.provider, "claude");
  assert.equal(r2.fallbackUsed, true);

  // 3. 双端均不可用返回 exit 10（绝不静默跳过）
  const r3 = await runRedTeam(project, {
    host: "claude",
    env: {
      ...baseEnv,
      FLOWER_CHANNEL_DISABLE_CODEX: "1",
      FLOWER_CHANNEL_DISABLE_CLAUDE: "1",
    },
  });
  assert.equal(r3.exitCode, 10);
  assert.equal(r3.verdict, null);
});

test("M2a ft red-team Fail-Closed 门禁：429 重试/降级、非法 VERDICT 追问与 exit 12、已改文件再写捕获 exit 13", async (t) => {
  const project = makeTempDir(t, "flower-m2a-rt-gates-");
  initGitRepo(project);
  // 预先制造一个已修改（M）状态的文件，验证再次写入同路径仍被内容哈希捕获！
  const dirtyFile = path.join(project, "README.md");
  fs.writeFileSync(dirtyFile, "# Demo\nModified before red-team\n", "utf8");

  const stubsDir = makeTempDir(t, "flower-m2a-stubs-gates-");
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubsDir);
  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. 只读 worker 往已修改文件追加写入 → 仍保持 M 状态但 SHA-256 漂移 → 拦截 exit 13
  const roDrift = await runRedTeam(project, {
    host: "claude",
    prompt: "Check dirty overwrite",
    env: { ...baseEnv, STUB_CODEX_MODE: "dirty_overwrite", STUB_DIRTY_FILE: dirtyFile },
  });
  assert.equal(roDrift.exitCode, 13);
  assert.match(roDrift.error, /README\.md/);

  // 恢复干净内容供后续用例
  fs.writeFileSync(dirtyFile, "# Demo\n", "utf8");

  // 2. 缺失 VERDICT 时自动同 session 追问 1 次并成功通过
  const followUpOk = await runRedTeam(project, {
    host: "claude",
    prompt: "Check follow-up",
    env: { ...baseEnv, STUB_CODEX_MODE: "missing_verdict_then_pass" },
  });
  assert.equal(followUpOk.exitCode, 0);
  assert.equal(followUpOk.verdict, "PASS");
  const callsAfterFollowUp = readStubCalls(recordFile);
  assert.equal(callsAfterFollowUp.at(-1).isResume, true, "追问必须复用同会话 resume");

  // 3. 追问后仍无合法 VERDICT → 严格 exit 12 阻断（绝不当 PASS）
  const invalidVerdict = await runRedTeam(project, {
    host: "claude",
    prompt: "Check invalid verdict",
    env: { ...baseEnv, STUB_CODEX_MODE: "always_invalid_verdict" },
  });
  assert.equal(invalidVerdict.exitCode, 12);
  assert.equal(invalidVerdict.verdict, null);

  // 4. 429 持续限流 → 重试 1 次后自动切降级端成功
  const fallbackOn429 = await runRedTeam(project, {
    host: "claude",
    retryDelayMs: 10,
    prompt: "Check 429 fallback",
    env: { ...baseEnv, STUB_CODEX_MODE: "rate_limit_always", STUB_CLAUDE_MODE: "pass" },
  });
  assert.equal(fallbackOn429.exitCode, 0);
  assert.equal(fallbackOn429.provider, "claude");
  assert.equal(fallbackOn429.fallbackUsed, true);
});

test("M2a 双超时（stall 125 / hard 124）、进程树回收、幽灵 PID 自清理（11）、OOM 上限、watch --follow-latest 与多轮 resume", async (t) => {
  const project = makeTempDir(t, "flower-m2a-ch-");
  const stubsDir = makeTempDir(t, "flower-m2a-ch-stubs-");
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubsDir);
  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. stall_timeout → exit 125 并带 currentTool + stderrTail
  const stallRes = await runRedTeam(project, {
    host: "claude",
    stallTimeoutSec: 0.4,
    hardTimeoutSec: 5,
    prompt: "Trigger stall",
    env: { ...baseEnv, STUB_CODEX_MODE: "stall" },
  });
  assert.equal(stallRes.exitCode, 125);
  assert.equal(stallRes.currentTool, "Read");
  assert.match(stallRes.stderrTail, /stuck MCP/);

  // 2. hard_timeout → 持续有 tool_use 但总耗时超限 → exit 124
  const hardRes = await runRedTeam(project, {
    host: "claude",
    stallTimeoutSec: 5,
    hardTimeoutSec: 0.5,
    prompt: "Trigger hard timeout",
    env: { ...baseEnv, STUB_CODEX_MODE: "hard_timeout" },
  });
  assert.equal(hardRes.exitCode, 124);

  // 3. ft channel 完整闭环：create → spawn → wait → send(自动 resume) → messages → interrupt → kill → prune
  const ch = createChannel(project, { id: "ch-demo" });
  spawnWorker(project, ch.id, {
    name: "reviewer",
    provider: "codex",
    readOnly: true,
    prompt: "Round 1",
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
  });
  const w1 = await waitChannel(project, ch.id, { worker: "reviewer" });
  assert.equal(w1.exitCode, 0);
  assert.equal(w1.workers[0].sessionId, "sess-codex-001");

  sendToWorker(project, ch.id, "reviewer", {
    prompt: "Round 2 follow-up",
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
  });
  const w2 = await waitChannel(project, ch.id, { worker: "reviewer" });
  assert.equal(w2.exitCode, 0);
  assert.match(w2.workers[0].lastOutput, /resume=true/);
  assert.ok(listMessages(project, ch.id).length >= 4);

  // 4. watch --follow-latest 跟踪最新频道事件
  const observed = [];
  const watchRes = await watchChannel(project, {
    followLatest: true,
    stopWhenIdle: true,
    maxDurationMs: 2000,
    onEvent: (ev) => observed.push(ev),
  });
  assert.ok(watchRes.observedChannels.includes(ch.id));
  assert.ok(observed.some((e) => e.type === "turn_done"));

  // 5. 运行中 interrupt 回收进程树 + OOM max_live_workers=1 拦截超发
  const ch2 = createChannel(project, { id: "ch-live" });
  spawnWorker(project, ch2.id, {
    name: "stall-worker",
    provider: "codex",
    prompt: "Hold open",
    stallTimeoutSec: 30,
    hardTimeoutSec: 30,
    maxLiveWorkers: 1,
    env: { ...baseEnv, STUB_CODEX_MODE: "stall" },
  });
  // 等 worker-host 写入 providerPid
  await new Promise((r) => setTimeout(r, 200));
  const liveStatus = getChannelStatus(project, ch2.id);
  const liveWorker = liveStatus.workers[0];
  assert.equal(liveWorker.alive, true);
  assert.throws(
    () => spawnWorker(project, ch2.id, {
      name: "second-worker",
      provider: "claude",
      prompt: "Should reject",
      maxLiveWorkers: 1,
      env: baseEnv,
    }),
    /已达上限/,
  );
  await interruptWorker(project, ch2.id, "stall-worker");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(isPidAlive(liveWorker.providerPid), false, "interrupt 后 provider 进程树必须彻底回收");
  await killChannel(project, ch2.id, { removeDir: true });

  // 6. 幽灵 PID 自清理（exit 11）：写入不存在的 PID 且 state=running → status 自动修复为 crashed(11)
  const metaPath = getChannelMetaPath(project, ch.id);
  const rawMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  rawMeta.workers.reviewer.state = "running";
  rawMeta.workers.reviewer.runnerPid = 999999;
  rawMeta.workers.reviewer.providerPid = 999998;
  fs.writeFileSync(metaPath, `${JSON.stringify(rawMeta, null, 2)}\n`, "utf8");

  const repaired = getChannelStatus(project, ch.id);
  assert.equal(repaired.workers[0].state, "crashed");
  assert.equal(repaired.workers[0].exitCode, 11);
  assert.equal(listChannels(project).length, 1);

  const pruned = pruneChannels(project, { all: true });
  assert.deepEqual(pruned.removed, [ch.id]);

  // 7. 真实 CLI 进程冒烟验证 `ft red-team --json`、`ft channel spawn --file --wait` 与 `--jsonl` 的 `file` 字段 + monorepo 子目录指纹
  const cliRes = spawnSync(
    process.execPath,
    [CLI, "red-team", "--target", project, "--host", "claude", "--json", "Smoke check"],
    {
      encoding: "utf8",
      env: { ...baseEnv, STUB_CODEX_MODE: "pass", FLOWER_NO_TELEMETRY: "1" },
      timeout: 30_000,
    },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(JSON.parse(cliRes.stdout).verdict, "PASS");

  // 7b. 仅通过 --file / --jsonl（使用真实 Trellis check.jsonl 的 `file` 字段）启动 --wait 必须真实等待结果
  fs.writeFileSync(path.join(project, "review-note.md"), "# Review Note\n", "utf8");
  fs.writeFileSync(path.join(project, "check.jsonl"), `${JSON.stringify({ file: "review-note.md" })}\n`, "utf8");
  const chFile = createChannel(project, { id: "ch-file-wait" });
  const spawnWaitRes = spawnSync(
    process.execPath,
    [CLI, "channel", "spawn", chFile.id, "--target", project, "--provider", "codex", "--jsonl", "check.jsonl", "--wait", "--json"],
    { encoding: "utf8", env: { ...baseEnv, STUB_CODEX_MODE: "pass", FLOWER_NO_TELEMETRY: "1" }, timeout: 30_000 },
  );
  assert.equal(spawnWaitRes.status, 0, spawnWaitRes.stderr);
  const spawnWaitJson = JSON.parse(spawnWaitRes.stdout);
  assert.equal(spawnWaitJson.workers[0].state, "idle");
  assert.match(spawnWaitJson.workers[0].lastOutput, /VERDICT: PASS/);
  await killChannel(project, chFile.id, { removeDir: true });

  // 7c. Monorepo 子目录只读指纹仍能捕获已修改文件的二次写入（exit 13）
  const monoRoot = makeTempDir(t, "flower-m2a-mono-");
  initGitRepo(monoRoot);
  const subPkg = path.join(monoRoot, "packages", "api");
  fs.mkdirSync(subPkg, { recursive: true });
  const subFile = path.join(subPkg, "handler.js");
  fs.writeFileSync(subFile, "export const v = 1;\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: monoRoot, stdio: "ignore" });
  spawnSync("git", ["commit", "-m", "add api"], { cwd: monoRoot, stdio: "ignore" });
  fs.writeFileSync(subFile, "export const v = 2;\n", "utf8"); // 预先变为 M 状态
  const monoDrift = await runRedTeam(subPkg, {
    host: "claude",
    prompt: "Check subdir overwrite",
    env: { ...baseEnv, STUB_CODEX_MODE: "dirty_overwrite", STUB_DIRTY_FILE: subFile },
  });
  assert.equal(monoDrift.exitCode, 13, "monorepo 子目录中二次修改已脏文件必须触发 exit 13");
});
