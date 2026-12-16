import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildInteractiveProviderInvocation,
  buildProviderInvocation,
  detectInheritedHostModel,
} from "../../src/core/channel/adapters.js";
import { isPidAlive } from "../../src/core/channel/process-tree.js";
import { runRedTeam } from "../../src/core/channel/red-team.js";
import {
  buildWatchWindowCommand,
  createChannel,
  execTuiLaunchFile,
  getChannelStatus,
  interruptWorker,
  killChannel,
  launchTerminalWindow,
  listChannels,
  listMessages,
  openInteractiveAgent,
  pruneChannels,
  sendToWorker,
  spawnWorker,
  waitChannel,
  watchChannel,
} from "../../src/core/channel/runner.js";
import {
  getChannelMetaPath,
  getChannelsRoot,
  loadLastRedTeamSession,
  readChannelAndRedTeamConfig,
  saveLastRedTeamSession,
  updateWorkerMeta,
} from "../../src/core/channel/store.js";
import { encodeClaudeProjectDir, parseClaudeSessionDelta, parseCodexRolloutDelta } from "../../src/core/channel/tui-session-watcher.js";
import { createWatchRenderer, summarizeToolAction } from "../../src/core/channel/watch-renderer.js";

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

test("M2a channel watch --open-window 支持 tmux、原生 Windows Terminal 与 WSL2 + Windows Terminal 分屏", () => {
  const watchArgs = ["channel", "watch", "--target", "/repo", "--follow-latest"];
  const common = { execPath: "/usr/bin/node", cliEntry: "/pkg/bin/flower-trellis.js" };

  const tmuxSpec = buildWatchWindowCommand("/repo", watchArgs, { ...common, platform: "linux", env: { TMUX: "/tmp/tmux-0/default,1,0" } });
  assert.equal(tmuxSpec.kind, "tmux");
  assert.equal(tmuxSpec.command, "tmux");
  assert.deepEqual(tmuxSpec.args.slice(0, 4), ["split-window", "-h", "/usr/bin/node", "/pkg/bin/flower-trellis.js"]);
  assert.equal(tmuxSpec.fallback.kind, "tmux-window");
  assert.deepEqual(tmuxSpec.fallback.args.slice(0, 3), ["new-window", "-n", "ft channel watch"]);

  // tmux 带 TMUX_PANE 时锁死原窗格右侧分屏，并保留 new-window 降级
  const tmuxPaneSpec = buildWatchWindowCommand("/repo", watchArgs, {
    ...common,
    platform: "linux",
    env: { TMUX: "/tmp/tmux-0/default,1,0", TMUX_PANE: "%7" },
  });
  assert.deepEqual(tmuxPaneSpec.args.slice(0, 6), ["split-window", "-h", "-t", "%7", "/usr/bin/node", "/pkg/bin/flower-trellis.js"]);

  const wtWin = buildWatchWindowCommand("C:\\repo", watchArgs, { ...common, platform: "win32", env: { WT_SESSION: "abc" } });
  assert.equal(wtWin.kind, "wt");
  assert.equal(wtWin.command, "wt.exe");
  assert.ok(wtWin.args.includes("--"));
  assert.equal(wtWin.fallback.kind, "wt-new");
  assert.deepEqual(wtWin.fallback.args.slice(0, 5), ["-w", "new", "new-tab", "--title", "ft channel watch"]);

  const wtWsl = buildWatchWindowCommand("/repo", watchArgs, {
    ...common,
    platform: "linux",
    username: "root",
    env: { WT_SESSION: "abc", WSL_DISTRO_NAME: "ubuntu" },
  });
  assert.equal(wtWsl.kind, "wt-wsl");
  assert.equal(wtWsl.command, "wt.exe");
  assert.deepEqual(wtWsl.args, [
    "-w", "0", "split-pane", "--title", "ft channel watch", "--",
    "wsl.exe", "-d", "ubuntu", "-u", "root", "--cd", "/repo", "--",
    "/usr/bin/node", "/pkg/bin/flower-trellis.js", ...watchArgs,
  ]);
  assert.equal(wtWsl.fallback.kind, "wt-wsl-new");
  assert.deepEqual(wtWsl.fallback.args.slice(0, 6), ["-w", "new", "new-tab", "--title", "ft channel watch", "--"]);

  // FLOWER_WT_WINDOW=new 直接弹新窗口，无需冗余降级
  const wtExplicitNew = buildWatchWindowCommand("/repo", watchArgs, {
    ...common,
    platform: "linux",
    username: "root",
    env: { WT_SESSION: "abc", WSL_DISTRO_NAME: "ubuntu", FLOWER_WT_WINDOW: "new" },
  });
  assert.equal(wtExplicitNew.kind, "wt-wsl-new");
  assert.equal(wtExplicitNew.fallback, null);

  // launchTerminalWindow：优先原窗口分屏，失败自动降级弹新窗口；二进制 ENOENT 不重复空转
  const calls1 = [];
  const resFallback = launchTerminalWindow(wtWsl, (cmd, args) => {
    calls1.push({ cmd, args });
    return calls1.length === 1 ? { status: 1 } : { status: 0 };
  });
  assert.deepEqual(resFallback, { ok: true, kind: "wt-wsl-new" });
  assert.equal(calls1.length, 2);
  assert.equal(calls1[0].args[2], "split-pane");
  assert.equal(calls1[1].args[1], "new");

  const calls2 = [];
  const resEnoent = launchTerminalWindow(wtWsl, (cmd, args) => {
    calls2.push({ cmd, args });
    return { status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
  });
  assert.deepEqual(resEnoent, { ok: false, kind: null });
  assert.equal(calls2.length, 1, "二进制本身 ENOENT 缺失时不应用同一命令重复重试");

  const none = buildWatchWindowCommand("/repo", watchArgs, { ...common, platform: "linux", env: {} });
  assert.equal(none, null);
  assert.deepEqual(launchTerminalWindow(null), { ok: false, kind: null });
});

test("M2a watch 渲染器：折叠多行 bash 壳、缩短项目内路径、区分重连与错误并渲染 VERDICT 结论", () => {
  const sh = summarizeToolAction(
    "command_execution",
    "/bin/bash -lc \"git status --short\ngit diff HEAD\nnode --test\"",
    { projectRoot: "/repo", maxLen: 60 },
  );
  assert.equal(sh.label, "shell");
  assert.equal(sh.extraLines, 2);
  assert.match(sh.summary, /^git status --short \(\+2 lines\)$/);

  const rd = summarizeToolAction("Read", "/repo/src/core/channel/runner.js", { projectRoot: "/repo" });
  assert.equal(rd.label, "Read");
  assert.equal(rd.summary, "src/core/channel/runner.js");

  const chunks = [];
  const fakeStream = { isTTY: false, columns: 90, write(s) { chunks.push(s); } };
  const renderer = createWatchRenderer({ stream: fakeStream, projectRoot: "/repo", isTTY: false });
  renderer.onStart({ realRoot: "/repo", followLatest: true });
  renderer.onChannelSwitch({ channelId: "ch-demo", createdAt: "2026-12-16T00:00:00.000Z" });
  renderer.onEvent({ ts: "2026-12-16T00:00:01.000Z", worker: "redteam-codex", type: "worker_start", provider: "codex", readOnly: true });
  renderer.onEvent({ ts: "2026-12-16T00:00:02.000Z", worker: "redteam-codex", type: "error", error: "Reconnecting... 2/5 (eof)" });
  renderer.onEvent({ ts: "2026-12-16T00:00:03.000Z", worker: "redteam-codex", type: "tool_use", tool: "command_execution", detail: "/bin/bash -lc 'git diff\nls -la'" });
  renderer.onEvent({
    ts: "2026-12-16T00:00:05.000Z",
    worker: "redteam-codex",
    type: "turn_done",
    chars: 42,
    sessionId: "01a27c44-1234",
    text: "### P1 — 示例问题\n`src/a.js:1`\n\nVERDICT: REVISE",
  });
  renderer.dispose();

  const out = chunks.join("");
  assert.match(out, /频道 ch-demo/);
  assert.match(out, /重连/);
  assert.match(out, /git diff \(\+1 lines\)/);
  assert.match(out, /REVISE/);
  assert.match(out, /示例问题/);
  assert.match(out, /\(4s · 1 次工具/, "回放已结束频道时耗时应基于事件时间戳而非 Date.now()");

  // 临时频道被删除后（meta=null），状态条必须立即清零停止转圈
  const ttyChunks = [];
  const fakeTty = { isTTY: true, columns: 60, write(s) { ttyChunks.push(s); } };
  const ttyRenderer = createWatchRenderer({ stream: fakeTty, projectRoot: "/repo", isTTY: true });
  ttyRenderer.onEvent({ ts: "2026-12-16T00:00:01.000Z", worker: "redteam-codex", type: "worker_start", provider: "codex", readOnly: true });
  assert.ok(ttyChunks.some((c) => c.includes("思考中")));
  ttyChunks.length = 0;
  ttyRenderer.onTick({ channelId: "ch-gone", meta: null });
  assert.deepEqual(ttyChunks, ["\r\x1b[2K"], "频道消失后 onTick(meta=null) 必须清除底部状态条");
  ttyChunks.length = 0;
  ttyRenderer.onTick({ channelId: null, meta: null });
  assert.deepEqual(ttyChunks, [], "已复位后不应再继续刷出思考中状态条");
});

test("M2a 原版交互 TUI 接管（ft channel open / ft red-team --interactive）：参数契约、频道继承、launch-file 清理与 CLAUDECODE 隔离", async (t) => {
  const project = makeTempDir(t, "flower-m2a-tui-open-");
  const realProject = fs.realpathSync(project);

  // 1. Codex / Claude 交互参数契约（含 `--` 防 YAML frontmatter `---` 误判为 CLI flag）
  const codexNew = buildInteractiveProviderInvocation({
    provider: "codex",
    cwd: realProject,
    readOnly: true,
    model: "gpt-5.4",
    prompt: "---\nname: red-team\n---\nAudit",
  });
  assert.deepEqual(codexNew.args, ["-s", "read-only", "-C", realProject, "-m", "gpt-5.4", "--", "---\nname: red-team\n---\nAudit"]);

  const codexResume = buildInteractiveProviderInvocation({
    provider: "codex",
    cwd: realProject,
    resumeSessionId: "sid-abc",
    prompt: "继续修 P1",
  });
  assert.deepEqual(codexResume.args, ["resume", "-C", realProject, "--", "sid-abc", "继续修 P1"]);

  const claudeRO = buildInteractiveProviderInvocation({
    provider: "claude",
    cwd: realProject,
    readOnly: true,
    model: "opus",
    resumeSessionId: "claude-sid-9",
    prompt: "---\nAudit",
  });
  assert.deepEqual(claudeRO.args, [
    "--tools", "Read,Glob,Grep,LS",
    "--disallowedTools", "Bash,Edit,Write,NotebookEdit",
    "--model", "opus",
    "--resume", "claude-sid-9",
    "--", "---\nAudit",
  ]);

  // 2. 用离线替身验证 inline 执行、CLAUDECODE 清理、以及频道 worker 继承 + --writable 覆写
  const captureFile = path.join(realProject, "captured.json");
  const stubBin = path.join(realProject, "tui-stub.mjs");
  fs.writeFileSync(
    stubBin,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasClaudeCode: "CLAUDECODE" in process.env,
  hasEntrypoint: "CLAUDE_CODE_ENTRYPOINT" in process.env,
}));
`,
    "utf8",
  );
  const stubEnv = {
    ...process.env,
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    FLOWER_CHANNEL_CODEX_BIN: stubBin,
    FLOWER_CHANNEL_CLAUDE_BIN: stubBin,
  };

  const ch = createChannel(realProject, { id: "ch-takeover" });
  updateWorkerMeta(realProject, ch.id, "reviewer", () => ({
    name: "reviewer",
    provider: "codex",
    model: "gpt-5.4",
    readOnly: true,
    sessionId: "sid-takeover-1",
    state: "idle",
  }));

  const resTakeover = openInteractiveAgent(realProject, {
    channelId: ch.id,
    worker: "reviewer",
    prompt: "接管继续",
    inline: true,
    env: stubEnv,
  });
  assert.equal(resTakeover.exitCode, 0);
  assert.equal(resTakeover.provider, "codex");
  assert.equal(resTakeover.readOnly, true);
  assert.equal(resTakeover.resumeSessionId, "sid-takeover-1");
  const cap1 = JSON.parse(fs.readFileSync(captureFile, "utf8"));
  assert.equal(cap1.hasClaudeCode, false, "启动独立原版 TUI 必须清理外层 CLAUDECODE 防嵌套拦截");
  assert.equal(cap1.hasEntrypoint, false);
  assert.deepEqual(cap1.argv, ["resume", "-s", "read-only", "-C", realProject, "-m", "gpt-5.4", "--", "sid-takeover-1", "接管继续"]);

  // --writable（readOnly: false）覆写频道原只读标记
  const resWritable = openInteractiveAgent(realProject, {
    channelId: ch.id,
    readOnly: false,
    prompt: "顺手修复",
    inline: true,
    env: stubEnv,
  });
  assert.equal(resWritable.readOnly, false);
  const cap2 = JSON.parse(fs.readFileSync(captureFile, "utf8"));
  assert.equal(cap2.argv.includes("read-only"), false);

  // 3. execTuiLaunchFile 仅允许运行态目录合法 .tui-launch-*.json，且执行后立即删除
  await assert.rejects(
    () => execTuiLaunchFile(realProject, path.join(realProject, "captured.json")),
    /非法 TUI 启动文件路径/,
  );
  const launchFile = path.join(getChannelsRoot(realProject), ".tui-launch-deadbeef1234.json");
  fs.writeFileSync(launchFile, JSON.stringify({
    provider: "claude",
    cwd: realProject,
    readOnly: true,
    model: null,
    resumeSessionId: "csid-2",
    prompt: "检查边界",
    binaryPath: stubBin,
    extraPathDirs: [],
  }));
  const launched = await execTuiLaunchFile(realProject, launchFile);
  assert.equal(launched.exitCode, 0);
  assert.equal(fs.existsSync(launchFile), false, "临时 TUI 启动文件执行后必须立即自清理");

  // 4. ft red-team --interactive --inline 自动选异构端并携带 red-team.md 角色卡与只读标志，且返回退出码 3（绝不误报 exit 0 PASS）
  const rtInteractive = await runRedTeam(realProject, {
    host: "claude",
    mode: "diff",
    interactive: true,
    inline: true,
    prompt: "深度人工交互评审",
    env: stubEnv,
  });
  assert.equal(rtInteractive.exitCode, 3, "交互接管未产出自动 VERDICT，必须返回专用退出码 3 防门禁误放行");
  assert.equal(rtInteractive.ok, false);
  assert.equal(rtInteractive.interactive, true);
  assert.equal(rtInteractive.provider, "codex");
  const cap3 = JSON.parse(fs.readFileSync(captureFile, "utf8"));
  assert.equal(cap3.argv[0], "-s");
  assert.equal(cap3.argv[1], "read-only");
  assert.match(cap3.argv[cap3.argv.length - 1], /Technical Red-Team Role/);
  assert.match(cap3.argv[cap3.argv.length - 1], /深度人工交互评审/);
});

test("M2a 同厂模型自动继承：环境变量优先、父进程链 --model/-m 继承且跨厂绝不误传", () => {
  const procTable = new Map([
    [500, { argv: ["/bin/bash", "-c", "ft channel open"], ppid: 400 }],
    [400, { argv: ["claude", "--model", "claude-custom-1m"], ppid: 1 }],
    [600, { argv: ["/bin/bash", "-c", "ft channel open"], ppid: 300 }],
    [300, { argv: ["/usr/local/bin/codex", "-m=gpt-5.4-pro"], ppid: 1 }],
  ]);
  const readProcessInfo = (pid) => procTable.get(pid) || null;

  // 1. Claude 父进程链继承同厂模型，跨厂查 codex 返回 null
  assert.equal(detectInheritedHostModel("claude", { env: {}, startPid: 500, readProcessInfo }), "claude-custom-1m");
  assert.equal(detectInheritedHostModel("codex", { env: {}, startPid: 500, readProcessInfo }), null);

  // 2. Codex 父进程链支持 -m= 形式，跨厂查 claude 返回 null
  assert.equal(detectInheritedHostModel("codex", { env: {}, startPid: 600, readProcessInfo }), "gpt-5.4-pro");
  assert.equal(detectInheritedHostModel("claude", { env: {}, startPid: 600, readProcessInfo }), null);

  // 3. 环境变量优先级高于父进程参数
  assert.equal(
    detectInheritedHostModel("claude", { env: { ANTHROPIC_MODEL: "opus-override" }, startPid: 500, readProcessInfo }),
    "opus-override",
  );
  assert.equal(
    detectInheritedHostModel("codex", { env: { CODEX_MODEL: "gpt-env" }, startPid: 600, readProcessInfo }),
    "gpt-env",
  );
});

test("M2a 红队多轮续接（--resume last）、临时角色卡（--role）与一键接管最近红队（channel open --last）", async (t) => {
  const project = makeTempDir(t, "flower-m2a-rt-resume-last-");
  const realProject = fs.realpathSync(project);
  const stubsDir = makeTempDir(t, "flower-m2a-rt-resume-stubs-");
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubsDir);
  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. 首轮跑完自动写入 .last-red-team.json，同时验证 --role 临时替换角色卡
  const customRole = path.join(realProject, "custom-role.md");
  fs.writeFileSync(customRole, "# Custom Security Role\nCheck custom invariant.\n", "utf8");
  const r1 = await runRedTeam(realProject, {
    host: "claude",
    mode: "diff",
    roleFile: "custom-role.md",
    prompt: "Round 1 audit",
    cleanupDrainMs: 0,
    env: { ...baseEnv, STUB_CODEX_MODE: "revise" },
  });
  assert.equal(r1.exitCode, 2);
  assert.equal(r1.provider, "codex");
  assert.ok(r1.sessionId);

  // 2. 第 2 轮用 `--resume last` 自动继承原 provider 与 sessionId，且精简续接不重复灌整份角色卡
  const r2 = await runRedTeam(realProject, {
    host: "claude",
    mode: "diff",
    resumeSessionId: "last",
    context: "Rejected item A",
    prompt: "Recheck fix B",
    cleanupDrainMs: 0,
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
  });
  assert.equal(r2.exitCode, 0);
  assert.equal(r2.provider, "codex");
  const calls = readStubCalls(recordFile);
  assert.equal(calls.length, 2);
  assert.match(calls[0].stdinPreview, /Custom Security Role/, "首轮 --role 必须载入临时自定义角色卡");
  assert.ok(calls[1].args.includes("resume"));
  assert.ok(calls[1].args.includes(r1.sessionId));
  assert.match(calls[1].stdinPreview, /Follow-Up Review/);
  assert.equal(calls[1].stdinPreview.includes("Technical Red-Team Role"), false, "多轮续接不重复灌整份默认角色卡");

  // 3. `openInteractiveAgent --last --writable` 即使临时频道已清理也能一键接管最近红队并切读写
  const capFile = path.join(realProject, "open-last-cap.json");
  const tuiStub = path.join(realProject, "open-last-stub.mjs");
  fs.writeFileSync(
    tuiStub,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(capFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    "utf8",
  );
  const opened = openInteractiveAgent(realProject, {
    last: true,
    readOnly: false,
    prompt: "接管直接修",
    inline: true,
    env: { ...process.env, FLOWER_CHANNEL_CODEX_BIN: tuiStub },
  });
  assert.equal(opened.exitCode, 0);
  assert.equal(opened.provider, "codex");
  assert.equal(opened.readOnly, false);
  assert.equal(opened.resumeSessionId, r2.sessionId);
  const openArgv = JSON.parse(fs.readFileSync(capFile, "utf8"));
  assert.deepEqual(openArgv, ["resume", "-C", realProject, "--", r2.sessionId, "接管直接修"]);
});

test("M2a 方案1 默认优先 TUI 自动闭环（Codex/Claude 官方落盘回收、窗格早退 11、只读越界 13 与分屏失败自动降级 -p）", async (t) => {
  const project = makeTempDir(t, "flower-m2a-tui-closedloop-");
  const realProject = fs.realpathSync(project);
  initGitRepo(realProject);
  const stubsDir = makeTempDir(t, "flower-m2a-tui-cl-stubs-");
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubsDir);
  const fakeCodexSessions = makeTempDir(t, "flower-m2a-fake-codex-sessions-");
  const fakeClaudeProjects = makeTempDir(t, "flower-m2a-fake-claude-projects-");

  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    FLOWER_TUI_CODEX_SESSIONS_DIR: fakeCodexSessions,
    FLOWER_TUI_CLAUDE_PROJECTS_DIR: fakeClaudeProjects,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. Codex 原版 TUI 落盘自动回收（含工具进度与 task_complete -> VERDICT: REVISE）
  const codexEvents = [];
  const codexRes = await runRedTeam(realProject, {
    host: "claude",
    mode: "diff",
    transport: "tui",
    prompt: "Audit via Codex TUI",
    tuiPollMs: 25,
    env: baseEnv,
    onEvent: (ev) => codexEvents.push(ev),
    tuiLauncher: async (launch) => {
      const sid = "01a27c99-codex-tui-test";
      const rollout = path.join(fakeCodexSessions, `rollout-2026-12-16-${sid}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "shell", arguments: "git diff" } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "### P1 — Found bug\n\nVERDICT: REVISE" } }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 40);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(codexRes.transport, "tui");
  assert.equal(codexRes.openedWindow, "wt-wsl");
  assert.equal(codexRes.exitCode, 2);
  assert.equal(codexRes.verdict, "REVISE");
  assert.equal(codexRes.sessionId, "01a27c99-codex-tui-test");
  assert.ok(codexEvents.some((e) => e.type === "tool_use" && e.tool === "shell"));

  // 2. Claude 原版 TUI 落盘自动回收（直接按 --session-id 精准定位 <uuid>.jsonl）
  const claudeRes = await runRedTeam(realProject, {
    host: "codex",
    mode: "diff",
    transport: "tui",
    prompt: "Audit via Claude TUI",
    tuiPollMs: 25,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      assert.ok(launch.sessionId, "新开 Claude TUI 必须分配 --session-id UUID 精准防串台");
      const projDir = path.join(fakeClaudeProjects, realProject.replace(/[^a-zA-Z0-9]/g, "-"));
      fs.mkdirSync(projDir, { recursive: true });
      const file = path.join(projDir, `${launch.sessionId}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(
          file,
          [
            JSON.stringify({ type: "user", sessionId: launch.sessionId, cwd: realProject, message: { content: launch.prompt } }),
            JSON.stringify({ type: "assistant", sessionId: launch.sessionId, cwd: realProject, message: { stop_reason: "end_turn", content: [{ type: "text", text: "All clear.\n\nVERDICT: PASS" }] } }),
            JSON.stringify({ type: "system", subtype: "turn_duration", sessionId: launch.sessionId }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 40);
      return { openedWindow: "tmux" };
    },
  });
  assert.equal(claudeRes.transport, "tui");
  assert.equal(claudeRes.exitCode, 0);
  assert.equal(claudeRes.verdict, "PASS");

  // 3. 右侧窗格提前关闭（statusFile=exited）秒退 exit 11，不傻等 hardTimeout
  const closedEarly = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "Early close test",
    tuiPollMs: 25,
    hardTimeoutSec: 60,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      setTimeout(() => {
        fs.writeFileSync(launch.statusFile, JSON.stringify({ pid: null, state: "exited", exitCode: 130 }), "utf8");
      }, 40);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(closedEarly.exitCode, 11);
  assert.match(closedEarly.error, /提前退出/);

  // 4. TUI 模式下若工作区被篡改，同样按 exit 13 阻断
  const driftRes = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "Drift test",
    tuiPollMs: 25,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      const sid = "01a27c99-drift-test";
      const rollout = path.join(fakeCodexSessions, `rollout-2026-12-16-${sid}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(path.join(realProject, "evil.txt"), "mutated\n", "utf8");
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "VERDICT: PASS" } }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 40);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(driftRes.exitCode, 13);
  fs.rmSync(path.join(realProject, "evil.txt"), { force: true });

  // 5. 分屏打开失败时平滑自动降级为 headless（-p / codex exec）
  const fallbackEvents = [];
  const fallbackRes = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "Fallback to headless",
    cleanupDrainMs: 0,
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
    onEvent: (ev) => fallbackEvents.push(ev),
    tuiLauncher: async () => ({ openedWindow: null }),
  });
  assert.equal(fallbackRes.transport, "headless");
  assert.equal(fallbackRes.exitCode, 0);
  assert.equal(fallbackRes.verdict, "PASS");
  assert.ok(fallbackEvents.some((e) => e.type === "transport_fallback"));
});

test("M2a 红队复核 11 项 P1 回归：目录编码、turn_id 绑定、stall 回收、E2BIG 降级、401 切换、VERDICT 追问与防误覆盖", async (t) => {
  const project = makeTempDir(t, "flower-m2a-rt-p1-");
  const realProject = fs.realpathSync(project);
  initGitRepo(realProject);
  const stubsDir = makeTempDir(t, "flower-m2a-rt-p1-stubs-");
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubsDir);
  const fakeCodexSessions = makeTempDir(t, "flower-m2a-p1-codex-");
  const fakeClaudeProjects = makeTempDir(t, "flower-m2a-p1-claude-");
  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    FLOWER_TUI_CODEX_SESSIONS_DIR: fakeCodexSessions,
    FLOWER_TUI_CLAUDE_PROJECTS_DIR: fakeClaudeProjects,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. P1-4：Claude 目录编码对齐实测（下划线、点号、中文全部编码为 `-`）
  assert.equal(encodeClaudeProjectDir("/work/my_app.v2"), "-work-my-app-v2");
  assert.equal(encodeClaudeProjectDir("/tmp/中文_测试.v1"), "-tmp-------v1");

  // 2. P1-1 & Round2 #4：Codex turn_id 严格隔离全部事件（消息/错误/完成），并抽取 custom_tool_call.input 内层 cmd
  const rolloutTurn = path.join(fakeCodexSessions, "rollout-turn-binding.jsonl");
  fs.writeFileSync(
    rolloutTurn,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "sid-turn-1", cwd: realProject } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-A" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Audit <!-- ft-rt:aaa -->" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", input: "text(await tools.exec_command({cmd:`git diff HEAD`}))" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Turn A finding\n\nVERDICT: REVISE" }] } }),
      // 另一并发轮次 turn-B 出现 401 报错与 PASS 完成，绝不能污染 turn-A
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-B" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "error", message: "401 unauthorized" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-B", last_agent_message: "VERDICT: PASS" } }),
    ].join("\n") + "\n",
    "utf8",
  );
  const deltaA = parseCodexRolloutDelta(rolloutTurn, 0, "<!-- ft-rt:aaa -->");
  assert.equal(deltaA.done, false, "其他并发 turn_id 的 task_complete 绝不能被本轮误认领");
  assert.equal(deltaA.errorKind, null, "其他并发 turn_id 的错误绝不能污染本轮");
  assert.equal(deltaA.tools[0].tool, "command_execution");
  assert.equal(deltaA.tools[0].detail, "git diff HEAD");

  fs.appendFileSync(
    rolloutTurn,
    `${JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-A", last_agent_message: "" } })}\n`,
    "utf8",
  );
  const deltaADone = parseCodexRolloutDelta(rolloutTurn, 0, "<!-- ft-rt:aaa -->");
  assert.equal(deltaADone.done, true);
  assert.equal(deltaADone.errorKind, null);
  assert.match(deltaADone.text, /VERDICT: REVISE/, "turn-A 完成时只能回落自身 assistant 文本，绝不能拾取 turn-B");

  // 2b. Round2 #3：Claude 读取含 `<!-- ft-rt:` 源码的 tool_result 绝不能被误判为其他审查轮次
  const claudeToolResultFile = path.join(fakeClaudeProjects, "claude-tool-result-marker.jsonl");
  fs.writeFileSync(
    claudeToolResultFile,
    [
      JSON.stringify({ type: "user", sessionId: "cs-tr-1", message: { content: "Audit red-team.js <!-- ft-rt:111111 -->" } }),
      JSON.stringify({ type: "assistant", sessionId: "cs-tr-1", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/core/channel/red-team.js" } }] } }),
      JSON.stringify({ type: "user", sessionId: "cs-tr-1", message: { content: [{ type: "tool_result", content: "const marker = `<!-- ft-rt:${runId} -->`;" }] } }),
      JSON.stringify({ type: "assistant", sessionId: "cs-tr-1", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Found P1\n\nVERDICT: REVISE" }] } }),
      JSON.stringify({ type: "system", subtype: "turn_duration", sessionId: "cs-tr-1" }),
    ].join("\n") + "\n",
    "utf8",
  );
  const claudeTrDelta = parseClaudeSessionDelta(claudeToolResultFile, 0, "<!-- ft-rt:111111 -->");
  assert.equal(claudeTrDelta.done, true, "tool_result 包含 <!-- ft-rt: 源码时不能提前截断扫描");
  assert.match(claudeTrDelta.text, /VERDICT: REVISE/);

  // 3. P1-2 & Round2 #2：TUI stall_timeout (exit 125) 回收非进程组组长及其孙进程
  let grandchildPid = null;
  let parentTuiPid = null;
  const grandchildPidFile = path.join(stubsDir, "grandchild.pid");
  const stallRes = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "Stall test",
    stallTimeoutSec: 0.25,
    hardTimeoutSec: 10,
    tuiPollMs: 25,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      const { spawn } = await import("node:child_process");
      // 刻意不设 detached:true，模拟共享进程组的交互式 TUI 再派生孙进程。
      const parentProc = spawn(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
setInterval(() => {}, 1000);`,
        ],
        { stdio: "ignore" },
      );
      parentTuiPid = parentProc.pid;
      fs.writeFileSync(launch.statusFile, JSON.stringify({ pid: parentProc.pid, state: "running", provider: "codex" }), "utf8");
      for (let i = 0; i < 40 && !fs.existsSync(grandchildPidFile); i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (fs.existsSync(grandchildPidFile)) {
        grandchildPid = Number.parseInt(fs.readFileSync(grandchildPidFile, "utf8").trim(), 10);
      }
      t.after(() => {
        try { if (grandchildPid) process.kill(grandchildPid, "SIGKILL"); } catch {}
        try { if (parentTuiPid) process.kill(parentTuiPid, "SIGKILL"); } catch {}
      });
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(stallRes.exitCode, 125, "TUI 必须遵守 stall_timeout 返回 exit 125");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(isPidAlive(parentTuiPid), false, "超时后 TUI 子进程必须被回收");
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, "测试应真实派生出孙进程");
  assert.equal(isPidAlive(grandchildPid), false, "超时后非进程组组长派生的孙进程也必须彻底回收");
  fs.rmSync(grandchildPidFile, { force: true });

  // 4. P1-3：超大上下文超过 argv 安全上限时自动降级 headless（零 E2BIG）
  const bigEvents = [];
  const bigRes = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "X".repeat(600),
    maxTuiPromptBytes: 200,
    cleanupDrainMs: 0,
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
    onEvent: (ev) => bigEvents.push(ev),
    tuiLauncher: async () => { throw new Error("超限上下文不应调用 tuiLauncher"); },
  });
  assert.equal(bigRes.transport, "headless");
  assert.equal(bigRes.exitCode, 0);
  assert.ok(bigEvents.some((e) => e.type === "transport_fallback"));

  // 5. P1-6 & Round2 #7/#9：Claude 写 401 isApiErrorMessage（无需 turn_duration）自动切次选 Codex，且不错传原厂 resumeSessionId
  let fallbackSeenResume = "UNSET";
  const authFallback = await runRedTeam(realProject, {
    host: "codex",
    transport: "tui",
    resumeSessionId: "claude-foreign-uuid",
    prompt: "Auth fallback test",
    tuiPollMs: 25,
    tuiSoftEndTurnQuietMs: 60,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      if (launch.provider === "claude") {
        const projDir = path.join(fakeClaudeProjects, encodeClaudeProjectDir(realProject));
        fs.mkdirSync(projDir, { recursive: true });
        const file = path.join(projDir, `${launch.resumeSessionId}.jsonl`);
        setTimeout(() => {
          // 刻意不写 turn_duration，验证仅凭 isApiErrorMessage 静默/退出即可触发 401 降级
          fs.writeFileSync(
            file,
            [
              JSON.stringify({ type: "user", sessionId: launch.resumeSessionId, cwd: realProject, message: { content: launch.prompt } }),
              JSON.stringify({ type: "assistant", isApiErrorMessage: true, apiErrorStatus: 401, sessionId: launch.resumeSessionId, message: { content: [{ type: "text", text: "401 unauthorized" }] } }),
            ].join("\n") + "\n",
            "utf8",
          );
        }, 25);
        return { openedWindow: "wt-wsl" };
      }
      fallbackSeenResume = launch.resumeSessionId;
      const sid = "01a27c99-fallback-codex";
      const rollout = path.join(fakeCodexSessions, `rollout-fallback-${sid}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Fallback OK\n\nVERDICT: PASS" } }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 25);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(authFallback.exitCode, 0);
  assert.equal(authFallback.provider, "codex");
  assert.equal(authFallback.fallbackUsed, true);
  assert.equal(fallbackSeenResume, null, "跨厂降级切 Codex 时绝不能把 Claude 的 resumeSessionId 传给 Codex");

  // 6. P1-7 & Round2 #6/#10：自定义 --role 仍强制附带 VERDICT 契约；同会话追问确实传 resume + 原 sid；追问失败透传真实退出码
  const customRole = path.join(realProject, "role-no-verdict.md");
  fs.writeFileSync(customRole, "# Custom Auditor\nInspect error paths only.\n", "utf8");
  const callsBeforeFollowUp = readStubCalls(recordFile).length;
  let seenPrompt = "";
  const followUpRes = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    roleFile: "role-no-verdict.md",
    prompt: "Check module",
    tuiPollMs: 25,
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
    tuiLauncher: async (launch) => {
      seenPrompt = launch.prompt;
      const sid = "01a27c99-followup-sid";
      const rollout = path.join(fakeCodexSessions, `rollout-followup-${sid}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "No verdict line here yet." } }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 30);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.match(seenPrompt, /VERDICT: PASS/, "--role 自定义角色卡首轮 prompt 仍必须显式附带 VERDICT 契约");
  assert.equal(followUpRes.exitCode, 0, "TUI 缺失 VERDICT 时必须自动同会话追问 1 次并成功收敛");
  assert.equal(followUpRes.verdict, "PASS");
  const callsAfterFollowUp = readStubCalls(recordFile).slice(callsBeforeFollowUp);
  assert.equal(callsAfterFollowUp.length, 1, "追问阶段应恰好调用 1 次 Codex 替身");
  assert.ok(callsAfterFollowUp[0].args.includes("resume"));
  assert.ok(callsAfterFollowUp[0].args.includes("01a27c99-followup-sid"));

  // 6b. Round2 #6：追问阶段触发只读越界或超时时，透传真实退出码（125）绝不改写成 12
  const followUpStall = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "Followup stall propagation",
    stallTimeoutSec: 0.25,
    hardTimeoutSec: 5,
    tuiPollMs: 25,
    env: { ...baseEnv, STUB_CODEX_MODE: "stall" },
    tuiLauncher: async (launch) => {
      const sid = "01a27c99-followup-stall";
      const rollout = path.join(fakeCodexSessions, `rollout-fustall-${sid}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Missing verdict again." } }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 25);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(followUpStall.exitCode, 125, "追问阶段超时必须透传 exit 125，绝不吞掉改写成 12");

  // 6c. Round2 #5：配置 max_live_workers: 1 时，并发启动两次 TUI 红队第二个必须被原子占位拦截
  fs.mkdirSync(path.join(realProject, ".trellis"), { recursive: true });
  fs.writeFileSync(path.join(realProject, ".trellis", "config.yaml"), "channel:\n  max_live_workers: 1\n", "utf8");
  let releaseFirstTui;
  const firstTuiPromise = runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    prompt: "First concurrent TUI",
    tuiPollMs: 25,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      const sid = "01a27c99-conc-1";
      const rollout = path.join(fakeCodexSessions, `rollout-conc-${sid}.jsonl`);
      releaseFirstTui = () => {
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "VERDICT: PASS" } }),
          ].join("\n") + "\n",
          "utf8",
        );
      };
      return { openedWindow: "wt-wsl" };
    },
  });
  // 等第一个 TUI 完成锁内占位
  await new Promise((r) => setTimeout(r, 40));
  await assert.rejects(
    () => runRedTeam(realProject, {
      host: "claude",
      transport: "tui",
      prompt: "Second concurrent TUI",
      tuiPollMs: 25,
      env: baseEnv,
      tuiLauncher: async () => ({ openedWindow: "wt-wsl" }),
    }),
    /已达上限/,
  );
  releaseFirstTui?.();
  const firstTuiDone = await firstTuiPromise;
  assert.equal(firstTuiDone.exitCode, 0);
  fs.rmSync(path.join(realProject, ".trellis", "config.yaml"), { force: true });

  // 7. P1-8：未建立 JSONL 就提前关窗绝不覆盖 .last-red-team.json 有效记录
  saveLastRedTeamSession(realProject, { provider: "codex", sessionId: "valid-prev-sid", mode: "diff", verdict: "PASS" });
  const abortedBeforeJsonl = await runRedTeam(realProject, {
    host: "codex",
    transport: "tui",
    prompt: "Close before start",
    tuiPollMs: 25,
    env: baseEnv,
    tuiLauncher: async (launch) => {
      setTimeout(() => {
        fs.writeFileSync(launch.statusFile, JSON.stringify({ pid: null, state: "exited", exitCode: 130 }), "utf8");
      }, 30);
      return { openedWindow: "wt-wsl" };
    },
  });
  assert.equal(abortedBeforeJsonl.exitCode, 11);
  assert.equal(loadLastRedTeamSession(realProject)?.sessionId, "valid-prev-sid", "未建立会话的预分配 UUID 绝不能覆盖有效历史记录");

  // 8. P1-10：跨厂调用（Claude 宿主调 Codex）不被环境中的 OPENAI_MODEL 覆盖
  const crossVendor = await runRedTeam(realProject, {
    host: "claude",
    transport: "headless",
    prompt: "Cross vendor model isolation",
    cleanupDrainMs: 0,
    env: { ...baseEnv, OPENAI_MODEL: "wrong-sdk-model", STUB_CODEX_MODE: "pass" },
  });
  assert.equal(crossVendor.exitCode, 0);
  const crossCalls = readStubCalls(recordFile);
  const lastCall = crossCalls[crossCalls.length - 1];
  assert.equal(lastCall.args.includes("wrong-sdk-model"), false, "跨厂调用绝不能被 OPENAI_MODEL 覆盖");

  // 9. P1-11：--keep-channel 强制走 headless 保留真实 channelId
  const keepRes = await runRedTeam(realProject, {
    host: "claude",
    transport: "tui",
    keepChannel: true,
    prompt: "Keep channel test",
    cleanupDrainMs: 0,
    env: { ...baseEnv, STUB_CODEX_MODE: "pass" },
    tuiLauncher: async () => { throw new Error("--keep-channel 应切 headless 保留频道，不应走 TUI"); },
  });
  assert.equal(keepRes.transport, "headless");
  assert.ok(keepRes.channelId, "--keep-channel 必须返回非空 channelId");
  await killChannel(realProject, keepRes.channelId, { removeDir: true });

  // 10. P1-9：损坏的 .last-red-team.json 立即报错，绝不静默接管其他频道
  const corruptPath = path.join(getChannelsRoot(realProject), ".last-red-team.json");
  fs.writeFileSync(corruptPath, "{broken-json", "utf8");
  assert.throws(
    () => openInteractiveAgent(realProject, { last: true, inline: true, env: baseEnv }),
    /最近红队会话记录损坏/,
  );
  fs.rmSync(corruptPath, { force: true });

  // 11. 默认 headless 静默后台执行（不弹窗），落盘会话供按需 `ft channel open --last` 打开；仅显式配置或 `--tui` 时弹 TUI
  assert.equal(readChannelAndRedTeamConfig(realProject).redTeam.transport, "headless");
  const cleanEnv = { ...baseEnv, STUB_CODEX_MODE: "pass" };
  delete cleanEnv.FLOWER_RED_TEAM_TRANSPORT;
  const silentRes = await runRedTeam(realProject, {
    host: "claude",
    prompt: "Silent default headless test",
    cleanupDrainMs: 0,
    env: cleanEnv,
    tuiLauncher: async () => {
      throw new Error("默认红队必须静默后台运行（headless），严禁未请求时弹出 TUI 窗口");
    },
  });
  assert.equal(silentRes.transport, "headless");
  assert.equal(silentRes.exitCode, 0);
  assert.equal(silentRes.verdict, "PASS");
  assert.ok(loadLastRedTeamSession(realProject)?.sessionId, "默认 headless 跑完后仍须保存 sessionId 供按需 ft channel open --last 打开");

  // 项目配置 red_team.transport: tui 时按需弹出 TUI
  fs.mkdirSync(path.join(realProject, ".trellis"), { recursive: true });
  fs.writeFileSync(path.join(realProject, ".trellis", "config.yaml"), "red_team:\n  transport: tui\n", "utf8");
  assert.equal(readChannelAndRedTeamConfig(realProject).redTeam.transport, "tui");
  let configuredTuiTriggered = false;
  const cfgTuiRes = await runRedTeam(realProject, {
    host: "claude",
    prompt: "Config opt-in TUI test",
    tuiPollMs: 25,
    env: cleanEnv,
    tuiLauncher: async (launch) => {
      configuredTuiTriggered = true;
      const sid = "01a27c99-config-optin-tui";
      const rollout = path.join(fakeCodexSessions, `rollout-2026-12-16-${sid}.jsonl`);
      setTimeout(() => {
        fs.writeFileSync(
          rollout,
          [
            JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: realProject } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: launch.prompt }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "VERDICT: PASS" } }),
          ].join("\n") + "\n",
          "utf8",
        );
      }, 30);
      return { openedWindow: "tmux" };
    },
  });
  assert.equal(configuredTuiTriggered, true, "配置 transport: tui 时应按需触发 TUI");
  assert.equal(cfgTuiRes.transport, "tui");
  assert.equal(cfgTuiRes.exitCode, 0);
  fs.rmSync(path.join(realProject, ".trellis", "config.yaml"), { force: true });
});
