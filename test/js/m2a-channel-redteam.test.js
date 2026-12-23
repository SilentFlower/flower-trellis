import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { maybeInstallHcDuringInit } from "../../src/commands/init.js";
import {
  buildInteractiveProviderInvocation,
  buildProviderInvocation,
  classifyProviderError,
  detectInheritedHostModel,
  parseProviderJsonlLine,
  probeCodexCapabilities,
  resolveProviderExecutablePath,
} from "../../src/core/channel/adapters.js";
import {
  DEFAULT_CHANNEL_CONFIG,
  assemblePrompt,
  computeProjectTag,
  loadLastRedTeamSession,
  readChannelAndRedTeamConfig,
  saveLastRedTeamSession,
} from "../../src/core/channel/config.js";
import { captureWorkspaceFingerprint, diffWorkspaceFingerprints } from "../../src/core/channel/fingerprint.js";
import { canonicalRealpath } from "../../src/core/sync/hash.js";
import {
  assertValidTerminalName,
  buildHcEnv,
  findLiveRedTeamTerminal,
  hcAttach,
  hcGet,
  hcInterrupt,
  hcKill,
  hcList,
  hcProbeTerminal,
  hcRead,
  hcRm,
  hcRun,
  hcSend,
  hcWait,
  probeHc,
  resolveHcBinary,
} from "../../src/core/channel/hc-backend.js";
import { detectHcInstallTarget, ensureHerdrCoreInstalled, installHerdrCore } from "../../src/core/channel/hc-installer.js";
import { formatWindowsCmdCommand, runHeadlessTurn } from "../../src/core/channel/headless-runner.js";
import { openInteractiveAgent, openObserveSplitPane } from "../../src/core/channel/open-tui.js";
import {
  captureProcessTree,
  isPidAlive,
  killProcessTree,
  killProcessTreeSync,
} from "../../src/core/channel/process-tree.js";
import {
  buildHcIsolatedArgv,
  buildRecoveryHint,
  parseRedTeamVerdict,
  resolveRedTeamCandidates,
  runRedTeam,
} from "../../src/core/channel/red-team.js";
import {
  computeJobAttention,
  getRedTeamJobStatus,
  isOwnedRedTeamWorkerPid,
  listRedTeamJobs,
  recoverRedTeamJob,
  sendRedTeamJobMessage,
  startRedTeamJob,
  stopRedTeamJob,
  waitRedTeamJob,
  writeRedTeamJobRecord,
} from "../../src/core/channel/red-team-jobs.js";
import { executeRedTeamWorkerJob } from "../../src/core/channel/red-team-worker.js";
import { summarizeToolAction } from "../../src/core/channel/tool-summary.js";
import {
  checkProviderDirectoryTrust,
  detectTuiScreenBlocker,
} from "../../src/core/channel/trust-check.js";
import {
  encodeClaudeProjectDir,
  parseClaudeSessionDelta,
  parseCodexRolloutDelta,
  waitForTuiTurnCompletion,
} from "../../src/core/channel/tui-session-watcher.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "bin", "flower-trellis.js");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.js"), "export const v = 1;\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: dir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

/**
 * 在独立临时目录生成离线 Provider 替身脚本（同时覆盖 Codex JSONL 与 Claude stream-json）。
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
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(counterFile, "utf8")); } catch {}
  obj[provider] = count;
  fs.writeFileSync(counterFile, JSON.stringify(obj), "utf8");
}

if (recordFile) {
  fs.appendFileSync(recordFile, JSON.stringify({ provider, args, stdinText, count, isResume }) + "\\n", "utf8");
}

const sid = provider + "-sid-001";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const emitResult = (text) => {
  if (provider === "codex") {
    emit({ type: "thread.started", thread_id: sid });
    emit({ type: "item.started", item: { type: "command_execution", command: "git diff --stat" } });
    emit({ type: "item.completed", item: { type: "agent_message", text } });
  } else {
    emit({ type: "assistant", session_id: sid, message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "app.js" } }] } });
    emit({ type: "result", session_id: sid, result: text });
  }
};

if (mode === "auth_fail") {
  process.stderr.write("HTTP 401 unauthorized api key\\n");
  process.exit(1);
}
if (mode === "rate_limit_once" && count === 1) {
  process.stderr.write("429 rate limit exceeded\\n");
  process.exit(1);
}
if (mode === "stall") {
  setInterval(() => {}, 1000);
} else if (mode === "mutate") {
  fs.writeFileSync(path.join(process.cwd(), "app.js"), "export const v = 999;\\n", "utf8");
  emitResult("Modified workspace.\\nVERDICT: PASS");
} else if (mode === "missing_verdict_then_pass") {
  emitResult(isResume ? "VERDICT: PASS" : "Looks mostly fine without verdict line.");
} else if (mode === "missing_verdict_always") {
  emitResult("No verdict line ever.");
} else if (mode === "revise") {
  emitResult("### P1-1 Found bug\\nVERDICT: REVISE");
} else {
  emitResult("All checks clean.\\nVERDICT: PASS");
}
`;
  const codexStub = path.join(dir, "codex-stub.mjs");
  const claudeStub = path.join(dir, "claude-stub.mjs");
  fs.writeFileSync(codexStub, stubSource("codex"), "utf8");
  fs.writeFileSync(claudeStub, stubSource("claude"), "utf8");
  return { codexStub, claudeStub, recordFile, counterFile };
}

test("M2a hc-backend：二进制定位（PATH/默认目录/禁用开关）、环境清洗与全部原语封装", (t) => {
  const tmp = makeTempDir(t, "ft-hc-backend-");
  const fakeHome = path.join(tmp, "home");
  const localBin = path.join(fakeHome, ".local", "bin");
  fs.mkdirSync(localBin, { recursive: true });
  const hcBin = path.join(localBin, "hc");
  fs.writeFileSync(hcBin, "#!/bin/sh\n", "utf8");

  assert.equal(resolveHcBinary({ FLOWER_CHANNEL_DISABLE_HC: "1", HOME: fakeHome, PATH: "" }, "linux"), null);
  assert.deepEqual(resolveHcBinary({ HOME: fakeHome, PATH: "" }, "linux"), { bin: hcBin, source: "default" });

  // Windows 默认目录探测
  const winApp = path.join(tmp, "AppDataLocal");
  const winDir = path.join(winApp, "Programs", "herdr-core");
  fs.mkdirSync(winDir, { recursive: true });
  const winHc = path.join(winDir, "hc.exe");
  fs.writeFileSync(winHc, "", "utf8");
  assert.deepEqual(resolveHcBinary({ LOCALAPPDATA: winApp, PATH: "" }, "win32"), { bin: winHc, source: "default" });

  // buildHcEnv 清除嵌套 Claude 标记
  const cleaned = buildHcEnv({ CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SSE_PORT: "99", KEEP: "ok" });
  assert.equal(cleaned.CLAUDECODE, undefined);
  assert.equal(cleaned.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(cleaned.CLAUDE_CODE_SSE_PORT, undefined);
  assert.equal(cleaned.KEEP, "ok");

  // 名称校验
  assert.equal(assertValidTerminalName("ft-rt-123abc"), "ft-rt-123abc");
  assert.throws(() => assertValidTerminalName("Bad Name!"), /非法终端名称/);

  // 注入 mock spawnSync 覆盖全部原语
  const calls = [];
  const mockSpawn = (bin, args) => {
    calls.push({ bin, args });
    const sub = args[0];
    if (sub === "--version") return { status: 0, stdout: "hc 0.1.23\n", stderr: "" };
    if (sub === "run") return { status: 0, stdout: JSON.stringify({ address: "t1", name: "ft-rt-a", state: "live" }), stderr: "" };
    if (sub === "ls") {
      return {
        status: 0,
        stdout: JSON.stringify({
          hidden_finished: 0,
          terminals: [{ address: "t1", name: "ft-rt-a", state: "live", labels: { ft: "red-team", ft_project: "proj1" } }],
        }),
        stderr: "",
      };
    }
    if (sub === "get") return { status: 0, stdout: JSON.stringify({ address: "t1", name: "ft-rt-a", state: "live", pid: 42 }), stderr: "" };
    if (sub === "read") return { status: 0, stdout: JSON.stringify({ complete: true, text: "screen text" }), stderr: "" };
    if (sub === "send") return { status: 0, stdout: JSON.stringify({ sent: true }), stderr: "" };
    if (sub === "wait") return { status: 0, stdout: JSON.stringify({ reason: "done" }), stderr: "" };
    if (sub === "interrupt") return { status: 0, stdout: JSON.stringify({ outcome: "stopped" }), stderr: "" };
    if (sub === "kill") return { status: 0, stdout: JSON.stringify({ state: "finished", reason: "killed" }), stderr: "" };
    if (sub === "rm") return { status: 0, stdout: JSON.stringify({ removed: "t1" }), stderr: "" };
    if (sub === "attach") return { status: 0, stdout: "", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };

  const env = { FLOWER_HC_BIN: hcBin };
  const probe = probeHc(env, { spawnSyncImpl: mockSpawn });
  assert.equal(probe.available, true);
  assert.equal(probe.version, "0.1.23");

  const term = hcRun({ name: "ft-rt-a", cwd: tmp, labels: { ft: "red-team" }, argv: ["codex"], env, spawnSyncImpl: mockSpawn });
  assert.equal(term.name, "ft-rt-a");
  assert.equal(hcList({ env, spawnSyncImpl: mockSpawn }).terminals.length, 1);
  assert.equal(hcGet("ft-rt-a", { env, spawnSyncImpl: mockSpawn }).pid, 42);
  assert.equal(hcRead("ft-rt-a", { lines: 20, env, spawnSyncImpl: mockSpawn }).text, "screen text");
  assert.equal(hcSend("ft-rt-a", "hi", { ifState: "idle", wait: true, env, spawnSyncImpl: mockSpawn }).sent, true);
  assert.equal(hcWait("ft-rt-a", { timeoutSec: 30, env, spawnSyncImpl: mockSpawn }).reason, "done");
  assert.equal(hcInterrupt("ft-rt-a", { env, spawnSyncImpl: mockSpawn }).outcome, "stopped");
  assert.equal(hcAttach("ft-rt-a", { observe: true, history: 50, env, spawnSyncImpl: mockSpawn }).exitCode, 0);
  assert.equal(findLiveRedTeamTerminal("proj1", { env, spawnSyncImpl: mockSpawn })?.name, "ft-rt-a");
  assert.equal(hcKill("ft-rt-a", { env, spawnSyncImpl: mockSpawn }).state, "finished");
  assert.equal(hcRm("ft-rt-a", { env, spawnSyncImpl: mockSpawn }), true);

  const attachCall = calls.find((c) => c.args[0] === "attach");
  assert.ok(attachCall.args.includes("--observe") && attachCall.args.includes("--history"));
});

test("M2a hc-installer 与 ftl init 一键随装引导：跨平台映射、dry-run、离线温和降级与成功校验", async (t) => {
  const tmp = makeTempDir(t, "ft-hc-install-");
  assert.equal(detectHcInstallTarget("linux", "x64").target, "linux-x86_64");
  assert.equal(detectHcInstallTarget("darwin", "arm64").target, "macos-aarch64");
  assert.equal(detectHcInstallTarget("win32", "x64").scriptPath, "/core/install.ps1");
  assert.equal(detectHcInstallTarget("win32", "arm64"), null);

  // dry-run 零网络零写盘
  const dry = await installHerdrCore({
    platform: "linux",
    arch: "x64",
    dryRun: true,
    installDir: path.join(tmp, "bin"),
    probeImpl: () => ({ available: false, bin: null, source: null, version: null, error: "missing" }),
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.match(dry.scriptUrl, /releases\.herdr\.dev\/core\/install\.sh$/);

  // 离线下载失败不抛异常，返回友好提示
  const offline = await installHerdrCore({
    platform: "linux",
    arch: "x64",
    probeImpl: () => ({ available: false, bin: null, source: null, version: null, error: "missing" }),
    fetchImpl: async () => { throw new Error("network down"); },
  });
  assert.equal(offline.ok, false);
  assert.match(offline.error, /network down/);
  assert.match(offline.hint, /headless/);

  // 模拟完整下载 → 执行 → 校验闭环
  let probeCount = 0;
  let capturedCmd = null;
  let capturedEnv = null;
  const fakeBin = path.join(tmp, "custom-bin", "hc");
  const okRes = await installHerdrCore({
    platform: "linux",
    arch: "x64",
    installDir: path.join(tmp, "custom-bin"),
    version: "0.1.23",
    probeImpl: () => {
      probeCount += 1;
      return probeCount === 1
        ? { available: false, bin: null, source: null, version: null, error: "missing" }
        : { available: true, bin: fakeBin, source: "default", version: "0.1.23", error: null };
    },
    fetchImpl: async () => ({ ok: true, text: async () => "#!/bin/sh\nexit 0\n" }),
    spawnSyncImpl: (cmd, args, opts) => {
      capturedCmd = { cmd, args };
      capturedEnv = opts.env;
      assert.ok(fs.existsSync(args[0]), "临时脚本在执行期间必须存在");
      return { status: 0, stdout: "ok", stderr: "" };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.installed, true);
  assert.equal(okRes.version, "0.1.23");
  assert.equal(capturedCmd.cmd, "sh");
  assert.equal(capturedEnv.HC_VERSION, "0.1.23");
  assert.equal(fs.existsSync(capturedCmd.args[0]), false, "安装完成后必须清理临时脚本");

  // maybeInstallHcDuringInit & ensureHerdrCoreInstalled：默认无需交互直接装、失败写 24h 冷却、显式 --install-hc 穿透冷却
  const cooldownFile = path.join(tmp, "hc-cooldown.json");
  let installCalls = 0;
  const skipped = await maybeInstallHcDuringInit({
    installExplicit: false,
    skipExplicit: true,
    isJson: false,
    env: {},
    cooldownFile,
    probeImpl: () => ({ available: false }),
    installImpl: async () => { installCalls += 1; return { ok: true }; },
  });
  assert.equal(skipped, null);
  assert.equal(installCalls, 0);

  // 1) 默认自动安装（不传 installExplicit 也会触发），失败写入冷却文件
  const warned = [];
  const firstFail = await maybeInstallHcDuringInit({
    installExplicit: false,
    skipExplicit: false,
    isJson: false,
    env: {},
    cooldownFile,
    probeImpl: () => ({ available: false }),
    installImpl: async () => { installCalls += 1; return { ok: false, error: "offline" }; },
    output: { log: () => {}, warn: (m) => warned.push(m) },
  });
  assert.equal(installCalls, 1);
  assert.equal(firstFail.available, false);
  assert.ok(warned.some((m) => m.includes("headless")));
  assert.ok(fs.existsSync(cooldownFile), "离线失败必须落盘冷却文件防反复卡顿");

  // 2) 冷却期内再次自动触发直接 0ms 跳过，不再调用 installImpl
  const cooled = await ensureHerdrCoreInstalled({
    env: {},
    cooldownFile,
    probeImpl: () => ({ available: false }),
    installImpl: async () => { installCalls += 1; return { ok: true }; },
  });
  assert.equal(cooled.cooledDown, true);
  assert.equal(installCalls, 1, "冷却期内不得重复发起外网安装");

  // 3) 显式 --install-hc 穿透冷却并成功后自动清除冷却文件
  const explicitOk = await ensureHerdrCoreInstalled({
    explicit: true,
    env: { FLOWER_NO_AUTO_INSTALL_HC: "1" },
    cooldownFile,
    probeImpl: () => ({ available: false }),
    installImpl: async () => { installCalls += 1; return { ok: true, installed: true, bin: fakeBin, version: "0.1.23" }; },
  });
  assert.equal(explicitOk.available, true);
  assert.equal(explicitOk.installed, true);
  assert.equal(installCalls, 2);
  assert.equal(fs.existsSync(cooldownFile), false, "安装成功后必须清除冷却文件");
});

test("M2a Round 2 回归：Windows 批处理独立引号转义（P1-1）、绝不逆向绕过自定义 .cmd（P1-2）与 PATHEXT 去重", (t) => {
  const tmp = makeTempDir(t, "ft-win-batch-");
  const binDir = path.join(tmp, "Team Tools");
  fs.mkdirSync(binDir, { recursive: true });
  const customCmd = path.join(binDir, "codex.cmd");
  fs.writeFileSync(
    customCmd,
    "@echo off\r\nSET CODEX_HOME=C:\\Work\\Profile\r\nnode \"%~dp0cli.js\" --profile work %*\r\n",
    "utf8",
  );
  fs.writeFileSync(path.join(binDir, "cli.js"), "// wrapped\n", "utf8");

  // 1. resolveProviderExecutablePath 传 codex.cmd 时不重复追加 PATHEXT
  const env = { PATH: binDir, PATHEXT: ".EXE;.CMD;.BAT", FLOWER_CHANNEL_CODEX_BIN: "codex.cmd" };
  assert.equal(resolveProviderExecutablePath("codex", env, "win32"), customCmd);

  // 2. 不再绕过用户 .cmd 包装器（保留 customCmd 与 isBatch=true）
  const inv = buildProviderInvocation({
    provider: "codex",
    cwd: "C:\\Work\\My Project",
    readOnly: true,
    env,
    platform: "win32",
  });
  assert.equal(inv.command, customCmd);
  assert.equal(inv.isBatch, true);

  // 3. formatWindowsCmdCommand 给含空格路径与含空格 -C 参数分别加独立双引号
  const cmdLine = formatWindowsCmdCommand(inv.command, inv.args);
  assert.ok(cmdLine.startsWith("\"\"") && cmdLine.endsWith("\"\""));
  assert.ok(cmdLine.includes(`"${customCmd}"`));
  assert.ok(cmdLine.includes("\"C:\\Work\\My Project\""));

  // 4. 工具摘要与宿主模型继承
  const rd = summarizeToolAction("Read", "/repo/src/core/channel/red-team.js", { projectRoot: "/repo" });
  assert.equal(rd.summary, "src/core/channel/red-team.js");
  assert.equal(detectInheritedHostModel("claude", { env: { ANTHROPIC_MODEL: "claude-opus-4-6" } }), "claude-opus-4-6");
});

test("M2a 配置读取、安全附件与物理只读 SHA-256 指纹（含对已脏文件二次篡改拦截）", (t) => {
  const repo = makeTempDir(t, "ft-fp-repo-");
  initGitRepo(repo);

  // 默认配置 transport=auto
  const defCfg = readChannelAndRedTeamConfig(repo);
  assert.equal(defCfg.redTeam.transport, "auto");
  assert.equal(defCfg.redTeam.maxRounds, 2);

  // 先把 app.js 改成脏状态（M），再拍基线指纹，再二次篡改 app.js
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 2;\n", "utf8");
  const before = captureWorkspaceFingerprint(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 3;\n", "utf8");
  const after = captureWorkspaceFingerprint(repo);
  assert.deepEqual(diffWorkspaceFingerprints(before, after), ["app.js"]);

  // 会话落盘与附件路径越界拦截
  saveLastRedTeamSession(repo, { provider: "codex", model: "o3", sessionId: "s-1", mode: "diff", verdict: "PASS", terminalName: "ft-rt-1" });
  const loaded = loadLastRedTeamSession(repo);
  assert.equal(loaded.sessionId, "s-1");
  assert.equal(loaded.terminalName, "ft-rt-1");
  assert.throws(() => assemblePrompt(repo, { prompt: "x", files: ["../etc/passwd"] }));
});

test("M2a 多仓物理只读指纹：捕获已脏 Git Submodule 内二次写入/新建/提交与 .gitignore 独立子仓漂移", (t) => {
  const workspace = makeTempDir(t, "ft-fp-multirepo-");
  const upstreamSub = path.join(workspace, "upstream-sub");
  const parent = path.join(workspace, "parent");
  fs.mkdirSync(upstreamSub, { recursive: true });
  fs.mkdirSync(parent, { recursive: true });

  initGitRepo(upstreamSub);
  initGitRepo(parent);

  // 1. 添加真实 Git Submodule，并在拍基线前先制造脏状态（父仓 git status 已显示 ` M submod`）。
  const addSub = spawnSync(
    "git",
    ["-c", "protocol.file.allow=always", "submodule", "add", "-q", upstreamSub, "submod"],
    { cwd: parent, encoding: "utf8" },
  );
  assert.equal(addSub.status, 0, addSub.stderr);
  spawnSync("git", ["commit", "-q", "-m", "add submodule"], { cwd: parent });

  const submodDir = path.join(parent, "submod");
  fs.writeFileSync(path.join(submodDir, "app.js"), "export const v = 2;\n", "utf8");

  // 2. 添加被 .gitignore 忽略但写入 .trellis/config.yaml packages 的独立 polyrepo 子仓。
  const polyDir = path.join(parent, "poly-svc");
  fs.mkdirSync(polyDir, { recursive: true });
  initGitRepo(polyDir);
  fs.writeFileSync(path.join(parent, ".gitignore"), "poly-svc/\n", "utf8");
  fs.mkdirSync(path.join(parent, ".trellis"), { recursive: true });
  fs.writeFileSync(
    path.join(parent, ".trellis", "config.yaml"),
    [
      "packages:",
      "  submod:",
      "    path: submod",
      "    type: submodule",
      "  poly-svc:",
      "    path: poly-svc",
      "    git: true",
      "",
    ].join("\n"),
    "utf8",
  );
  spawnSync("git", ["add", ".gitignore", ".trellis/config.yaml"], { cwd: parent });
  spawnSync("git", ["commit", "-q", "-m", "configure packages"], { cwd: parent });

  // 2a. 无改动时二次采样必须零漂移。
  const baseline = captureWorkspaceFingerprint(parent);
  assert.deepEqual(diffWorkspaceFingerprints(baseline, captureWorkspaceFingerprint(parent)), []);

  // 2b. 对已脏子模块内的已脏文件二次篡改，必须捕获精确子路径。
  fs.writeFileSync(path.join(submodDir, "app.js"), "export const v = 3;\n", "utf8");
  const afterSubEdit = captureWorkspaceFingerprint(parent);
  assert.deepEqual(diffWorkspaceFingerprints(baseline, afterSubEdit), ["submod/app.js"]);

  // 2c. 在已脏子模块内新建未跟踪文件，必须捕获。
  fs.writeFileSync(path.join(submodDir, "leak.txt"), "dirty\n", "utf8");
  const afterSubCreate = captureWorkspaceFingerprint(parent);
  assert.deepEqual(diffWorkspaceFingerprints(afterSubEdit, afterSubCreate), ["submod/leak.txt"]);

  // 2d. 在子模块内私自 git commit（改变 HEAD 且清空脏文件），必须捕获。
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: submodDir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: submodDir });
  spawnSync("git", ["add", "."], { cwd: submodDir });
  spawnSync("git", ["commit", "-q", "-m", "sneaky commit"], { cwd: submodDir });
  const afterSubCommit = captureWorkspaceFingerprint(parent);
  assert.ok(diffWorkspaceFingerprints(afterSubCreate, afterSubCommit).includes("submod"));

  // 2e. 修改被 .gitignore 忽略的独立 polyrepo 子仓内文件，必须捕获。
  fs.writeFileSync(path.join(polyDir, "app.js"), "export const v = 99;\n", "utf8");
  const afterPolyEdit = captureWorkspaceFingerprint(parent);
  assert.deepEqual(diffWorkspaceFingerprints(afterSubCommit, afterPolyEdit), ["poly-svc/app.js"]);

  // 2f. 即使尚未在 config.yaml 声明，被 .gitignore 忽略的 2 级嵌套独立子仓同样被自动探测并捕获漂移。
  const unconfiguredPoly = path.join(parent, "repos", "hidden-svc");
  fs.mkdirSync(unconfiguredPoly, { recursive: true });
  initGitRepo(unconfiguredPoly);
  fs.appendFileSync(path.join(parent, ".gitignore"), "repos/\n", "utf8");
  const baseWithHidden = captureWorkspaceFingerprint(parent);
  fs.writeFileSync(path.join(unconfiguredPoly, "app.js"), "export const v = 777;\n", "utf8");
  assert.deepEqual(
    diffWorkspaceFingerprints(baseWithHidden, captureWorkspaceFingerprint(parent)),
    ["repos/hidden-svc/app.js"],
  );
});

test("M2a 顶层非 Git 仓多仓工作区（仓库清单 + 脚本模式）物理只读指纹：子仓走 Git 采集、跳过构建缓存并捕获散落清单漂移", (t) => {
  const root = makeTempDir(t, "ft-fp-nongit-poly-");
  const svcA = path.join(root, "repos", "svc-a");
  fs.mkdirSync(svcA, { recursive: true });
  initGitRepo(svcA);

  // 顶层无 .git，包含仓库清单、同步脚本、构建缓存目录以及声明但尚未检出的 svc-b。
  fs.writeFileSync(path.join(root, "repos.yaml"), "repos:\n  - svc-a\n  - svc-b\n", "utf8");
  fs.mkdirSync(path.join(root, ".trellis"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".trellis", "config.yaml"),
    "packages:\n  svc-a:\n    path: repos/svc-a\n    git: true\n  svc-b:\n    path: repos/svc-b\n    git: true\n",
    "utf8",
  );
  fs.mkdirSync(path.join(root, "target"), { recursive: true });
  fs.writeFileSync(path.join(root, "target", "cache.bin"), "ignored-build-artifact\n", "utf8");
  fs.mkdirSync(path.join(root, ".venv", "bin"), { recursive: true });
  fs.writeFileSync(path.join(root, ".venv", "bin", "python"), "ignored-venv\n", "utf8");

  // 子仓先制造已脏文件。
  fs.writeFileSync(path.join(svcA, "app.js"), "export const v = 2;\n", "utf8");

  const fp0 = captureWorkspaceFingerprint(root);
  assert.equal(fp0.kind, "polyrepo");
  assert.equal(Object.keys(fp0.entries).some((k) => k.startsWith("target/") || k.startsWith(".venv/")), false, "构建缓存与虚拟环境应跳过");
  assert.deepEqual(diffWorkspaceFingerprints(fp0, captureWorkspaceFingerprint(root)), []);

  // 1. 子仓已脏文件二次篡改 → 精确捕获。
  fs.writeFileSync(path.join(svcA, "app.js"), "export const v = 3;\n", "utf8");
  const fp1 = captureWorkspaceFingerprint(root);
  assert.deepEqual(diffWorkspaceFingerprints(fp0, fp1), ["repos/svc-a/app.js"]);

  // 2. 子仓私自 git commit 改变 HEAD → 精确捕获。
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: svcA });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: svcA });
  spawnSync("git", ["add", "."], { cwd: svcA });
  spawnSync("git", ["commit", "-q", "-m", "sneaky commit"], { cwd: svcA });
  const fp2 = captureWorkspaceFingerprint(root);
  assert.ok(diffWorkspaceFingerprints(fp1, fp2).includes("repos/svc-a"));

  // 3. 顶层仓库清单文件被修改 → 精确捕获。
  fs.writeFileSync(path.join(root, "repos.yaml"), "repos:\n  - svc-a\n  - svc-b\n  - svc-c\n", "utf8");
  const fp3 = captureWorkspaceFingerprint(root);
  assert.deepEqual(diffWorkspaceFingerprints(fp2, fp3), ["repos.yaml"]);
});

test("M2a tui-session-watcher：Codex turn_id 隔离、Claude isCompactSummary 过滤与人工接管冻结/中止", async (t) => {
  const tmp = makeTempDir(t, "ft-watcher-");
  assert.equal(encodeClaudeProjectDir("/root/project/flower-trellis"), "-root-project-flower-trellis");

  // Claude 过滤 isCompactSummary / isMeta / tool_result，不误判 human_takeover
  const claudeFile = path.join(tmp, "claude.jsonl");
  fs.writeFileSync(
    claudeFile,
    [
      JSON.stringify({ type: "user", sessionId: "c1", message: { content: "Audit\n<!-- ft-rt:m1 -->" } }),
      JSON.stringify({ type: "user", sessionId: "c1", isCompactSummary: true, message: { content: "Compacted summary" } }),
      JSON.stringify({ type: "user", sessionId: "c1", isMeta: true, message: { content: "Caveat meta" } }),
      JSON.stringify({ type: "assistant", sessionId: "c1", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Clean.\nVERDICT: PASS" }] } }),
      JSON.stringify({ type: "system", subtype: "turn_duration" }),
    ].join("\n") + "\n",
    "utf8",
  );
  const cState = parseClaudeSessionDelta(claudeFile, 0, "<!-- ft-rt:m1 -->");
  assert.equal(cState.done, true);
  assert.equal(cState.errorKind, null);
  assert.equal(parseRedTeamVerdict(cState.text), "PASS");

  // Claude 首轮未完结遭遇真实人工输入 -> human_takeover
  const takeoverFile = path.join(tmp, "takeover.jsonl");
  fs.writeFileSync(
    takeoverFile,
    [
      JSON.stringify({ type: "user", sessionId: "c2", message: { content: "Audit\n<!-- ft-rt:m2 -->" } }),
      JSON.stringify({ type: "user", sessionId: "c2", message: { content: "等下我自己来看看" } }),
    ].join("\n") + "\n",
    "utf8",
  );
  const tState = parseClaudeSessionDelta(takeoverFile, 0, "<!-- ft-rt:m2 -->");
  assert.equal(tState.done, true);
  assert.equal(tState.errorKind, "human_takeover");

  // Codex turn_id 隔离
  const codexFile = path.join(tmp, "rollout.jsonl");
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "cx1" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Review <!-- ft-rt:r1 -->" }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1", last_agent_message: "All good.\nVERDICT: PASS" } }),
    ].join("\n") + "\n",
    "utf8",
  );
  const xState = parseCodexRolloutDelta(codexFile, 0, "<!-- ft-rt:r1 -->");
  assert.equal(xState.done, true);
  assert.equal(xState.sessionId, "cx1");
  assert.equal(parseRedTeamVerdict(xState.text), "PASS");

  // checkTerminalAlive 提前退出 -> exit 11；stall_timeout -> 触发 onForceCleanup 并返回 exit 125
  const earlyRes = await waitForTuiTurnCompletion({
    provider: "claude",
    realRoot: tmp,
    startedMs: Date.now(),
    marker: "<!-- ft-rt:none -->",
    sessionId: "missing",
    sessionFile: path.join(tmp, "never-exists.jsonl"),
    pollMs: 20,
    checkTerminalAlive: () => ({ alive: false, exitCode: 1, error: "killed" }),
  });
  assert.equal(earlyRes.exitCode, 11);

  let cleanedUp = false;
  const stallRes = await waitForTuiTurnCompletion({
    provider: "claude",
    realRoot: tmp,
    startedMs: Date.now(),
    marker: "<!-- ft-rt:stall -->",
    sessionId: "stall",
    sessionFile: path.join(tmp, "never-exists.jsonl"),
    stallTimeoutMs: 60,
    hardTimeoutMs: 2000,
    pollMs: 20,
    checkTerminalAlive: () => ({ alive: true }),
    onForceCleanup: () => { cleanedUp = true; },
  });
  assert.equal(stallRes.exitCode, 125);
  assert.equal(cleanedUp, true);
});

test("M2a runRedTeam 双轨全契约：hc 后台原版 TUI + headless 兜底 + 全部 9 种退出码", async (t) => {
  const stubDir = makeTempDir(t, "ft-rt-stubs-");
  const repo = makeTempDir(t, "ft-rt-repo-");
  initGitRepo(repo);
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubDir);

  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_DISABLE_HC: "1",
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. 默认异构路由（Claude 宿主 -> Codex 主审 PASS -> exit 0）
  const passRes = await runRedTeam(repo, { host: "claude", env: baseEnv, prompt: "Audit diff" });
  assert.equal(passRes.exitCode, 0);
  assert.equal(passRes.verdict, "PASS");
  assert.equal(passRes.provider, "codex");
  assert.equal(passRes.transport, "headless");
  assert.equal(passRes.sessionId, "codex-sid-001");

  // 2. REVISE -> exit 2（带 --allow-revise -> exit 0）
  const revRes = await runRedTeam(repo, { host: "claude", env: { ...baseEnv, STUB_MODE: "revise" }, prompt: "Audit" });
  assert.equal(revRes.exitCode, 2);
  assert.equal(revRes.verdict, "REVISE");
  const allowRes = await runRedTeam(repo, { host: "claude", allowRevise: true, env: { ...baseEnv, STUB_MODE: "revise" }, prompt: "Audit" });
  assert.equal(allowRes.exitCode, 0);

  // 3. 缺失 VERDICT 自动同会话追问 1 次 -> PASS；追问仍缺失 -> exit 12
  const followOk = await runRedTeam(repo, { host: "claude", env: { ...baseEnv, STUB_MODE: "missing_verdict_then_pass" }, prompt: "Audit" });
  assert.equal(followOk.exitCode, 0);
  assert.equal(followOk.verdict, "PASS");
  const noVerdict = await runRedTeam(repo, { host: "claude", env: { ...baseEnv, STUB_MODE: "missing_verdict_always" }, prompt: "Audit" });
  assert.equal(noVerdict.exitCode, 12);

  // 4. 401 鉴权失败立即降级备端且跨厂不携带旧 sessionId
  const fbRes = await runRedTeam(repo, {
    host: "claude",
    resumeSessionId: "old-codex-sid",
    env: { ...baseEnv, STUB_CODEX_MODE: "auth_fail", STUB_CLAUDE_MODE: "pass" },
    prompt: "Audit",
  });
  assert.equal(fbRes.exitCode, 0);
  assert.equal(fbRes.provider, "claude");
  assert.equal(fbRes.fallbackUsed, true);

  // 5. 429 瞬态限流同端退避重试 1 次成功
  fs.rmSync(counterFile, { force: true });
  const retryRes = await runRedTeam(repo, {
    host: "claude",
    retryDelayMs: 20,
    env: { ...baseEnv, STUB_CODEX_MODE: "rate_limit_once" },
    prompt: "Audit",
  });
  assert.equal(retryRes.exitCode, 0);
  assert.equal(retryRes.provider, "codex");

  // 6. 物理只读越界篡改文件 -> exit 13
  const driftRes = await runRedTeam(repo, { host: "claude", env: { ...baseEnv, STUB_MODE: "mutate" }, prompt: "Audit" });
  assert.equal(driftRes.exitCode, 13);
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 1;\n", "utf8");

  // 7. stall_timeout -> exit 125
  const stallRes = await runRedTeam(repo, {
    host: "claude",
    stallTimeoutSec: 0.4,
    hardTimeoutSec: 5,
    env: { ...baseEnv, STUB_MODE: "stall" },
    prompt: "Audit",
  });
  assert.equal(stallRes.exitCode, 125);

  // 8. 双端均不可用 -> exit 10
  const unavailRes = await runRedTeam(repo, {
    host: "claude",
    env: { ...baseEnv, FLOWER_CHANNEL_DISABLE_CODEX: "1", FLOWER_CHANNEL_DISABLE_CLAUDE: "1" },
    prompt: "Audit",
  });
  assert.equal(unavailRes.exitCode, 10);

  // 9. 轨 1（hc 后台原版 TUI）：成功回收 VERDICT + 自动清理终端（零残留）
  const claudeProjectsRoot = path.join(stubDir, "claude-projects");
  const cleanedTerms = [];
  const hcRes = await runRedTeam(repo, {
    host: "codex",
    provider: "claude",
    transport: "hc",
    pollMs: 25,
    softEndTurnQuietMs: 50,
    env: { ...baseEnv, FLOWER_TUI_CLAUDE_PROJECTS_DIR: claudeProjectsRoot },
    prompt: "Audit via hc",
    hcLauncher: async ({ sessionId, prompt }) => {
      const markerMatch = prompt.match(/<!-- ft-rt:[a-f0-9]+ -->/);
      const projDir = path.join(claudeProjectsRoot, encodeClaudeProjectDir(canonicalRealpath(repo)));
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, `${sessionId}.jsonl`),
        [
          JSON.stringify({ type: "user", sessionId, message: { content: `Audit ${markerMatch?.[0] || ""}` } }),
          JSON.stringify({ type: "assistant", sessionId, message: { stop_reason: "end_turn", content: [{ type: "text", text: "HC clean.\nVERDICT: PASS" }] } }),
          JSON.stringify({ type: "system", subtype: "turn_duration" }),
        ].join("\n") + "\n",
        "utf8",
      );
      return true;
    },
    hcAliveChecker: () => ({ alive: true }),
    hcCleaner: (name) => cleanedTerms.push(name),
  });
  assert.equal(hcRes.exitCode, 0);
  assert.equal(hcRes.transport, "hc");
  assert.equal(hcRes.verdict, "PASS");
  assert.equal(cleanedTerms.length, 1, "正常完成后必须回收后台 hc 终端");

  // 10. 超 maxHcPromptBytes 时自动降级 headless
  const fallbackEvents = [];
  const bigRes = await runRedTeam(repo, {
    host: "claude",
    transport: "hc",
    maxHcPromptBytes: 10,
    hcLauncher: async () => { throw new Error("should not call hcLauncher"); },
    env: baseEnv,
    prompt: "A prompt longer than 10 bytes",
    onEvent: (ev) => fallbackEvents.push(ev),
  });
  assert.equal(bigRes.exitCode, 0);
  assert.equal(bigRes.transport, "headless");
  assert.ok(fallbackEvents.some((e) => e.type === "transport_fallback"));

  // 11. 候选解析验证 + buildHcIsolatedArgv 安全顺序与零凭据泄露回归
  const cand = resolveRedTeamCandidates(repo, { host: "claude", env: baseEnv });
  assert.deepEqual(cand.candidates.map((c) => c.provider), ["codex", "claude"]);
  assert.equal(computeProjectTag(repo).length, 10);

  const hcArgv = buildHcIsolatedArgv("/usr/bin/codex", ["-s", "read-only"], {
    CODEX_HOME: "/tmp/cx",
    ANTHROPIC_AUTH_TOKEN: "sk-secret-token",
    OPENAI_API_KEY: "sk-openai-secret",
  }, "linux");
  assert.equal(hcArgv[0], "env");
  assert.equal(hcArgv.some((a) => a.includes("secret")), false, "严禁将 API Key / Token 拼入 hc run argv");
  const firstSetIdx = hcArgv.findIndex((a) => a.includes("="));
  const lastUnsetIdx = hcArgv.lastIndexOf("-u");
  assert.ok(lastUnsetIdx < firstSetIdx, "POSIX env 要求所有 -u 选项必须位于 KEY=VAL 之前");
});

test("M2a CLI 端到端：`ftl channel doctor/setup --dry-run` 与 `ftl red-team --headless --json`", (t) => {
  const stubDir = makeTempDir(t, "ft-cli-stubs-");
  const repo = makeTempDir(t, "ft-cli-repo-");
  initGitRepo(repo);
  const { codexStub, claudeStub } = createProviderStubs(stubDir);

  const env = {
    ...process.env,
    FLOWER_CHANNEL_DISABLE_HC: "1",
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
  };

  const doc = spawnSync(process.execPath, [CLI, "channel", "doctor", "--target", repo, "--json"], { env, encoding: "utf8" });
  assert.equal(doc.status, 0, doc.stderr);
  const docJson = JSON.parse(doc.stdout);
  assert.equal(docJson.hc.available, false);
  assert.equal(docJson.providers.codex.available, true);

  const drySetup = spawnSync(process.execPath, [CLI, "channel", "setup", "--dry-run", "--json"], { env, encoding: "utf8" });
  assert.equal(drySetup.status, 0, drySetup.stderr);
  assert.equal(JSON.parse(drySetup.stdout).dryRun, true);

  const rt = spawnSync(process.execPath, [CLI, "red-team", "--target", repo, "--headless", "--json", "Audit CLI"], { env, encoding: "utf8" });
  assert.equal(rt.status, 0, rt.stderr);
  const rtJson = JSON.parse(rt.stdout);
  assert.equal(rtJson.verdict, "PASS");
  assert.equal(rtJson.transport, "headless");

  // openInteractiveAgent 无活跃终端且显式 --provider 走同步原版启动
  const opened = openInteractiveAgent(repo, {
    provider: "codex",
    readOnly: true,
    env,
    spawnSyncImpl: () => ({ status: 0 }),
  });
  assert.equal(opened.attachedLive, false);
  assert.equal(opened.exitCode, 0);

  // runHeadlessTurn 直接调用覆盖
  return runHeadlessTurn({
    provider: "codex",
    cwd: repo,
    prompt: "Direct headless check",
    readOnly: true,
    env,
  }).then((res) => {
    assert.equal(res.exitCode, 0);
    assert.equal(parseRedTeamVerdict(res.output), "PASS");
  });
});

test("M2a 红队 Round 1 全部 P1/P2 与实战 UX 回归：追问指纹/禁误杀/瞬态重连/总超时预算/并发上限/WSL 竖分屏", async (t) => {
  const stubDir = makeTempDir(t, "ft-r1-stubs-");
  const repo = makeTempDir(t, "ft-r1-repo-");
  initGitRepo(repo);
  const { codexStub, claudeStub, recordFile, counterFile } = createProviderStubs(stubDir);
  const baseEnv = {
    ...process.env,
    FLOWER_CHANNEL_DISABLE_HC: "1",
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
    STUB_COUNTER_FILE: counterFile,
  };

  // 1. P1-3 & P1-4：禁用 hc 时 kill/rm 必须报错退出码 1；漏填目标名必须拒绝
  const killDisabled = spawnSync(process.execPath, [CLI, "channel", "kill", "analyst"], { env: baseEnv, encoding: "utf8" });
  assert.equal(killDisabled.status, 1, "hc 禁用时 kill 绝不能返回 0");
  const rmDisabled = spawnSync(process.execPath, [CLI, "channel", "rm", "analyst"], { env: baseEnv, encoding: "utf8" });
  assert.equal(rmDisabled.status, 1, "hc 禁用时 rm 绝不能返回 0");
  const killMissingTarget = spawnSync(process.execPath, [CLI, "channel", "kill"], { env: baseEnv, encoding: "utf8" });
  assert.equal(killMissingTarget.status, 1);
  assert.match(killMissingTarget.stderr, /用法: ftl channel kill <target>/);
  const interruptMissingTarget = spawnSync(process.execPath, [CLI, "channel", "interrupt"], { env: baseEnv, encoding: "utf8" });
  assert.equal(interruptMissingTarget.status, 1);

  // 2. P1-15：`ftl channel run -- node --help` 不被频道帮助截胡
  const runHelpPassthrough = spawnSync(process.execPath, [CLI, "channel", "run", "--", "node", "--help"], { env: baseEnv, encoding: "utf8" });
  assert.equal(runHelpPassthrough.status, 1, "hc 禁用时应透传执行并报 hc 未安装，而非打印频道帮助返回 0");
  assert.match(runHelpPassthrough.stderr, /herdr-core/);

  // 3. P1-10 & U3：hcSend 超时不截断 + hcProbeTerminal 区分 finished/not_found/error
  let capturedSendTimeout = 0;
  const fakeHcBin = path.join(stubDir, "hc");
  fs.writeFileSync(fakeHcBin, "", "utf8");
  hcSend("t1", "hi", {
    wait: true,
    env: { FLOWER_HC_BIN: fakeHcBin },
    spawnSyncImpl: (_bin, _args, opts) => {
      capturedSendTimeout = opts.timeout;
      return { status: 0, stdout: JSON.stringify({ sent: true }), stderr: "" };
    },
  });
  assert.ok(capturedSendTimeout >= 210_000, `hcSend --wait 默认超时应 ≥210s，实测=${capturedSendTimeout}`);

  const errProbe = hcProbeTerminal("t1", {
    env: { FLOWER_HC_BIN: fakeHcBin },
    spawnSyncImpl: () => ({ status: null, error: new Error("ETIMEDOUT"), stdout: "", stderr: "" }),
  });
  assert.equal(errProbe.kind, "error", "单次超时必须判为 error 而非 not_found/finished");
  const nfProbe = hcProbeTerminal("t1", {
    env: { FLOWER_HC_BIN: fakeHcBin },
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: JSON.stringify({ error: { message: "terminal not found", data: { kind: "not_found" } } }) }),
  });
  assert.equal(nfProbe.kind, "not_found");

  // 4. P1-13：自定义 --dir 不在原始 PATH 时，pathInEnv 严格返回 false
  const customDir = path.join(stubDir, "off-path-bin");
  const fakeCustomHc = path.join(customDir, "hc");
  let pCount = 0;
  const offPathInstall = await installHerdrCore({
    platform: "linux",
    arch: "x64",
    env: { HOME: stubDir, PATH: "/usr/bin:/bin" },
    installDir: customDir,
    fetchImpl: async () => ({ ok: true, text: async () => "#!/bin/sh\nexit 0\n" }),
    spawnSyncImpl: () => ({ status: 0, stdout: "ok", stderr: "" }),
    probeImpl: () => {
      pCount += 1;
      return pCount === 1
        ? { available: false, bin: null, source: null, version: null, error: "missing" }
        : { available: true, bin: fakeCustomHc, source: "path", version: "0.1.23", error: null };
    },
  });
  assert.equal(offPathInstall.ok, true);
  assert.equal(offPathInstall.pathInEnv, false, "自定义目录不在原始 PATH 中时 pathInEnv 绝不能误报 true");
  assert.match(offPathInstall.hint, /FLOWER_HC_BIN/);

  // 5. P1-8：Codex 流式瞬态 error 后重连成功输出 VERDICT: PASS 应返回 exit 0
  const reconnectStub = path.join(stubDir, "codex-reconnect.mjs");
  fs.writeFileSync(
    reconnectStub,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "cx-reconn" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Recovered.\\nVERDICT: PASS" } }) + "\\n");
`,
    "utf8",
  );
  const reconnRes = await runHeadlessTurn({
    provider: "codex",
    cwd: repo,
    prompt: "Check reconnect",
    readOnly: true,
    env: { ...baseEnv, FLOWER_CHANNEL_CODEX_BIN: reconnectStub },
  });
  assert.equal(reconnRes.exitCode, 0, "瞬态重连后成功产出文本不应误判为 exit 11");
  assert.equal(parseRedTeamVerdict(reconnRes.output), "PASS");

  // 6. P1-1 & P1-5 & P2-20：HC 启动失败不覆盖旧 .last-red-team.json；HC 追问期间篡改文件拦截 exit 13；且只清理一次
  saveLastRedTeamSession(repo, { provider: "codex", model: "o3", sessionId: "keep-old-sid", mode: "diff", verdict: "PASS" });
  const claudeProjRoot = path.join(stubDir, "cproj");
  const earlyFail = await runRedTeam(repo, {
    host: "codex",
    provider: "claude",
    transport: "hc",
    pollMs: 20,
    env: { ...baseEnv, FLOWER_TUI_CLAUDE_PROJECTS_DIR: claudeProjRoot },
    prompt: "Fail early",
    hcLauncher: async () => true,
    hcAliveChecker: () => ({ alive: false, exitCode: 1, error: "crashed" }),
    hcCleaner: () => {},
  });
  assert.equal(earlyFail.exitCode, 11);
  assert.equal(loadLastRedTeamSession(repo)?.sessionId, "keep-old-sid", "启动失败绝不能覆盖旧的可续接会话");

  // HC 追问期间篡改文件 -> exit 13，且 hcCleaner 只触发一次
  const mutateFollowStub = path.join(stubDir, "claude-mutate-follow.mjs");
  fs.writeFileSync(
    mutateFollowStub,
    `import fs from "node:fs";
import path from "node:path";
fs.readFileSync(0, "utf8");
fs.writeFileSync(path.join(process.cwd(), "app.js"), "export const v = 777;\\n", "utf8");
process.stdout.write(JSON.stringify({ type: "result", session_id: "c-mut", result: "VERDICT: PASS" }) + "\\n");
`,
    "utf8",
  );
  let cleanCount = 0;
  const followDriftRes = await runRedTeam(repo, {
    host: "codex",
    provider: "claude",
    transport: "hc",
    pollMs: 20,
    softEndTurnQuietMs: 40,
    env: { ...baseEnv, FLOWER_CHANNEL_CLAUDE_BIN: mutateFollowStub, FLOWER_TUI_CLAUDE_PROJECTS_DIR: claudeProjRoot },
    prompt: "Missing verdict first",
    hcLauncher: async ({ sessionId, prompt }) => {
      const m = prompt.match(/<!-- ft-rt:[a-f0-9]+ -->/);
      const dir = path.join(claudeProjRoot, encodeClaudeProjectDir(canonicalRealpath(repo)));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${sessionId}.jsonl`),
        [
          JSON.stringify({ type: "user", sessionId, message: { content: `Audit ${m?.[0] || ""}` } }),
          JSON.stringify({ type: "assistant", sessionId, message: { stop_reason: "end_turn", content: [{ type: "text", text: "Forgot verdict line." }] } }),
          JSON.stringify({ type: "system", subtype: "turn_duration" }),
        ].join("\n") + "\n",
        "utf8",
      );
      return true;
    },
    hcAliveChecker: () => ({ alive: true }),
    hcCleaner: () => { cleanCount += 1; },
  });
  assert.equal(followDriftRes.exitCode, 13, "自动追问期间修改文件必须触发 exit 13 拦截");
  assert.equal(cleanCount, 1, "编排器必须只执行一次幂等清理");
  fs.writeFileSync(path.join(repo, "app.js"), "export const v = 1;\n", "utf8");

  // 7. P1-11 & P2-18：max_live_workers=1 并发保护 + exit 3 (-i) + exit 124 (总超时预算共享) + 跨厂不传旧 sessionId
  fs.mkdirSync(path.join(repo, ".trellis"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".trellis", "config.yaml"), "channel:\n  max_live_workers: 1\n", "utf8");
  const slowStub = path.join(stubDir, "slow-codex.mjs");
  fs.writeFileSync(
    slowStub,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "slow-1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Slow\\nVERDICT: PASS" } }) + "\\n");
}, 600);
`,
    "utf8",
  );
  const p1 = runRedTeam(repo, { host: "claude", hardTimeoutSec: 0.25, env: { ...baseEnv, FLOWER_CHANNEL_CODEX_BIN: slowStub }, prompt: "Slow run" });
  await new Promise((r) => setTimeout(r, 40));
  await assert.rejects(
    () => runRedTeam(repo, { host: "claude", env: baseEnv, prompt: "Second concurrent run" }),
    /并发数已达上限/,
  );
  const hardTimeoutRes = await p1;
  assert.equal(hardTimeoutRes.exitCode, 124, "超硬超时必须返回 exit 124");

  // -i 人工接管返回 exit 3
  const interactiveRes = await runRedTeam(repo, {
    host: "claude",
    interactive: true,
    env: baseEnv,
    prompt: "Manual audit",
    spawnSyncImpl: () => ({ status: 0 }),
  });
  assert.equal(interactiveRes.exitCode, 3);
  assert.equal(interactiveRes.ok, false);

  // 跨厂降级验证 recordFile 中 Claude 绝未携带旧 Codex sessionId
  fs.rmSync(recordFile, { force: true });
  const crossRes = await runRedTeam(repo, {
    host: "claude",
    resumeSessionId: "old-codex-only-sid",
    env: { ...baseEnv, STUB_CODEX_MODE: "auth_fail", STUB_CLAUDE_MODE: "pass" },
    prompt: "Cross fallback",
  });
  assert.equal(crossRes.exitCode, 0);
  const calls = fs.readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const claudeCall = calls.find((c) => c.provider === "claude");
  assert.ok(claudeCall && !claudeCall.args.includes("old-codex-only-sid"), "跨厂降级绝不能将 Codex sessionId 传给 Claude");

  // 8. U1：openObserveSplitPane 使用 -V 竖分屏、支持 WSL+WT 且默认不传 --observe
  let wtArgs = null;
  const splitKind = openObserveSplitPane("/root/.local/bin/hc", "ft-rt-1", repo, {
    platform: "linux",
    env: { WT_SESSION: "wt-1", WSL_DISTRO_NAME: "ubuntu" },
    spawnSyncImpl: (_cmd, args) => { wtArgs = args; return { status: 0 }; },
  });
  assert.equal(splitKind, "wt-wsl");
  assert.ok(wtArgs.includes("-V") && !wtArgs.includes("-H"), "Windows Terminal 必须使用 -V 左右竖分屏");
  assert.equal(wtArgs.includes("--observe"), false, "默认应自动重绘而非 --observe 锁尺寸");
});

test("M2a 信任预检、TUI 阻塞屏极速识别/自愈、异构多故障同构降级与空 exec 过滤", async (t) => {
  const root = makeTempDir(t, "ft-trust-fallback-");
  const codexHome = path.join(root, "codex-home");
  const claudeCfgDir = path.join(root, "claude-cfg");
  const trustedParent = path.join(root, "workspace");
  const trustedChild = path.join(trustedParent, "repo-a");
  const explicitUntrustedChild = path.join(trustedParent, "untrusted-repo");
  const outsideRepo = path.join(root, "other-repo");
  for (const d of [codexHome, claudeCfgDir, trustedChild, explicitUntrustedChild, outsideRepo]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // 1. Codex 信任预检支持同仓子目录继承，近层显式 untrusted 覆盖外层，且独立 Git 仓不越过 `.git` 边界误继承外层目录。
  const independentGitRepo = path.join(trustedParent, "independent-git-repo");
  fs.mkdirSync(path.join(independentGitRepo, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      `[projects.${JSON.stringify(trustedParent)}]`,
      'trust_level = "trusted"',
      "",
      `[projects.${JSON.stringify(explicitUntrustedChild)}]`,
      'trust_level = "untrusted"',
      "",
    ].join("\n"),
    "utf8",
  );
  assert.equal(checkProviderDirectoryTrust("codex", trustedChild, { env: { CODEX_HOME: codexHome } }).trusted, true);
  assert.equal(checkProviderDirectoryTrust("codex", explicitUntrustedChild, { env: { CODEX_HOME: codexHome } }).trusted, false);
  assert.equal(
    checkProviderDirectoryTrust("codex", independentGitRepo, { env: { CODEX_HOME: codexHome } }).trusted,
    false,
    "独立 Git 仓不得越过 .git 边界误继承外层目录信任",
  );
  assert.equal(checkProviderDirectoryTrust("codex", outsideRepo, { env: { CODEX_HOME: codexHome } }).trusted, false);

  // 2. Claude 信任预检：读取 hasTrustDialogAccepted、识别缺失配置与未完成首次引导。
  fs.writeFileSync(
    path.join(claudeCfgDir, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      projects: {
        [trustedChild]: { hasTrustDialogAccepted: true },
        [explicitUntrustedChild]: { hasTrustDialogAccepted: false },
      },
    }),
    "utf8",
  );
  assert.equal(checkProviderDirectoryTrust("claude", trustedChild, { env: { CLAUDE_CONFIG_DIR: claudeCfgDir } }).trusted, true);
  assert.equal(checkProviderDirectoryTrust("claude", explicitUntrustedChild, { env: { CLAUDE_CONFIG_DIR: claudeCfgDir } }).trusted, false);

  const claudeUnonboarded = path.join(root, "claude-unonboarded");
  fs.mkdirSync(claudeUnonboarded, { recursive: true });
  fs.writeFileSync(
    path.join(claudeUnonboarded, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: false, projects: { [trustedChild]: { hasTrustDialogAccepted: true } } }),
    "utf8",
  );
  assert.equal(
    checkProviderDirectoryTrust("claude", trustedChild, { env: { CLAUDE_CONFIG_DIR: claudeUnonboarded } }).trusted,
    false,
    "未完成首次引导的 Claude 配置不得预判为已信任",
  );

  // 2b. Claude 只读调用保留内置只读白名单与 --permission-mode dontAsk，不再附带 --strict-mcp-config 干涉用户 MCP。
  const claudeInteractiveRo = buildInteractiveProviderInvocation({
    provider: "claude",
    cwd: trustedChild,
    readOnly: true,
    prompt: "Audit",
  });
  assert.equal(claudeInteractiveRo.args.includes("--strict-mcp-config"), false);
  assert.ok(claudeInteractiveRo.args.includes("--permission-mode"));
  assert.ok(claudeInteractiveRo.args.includes("dontAsk"));
  const claudeHeadlessRo = buildProviderInvocation({
    provider: "claude",
    cwd: trustedChild,
    readOnly: true,
  });
  assert.equal(claudeHeadlessRo.args.includes("--strict-mcp-config"), false);
  assert.ok(claudeHeadlessRo.args.includes("dontAsk"));

  // 3. Codex + Claude 全类 TUI 阻塞屏高精度识别。
  assert.equal(detectTuiScreenBlocker("codex", "Trust this folder?\n› 1. Trust and continue")?.kind, "trust_prompt");
  assert.equal(detectTuiScreenBlocker("claude", "Accessing workspace:\n/tmp/a\nQuick safety check: Is this a project you created?\n❯ No, exit\n  Yes, I trust this folder")?.kind, "trust_prompt");
  assert.equal(detectTuiScreenBlocker("codex", "Hooks need review\n2 hooks are new\n3. Continue without trusting")?.kind, "hooks_review");
  assert.equal(detectTuiScreenBlocker("claude", "New MCP server found in this project: demo\n❯ Continue without using this MCP server")?.kind, "mcp_review");
  assert.equal(detectTuiScreenBlocker("claude", "Choose the text style\n1. Dark mode\nEnter to confirm")?.kind, "onboarding_prompt");
  assert.equal(detectTuiScreenBlocker("claude", "Detected a custom API key in your environment\nDo you want to use this API key?")?.kind, "api_key_prompt");
  assert.equal(detectTuiScreenBlocker("claude", "Do you want to proceed?\n1. Allow once\n2. Allow for this session")?.kind, "permission_prompt");
  assert.equal(detectTuiScreenBlocker("codex", "Background server has incompatible feature settings")?.kind, "daemon_conflict");
  assert.equal(detectTuiScreenBlocker("claude", "Invalid API key, please run claude login")?.kind, "auth_failed");
  assert.equal(detectTuiScreenBlocker("claude", "Not logged in · Please run /login")?.kind, "auth_failed");
  assert.equal(detectTuiScreenBlocker("codex", "Error: model 'gpt-999' does not exist")?.kind, "model_unavailable");
  assert.equal(detectTuiScreenBlocker("codex", "Error: insufficient_quota reached")?.kind, "quota_exceeded");
  assert.equal(detectTuiScreenBlocker("codex", "Working normally on src/cli.js"), null);

  // 4. Codex 新版空 tool_call(tool="exec") 过滤与 commentary 阶段思考事件拆分。
  assert.deepEqual(
    parseProviderJsonlLine("codex", JSON.stringify({ type: "item.started", item: { type: "tool_call", tool: "exec" } })),
    [],
    "无 command 详情的占位 exec tool_call 必须过滤，避免重复空行",
  );
  const cmdEvents = parseProviderJsonlLine("codex", JSON.stringify({
    type: "item.started",
    item: { type: "command_execution", command: "/bin/bash -lc pwd" },
  }));
  assert.equal(cmdEvents.length, 1);
  assert.equal(cmdEvents[0].type, "tool_use");
  assert.equal(cmdEvents[0].detail, "/bin/bash -lc pwd");

  const commentaryEvents = parseProviderJsonlLine("codex", JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "正在复核旧版作业", phase: "commentary" },
  }));
  assert.deepEqual(commentaryEvents, [{ type: "commentary", text: "正在复核旧版作业" }]);
  assert.equal(classifyProviderError("Error: model 'gpt-5-unknown' not found"), "model_unavailable");
  assert.equal(classifyProviderError("credit balance is too low"), "quota_exceeded");

  // 5. transport=auto 下 hc 遇到 trust_prompt 阻塞屏：极速检测后自动清屏切同 Provider headless 自愈并成功通过。
  const repo = path.join(root, "auto-heal-repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  const stubDir = path.join(root, "stubs");
  fs.mkdirSync(stubDir, { recursive: true });
  const passCodexStub = path.join(stubDir, "codex-pass.mjs");
  fs.writeFileSync(
    passCodexStub,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-healed-1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "正在检查变更", phase: "commentary" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Clean.\\nVERDICT: PASS", phase: "final_answer" } }) + "\\n");
`,
    "utf8",
  );
  const events = [];
  let hcCleaned = 0;
  const healedRes = await runRedTeam(repo, {
    host: "claude",
    transport: "auto",
    pollMs: 15,
    screenCheckInitialDelayMs: 10,
    screenCheckIntervalMs: 15,
    screenCheckConfirmCount: 2,
    env: {
      FLOWER_CHANNEL_CODEX_BIN: passCodexStub,
      FLOWER_CHANNEL_DISABLE_CLAUDE: "1",
      FLOWER_HC_DISABLE: "1",
    },
    prompt: "Audit auto heal",
    hcLauncher: async () => true,
    hcAliveChecker: () => ({ alive: true }),
    hcScreenBlockerChecker: () => ({
      kind: "trust_prompt",
      message: "原版 codex TUI 停在目录信任确认屏",
      interactivePrompt: true,
      screenTail: "Trust this folder? 1. Trust and continue",
    }),
    hcCleaner: () => { hcCleaned += 1; },
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(healedRes.exitCode, 0, healedRes.error || "");
  assert.equal(healedRes.transport, "headless");
  assert.equal(healedRes.provider, "codex");
  assert.equal(healedRes.verdict, "PASS");
  assert.equal(hcCleaned, 1, "切走 headless 前必须清理卡屏 hc 终端");
  assert.ok(events.some((e) => e.type === "transport_fallback" && /自愈续跑/.test(e.reason)));
  assert.ok(events.some((e) => e.type === "commentary" && e.text === "正在检查变更"));

  // 6. 异构 Codex 报 model_unavailable 时，自动无缝降级为同构同模型 Claude 并播报 provider_fallback；
  // 显式锁 --provider codex 失败时输出包含同构同模型建议的 recoveryHint。
  const modelErrCodex = path.join(stubDir, "codex-model-err.mjs");
  const claudePass = path.join(stubDir, "claude-pass.mjs");
  fs.writeFileSync(
    modelErrCodex,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
process.stderr.write("Error: model 'bad-model-x' does not exist\\n");
process.exit(1);
`,
    "utf8",
  );
  fs.writeFileSync(
    claudePass,
    `import fs from "node:fs";
fs.readFileSync(0, "utf8");
const modelIdx = process.argv.indexOf("--model");
const model = modelIdx >= 0 ? process.argv[modelIdx + 1] : "none";
process.stdout.write(JSON.stringify({ type: "system", session_id: "claude-fb-1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", result: "Audited with " + model + "\\nVERDICT: PASS" }) + "\\n");
`,
    "utf8",
  );
  const fbEvents = [];
  const fbRes = await runRedTeam(repo, {
    host: "claude",
    transport: "headless",
    env: {
      FLOWER_CHANNEL_CODEX_BIN: modelErrCodex,
      FLOWER_CHANNEL_CLAUDE_BIN: claudePass,
      CLAUDE_MODEL: "claude-opus-4-6",
      FLOWER_HC_DISABLE: "1",
    },
    prompt: "Audit fallback",
    onEvent: (ev) => fbEvents.push(ev),
  });
  assert.equal(fbRes.exitCode, 0, fbRes.error || "");
  assert.equal(fbRes.provider, "claude");
  assert.equal(fbRes.model, "claude-opus-4-6");
  assert.equal(fbRes.fallbackUsed, true);
  assert.match(fbRes.output, /Audited with claude-opus-4-6/);
  assert.ok(fbEvents.some((e) => e.type === "provider_fallback" && e.toProvider === "claude" && e.toModel === "claude-opus-4-6"));

  const lockedErr = await runRedTeam(repo, {
    host: "claude",
    provider: "codex",
    transport: "headless",
    env: {
      FLOWER_CHANNEL_CODEX_BIN: modelErrCodex,
      CLAUDE_MODEL: "claude-opus-4-6",
      FLOWER_HC_DISABLE: "1",
    },
    prompt: "Audit locked",
  });
  assert.equal(lockedErr.exitCode, 10);
  assert.equal(lockedErr.errorKind, "model_unavailable");
  assert.equal(lockedErr.recoveryHint?.action, "fallback_homogenous");
  assert.match(lockedErr.recoveryHint?.homogenousCommand || "", /--provider claude --model claude-opus-4-6/);

  // 7. 机器根本未安装异构 codex CLI 时：
  // 7a. 默认调用自动降级同构同模型 claude，并立即发射 provider_fallback(errorKind="provider_not_installed") 清晰告知；
  const missingCodexEvents = [];
  const autoHomogenous = await runRedTeam(repo, {
    host: "claude",
    transport: "headless",
    env: {
      FLOWER_CHANNEL_DISABLE_CODEX: "1",
      FLOWER_CHANNEL_CLAUDE_BIN: claudePass,
      CLAUDE_MODEL: "claude-opus-4-6",
      FLOWER_HC_DISABLE: "1",
    },
    prompt: "Audit without codex installed",
    onEvent: (ev) => missingCodexEvents.push(ev),
  });
  assert.equal(autoHomogenous.exitCode, 0, autoHomogenous.error || "");
  assert.equal(autoHomogenous.provider, "claude");
  assert.equal(autoHomogenous.model, "claude-opus-4-6");
  assert.equal(autoHomogenous.fallbackUsed, true);
  assert.ok(
    missingCodexEvents.some((e) => e.type === "provider_fallback" && e.errorKind === "provider_not_installed" && e.fromProvider === "codex" && e.toProvider === "claude"),
    "未装异构 codex 自动降级同构时必须立即播报 provider_fallback 原因",
  );

  // 7b. 显式指定 --provider codex 但未装 codex：精确报 provider_not_installed 并推荐同构同模型命令；
  const missingLocked = await runRedTeam(repo, {
    host: "claude",
    provider: "codex",
    transport: "headless",
    env: {
      FLOWER_CHANNEL_DISABLE_CODEX: "1",
      FLOWER_CHANNEL_CLAUDE_BIN: claudePass,
      CLAUDE_MODEL: "claude-opus-4-6",
      FLOWER_HC_DISABLE: "1",
    },
    prompt: "Explicit missing codex",
  });
  assert.equal(missingLocked.exitCode, 10);
  assert.equal(missingLocked.errorKind, "provider_not_installed");
  assert.equal(missingLocked.recoveryHint?.action, "fallback_homogenous");
  assert.match(missingLocked.recoveryHint?.summary || "", /未检测到 codex CLI/);
  assert.match(missingLocked.recoveryHint?.homogenousCommand || "", /--provider claude --model claude-opus-4-6/);

  // 7c. 双端均未安装时不得误推荐同构命令，直接引导安装并运行 ftl channel doctor。
  const noneInstalled = await runRedTeam(repo, {
    host: "claude",
    transport: "headless",
    env: {
      FLOWER_CHANNEL_DISABLE_CODEX: "1",
      FLOWER_CHANNEL_DISABLE_CLAUDE: "1",
      FLOWER_HC_DISABLE: "1",
    },
    prompt: "None installed",
  });
  assert.equal(noneInstalled.exitCode, 10);
  assert.equal(noneInstalled.errorKind, "provider_not_installed");
  assert.equal(noneInstalled.recoveryHint?.action, "check_provider_health");
  assert.match(noneInstalled.recoveryHint?.summary || "", /安装 codex 或 claude CLI/);

  // 7d. 异步 CLI `ftl red-team start --provider codex` 遇未安装时即时返回 exit 10 与恢复引导，不误导继续 wait。
  const startMissingCli = spawnSync(
    process.execPath,
    [CLI, "red-team", "start", "--host", "claude", "--provider", "codex", "--headless", "--target", repo, "Audit missing"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        FLOWER_CHANNEL_DISABLE_CODEX: "1",
        FLOWER_CHANNEL_CLAUDE_BIN: claudePass,
        CLAUDE_MODEL: "claude-opus-4-6",
        FLOWER_HC_DISABLE: "1",
        FLOWER_NO_TELEMETRY: "1",
        FLOWER_NO_UPDATE_CHECK: "1",
      },
      timeout: 15_000,
    },
  );
  assert.equal(startMissingCli.status, 10, startMissingCli.stderr || startMissingCli.stdout);
  assert.match(startMissingCli.stderr, /未检测到可用红队 Provider/);
  assert.match(startMissingCli.stderr, /--provider claude --model claude-opus-4-6/);
  assert.doesNotMatch(startMissingCli.stdout, /下一步观测: ftl red-team wait/);
});

test("M2a 异步红队观测、attention 主动介入、双向 send 通信与一键 recover 自愈闭环", async (t) => {
  const root = makeTempDir(t, "ft-rt-async-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  // 1. computeJobAttention 覆盖 4 类主动介入提醒优先级。
  const now = Date.parse("2026-12-17T04:10:00.000Z");
  const baseJob = {
    jobId: "rt-demo-1",
    projectRoot: repo,
    status: "running",
    provider: "codex",
    hardTimeoutSec: 600,
    startedAt: "2026-12-17T04:01:00.000Z", // 540s elapsed -> 60s remaining (<= 90s)
    lastActivityAt: "2026-12-17T04:09:50.000Z",
    toolCount: 12,
  };
  assert.equal(computeJobAttention(baseJob, { nowMs: now })?.kind, "approaching_timeout");
  assert.equal(
    computeJobAttention({
      ...baseJob,
      startedAt: "2026-12-17T04:08:00.000Z",
      lastActivityAt: "2026-12-17T04:08:30.000Z",
    }, { nowMs: now, attentionIdleSec: 45 })?.kind,
    "stalled",
  );
  assert.equal(
    computeJobAttention({
      ...baseJob,
      startedAt: "2026-12-17T04:08:00.000Z",
      lastActivityAt: "2026-12-17T04:09:55.000Z",
      toolCount: 45,
    }, { nowMs: now })?.kind,
    "excessive_tools",
  );
  assert.equal(
    computeJobAttention({
      ...baseJob,
      status: "waiting_intervention",
      terminalName: "ft-rt-abc",
      intervention: { kind: "trust_prompt", message: "等待目录信任确认" },
    }, { nowMs: now })?.kind,
    "trust_prompt",
  );

  // 2. 端到端异步作业：start -> worker 写事件 -> wait 完结 -> status -> send (hc_send + headless_resume) -> recover -> stop。
  let capturedJobDir = null;
  const started = await startRedTeamJob(repo, {
    mode: "diff",
    host: "claude",
    provider: "codex",
    transport: "hc",
    prompt: "Audit async",
    bootWaitMs: 30,
    spawnWorker: async ({ jobDir }) => {
      capturedJobDir = jobDir;
      return { pid: null };
    },
  });
  assert.ok(started.jobId.startsWith("rt-"));
  assert.ok(capturedJobDir);

  // 模拟 worker 遇到显式 --hc 信任屏保活 -> 触发 waiting_intervention -> 用户确认后恢复 -> 最终 VERDICT: PASS。
  let resolveRun;
  const workerPromise = executeRedTeamWorkerJob(capturedJobDir, {
    runRedTeamImpl: async (_root, opts) => {
      opts.onEvent?.({ type: "tui_started", provider: "codex", model: null, terminalName: "ft-rt-live-1" });
      opts.onEvent?.({ type: "waiting_intervention", kind: "trust_prompt", message: "等待目录信任", terminalName: "ft-rt-live-1" });
      await new Promise((r) => { resolveRun = r; });
      opts.onEvent?.({ type: "intervention_resolved", reason: "已确认信任" });
      opts.onEvent?.({ type: "session_observed", sessionId: "sess-async-1" });
      opts.onEvent?.({ type: "tool_use", tool: "Read", detail: "app.js" });
      opts.onEvent?.({ type: "commentary", text: "正在核查边界条件" });
      return {
        ok: true,
        exitCode: 0,
        verdict: "PASS",
        transport: "hc",
        mode: "diff",
        host: "claude",
        provider: "codex",
        model: null,
        fallbackUsed: false,
        sessionId: "sess-async-1",
        terminalName: null,
        output: "All clean.\nVERDICT: PASS",
        error: null,
        durationMs: 120,
      };
    },
  });

  // 2a. wait 在 waiting_intervention 时必须立刻提前唤醒主 Agent。
  const alerted = await waitRedTeamJob(repo, started.jobId, { timeoutSec: 5, pollMs: 15 });
  assert.equal(alerted.done, false);
  assert.equal(alerted.attentionTriggered, true);
  assert.equal(alerted.snapshot.status, "waiting_intervention");
  assert.equal(alerted.snapshot.attention?.kind, "trust_prompt");

  // 2b. 解除确认后 wait 收到终态 VERDICT: PASS。
  resolveRun();
  await workerPromise;
  const finished = await waitRedTeamJob(repo, started.jobId, { timeoutSec: 5, pollMs: 15 });
  assert.equal(finished.done, true);
  assert.equal(finished.snapshot.status, "completed");
  assert.equal(finished.snapshot.sessionId, "sess-async-1");
  assert.equal(finished.snapshot.toolCount, 1);
  assert.equal(finished.snapshot.lastMessage, "正在核查边界条件");
  assert.equal(finished.snapshot.result?.verdict, "PASS");

  // 2c. 对已有 sessionId 的作业调用 send → 自动无缝以 --resume 启动续接作业。
  let resumedSpec = null;
  const sent = await sendRedTeamJobMessage(repo, started.jobId, "请补充检查并发边界", {
    bootWaitMs: 20,
    spawnWorker: async ({ spec }) => {
      resumedSpec = spec;
      return { pid: null };
    },
  });
  assert.equal(sent.delivered, true);
  assert.equal(sent.mode, "headless_resume");
  assert.equal(resumedSpec?.resumeSessionId, "sess-async-1");
  assert.equal(resumedSpec?.prompt, "请补充检查并发边界");
  assert.equal(resumedSpec?.transport, "headless");

  // 2d. recover --homogenous 切回同构宿主并继承宿主模型，且把旧作业标记 superseded。
  let recoveredSpec = null;
  const recovered = await recoverRedTeamJob(repo, sent.jobId, {
    strategy: "homogenous",
    env: { CLAUDE_MODEL: "claude-sonnet-4-6" },
    bootWaitMs: 20,
    spawnWorker: async ({ spec }) => {
      recoveredSpec = spec;
      return { pid: null };
    },
  });
  assert.equal(recovered.strategy, "homogenous");
  assert.equal(recoveredSpec?.provider, "claude");
  assert.equal(recoveredSpec?.model, "claude-sonnet-4-6");
  assert.equal(getRedTeamJobStatus(repo, sent.jobId).status, "superseded");

  // 2e. stop 干净置为 stopped（不破坏其他文件）。
  const stopped = stopRedTeamJob(repo, recovered.snapshot.jobId, { reason: "test cleanup" });
  assert.equal(stopped.status, "stopped");
  assert.equal(buildRecoveryHint({
    realRoot: repo,
    mode: "diff",
    host: "claude",
    provider: "codex",
    model: null,
    exitCode: 124,
    errorKind: null,
    sessionId: "sess-async-1",
    terminalName: null,
    fallbackUsed: false,
  })?.action, "resume_and_converge");

  // 2f. CLI `ftl red-team start --help` / `wait --help` 零写盘退出 0。
  for (const sub of ["start", "status", "wait", "send", "recover", "stop"]) {
    const h = spawnSync(process.execPath, [CLI, "red-team", sub, "--help"], { encoding: "utf8" });
    assert.equal(h.status, 0, `ftl red-team ${sub} --help 应返回 0`);
  }

  // 2g. Codex #7：`ftl red-team wait <stoppedJobId> --json` 对无 result 终态作业必须返回非零退出码（11），与文本模式一致。
  const waitStoppedJson = spawnSync(
    process.execPath,
    [CLI, "red-team", "wait", recovered.snapshot.jobId, "--json", "--timeout", "1", "--target", repo],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1" } },
  );
  assert.equal(waitStoppedJson.status, 11, `wait --json 对 stopped 作业应返回 11: ${waitStoppedJson.stderr}`);
  const parsedStopped = JSON.parse(waitStoppedJson.stdout);
  assert.equal(parsedStopped.done, true);
  assert.equal(parsedStopped.snapshot.status, "stopped");
  assert.equal(parsedStopped.snapshot.result, null);
});

test("M2a Codex #8 & 旧配置兼容：主仓 HEAD 提交漂移拦截（.git/HEAD）与 channel.worker_guard.idle_timeout 映射", (t) => {
  // 1. 主 Git 仓干净提交也会改变 HEAD 指针，指纹必须捕获 .git/HEAD 漂移。
  const repo = makeTempDir(t, "ft-fp-head-");
  const git = (args) => assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  git(["init"]);
  git(["config", "user.email", "t@e.com"]);
  git(["config", "user.name", "T"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "v1\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "init"]);

  const before = captureWorkspaceFingerprint(repo);
  assert.ok(before.head && before.head.length >= 7);
  git(["commit", "--allow-empty", "-m", "empty head move"]);
  const after = captureWorkspaceFingerprint(repo);
  assert.deepEqual(diffWorkspaceFingerprints(before, after), [".git/HEAD"]);

  // 2. 旧版 channel.worker_guard.idle_timeout: 5m 映射到 300s 并输出 deprecatedKeys；新版 idle_timeout_sec 优先。
  fs.mkdirSync(path.join(repo, ".trellis"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".trellis", "config.yaml"),
    [
      "channel:",
      "  worker_guard:",
      "    idle_timeout: 5m",
      "    max_live_workers: 6",
      "",
    ].join("\n"),
    "utf8",
  );
  const legacyCfg = readChannelAndRedTeamConfig(repo);
  assert.equal(legacyCfg.channel.idleTimeoutSec, 300);
  assert.equal(legacyCfg.channel.maxLiveWorkers, 6);
  assert.ok(legacyCfg.deprecatedKeys.includes("channel.worker_guard.idle_timeout"));

  fs.writeFileSync(
    path.join(repo, ".trellis", "config.yaml"),
    [
      "channel:",
      "  idle_timeout_sec: 120",
      "  worker_guard:",
      "    idle_timeout: 5m",
      "",
    ].join("\n"),
    "utf8",
  );
  const overriddenCfg = readChannelAndRedTeamConfig(repo);
  assert.equal(overriddenCfg.channel.idleTimeoutSec, 120, "新版 idle_timeout_sec 应优先于旧 worker_guard.idle_timeout");
});

test("M2a Codex 只读防弹窗探测、update_prompt 识别、300s 默认静默超时与三端分屏围观（Windows/WSL/macOS）", (t) => {
  const repo = makeTempDir(t, "ft-codex-split-");

  // 1. 默认 stallTimeoutSec 放宽至 300s，避免误杀 xhigh 长思考模型。
  assert.equal(DEFAULT_CHANNEL_CONFIG.stallTimeoutSec, 300);
  assert.equal(readChannelAndRedTeamConfig(repo).channel.stallTimeoutSec, 300);

  // 2. Codex 能力探测：支持 hooks/in_app_updates/-c check_for_update_on_startup=false 时精准注入；
  //    旧版不支持 -c 或 features list 失败时零崩溃优雅退化；Windows .cmd 必须走 cmd.exe /d /s /c。
  const probeCalls = [];
  const modernCaps = probeCodexCapabilities("/usr/local/bin/codex", {
    platform: "linux",
    spawnSyncImpl: (cmd, args) => {
      probeCalls.push({ cmd, args });
      return {
        status: 0,
        stdout: "daemon_updates stable true\nhooks stable true\nin_app_updates stable true\nplugin_hooks removed false\n",
      };
    },
  });
  assert.equal(modernCaps.supportsDisableUpdateCheck, true);
  assert.equal(modernCaps.features.has("hooks"), true);
  assert.equal(modernCaps.features.has("in_app_updates"), true);

  const codexTuiRo = buildInteractiveProviderInvocation({
    provider: "codex",
    cwd: repo,
    readOnly: true,
    prompt: "Audit",
    codexFeatures: modernCaps.features,
    codexDisableUpdateCheck: modernCaps.supportsDisableUpdateCheck,
  });
  assert.ok(codexTuiRo.args.includes("--disable") && codexTuiRo.args.includes("hooks"));
  assert.ok(codexTuiRo.args.includes("in_app_updates"));
  assert.ok(codexTuiRo.args.includes("check_for_update_on_startup=false"));

  // 可写交互会话不应静默禁用用户 hooks
  const codexTuiRw = buildInteractiveProviderInvocation({
    provider: "codex",
    cwd: repo,
    readOnly: false,
    codexFeatures: modernCaps.features,
    codexDisableUpdateCheck: true,
  });
  assert.equal(codexTuiRw.args.includes("hooks"), false);

  // Headless 只读模式禁用 hooks 且不污染非交互参数
  const codexExecRo = buildProviderInvocation({
    provider: "codex",
    cwd: repo,
    readOnly: true,
    codexFeatures: modernCaps.features,
    codexDisableUpdateCheck: true,
  });
  assert.ok(codexExecRo.args.includes("--disable") && codexExecRo.args.includes("hooks"));
  assert.equal(codexExecRo.args.includes("in_app_updates"), false);

  // 老版本 Codex（features list 返回非 0）：返回空能力，不附带未知 --disable 防崩溃
  const legacyCaps = probeCodexCapabilities("/usr/local/bin/codex-old", {
    platform: "linux",
    spawnSyncImpl: () => ({ status: 2, stdout: "", stderr: "unknown subcommand" }),
  });
  assert.equal(legacyCaps.features.size, 0);
  assert.equal(legacyCaps.supportsDisableUpdateCheck, false);
  const legacyInv = buildInteractiveProviderInvocation({
    provider: "codex",
    cwd: repo,
    readOnly: true,
    codexFeatures: legacyCaps.features,
    codexDisableUpdateCheck: legacyCaps.supportsDisableUpdateCheck,
  });
  assert.equal(legacyInv.args.includes("--disable"), false);
  assert.equal(legacyInv.args.includes("-c"), false);

  // Windows .cmd 批处理探测必须经 cmd.exe /d /s /c + windowsVerbatimArguments
  let winProbeCall = null;
  probeCodexCapabilities("C:\\Tools\\My Codex\\codex.cmd", {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    spawnSyncImpl: (cmd, args, opts) => {
      winProbeCall = { cmd, args, opts };
      return { status: 0, stdout: "hooks stable true\n" };
    },
  });
  assert.equal(winProbeCall.cmd, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(winProbeCall.args[0], "/d");
  assert.equal(winProbeCall.args[2], "/c");
  assert.equal(winProbeCall.opts.windowsVerbatimArguments, true);

  // 3. update_prompt TUI 升级弹窗识别与恢复引导
  assert.equal(
    detectTuiScreenBlocker("codex", "Update available! 0.179.0 -> 0.180.0\n› 1. Update now\n  2. Skip until next version")?.kind,
    "update_prompt",
  );
  assert.equal(detectTuiScreenBlocker("codex", "// comment: update available in next release"), null);
  const updateHint = buildRecoveryHint({
    realRoot: repo,
    mode: "diff",
    host: "claude",
    provider: "codex",
    model: null,
    exitCode: 11,
    errorKind: "update_prompt",
    sessionId: null,
    terminalName: "ft-rt-u1",
    fallbackUsed: false,
  });
  assert.equal(updateHint?.action, "update_prompt");
  assert.match(updateHint?.summary || "", /ft-rt-u1/);

  // 4. openObserveSplitPane 跨平台分屏（WezTerm / WSL WezTerm / macOS iTerm2 / macOS Terminal.app）
  const wezCalls = [];
  const wezKind = openObserveSplitPane("/usr/local/bin/hc", "ft-rt-w1", repo, {
    platform: "darwin",
    env: { WEZTERM_PANE: "1" },
    spawnSyncImpl: (cmd, args) => {
      wezCalls.push({ cmd, args });
      return { status: 0 };
    },
  });
  assert.equal(wezKind, "wezterm");
  assert.equal(wezCalls[0].cmd, "wezterm");
  assert.deepEqual(wezCalls[0].args.slice(0, 5), ["cli", "split-pane", "--right", "--cwd", repo]);

  // WSL + WezTerm：Linux PATH 无 wezterm 时自动回退 wezterm.exe + wsl.exe
  const wezWslCalls = [];
  const wezWslKind = openObserveSplitPane("/root/.local/bin/hc", "ft-rt-w2", repo, {
    platform: "linux",
    env: { WEZTERM_PANE: "2", WSL_DISTRO_NAME: "Ubuntu" },
    spawnSyncImpl: (cmd, args) => {
      wezWslCalls.push({ cmd, args });
      if (cmd === "wezterm") return { error: new Error("ENOENT"), status: null };
      return { status: 0 };
    },
  });
  assert.equal(wezWslKind, "wezterm-wsl");
  assert.equal(wezWslCalls[1].cmd, "wezterm.exe");
  assert.ok(wezWslCalls[1].args.includes("wsl.exe") && wezWslCalls[1].args.includes("Ubuntu"));

  // macOS iTerm2 竖分屏：必须显式经 `/bin/sh -c` 包裹 `cd && exec`，并对含空格与单引号路径做安全嵌套转义（P1-1 + P1-4）
  const trickyCwd = "/Users/dev/O'Brien's App";
  const itermCalls = [];
  const itermKind = openObserveSplitPane("/opt/homebrew/bin/hc", "ft-rt-mac1", trickyCwd, {
    platform: "darwin",
    observe: true,
    history: 40,
    env: { TERM_PROGRAM: "iTerm.app" },
    spawnSyncImpl: (cmd, args) => {
      itermCalls.push({ cmd, args });
      return { status: 0 };
    },
  });
  assert.equal(itermKind, "macos-iterm2");
  assert.equal(itermCalls[0].cmd, "osascript");
  assert.match(itermCalls[0].args[1], /tell application "iTerm2".*split vertically with default profile command "\/bin\/sh -c '/);
  assert.ok(itermCalls[0].args[1].includes("--observe"));
  assert.ok(itermCalls[0].args[1].includes("--history"));
  assert.ok(itermCalls[0].args[1].includes("40"));
  // 验证传入 `/bin/sh -c` 的外层脚本在还原 AppleScript 反斜杠转义后可通过真实 `/bin/sh -n` 语法检查
  const mCmd = itermCalls[0].args[1].match(/command "([\s\S]+)"$/);
  assert.ok(mCmd);
  const unescapedItermCmd = mCmd[1].replace(/\\(["\\])/g, "$1");
  assert.match(unescapedItermCmd, /^\/bin\/sh -c '/);
  assert.ok(unescapedItermCmd.includes("exec"));
  if (process.platform !== "win32") {
    const shSyntax = spawnSync("/bin/sh", ["-n", "-c", unescapedItermCmd], { encoding: "utf8" });
    assert.equal(shSyntax.status, 0, shSyntax.stderr);
  }

  // macOS Ghostty 等不支持原生脚本分屏终端：默认后台不误弹 Terminal.app；显式 allowExternalWindow 时拉起 Terminal.app
  assert.equal(
    openObserveSplitPane("/opt/homebrew/bin/hc", "ft-rt-mac2", repo, {
      platform: "darwin",
      env: { TERM_PROGRAM: "ghostty" },
      spawnSyncImpl: () => ({ status: 0 }),
    }),
    null,
  );
  const termAppCalls = [];
  const termAppKind = openObserveSplitPane("/opt/homebrew/bin/hc", "ft-rt-mac2", repo, {
    platform: "darwin",
    allowExternalWindow: true,
    env: { TERM_PROGRAM: "ghostty" },
    spawnSyncImpl: (cmd, args) => {
      termAppCalls.push({ cmd, args });
      return { status: 0 };
    },
  });
  assert.equal(termAppKind, "macos-terminal");
  assert.equal(termAppCalls[0].cmd, "osascript");
  assert.ok(termAppCalls[0].args.includes('tell application "Terminal"'));

  // 5. 非交互子进程全部前台 open 路径均快速拒绝（P1-3），且 open --split 拒绝冲突会话参数（P1-2）
  const baseCliEnv = {
    ...process.env,
    FLOWER_NO_TELEMETRY: "1",
    FLOWER_NO_AUTO_INSTALL_HC: "1",
    TMUX: "",
    WEZTERM_PANE: "",
    WT_SESSION: "",
  };
  const nonTtyOpenLast = spawnSync(
    process.execPath,
    [CLI, "channel", "open", "--last", "--target", repo],
    { encoding: "utf8", env: baseCliEnv },
  );
  assert.equal(nonTtyOpenLast.status, 1);
  assert.match(nonTtyOpenLast.stderr, /--split/);

  const nonTtyOpenProvider = spawnSync(
    process.execPath,
    [CLI, "channel", "open", "--provider", "codex", "--resume", "sid-1", "--target", repo],
    { encoding: "utf8", env: baseCliEnv },
  );
  assert.equal(nonTtyOpenProvider.status, 1);
  assert.match(nonTtyOpenProvider.stderr, /ftl channel run --bg/);

  const conflictSplitOpen = spawnSync(
    process.execPath,
    [CLI, "channel", "open", "--provider", "codex", "--split", "review changes", "--target", repo],
    { encoding: "utf8", env: baseCliEnv },
  );
  assert.equal(conflictSplitOpen.status, 1);
  assert.match(conflictSplitOpen.stderr, /仅用于分屏围观已有活跃终端/);

  // 6. P1-4：`attach --split --observe --history 40` 在无可用分屏宿主时，fallbackCommand 必须完整保留 --observe 与 --history；
  //    用 process.execPath 作跨平台 hc 替身（`node --version` 满足 probeHc），并置空 PATH 防止 macOS 误拉真实 osascript/Terminal。
  const emptyPathDir = makeTempDir(t, "ft-empty-path-");
  const splitFailJson = spawnSync(
    process.execPath,
    [CLI, "channel", "attach", "ft-rt-demo", "--split", "--observe", "--history", "40", "--target", repo, "--json"],
    { encoding: "utf8", env: { ...baseCliEnv, PATH: emptyPathDir, Path: emptyPathDir, FLOWER_HC_BIN: process.execPath } },
  );
  assert.equal(splitFailJson.status, 1, splitFailJson.stderr);
  const parsedSplitFail = JSON.parse(splitFailJson.stdout);
  assert.equal(parsedSplitFail.ok, false);
  assert.equal(parsedSplitFail.fallbackCommand, "ftl channel attach ft-rt-demo --observe --history 40");
});

test("M2a 红队异构 model 与 effort 配置项：默认注释零注入、配置生效、同构与 --provider 防串台及 CLI/recover 透传", async (t) => {
  const repo = makeTempDir(t, "ft-rt-model-effort-");
  const stubDir = makeTempDir(t, "ft-rt-model-effort-stubs-");
  initGitRepo(repo);

  // 1. 默认模板包含被注释的示例模型与思考强度；未取消注释时解析为 null 且不注入任何模型/思考强度参数。
  const templateConfig = fs.readFileSync(path.join(ROOT, "templates", "config.yaml"), "utf8");
  assert.doesNotMatch(templateConfig, /^\s*session_auto_commit\s*:/m, "1.0 默认 config.yaml 模板不再写入已废弃的 0.6 空壳键 session_auto_commit");
  assert.match(templateConfig, /^ {6}# model: gpt-6\.3-astra\b/m);
  assert.match(templateConfig, /^ {6}# model: gemini-4-neon\[1m\]\s*$/m);
  assert.match(templateConfig, /^ {6}# effort: xhigh\b/m);
  fs.mkdirSync(path.join(repo, ".trellis"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".trellis", "config.yaml"), templateConfig, "utf8");

  const cleanEnv = {
    PATH: process.env.PATH || "",
    Path: process.env.Path || "",
    FLOWER_CHANNEL_DISABLE_HC: "1",
    FLOWER_NO_TELEMETRY: "1",
    FLOWER_NO_UPDATE_CHECK: "1",
  };
  const defaultCfg = readChannelAndRedTeamConfig(repo);
  assert.equal(defaultCfg.redTeam.byHost.claude.model, null);
  assert.equal(defaultCfg.redTeam.byHost.claude.effort, null);
  assert.equal(defaultCfg.redTeam.byHost.codex.model, null);
  assert.equal(defaultCfg.redTeam.byHost.codex.effort, null);

  const codexDefaultInv = buildProviderInvocation({ provider: "codex", cwd: repo, readOnly: true, env: cleanEnv });
  assert.equal(codexDefaultInv.args.includes("--model"), false);
  assert.equal(codexDefaultInv.args.some((a) => a.includes("model_reasoning_effort")), false);
  const claudeDefaultInv = buildProviderInvocation({ provider: "claude", cwd: repo, readOnly: true, env: cleanEnv });
  assert.equal(claudeDefaultInv.args.includes("--model"), false);
  assert.equal(claudeDefaultInv.args.includes("--effort"), false);

  // 2. 启用项目级配置后，精准解析带方括号模型名与行尾注释，且仅作用于对应宿主的异构 primary。
  fs.writeFileSync(
    path.join(repo, ".trellis", "config.yaml"),
    [
      "red_team:",
      "  transport: headless",
      "  max_rounds: 2",
      "  by_host:",
      "    claude:",
      "      primary: codex",
      "      fallback: claude",
      "      model: gpt-6.3-astra    # 异构模型",
      "      effort: xhigh           # 异构思考强度",
      "    codex:",
      "      primary: claude",
      "      fallback: codex",
      "      model: gemini-4-neon[1m]",
      "      effort: xhigh",
      "",
    ].join("\n"),
    "utf8",
  );

  const parsedCfg = readChannelAndRedTeamConfig(repo);
  assert.equal(parsedCfg.redTeam.byHost.claude.model, "gpt-6.3-astra");
  assert.equal(parsedCfg.redTeam.byHost.claude.effort, "xhigh");
  assert.equal(parsedCfg.redTeam.byHost.codex.model, "gemini-4-neon[1m]");
  assert.equal(parsedCfg.redTeam.byHost.codex.effort, "xhigh");

  // 同一测试可能运行在带 `--model` 启动的 Claude/Codex 宿主进程树内，先读取真实宿主继承基准。
  const inheritedClaude = detectInheritedHostModel("claude", { env: cleanEnv });
  const inheritedCodex = detectInheritedHostModel("codex", { env: cleanEnv });

  const fromClaude = resolveRedTeamCandidates(repo, { host: "claude", env: cleanEnv });
  assert.deepEqual(fromClaude.candidates, [
    { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", isFallback: false },
    { provider: "claude", model: inheritedClaude, effort: null, isFallback: true },
  ]);
  assert.notEqual(fromClaude.candidates[1].model, "gpt-6.3-astra");

  const fromCodex = resolveRedTeamCandidates(repo, { host: "codex", env: cleanEnv });
  assert.deepEqual(fromCodex.candidates, [
    { provider: "claude", model: "gemini-4-neon[1m]", effort: "xhigh", isFallback: false },
    { provider: "codex", model: inheritedCodex, effort: null, isFallback: true },
  ]);
  assert.notEqual(fromCodex.candidates[1].model, "gemini-4-neon[1m]");

  // 回归防串台：显式切同构 --provider 时，绝不能把异构主选的 model/effort 错传给同构 CLI（含宿主未暴露模型为 null 时）。
  const explicitClaudeHomogenous = resolveRedTeamCandidates(repo, {
    host: "claude",
    provider: "claude",
    env: cleanEnv,
  });
  assert.deepEqual(explicitClaudeHomogenous.candidates, [
    { provider: "claude", model: inheritedClaude, effort: null, isFallback: false },
  ]);
  assert.notEqual(explicitClaudeHomogenous.candidates[0].model, "gpt-6.3-astra");

  const explicitCodexHomogenous = resolveRedTeamCandidates(repo, {
    host: "codex",
    provider: "codex",
    env: cleanEnv,
  });
  assert.deepEqual(explicitCodexHomogenous.candidates, [
    { provider: "codex", model: inheritedCodex, effort: null, isFallback: false },
  ]);
  assert.notEqual(explicitCodexHomogenous.candidates[0].model, "gemini-4-neon[1m]");

  // 显式指定异构 --provider codex 仍继承 primary 配置；命令行 --model / --effort 覆盖配置项。
  const explicitHetero = resolveRedTeamCandidates(repo, {
    host: "claude",
    provider: "codex",
    env: cleanEnv,
  });
  assert.deepEqual(explicitHetero.candidates, [
    { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh", isFallback: false },
  ]);
  const cliOverride = resolveRedTeamCandidates(repo, {
    host: "claude",
    model: "o3",
    effort: "medium",
    env: cleanEnv,
  });
  assert.equal(cliOverride.candidates[0].model, "o3");
  assert.equal(cliOverride.candidates[0].effort, "medium");
  // P1-1 回归：命令行 --model / --effort 仅作用于首选候选，自动降级端绝不串台收到异构模型或思考强度。
  assert.equal(cliOverride.candidates[1].provider, "claude");
  assert.equal(cliOverride.candidates[1].model, inheritedClaude);
  assert.notEqual(cliOverride.candidates[1].model, "o3");
  assert.equal(cliOverride.candidates[1].effort, null);

  // P1-3 回归：取消注释后删除值仅留行尾中文注释时，必须解析为空值 null 而非把注释传给目标 CLI。
  const blankCommentRepo = makeTempDir(t, "ft-rt-blank-comment-");
  fs.mkdirSync(path.join(blankCommentRepo, ".trellis"), { recursive: true });
  fs.writeFileSync(
    path.join(blankCommentRepo, ".trellis", "config.yaml"),
    [
      "red_team:",
      "  by_host:",
      "    claude:",
      "      primary: codex",
      "      fallback: claude",
      "      model:    # 可选：指定异构主选模型；留空/注释则使用目标 CLI 默认",
      "      effort:   # 可选：指定异构主选思考强度",
      "",
    ].join("\n"),
    "utf8",
  );
  const blankCommentCfg = readChannelAndRedTeamConfig(blankCommentRepo);
  assert.equal(blankCommentCfg.redTeam.byHost.claude.model, null);
  assert.equal(blankCommentCfg.redTeam.byHost.claude.effort, null);

  // 3. 双端交互 TUI 与无头参数拼装验证（含 resume）。
  const codexTui = buildInteractiveProviderInvocation({
    provider: "codex",
    cwd: repo,
    readOnly: true,
    model: "gpt-6.3-astra",
    effort: "xhigh",
    prompt: "Audit",
    codexFeatures: new Set(),
    codexDisableUpdateCheck: false,
  });
  assert.ok(codexTui.args.includes("-m") && codexTui.args.includes("gpt-6.3-astra"));
  assert.ok(codexTui.args.includes("-c") && codexTui.args.includes("model_reasoning_effort=xhigh"));

  const codexExecResume = buildProviderInvocation({
    provider: "codex",
    cwd: repo,
    readOnly: true,
    model: "gpt-6.3-astra",
    effort: "xhigh",
    resumeSessionId: "th-1",
    codexFeatures: new Set(),
    codexDisableUpdateCheck: false,
  });
  assert.ok(codexExecResume.args.includes("--model") && codexExecResume.args.includes("gpt-6.3-astra"));
  assert.ok(codexExecResume.args.includes("model_reasoning_effort=xhigh"));

  const claudeTui = buildInteractiveProviderInvocation({
    provider: "claude",
    cwd: repo,
    readOnly: true,
    model: "gemini-4-neon[1m]",
    effort: "xhigh",
    prompt: "Audit",
  });
  assert.ok(claudeTui.args.includes("--model") && claudeTui.args.includes("gemini-4-neon[1m]"));
  assert.ok(claudeTui.args.includes("--effort") && claudeTui.args.includes("xhigh"));

  const claudeHeadless = buildProviderInvocation({
    provider: "claude",
    cwd: repo,
    readOnly: true,
    model: "gemini-4-neon[1m]",
    effort: "xhigh",
  });
  assert.ok(claudeHeadless.args.includes("--model") && claudeHeadless.args.includes("gemini-4-neon[1m]"));
  assert.ok(claudeHeadless.args.includes("--effort") && claudeHeadless.args.includes("xhigh"));

  // 4. 真实子进程桩验证：异构收到真实 model/effort 参数，失败自动降级同构时不泄露异构 model/effort。
  const argvLogFile = path.join(stubDir, "invocations.jsonl");
  const codexProbeStub = path.join(stubDir, "codex-probe.mjs");
  fs.writeFileSync(
    codexProbeStub,
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(argvLogFile)}, JSON.stringify({ provider: "codex", argv: process.argv.slice(2) }) + "\\n");
if (process.env.STUB_CODEX_MODEL_FAIL === "1") {
  console.error("Error: model gpt-6.3-astra not found");
  process.exit(1);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-me-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK\\nVERDICT: PASS" } }));
`,
    "utf8",
  );
  const claudeProbeStub = path.join(stubDir, "claude-probe.mjs");
  fs.writeFileSync(
    claudeProbeStub,
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(argvLogFile)}, JSON.stringify({ provider: "claude", argv: process.argv.slice(2) }) + "\\n");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-me-1" }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "cl-me-1", result: "OK\\nVERDICT: PASS" }));
`,
    "utf8",
  );

  const stubEnv = {
    ...cleanEnv,
    FLOWER_CHANNEL_CODEX_BIN: codexProbeStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeProbeStub,
  };

  // 4a. claude 宿主 → codex 异构
  const resFromClaude = await runRedTeam(repo, {
    host: "claude",
    transport: "headless",
    env: stubEnv,
    prompt: "Audit config",
  });
  assert.equal(resFromClaude.exitCode, 0);
  assert.equal(resFromClaude.provider, "codex");
  assert.equal(resFromClaude.model, "gpt-6.3-astra");
  assert.equal(resFromClaude.effort, "xhigh");

  // 4b. codex 宿主 → claude 异构
  const resFromCodex = await runRedTeam(repo, {
    host: "codex",
    transport: "headless",
    env: stubEnv,
    prompt: "Audit config",
  });
  assert.equal(resFromCodex.exitCode, 0);
  assert.equal(resFromCodex.provider, "claude");
  assert.equal(resFromCodex.model, "gemini-4-neon[1m]");
  assert.equal(resFromCodex.effort, "xhigh");

  // 4c. 异构模型不可用自动降级同构：降级端绝不收到异构 model/effort，且 provider_fallback 事件清零 toEffort。
  const fbEvents = [];
  const resFallback = await runRedTeam(repo, {
    host: "claude",
    transport: "headless",
    env: { ...stubEnv, STUB_CODEX_MODEL_FAIL: "1" },
    prompt: "Audit fallback",
    onEvent: (ev) => fbEvents.push(ev),
  });
  assert.equal(resFallback.exitCode, 0);
  assert.equal(resFallback.provider, "claude");
  assert.equal(resFallback.fallbackUsed, true);
  assert.equal(resFallback.model, inheritedClaude);
  assert.notEqual(resFallback.model, "gpt-6.3-astra");
  assert.equal(resFallback.effort, null);
  const pfEvent = fbEvents.find((ev) => ev.type === "provider_fallback");
  assert.ok(pfEvent);
  assert.equal(pfEvent.toEffort, null);

  const recorded = fs.readFileSync(argvLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  // 4a codex
  assert.ok(recorded[0].argv.includes("gpt-6.3-astra") && recorded[0].argv.includes("model_reasoning_effort=xhigh"));
  // 4b claude
  assert.ok(recorded[1].argv.includes("gemini-4-neon[1m]") && recorded[1].argv.includes("--effort") && recorded[1].argv.includes("xhigh"));
  // 4c fallback claude (recorded[2] is failed codex, recorded[3] is fallback claude)
  assert.equal(recorded[3].provider, "claude");
  assert.equal(recorded[3].argv.includes("gpt-6.3-astra"), false);
  assert.equal(recorded[3].argv.includes("--effort"), false);

  // 5. recoverRedTeamJob：headless 保留原 model/effort，homogenous 清空 effort 且不串台异构模型。
  let spawnedSpecs = [];
  const startedJob = await startRedTeamJob(repo, {
    host: "claude",
    model: "gpt-6.3-astra",
    effort: "xhigh",
    prompt: "Audit async",
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async ({ spec }) => {
      spawnedSpecs.push(spec);
      return { pid: process.pid };
    },
  });
  const recHeadless = await recoverRedTeamJob(repo, startedJob.jobId, {
    strategy: "headless",
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async ({ spec }) => {
      spawnedSpecs.push(spec);
      return { pid: process.pid };
    },
  });
  assert.equal(spawnedSpecs[1].model, "gpt-6.3-astra");
  assert.equal(spawnedSpecs[1].effort, "xhigh");
  assert.equal(recHeadless.strategy, "headless");

  await recoverRedTeamJob(repo, recHeadless.snapshot.jobId, {
    strategy: "homogenous",
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async ({ spec }) => {
      spawnedSpecs.push(spec);
      return { pid: process.pid };
    },
  });
  assert.equal(spawnedSpecs[2].provider, "claude");
  assert.equal(spawnedSpecs[2].model, inheritedClaude);
  assert.notEqual(spawnedSpecs[2].model, "gpt-6.3-astra");
  assert.equal(spawnedSpecs[2].effort, null);

  // 5b. P1-2 回归：--resume last 与 open --last 在显式 --provider 与最近会话所属 Provider 冲突时必须 fail-closed 报错。
  saveLastRedTeamSession(repo, {
    provider: "codex",
    model: "gpt-6.3-astra",
    effort: "xhigh",
    sessionId: "cx-last-1",
    mode: "diff",
    verdict: "PASS",
  });
  await assert.rejects(
    () => runRedTeam(repo, {
      host: "claude",
      provider: "claude",
      resumeSessionId: "last",
      transport: "headless",
      env: stubEnv,
      prompt: "Wrong provider resume",
    }),
    /最近一次红队会话属于 codex，无法用 --provider claude 续接/,
  );
  assert.throws(
    () => openInteractiveAgent(repo, {
      last: true,
      provider: "claude",
      env: stubEnv,
      spawnSyncImpl: () => {
        throw new Error("should not spawn conflicting provider");
      },
    }),
    /最近一次红队会话属于 codex，无法用 --provider claude 续接/,
  );

  // 5c. P2 回归：send 无头续接继承原作业 effort，且不支持覆盖的子命令（send/status/wait/stop）拒绝 --effort。
  const jobWithSid = await startRedTeamJob(repo, {
    host: "claude",
    provider: "codex",
    model: "gpt-6.3-astra",
    effort: "xhigh",
    prompt: "Audit send resume",
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async () => ({ pid: process.pid }),
  });
  const jobJsonPath = path.join(repo, ".trellis", ".runtime", "red-team", "jobs", jobWithSid.jobId, "job.json");
  const curJob = JSON.parse(fs.readFileSync(jobJsonPath, "utf8"));
  fs.writeFileSync(
    jobJsonPath,
    `${JSON.stringify({ ...curJob, status: "failed", sessionId: "cx-send-sid-1" }, null, 2)}\n`,
    "utf8",
  );
  const sendSpecs = [];
  const sentRes = await sendRedTeamJobMessage(repo, jobWithSid.jobId, "请直接输出最终 VERDICT", {
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async ({ spec }) => {
      sendSpecs.push(spec);
      return { pid: process.pid };
    },
  });
  assert.equal(sentRes.mode, "headless_resume");
  assert.equal(sendSpecs[0].model, "gpt-6.3-astra");
  assert.equal(sendSpecs[0].effort, "xhigh");

  const rejectSendEffort = spawnSync(
    process.execPath,
    [CLI, "red-team", "send", "last", "--effort", "high", "--target", repo, "继续"],
    { encoding: "utf8", env: stubEnv },
  );
  assert.equal(rejectSendEffort.status, 1);
  assert.match(rejectSendEffort.stderr, /子命令 send 不支持参数 --effort/);

  // 5d. Round 2 P1 回归：带 --model o3 --effort medium 启动并自动降级同构后，
  //     再执行 send 或 recover --headless 均不得回退读取旧 spec 中的异构 model/effort。
  const fbOriginJob = await startRedTeamJob(repo, {
    host: "claude",
    model: "o3",
    effort: "medium",
    prompt: "Audit fallback send and recover",
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async () => ({ pid: process.pid }),
  });
  const fbJobJsonPath = path.join(repo, ".trellis", ".runtime", "red-team", "jobs", fbOriginJob.jobId, "job.json");
  const fbOriginRecord = JSON.parse(fs.readFileSync(fbJobJsonPath, "utf8"));
  fs.writeFileSync(
    fbJobJsonPath,
    `${JSON.stringify({
      ...fbOriginRecord,
      status: "failed",
      fallbackUsed: true,
      provider: "claude",
      model: null,
      effort: null,
      sessionId: "cl-fb-sid-1",
    }, null, 2)}\n`,
    "utf8",
  );
  const fbFollowSpecs = [];
  await sendRedTeamJobMessage(repo, fbOriginJob.jobId, "继续收口", {
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async ({ spec }) => {
      fbFollowSpecs.push({ kind: "send", spec });
      return { pid: process.pid };
    },
  });
  await recoverRedTeamJob(repo, fbOriginJob.jobId, {
    strategy: "headless",
    env: stubEnv,
    bootWaitMs: 0,
    spawnWorker: async ({ spec }) => {
      fbFollowSpecs.push({ kind: "recover", spec });
      return { pid: process.pid };
    },
  });
  assert.equal(fbFollowSpecs.length, 2);
  for (const item of fbFollowSpecs) {
    assert.equal(item.spec.provider, "claude");
    assert.equal(item.spec.model, null, `${item.kind} 不得在降级后重新带入旧 spec.model`);
    assert.equal(item.spec.effort, null, `${item.kind} 不得在降级后重新带入旧 spec.effort`);
    const resolved = resolveRedTeamCandidates(repo, {
      host: item.spec.host,
      provider: item.spec.provider,
      model: item.spec.model || undefined,
      effort: item.spec.effort || undefined,
      env: cleanEnv,
    });
    assert.notEqual(resolved.candidates[0].model, "o3");
    assert.notEqual(resolved.candidates[0].model, "gpt-6.3-astra");
    assert.equal(resolved.candidates[0].effort, null);
  }

  // 6. CLI `--help` 与 `--effort` 命令行覆写验证（含 P1-1 真子进程降级不串台与 loop --help）
  const helpOut = spawnSync(process.execPath, [CLI, "red-team", "--help"], { encoding: "utf8", env: stubEnv });
  assert.equal(helpOut.status, 0);
  assert.match(helpOut.stdout, /--effort <level>/);
  assert.match(helpOut.stdout, /red_team\.by_host\.<host>\.\{model,effort\}/);

  const loopHelpOut = spawnSync(process.execPath, [CLI, "loop", "--help"], { encoding: "utf8", env: stubEnv });
  assert.equal(loopHelpOut.status, 0);
  assert.match(loopHelpOut.stdout, /--effort <level>/);

  const cliRes = spawnSync(
    process.execPath,
    [CLI, "red-team", "--target", repo, "--host", "claude", "--headless", "--effort", "high", "--json", "CLI effort override"],
    { encoding: "utf8", env: stubEnv },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const cliJson = JSON.parse(cliRes.stdout);
  assert.equal(cliJson.model, "gpt-6.3-astra");
  assert.equal(cliJson.effort, "high");

  const cliFallbackRes = spawnSync(
    process.execPath,
    [
      CLI,
      "red-team",
      "--target",
      repo,
      "--host",
      "claude",
      "--headless",
      "--model",
      "o3",
      "--effort",
      "medium",
      "--json",
      "CLI fallback isolation",
    ],
    { encoding: "utf8", env: { ...stubEnv, STUB_CODEX_MODEL_FAIL: "1" } },
  );
  assert.equal(cliFallbackRes.status, 0, cliFallbackRes.stderr);
  const cliFallbackJson = JSON.parse(cliFallbackRes.stdout);
  assert.equal(cliFallbackJson.provider, "claude");
  assert.equal(cliFallbackJson.fallbackUsed, true);
  assert.notEqual(cliFallbackJson.model, "o3");
  assert.equal(cliFallbackJson.effort, null);
});

test("M2a 异步红队 `list`/`ls`/`help` 纯只读查询与未知子命令防落穿护栏", async (t) => {
  const repo = makeTempDir(t, "flower-m2a-rt-list-guard-");
  initGitRepo(repo);
  const stubDir = makeTempDir(t, "flower-m2a-rt-guard-stubs-");
  const { codexStub, claudeStub, recordFile } = createProviderStubs(stubDir);
  const baseEnv = {
    ...process.env,
    FLOWER_NO_TELEMETRY: "1",
    FLOWER_NO_UPDATE_CHECK: "1",
    FLOWER_NO_AUTO_INSTALL_HC: "1",
    FLOWER_CHANNEL_DISABLE_HC: "1",
  };

  // 1. 空仓库只读查询：返回空列表且绝不创建 .trellis/.runtime/
  const emptyList = listRedTeamJobs(repo);
  assert.equal(emptyList.total, 0);
  assert.equal(emptyList.activeCount, 0);
  assert.deepEqual(emptyList.jobs, []);
  assert.equal(fs.existsSync(path.join(repo, ".trellis", ".runtime")), false);

  const emptyCli = spawnSync(
    process.execPath,
    [CLI, "red-team", "list", "--target", repo],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(emptyCli.status, 0, emptyCli.stderr);
  assert.match(emptyCli.stdout, /暂无异步红队作业记录/);
  assert.equal(fs.existsSync(path.join(repo, ".trellis", ".runtime")), false);

  // 2. 构造多条作业：活跃作业（当前进程 PID）、已完结作业、僵尸运行态（已退出的 PID）与非法软链目录
  const nowMs = Date.now();
  const doneJob = await startRedTeamJob(repo, {
    jobId: "rt-list-done",
    mode: "diff",
    host: "claude",
    provider: "codex",
    prompt: "done job",
    env: baseEnv,
    bootWaitMs: 0,
    spawnWorker: async () => ({ pid: process.pid }),
  });
  const doneFile = path.join(repo, ".trellis", ".runtime", "red-team", "jobs", doneJob.jobId, "job.json");
  const doneRaw = JSON.parse(fs.readFileSync(doneFile, "utf8"));
  writeRedTeamJobRecord(doneFile, {
    ...doneRaw,
    status: "completed",
    startedAt: new Date(nowMs - 300_000).toISOString(),
    finishedAt: new Date(nowMs - 225_000).toISOString(),
    toolCount: 8,
    result: { ok: true, exitCode: 0, verdict: "PASS", output: "VERDICT: PASS" },
  });

  const staleJob = await startRedTeamJob(repo, {
    jobId: "rt-list-stale",
    mode: "design",
    host: "claude",
    provider: "codex",
    prompt: "stale job",
    env: baseEnv,
    bootWaitMs: 0,
    spawnWorker: async () => ({ pid: process.pid }),
  });
  const staleFile = path.join(repo, ".trellis", ".runtime", "red-team", "jobs", staleJob.jobId, "job.json");
  const staleRaw = JSON.parse(fs.readFileSync(staleFile, "utf8"));
  writeRedTeamJobRecord(staleFile, {
    ...staleRaw,
    status: "running",
    pid: 99999999,
    startedAt: new Date(nowMs - 20_000).toISOString(),
    lastActivityAt: new Date(nowMs - 15_000).toISOString(),
  });
  const staleDiskBefore = fs.readFileSync(staleFile, "utf8");

  const liveJob = await startRedTeamJob(repo, {
    jobId: "rt-list-live",
    mode: "diff",
    host: "claude",
    provider: "codex",
    model: "gpt-5.4",
    effort: "high",
    prompt: "live job",
    env: baseEnv,
    bootWaitMs: 0,
    spawnWorker: async () => ({ pid: process.pid }),
  });
  const liveFile = path.join(repo, ".trellis", ".runtime", "red-team", "jobs", liveJob.jobId, "job.json");
  const liveRaw = JSON.parse(fs.readFileSync(liveFile, "utf8"));
  writeRedTeamJobRecord(liveFile, {
    ...liveRaw,
    status: "running",
    pid: process.pid,
    startedAt: new Date(nowMs - 50_000).toISOString(),
    lastActivityAt: new Date(nowMs - 1_000).toISOString(),
    toolCount: 3,
  });

  // 植入软链目录（Windows 无 symlink 权限时容错跳过）
  const jobsRoot = path.join(repo, ".trellis", ".runtime", "red-team", "jobs");
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-m2a-outside-job-"));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outsideDir, "job.json"), JSON.stringify({ jobId: "rt-evil", status: "running" }), "utf8");
  try {
    fs.symlinkSync(outsideDir, path.join(jobsRoot, "rt-symlink-escape"), process.platform === "win32" ? "junction" : "dir");
  } catch {
    // 无软链权限的环境跳过软链注入
  }

  // 3. 排序、僵尸纯内存推演（零写盘）与筛选参数验证
  const listed = listRedTeamJobs(repo);
  assert.equal(listed.total, 3);
  assert.equal(listed.activeCount, 1);
  assert.equal(listed.lastJobId, "rt-list-live");
  assert.deepEqual(
    listed.jobs.map((j) => j.jobId),
    ["rt-list-live", "rt-list-stale", "rt-list-done"],
    "活跃作业应置顶，其余按启动时间倒序，并跳过软链目录",
  );
  assert.equal(listed.jobs[0].isLast, true);
  assert.equal(listed.jobs[0].done, false);
  assert.equal(listed.jobs[1].status, "failed");
  assert.equal(listed.jobs[1].staleWorker, true);
  assert.equal(listed.jobs[1].done, true);
  assert.equal(fs.readFileSync(staleFile, "utf8"), staleDiskBefore, "listRedTeamJobs 必须纯只读，不得改写磁盘 job.json");

  const activeOnly = listRedTeamJobs(repo, { activeOnly: true });
  assert.deepEqual(activeOnly.jobs.map((j) => j.jobId), ["rt-list-live"]);

  const limited = listRedTeamJobs(repo, { limit: 2 });
  assert.equal(limited.showing, 2);
  assert.equal(limited.truncated, true);

  // 4. CLI `list` / `ls` / 前置 `--target` / 参数校验
  const cliListJson = spawnSync(
    process.execPath,
    [CLI, "red-team", "--target", repo, "ls", "--json"],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(cliListJson.status, 0, cliListJson.stderr);
  const parsedList = JSON.parse(cliListJson.stdout);
  assert.equal(parsedList.total, 3);
  assert.equal(parsedList.activeCount, 1);

  const cliListText = spawnSync(
    process.execPath,
    [CLI, "red-team", "list", "--target", repo, "--limit", "1"],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(cliListText.status, 0, cliListText.stderr);
  assert.match(cliListText.stdout, /作业列表（共 3 条，活跃 1 条，仅显示前 1 条，去掉 --limit 并使用 --all 查看全部/);
  assert.match(cliListText.stdout, /\* rt-list-live\s+\[RUNNING\]/);

  const badListPos = spawnSync(
    process.execPath,
    [CLI, "red-team", "list", "extra-arg", "--target", repo],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(badListPos.status, 1);
  assert.match(badListPos.stderr, /子命令 list 不接受位置参数/);

  const badListLimit = spawnSync(
    process.execPath,
    [CLI, "red-team", "list", "--limit", "0", "--target", repo],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(badListLimit.status, 1);
  assert.match(badListLimit.stderr, /--limit 必须为正整数/);

  for (const badListFlags of [
    ["red-team", "list", "--screen", "--target", repo],
    ["red-team", "list", "--timeout", "30", "--target", repo],
    ["red-team", "list", "--target", repo, "--lines", "--json"],
  ]) {
    const res = spawnSync(process.execPath, [CLI, ...badListFlags], { encoding: "utf8", env: baseEnv });
    assert.equal(res.status, 1, badListFlags.join(" "));
    assert.match(res.stderr, /子命令 list 不支持参数/, badListFlags.join(" "));
  }

  const badStatusActive = spawnSync(
    process.execPath,
    [CLI, "red-team", "status", "--active", "--target", repo],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(badStatusActive.status, 1);
  assert.match(badStatusActive.stderr, /子命令 status 不支持参数 --active/);

  // 4b. P1-5 回归：非法 --provider 启动前即拦截，不遗留 starting/pid=null 孤儿目录也不覆写 last-job.json；
  //     历史遗留超宽限期的无 PID starting 记录由 listRedTeamJobs 纯内存判失效且不写盘。
  const jobsBeforeInvalidStart = fs.readdirSync(jobsRoot).sort();
  await assert.rejects(
    () => startRedTeamJob(repo, { provider: "codxe", prompt: "invalid provider", env: baseEnv }),
    /不支持的红队 Provider:codxe/,
  );
  assert.deepEqual(fs.readdirSync(jobsRoot).sort(), jobsBeforeInvalidStart, "非法 provider 失败绝不可遗留孤儿作业目录");
  assert.equal(listRedTeamJobs(repo).lastJobId, "rt-list-live", "非法 provider 失败绝不可覆写 last-job.json");

  const orphanNoPidDir = path.join(jobsRoot, "rt-orphan-nopid");
  fs.mkdirSync(orphanNoPidDir, { recursive: true });
  const orphanNoPidFile = path.join(orphanNoPidDir, "job.json");
  const orphanPayload = `${JSON.stringify({
    schemaVersion: 1,
    jobId: "rt-orphan-nopid",
    projectRoot: repo,
    status: "starting",
    mode: "diff",
    host: "claude",
    provider: "codex",
    pid: null,
    startedAt: new Date(Date.now() - 15_000).toISOString(),
    lastActivityAt: new Date(Date.now() - 15_000).toISOString(),
  }, null, 2)}\n`;
  fs.writeFileSync(orphanNoPidFile, orphanPayload, "utf8");
  const listWithOrphan = listRedTeamJobs(repo);
  assert.equal(listWithOrphan.activeCount, 1, "超宽限期无 PID 的 starting 记录不得计入 activeCount");
  const orphanEntry = listWithOrphan.jobs.find((j) => j.jobId === "rt-orphan-nopid");
  assert.equal(orphanEntry?.status, "failed");
  assert.equal(orphanEntry?.staleWorker, true);
  assert.equal(orphanEntry?.done, true);
  assert.equal(fs.readFileSync(orphanNoPidFile, "utf8"), orphanPayload, "无 PID 孤儿判失效必须纯只读零写盘");
  fs.rmSync(orphanNoPidDir, { recursive: true, force: true });

  // 4c. P1-4 回归：损坏的 job.json 必须 fail-closed 抛错，绝不静默吞掉并返回 exit 0。
  const corruptDir = path.join(jobsRoot, "rt-corrupt-json");
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, "job.json"), "{broken json", "utf8");
  assert.throws(() => listRedTeamJobs(repo), SyntaxError);
  const corruptCli = spawnSync(
    process.execPath,
    [CLI, "red-team", "list", "--target", repo],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(corruptCli.status, 1);
  fs.rmSync(corruptDir, { recursive: true, force: true });

  // 5. 防落穿护栏：使用离线 Provider 替身，验证未知子命令绝不拉起底层红队进程（recordFile 零写入）
  const guardEnv = {
    ...baseEnv,
    FLOWER_CHANNEL_CODEX_BIN: codexStub,
    FLOWER_CHANNEL_CLAUDE_BIN: claudeStub,
    STUB_RECORD_FILE: recordFile,
  };

  for (const badArgs of [
    ["red-team", "jobs"],
    ["red-team", "cancel", "rt-1"],
    ["red-team", "staus"],
    ["red-team", "staus", "--json"],
    ["red-team", "recvoer", "last", "--headless"],
    ["red-team", "recvoer", "--headless"],
    ["red-team", "recvoer", "--model", "o3"],
    ["red-team", "--target", repo, "jobs"],
    ["red-team", "design"],
    ["red-team", "diff", "Audit auth"],
  ]) {
    const res = spawnSync(process.execPath, [CLI, ...badArgs], {
      cwd: repo,
      encoding: "utf8",
      env: guardEnv,
    });
    assert.equal(res.status, 1, `${badArgs.join(" ")} 必须拒绝而非当成 prompt 启动审查`);
    assert.match(res.stderr, /未知 red-team 子命令/, badArgs.join(" "));
    if (badArgs.includes("design") || badArgs.includes("diff")) {
      assert.match(res.stderr, /--mode (design|diff)/, badArgs.join(" "));
    }
    assert.equal(fs.existsSync(recordFile), false, `${badArgs.join(" ")} 绝不能真正拉起底层红队进程`);
  }

  // `ftl red-team help` 同样退出 0 且不拉起底层进程
  const helpCmd = spawnSync(process.execPath, [CLI, "red-team", "help"], {
    cwd: repo,
    encoding: "utf8",
    env: guardEnv,
  });
  assert.equal(helpCmd.status, 0, helpCmd.stderr);
  assert.match(helpCmd.stdout, /ftl red-team list/);
  assert.equal(fs.existsSync(recordFile), false);

  // 5b. P1-3 回归：显式携带同步选项的单词提示词、普通英文多词提示词与 `--` 分隔均正常放行
  const auditWithFlag = spawnSync(
    process.execPath,
    [CLI, "red-team", "Audit", "--mode", "diff", "--target", repo, "--host", "claude", "--headless", "--json"],
    { cwd: repo, encoding: "utf8", env: guardEnv },
  );
  assert.equal(auditWithFlag.status, 0, auditWithFlag.stderr);
  assert.equal(JSON.parse(auditWithFlag.stdout).verdict, "PASS");

  const multiWordPrompt = spawnSync(
    process.execPath,
    [CLI, "red-team", "Check", "authentication", "changes"],
    { cwd: repo, encoding: "utf8", env: guardEnv },
  );
  assert.equal(multiWordPrompt.status, 0, multiWordPrompt.stderr);
  assert.match(multiWordPrompt.stdout, /VERDICT: PASS/);

  // 显式使用 `--` 分隔单词提示词仍可正常同步直跑（保持向后兼容与逃生通道）
  const escapedRun = spawnSync(
    process.execPath,
    [CLI, "red-team", "--target", repo, "--host", "claude", "--headless", "--json", "--", "list"],
    { cwd: repo, encoding: "utf8", env: guardEnv },
  );
  assert.equal(escapedRun.status, 0, escapedRun.stderr);
  assert.equal(JSON.parse(escapedRun.stdout).verdict, "PASS");
  assert.equal(fs.existsSync(recordFile), true);
});

test("M2a 跨 PGID 与会话级进程树防泄漏：快照拓扑保护、hcKill 前后清扫、killProcessTree 与无头退出回收", async (t) => {
  // 1. 纯逻辑拓扑测试：覆盖跨 PGID MCP 子树、已收养同会话孤儿、严格保护自身与祖先进程组/会话。
  const fakeRows = [
    { pid: 100, ppid: 1, pgid: 100, sid: 100 }, // 宿主祖先
    { pid: 200, ppid: 100, pgid: 100, sid: 100 }, // 当前进程 selfPid
    { pid: 262, ppid: 1, pgid: 262, sid: 262 }, // systemd --user subreaper
    { pid: 500, ppid: 200, pgid: 500, sid: 500 }, // codex 根进程（独立会话首领）
    { pid: 501, ppid: 500, pgid: 500, sid: 500 }, // 同 PGID 普通子进程
    { pid: 510, ppid: 500, pgid: 510, sid: 500 }, // 跨 PGID 的 MCP npm exec
    { pid: 511, ppid: 510, pgid: 510, sid: 500 }, // MCP sh
    { pid: 512, ppid: 511, pgid: 510, sid: 500 }, // MCP node
    { pid: 520, ppid: 262, pgid: 520, sid: 500 }, // 已被 systemd --user 收养的同会话孤儿
    { pid: 900, ppid: 262, pgid: 900, sid: 900 }, // 无关后台进程
  ];
  const snapLive = captureProcessTree(500, {
    platform: "linux",
    selfPid: 200,
    includeSession: true,
    processRows: fakeRows,
  });
  assert.deepEqual([...snapLive.pids].sort((a, b) => a - b), [500, 501, 510, 511, 512, 520]);
  assert.equal(snapLive.pids.includes(200), false);
  assert.equal(snapLive.pids.includes(100), false);
  assert.equal(snapLive.pids.includes(262), false);
  assert.equal(snapLive.pids.includes(900), false);
  assert.equal(snapLive.pgids[snapLive.pgids.length - 1], 500, "根 PGID 必须排在子 PGID 之后发信号");
  assert.deepEqual([...snapLive.pgids].sort((a, b) => a - b), [500, 510, 520]);

  // 1b. 根进程已退出的场景（仅剩被 systemd --user 收养的同会话孤儿）：includeSession 必须精准找回且不误伤无关进程。
  const postExitRows = fakeRows.filter((r) => r.pid !== 500 && r.pid !== 501);
  const snapAfterExit = captureProcessTree(500, {
    platform: "linux",
    selfPid: 200,
    includeSession: true,
    processRows: postExitRows,
  });
  assert.deepEqual([...snapAfterExit.pids].sort((a, b) => a - b), [510, 511, 512, 520]);
  assert.deepEqual([...snapAfterExit.pgids].sort((a, b) => a - b), [510, 520]);

  // 1c. 非 detached 子进程与自身共享 PGID/SID 时，绝不能把自身 PGID/SID 纳入待杀集合。
  const sharedPgRows = [
    { pid: 100, ppid: 1, pgid: 100, sid: 100 },
    { pid: 200, ppid: 100, pgid: 100, sid: 100 },
    { pid: 250, ppid: 200, pgid: 100, sid: 100 },
    { pid: 260, ppid: 250, pgid: 260, sid: 100 },
    { pid: 270, ppid: 100, pgid: 100, sid: 100 }, // 宿主其他同组兄弟进程
  ];
  const snapShared = captureProcessTree(250, {
    platform: "linux",
    selfPid: 200,
    includeSession: false,
    processRows: sharedPgRows,
  });
  assert.deepEqual([...snapShared.pids].sort((a, b) => a - b), [250, 260]);
  assert.deepEqual(snapShared.pgids, [260]);
  assert.deepEqual(snapShared.sessionIds, []);

  // 1d. P1-1 回归：非组长进程落在外部其他进程的 PGID 中时（如 PID 复用落入无关应用进程组），
  //     绝不可反推展开外部组长 490 及其兄弟进程 501。
  const externalPgRows = [
    { pid: 100, ppid: 1, pgid: 100, sid: 100 },
    { pid: 200, ppid: 100, pgid: 100, sid: 100 },
    { pid: 490, ppid: 1, pgid: 490, sid: 490 },
    { pid: 500, ppid: 490, pgid: 490, sid: 490 },
    { pid: 501, ppid: 490, pgid: 490, sid: 490 },
  ];
  const snapExternalPg = captureProcessTree(500, {
    platform: "linux",
    selfPid: 200,
    includeSession: false,
    processRows: externalPgRows,
  });
  assert.deepEqual(snapExternalPg.pids, [500]);
  assert.deepEqual(snapExternalPg.pgids, []);
  assert.equal(snapExternalPg.pids.includes(490), false);
  assert.equal(snapExternalPg.pids.includes(501), false);

  // 1e. Round 2 P1-1 回归：中间启动器 510 派生独立 SID 子进程 520 后先退出，
  //     基于 previousSnapshot 刷新必须保留仍存活的 520，同时自然淘汰已退出的 510 与短命会话 530。
  const round2Step1 = [
    { pid: 100, ppid: 1, pgid: 100, sid: 100 },
    { pid: 200, ppid: 100, pgid: 100, sid: 100 },
    { pid: 262, ppid: 1, pgid: 262, sid: 262 },
    { pid: 500, ppid: 200, pgid: 500, sid: 500 },
    { pid: 510, ppid: 500, pgid: 510, sid: 500 }, // 中间启动器
    { pid: 520, ppid: 510, pgid: 520, sid: 520 }, // 独立 SID 后台 MCP
    { pid: 530, ppid: 500, pgid: 530, sid: 530 }, // 短命独立 SID 工具
  ];
  const r2Snap1 = captureProcessTree(500, {
    platform: "linux",
    selfPid: 200,
    includeSession: true,
    processRows: round2Step1,
  });
  assert.deepEqual([...r2Snap1.pids].sort((a, b) => a - b), [500, 510, 520, 530]);
  assert.deepEqual([...r2Snap1.sessionIds].sort((a, b) => a - b), [500, 520, 530]);

  const round2Step2 = [
    { pid: 100, ppid: 1, pgid: 100, sid: 100 },
    { pid: 200, ppid: 100, pgid: 100, sid: 100 },
    { pid: 262, ppid: 1, pgid: 262, sid: 262 },
    { pid: 500, ppid: 200, pgid: 500, sid: 500 },
    { pid: 520, ppid: 262, pgid: 520, sid: 520 }, // 510 与 530 已退出，520 被 262 收养仍存活
  ];
  const r2Snap2 = captureProcessTree(500, {
    platform: "linux",
    selfPid: 200,
    includeSession: true,
    previousSnapshot: r2Snap1,
    processRows: round2Step2,
  });
  assert.deepEqual([...r2Snap2.pids].sort((a, b) => a - b), [500, 520]);
  assert.deepEqual([...r2Snap2.sessionIds].sort((a, b) => a - b), [500, 520]);

  // 1f. Round 2 P1-2 回归：Windows worker PID 归属校验走 PowerShell CIM 且查询失败 fail-closed，绝不盲放行。
  assert.equal(
    isOwnedRedTeamWorkerPid(4321, "rt-win-1", "C:\\Repo\\.trellis\\.runtime\\red-team\\jobs\\rt-win-1", {
      platform: "win32",
      spawnSyncImpl: () => ({
        status: 0,
        stdout: "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Repo\\src\\core\\channel\\red-team-worker.js\" \"C:\\Repo\\.trellis\\.runtime\\red-team\\jobs\\rt-win-1\"\r\n",
      }),
    }),
    true,
  );
  assert.equal(
    isOwnedRedTeamWorkerPid(4321, "rt-win-1", "C:\\Repo\\.trellis\\.runtime\\red-team\\jobs\\rt-win-1", {
      platform: "win32",
      spawnSyncImpl: () => ({ status: 0, stdout: "\"C:\\Windows\\System32\\notepad.exe\"\r\n" }),
    }),
    false,
  );
  assert.equal(
    isOwnedRedTeamWorkerPid(4321, "rt-win-1", "C:\\Repo\\.trellis\\.runtime\\red-team\\jobs\\rt-win-1", {
      platform: "win32",
      spawnSyncImpl: () => ({ status: 1, stdout: "", error: new Error("powershell unavailable") }),
    }),
    false,
  );

  // 2. hcKill 前后清扫时序：先 hc get 拿根 PID -> captureProcessTree -> hc kill -> sweepProcessTreeSync。
  const hcBin = path.join(makeTempDir(t, "ft-hckill-bin-"), "hc");
  fs.writeFileSync(hcBin, "", "utf8");
  const events = [];
  const mockKillSpawn = (_bin, args) => {
    events.push(`hc:${args[0]}`);
    if (args[0] === "get") {
      return { status: 0, stdout: JSON.stringify({ name: "ft-rt-leak", state: "live", pid: 7777 }), stderr: "" };
    }
    if (args[0] === "kill") {
      return { status: 0, stdout: JSON.stringify({ name: "ft-rt-leak", state: "finished" }), stderr: "" };
    }
    return { status: 0, stdout: "{}", stderr: "" };
  };
  const mockSnap = { rootPid: 7777, includeSession: true, entries: [{ pid: 7788, pgid: 7788, sid: 7777 }], pids: [7788], pgids: [7788], sessionIds: [7777] };
  const killRes = hcKill("ft-rt-leak", {
    env: { FLOWER_HC_BIN: hcBin },
    platform: "linux",
    spawnSyncImpl: mockKillSpawn,
    processTreeImpl: {
      captureProcessTree: (pid, opts) => {
        events.push(`capture:${pid}:${Boolean(opts?.includeSession)}`);
        return mockSnap;
      },
      sweepProcessTreeSync: (snap, opts) => {
        events.push(`sweep:${snap.rootPid}:${opts?.graceMs}`);
        return true;
      },
    },
  });
  assert.equal(killRes.state, "finished");
  assert.deepEqual(events, ["hc:get", "capture:7777:true", "hc:kill", "sweep:7777:200"]);

  // 2b. 终端已提前退出且被 hc 移除时，只要调用方留存了 rootPid，ignoreMissing 路径仍必须清扫残留孤儿。
  const missingEvents = [];
  const missingRes = hcKill("ft-rt-gone", {
    ignoreMissing: true,
    rootPid: 8888,
    graceMs: 0,
    env: { FLOWER_HC_BIN: hcBin },
    platform: "linux",
    spawnSyncImpl: (_bin, args) => {
      missingEvents.push(`hc:${args[0]}`);
      return { status: 1, stdout: "", stderr: JSON.stringify({ error: { message: "terminal not found" } }) };
    },
    processTreeImpl: {
      captureProcessTree: (pid) => {
        missingEvents.push(`capture:${pid}`);
        return { rootPid: pid, includeSession: true, entries: [], pids: [], pgids: [], sessionIds: [pid] };
      },
      sweepProcessTreeSync: (snap, opts) => {
        missingEvents.push(`sweep:${snap.rootPid}:${opts?.graceMs}`);
        return true;
      },
    },
  });
  assert.equal(missingRes, null);
  assert.deepEqual(missingEvents, ["hc:get", "capture:8888", "hc:kill", "sweep:8888:0"]);

  // 2c. P1-4 回归：`hc get` 已取得本地归属快照后若 `hc kill` 遇守护进程 IPC 超时，
  //     仍必须执行本地进程树清扫兜底并透传错误；远端目标（`machine/t7`）则严禁扫描或清扫本机 PID。
  const ipcEvents = [];
  assert.throws(
    () => hcKill("ft-rt-timeout", {
      env: { FLOWER_HC_BIN: hcBin },
      platform: "linux",
      spawnSyncImpl: (_bin, args) => {
        ipcEvents.push(`hc:${args[0]}`);
        if (args[0] === "get") {
          return { status: 0, stdout: JSON.stringify({ name: "ft-rt-timeout", state: "live", pid: 9999 }), stderr: "" };
        }
        return { status: null, error: new Error("ETIMEDOUT"), stdout: "", stderr: "" };
      },
      processTreeImpl: {
        captureProcessTree: (pid) => {
          ipcEvents.push(`capture:${pid}`);
          return { rootPid: pid, includeSession: true, entries: [{ pid: 9999, pgid: 9999, sid: 9999 }], pids: [9999], pgids: [9999], sessionIds: [9999] };
        },
        sweepProcessTreeSync: (snap) => {
          ipcEvents.push(`sweep:${snap.rootPid}`);
          return true;
        },
      },
    }),
    /ETIMEDOUT/,
  );
  assert.deepEqual(ipcEvents, ["hc:get", "capture:9999", "hc:kill", "sweep:9999"]);

  const remoteEvents = [];
  const remoteRes = hcKill("remote-box/t7", {
    env: { FLOWER_HC_BIN: hcBin },
    platform: "linux",
    spawnSyncImpl: (_bin, args) => {
      remoteEvents.push(`hc:${args[0]}`);
      return { status: 0, stdout: JSON.stringify({ name: "remote-box/t7", state: "finished", pid: 42 }), stderr: "" };
    },
    processTreeImpl: {
      captureProcessTree: () => {
        remoteEvents.push("capture");
        return null;
      },
      sweepProcessTreeSync: () => {
        remoteEvents.push("sweep");
        return false;
      },
    },
  });
  assert.equal(remoteRes.state, "finished");
  assert.deepEqual(remoteEvents, ["hc:kill"]);

  // 3. 真实 POSIX 子进程回归（跳过 Windows）：验证跨 PGID 孤儿在 killProcessTree / headless 正常退出 / stderr 占管场景下零泄漏。
  if (process.platform === "win32") return;

  const tmp = makeTempDir(t, "ft-leak-real-");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  const waitForPidFile = async (file, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, "utf8").trim();
        if (raw) return JSON.parse(raw);
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`等待 PID 文件超时:${file}`);
  };

  // 3a. detached 父进程通过 bash -m 在同会话新建独立 PGID（模拟 Codex setpgid 启动 MCP），再派生孙进程；
  //     killProcessTree 必须将父进程、独立 PGID 子进程与孙进程全部清零。
  const treePidFile = path.join(tmp, "tree-pids.json");
  const treeParent = spawn(
    process.execPath,
    [
      "-e",
      `const { spawn } = require("node:child_process");
       const fs = require("node:fs");
       // 新建独立 PGID 子树（detached: true 创建独立会话与 PGID，验证跨 PGID + 跨 SID 后代遍历）
       const sub = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { detached: true, stdio: "ignore" });
       fs.writeFileSync(${JSON.stringify(treePidFile)}, JSON.stringify({ parent: process.pid, sub: sub.pid }));
       setInterval(() => {}, 10000);`,
    ],
    { detached: true, stdio: "ignore" },
  );
  t.after(() => {
    try { killProcessTreeSync(treeParent.pid, { includeSession: true }); } catch {}
    if (fs.existsSync(treePidFile)) {
      try {
        const p = JSON.parse(fs.readFileSync(treePidFile, "utf8"));
        if (p?.sub) killProcessTreeSync(p.sub, { includeSession: true });
      } catch {}
    }
  });
  const treePids = await waitForPidFile(treePidFile);
  assert.equal(isPidAlive(treePids.parent), true);
  assert.equal(isPidAlive(treePids.sub), true);
  await killProcessTree(treePids.parent, { graceMs: 150, includeSession: true });
  assert.equal(isPidAlive(treePids.parent), false, "根进程应被回收");
  assert.equal(isPidAlive(treePids.sub), false, "跨 PGID 后代进程绝不能逃逸残留");

  // 3b. 无头正常退出（含独立 PGID 同会话孤儿 + 继承 stderr 管道占管）：
  //     利用 bash -m（job control 为后台任务独立 setpgid 但保持同 SID，与 Codex 启动 stdio MCP 的行为一致）。
  const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;
  if (hasBash) {
    for (const holdStderr of [false, true]) {
      const orphanPidFile = path.join(tmp, `orphan-${holdStderr ? "stderr" : "quiet"}.json`);
      const stubScript = path.join(tmp, `codex-orphan-${holdStderr ? "stderr" : "quiet"}.mjs`);
      // 注意：用 bash -m 启动跨 PGID 后台子进程，使其忽略 stdin EOF 持续存活；
      // 主桩进程输出 VERDICT: PASS 后立刻自然 exit 0。
      const bashBody = holdStderr
        ? `node -e 'process.stdin.resume(); setInterval(() => {}, 10000);' </dev/null >/dev/null & echo $!`
        : `node -e 'process.stdin.resume(); setInterval(() => {}, 10000);' </dev/null >/dev/null 2>/dev/null & echo $!`;
      fs.writeFileSync(
        stubScript,
        `import { spawnSync } from "node:child_process";
import fs from "node:fs";
const out = spawnSync("bash", ["-m", "-c", ${JSON.stringify(bashBody)}], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", ${holdStderr ? '"inherit"' : '"ignore"'}],
});
const orphanPid = Number.parseInt(String(out.stdout || "").trim().split(/\\s+/).pop(), 10);
fs.writeFileSync(${JSON.stringify(orphanPidFile)}, JSON.stringify({ stubPid: process.pid, orphanPid }));
console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-orphan-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK\\nVERDICT: PASS" } }));
process.exit(0);
`,
        "utf8",
      );
      t.after(() => {
        if (fs.existsSync(orphanPidFile)) {
          try {
            const info = JSON.parse(fs.readFileSync(orphanPidFile, "utf8"));
            if (Number.isInteger(info?.orphanPid)) process.kill(info.orphanPid, "SIGKILL");
          } catch {}
        }
      });

      const started = Date.now();
      const res = await runHeadlessTurn({
        provider: "codex",
        cwd: repo,
        prompt: "Check orphan cleanup",
        readOnly: true,
        stallTimeoutSec: 5,
        hardTimeoutSec: 8,
        env: {
          ...process.env,
          FLOWER_CHANNEL_CODEX_BIN: stubScript,
        },
      });
      const elapsedMs = Date.now() - started;
      assert.equal(res.exitCode, 0, `holdStderr=${holdStderr} 应正常退出: ${res.error}`);
      assert.match(res.output, /VERDICT: PASS/);
      assert.ok(elapsedMs < 3500, `holdStderr=${holdStderr} 不得被孤儿拖入超时（实际 ${elapsedMs}ms）`);

      const info = JSON.parse(fs.readFileSync(orphanPidFile, "utf8"));
      assert.ok(Number.isInteger(info.orphanPid) && info.orphanPid > 1);
      assert.equal(
        isPidAlive(info.orphanPid),
        false,
        `holdStderr=${holdStderr} 退出后跨 PGID 同会话孤儿（pid=${info.orphanPid}）必须已关闭`,
      );
    }
  }

  // 3c. P1-3 & Round 2 P1-1 回归：无头 Provider 经中间启动器派生跨 SID（detached: true）MCP 孙进程，
  //     中间启动器立刻退出且 Provider 跨过 1.5s 快照刷新周期后自然退出，收尾仍必须将其清零。
  const crossSidPidFile = path.join(tmp, "cross-sid-orphan.json");
  const crossSidStub = path.join(tmp, "codex-cross-sid.mjs");
  fs.writeFileSync(
    crossSidStub,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const pidFile = ${JSON.stringify(crossSidPidFile)};
const launcher = spawn(
  process.execPath,
  [
    "-e",
    \`const { spawn } = require("node:child_process");
     const fs = require("node:fs");
     const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { detached: true, stdio: "ignore" });
     child.unref();
     fs.writeFileSync(${JSON.stringify(crossSidPidFile)}, JSON.stringify({ launcherPid: process.pid, childPid: child.pid }));
     // 等待主桩发出首行触发采集后立即退出，使 child 在刷新周期前被 subreaper 收养
     setTimeout(() => process.exit(0), 250);\`,
  ],
  { stdio: "ignore" },
);
launcher.unref();
const waitSpawn = setInterval(() => {
  if (!fs.existsSync(pidFile)) return;
  clearInterval(waitSpawn);
  console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-cross-sid-1" }));
  setTimeout(() => {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK\\nVERDICT: PASS" } }));
    process.exit(0);
  }, 1850);
}, 20);
`,
    "utf8",
  );
  t.after(() => {
    if (fs.existsSync(crossSidPidFile)) {
      try {
        const p = JSON.parse(fs.readFileSync(crossSidPidFile, "utf8"));
        if (Number.isInteger(p?.childPid)) killProcessTreeSync(p.childPid, { includeSession: true });
      } catch {}
    }
  });
  const crossSidRes = await runHeadlessTurn({
    provider: "codex",
    cwd: repo,
    prompt: "Check cross-SID normal exit cleanup across refresh cycle",
    readOnly: true,
    stallTimeoutSec: 6,
    hardTimeoutSec: 10,
    env: { ...process.env, FLOWER_CHANNEL_CODEX_BIN: crossSidStub },
  });
  assert.equal(crossSidRes.exitCode, 0, crossSidRes.error);
  const crossSidInfo = JSON.parse(fs.readFileSync(crossSidPidFile, "utf8"));
  assert.equal(isPidAlive(crossSidInfo.childPid), false, "跨 1.5s 刷新周期且中间启动器先退后，跨 SID 孤儿仍必须清扫干净");

  // 3d. P1-2 回归：无头超时时主 Provider 收到 SIGTERM 秒退，而跨 SID 子进程故意忽略 SIGTERM 且不继承管道；
  //     `runHeadlessTurn` 必须等待异步宽限 + SIGKILL 完成后再 resolve，绝不可在强杀前提前返回。
  const timeoutRacePidFile = path.join(tmp, "timeout-race.json");
  const timeoutRaceStub = path.join(tmp, "codex-timeout-race.mjs");
  fs.writeFileSync(
    timeoutRaceStub,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const stubborn = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
  { detached: true, stdio: "ignore" },
);
stubborn.unref();
fs.writeFileSync(${JSON.stringify(timeoutRacePidFile)}, JSON.stringify({ stubPid: process.pid, stubbornPid: stubborn.pid }));
console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-timeout-race-1" }));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 10000);
`,
    "utf8",
  );
  t.after(() => {
    if (fs.existsSync(timeoutRacePidFile)) {
      try {
        const p = JSON.parse(fs.readFileSync(timeoutRacePidFile, "utf8"));
        if (Number.isInteger(p?.stubbornPid)) killProcessTreeSync(p.stubbornPid, { includeSession: true });
      } catch {}
    }
  });
  const timeoutRaceRes = await runHeadlessTurn({
    provider: "codex",
    cwd: repo,
    prompt: "Check timeout SIGKILL race",
    readOnly: true,
    stallTimeoutSec: 5,
    hardTimeoutSec: 0.35,
    env: { ...process.env, FLOWER_CHANNEL_CODEX_BIN: timeoutRaceStub },
  });
  assert.equal(timeoutRaceRes.exitCode, 124);
  const timeoutRaceInfo = JSON.parse(fs.readFileSync(timeoutRacePidFile, "utf8"));
  assert.equal(
    isPidAlive(timeoutRaceInfo.stubbornPid),
    false,
    "超时返回时忽略 SIGTERM 的跨 SID 子进程必须已被等待并强杀",
  );

  // 3e. P1-1 回归：stopRedTeamJob 对历史终态作业或 PID 已复用的无关进程严禁误杀。
  const innocent = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], {
    detached: true,
    stdio: "ignore",
  });
  t.after(() => {
    try { killProcessTreeSync(innocent.pid, { includeSession: true }); } catch {}
  });
  assert.equal(isPidAlive(innocent.pid), true);
  for (const [jobId, status] of [["rt-reused-done", "completed"], ["rt-reused-live", "running"]]) {
    const jobDir = path.join(repo, ".trellis", ".runtime", "red-team", "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    writeRedTeamJobRecord(path.join(jobDir, "job.json"), {
      schemaVersion: 1,
      jobId,
      projectRoot: repo,
      status,
      mode: "diff",
      host: "claude",
      provider: "codex",
      pid: innocent.pid,
      terminalName: null,
      startedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      finishedAt: status === "completed" ? new Date().toISOString() : null,
      result: status === "completed" ? { ok: true, exitCode: 0, verdict: "PASS" } : null,
    });
    stopRedTeamJob(repo, jobId, { reason: "reused pid check" });
    assert.equal(isPidAlive(innocent.pid), true, `status=${status} 下无关复用 PID 不得被误杀`);
    if (status === "running") {
      const evLog = fs.readFileSync(path.join(jobDir, "events.jsonl"), "utf8");
      assert.match(evLog, /worker_identity_unverified/);
    }
  }
});




