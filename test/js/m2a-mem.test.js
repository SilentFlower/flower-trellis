import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendMemoryNote,
  listProjectSessions,
  listRecentMemory,
  readProjectSession,
  searchMemory,
} from "../../src/core/mem/index.js";
import { canonicalRealpath } from "../../src/core/sync/hash.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "bin", "flower-trellis.js");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("M2a ftl mem search / recent / note 覆盖范围过滤、--since 日期过滤、Git 与双端本地会话项目隔离", (t) => {
  const project = makeTempDir(t, "flower-m2a-mem-");
  const otherProject = makeTempDir(t, "flower-m2a-mem-other-");
  const fakeSessions = makeTempDir(t, "flower-m2a-sessions-");

  fs.mkdirSync(path.join(project, ".trellis", "spec", "backend"), { recursive: true });
  fs.mkdirSync(path.join(project, ".trellis", "tasks", "12-10-auth"), { recursive: true });
  fs.writeFileSync(path.join(project, ".trellis", ".developer"), "name=alice\n", "utf8");
  fs.writeFileSync(
    path.join(project, ".trellis", "spec", "backend", "idempotency.md"),
    "# Idempotency Spec\n\n## 2026-10-01\nAll payment webhooks require deduplication key.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(project, ".trellis", "tasks", "12-10-auth", "prd.md"),
    "# Auth Refresh PRD\n\n## 2026-12-10\nRotate OAuth refresh token with single-use nonce.\n",
    "utf8",
  );

  // 1. note 追加与 search + --since 过滤
  const note = appendMemoryNote(project, {
    title: "Payment Ledger Decision",
    text: "Chose optimistic locking for payment ledger deduplication.",
    now: new Date("2026-12-15T10:00:00Z"),
  });
  assert.equal(note.path, ".trellis/workspace/alice/notes.md");

  const allHits = searchMemory(project, "deduplication");
  assert.equal(allHits.hits.length, 2);

  const sinceDec = searchMemory(project, "deduplication", { since: "2026-12-01" });
  assert.equal(sinceDec.hits.length, 1);
  assert.equal(sinceDec.hits[0].source, "workspace");

  const tasksOnly = searchMemory(project, "nonce", { scope: "tasks" });
  assert.equal(tasksOnly.hits.length, 1);
  assert.equal(tasksOnly.hits[0].source, "tasks");

  // 2. Git 提交检索 + recent 时间线
  spawnSync("git", ["init"], { cwd: project, stdio: "ignore" });
  spawnSync("git", ["config", "user.email", "a@example.com"], { cwd: project, stdio: "ignore" });
  spawnSync("git", ["config", "user.name", "Alice"], { cwd: project, stdio: "ignore" });
  spawnSync("git", ["add", "."], { cwd: project, stdio: "ignore" });
  spawnSync("git", ["commit", "-m", "feat: add payment deduplication guard"], { cwd: project, stdio: "ignore" });

  const withGit = searchMemory(project, "deduplication", { includeGit: true });
  assert.ok(withGit.hits.some((h) => h.source === "git"));

  const recent = listRecentMemory(project, { limit: 5 });
  assert.ok(recent.docs.length >= 3);
  assert.equal(recent.commits.length, 1);

  // 3. 双端本地会话 JSONL 解析与严格项目路径隔离
  const claudeDir = path.join(fakeSessions, "claude");
  const codexDir = path.join(fakeSessions, "codex");
  const realProject = canonicalRealpath(project);
  const encodedProj = realProject.replace(/[^a-zA-Z0-9]/g, "-");
  fs.mkdirSync(path.join(claudeDir, encodedProj), { recursive: true });
  fs.mkdirSync(path.join(codexDir, "2026", "12"), { recursive: true });

  fs.writeFileSync(
    path.join(claudeDir, encodedProj, "sess-1.jsonl"),
    [
      JSON.stringify({ cwd: realProject, timestamp: "2026-12-14T08:00:00Z", message: { content: [{ type: "text", text: "Decided circuit-breaker threshold is 5." }] } }),
      JSON.stringify({ cwd: otherProject, timestamp: "2026-12-14T08:01:00Z", message: { content: "OTHER_PROJECT_SECRET circuit-breaker" } }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexDir, "2026", "12", "codex-match.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: realProject } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-15T09:00:00Z", payload: { content: [{ text: "Codex confirmed circuit-breaker retry budget." }] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexDir, "2026", "12", "codex-other.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: otherProject } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-15T09:00:00Z", payload: { content: [{ text: "OTHER_CODEX_SECRET circuit-breaker" }] } }),
    ].join("\n") + "\n",
    "utf8",
  );

  const sessionHits = searchMemory(project, "circuit-breaker", {
    includeSessions: true,
    env: {
      FLOWER_MEM_CLAUDE_DIR: claudeDir,
      FLOWER_MEM_CODEX_DIR: codexDir,
    },
  });
  const sources = new Set(sessionHits.hits.map((h) => h.source));
  assert.ok(sources.has("claude-session"), "应命中 Claude 项目会话");
  assert.ok(sources.has("codex-session"), "应命中 Codex 项目会话");
  assert.equal(
    sessionHits.hits.some((h) => h.snippet.includes("OTHER_PROJECT_SECRET") || h.snippet.includes("OTHER_CODEX_SECRET")),
    false,
    "绝不能跨项目泄露其他仓库的会话记录",
  );

  // 4. 真实 CLI 进程冒烟
  const cliRes = spawnSync(
    process.execPath,
    [CLI, "mem", "search", "deduplication", "--target", project, "--json"],
    { encoding: "utf8", env: { ...process.env, FLOWER_NO_TELEMETRY: "1" }, timeout: 15_000 },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(JSON.parse(cliRes.stdout).hits.length, 2);
});

test("M2a ftl mem sessions / show 支持压缩长会话原文搜索、噪声过滤、超长 Codex 首行与 Git 开发者名兜底", (t) => {
  const project = makeTempDir(t, "flower-m2a-mem-v2-");
  const otherProject = makeTempDir(t, "flower-m2a-mem-v2-other-");
  const fakeSessions = makeTempDir(t, "flower-m2a-sessions-v2-");
  fs.mkdirSync(path.join(project, ".trellis"), { recursive: true });

  // 1. 无 `.trellis/.developer` 时，`ftl mem note` 自动回退 git config user.name。
  spawnSync("git", ["init"], { cwd: project, stdio: "ignore" });
  spawnSync("git", ["config", "user.email", "bob@example.com"], { cwd: project, stdio: "ignore" });
  spawnSync("git", ["config", "user.name", "Bob Chen"], { cwd: project, stdio: "ignore" });
  const gitNote = appendMemoryNote(project, {
    title: "Cache TTL",
    text: "Use 30m cooldown for offline update checks.",
    now: new Date("2026-12-16T08:00:00Z"),
  });
  assert.equal(gitNote.path, ".trellis/workspace/Bob-Chen/notes.md");

  // 2. 构造含压缩边界、工具噪声、developer 样板和 >20KB 首行 session_meta 的 Claude + Codex 会话。
  const claudeDir = path.join(fakeSessions, "claude");
  const codexDir = path.join(fakeSessions, "codex");
  const realProject = canonicalRealpath(project);
  const encodedProj = realProject.replace(/[^a-zA-Z0-9]/g, "-");
  fs.mkdirSync(path.join(claudeDir, encodedProj), { recursive: true });
  fs.mkdirSync(path.join(codexDir, "2026", "12"), { recursive: true });

  const claudeLines = [
    JSON.stringify({ type: "attachment", cwd: realProject, payload: { blob: "noise-sentinel" } }),
    JSON.stringify({ type: "user", isMeta: true, cwd: realProject, message: { role: "user", content: "<local-command-caveat>caveat</local-command-caveat>" } }),
    JSON.stringify({ type: "user", cwd: realProject, timestamp: "2026-12-16T08:00:00Z", message: { role: "user", content: "为什么当时选择 quorum-lease 方案？" } }),
    JSON.stringify({ type: "assistant", cwd: realProject, timestamp: "2026-12-16T08:00:10Z", message: { role: "assistant", content: [{ type: "thinking", text: "internal thinking quorum-lease" }, { type: "tool_use", name: "Bash", input: { cmd: "ls" } }, { type: "text", text: "因为 quorum-lease 避免了脑裂且零外部协调器。" }] } }),
    JSON.stringify({ type: "user", cwd: realProject, timestamp: "2026-12-16T08:00:12Z", message: { role: "user", content: [{ type: "tool_result", content: "huge tool_result quorum-lease dump" }] } }),
    JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-12-16T08:30:00Z", content: "Conversation compacted" }),
    JSON.stringify({ type: "user", isCompactSummary: true, cwd: realProject, timestamp: "2026-12-16T08:30:01Z", message: { role: "user", content: "This session is being continued... summary mentions quorum-lease and ONLY_IN_SUMMARY_TOKEN." } }),
    JSON.stringify({ type: "user", cwd: realProject, timestamp: "2026-12-16T08:35:00Z", message: { role: "user", content: "继续落地单元测试吧" } }),
    JSON.stringify({ type: "assistant", cwd: realProject, timestamp: "2026-12-16T08:35:10Z", message: { role: "assistant", content: [{ type: "text", text: "好的，马上补齐回归用例。" }] } }),
  ];
  fs.writeFileSync(path.join(claudeDir, encodedProj, "claude-compacted-1.jsonl"), `${claudeLines.join("\n")}\n`, "utf8");

  // Codex 首行超过 20 KB（模拟真实内嵌 base_instructions）+ developer/AGENTS.md 样板 + compacted 边界。
  const codexLines = [
    JSON.stringify({
      type: "session_meta",
      payload: {
        id: "01a28221-176a-7240-ae6a-83ebb2ba2824",
        cwd: realProject,
        base_instructions: "X".repeat(22_000),
      },
    }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "DEVELOPER_BOILERPLATE quorum-lease" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /tmp\nquorum-lease" }, { type: "input_text", text: "<environment_context><cwd>/tmp</cwd></environment_context>" }] } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-16T09:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "复核一下 quorum-lease 续约超时阈值" }] } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-16T09:00:05Z", payload: { type: "custom_tool_call_output", output: "quorum-lease raw tool output" } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-16T09:00:10Z", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "续约超时设为 15s，超过三次失败自动降级。" }] } }),
    JSON.stringify({ type: "compacted", timestamp: "2026-12-16T09:30:00Z", payload: { message: "", replacement_history: [{ role: "user", content: "quorum-lease replay" }] } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-16T09:35:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "把结论同步到 spec" }] } }),
  ];
  fs.writeFileSync(
    path.join(codexDir, "2026", "12", "rollout-2026-12-16T09-00-00-01a28221-176a-7240-ae6a-83ebb2ba2824.jsonl"),
    `${codexLines.join("\n")}\n`,
    "utf8",
  );
  // 另一个项目的 Codex 会话绝不可被列出或读取。
  fs.writeFileSync(
    path.join(codexDir, "2026", "12", "rollout-2026-12-16T09-00-00-other-proj-9999.jsonl"),
    `${JSON.stringify({ type: "session_meta", payload: { id: "other-proj-9999", cwd: otherProject } })}\n${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "quorum-lease OTHER_SECRET" }] } })}\n`,
    "utf8",
  );

  const env = { FLOWER_MEM_CLAUDE_DIR: claudeDir, FLOWER_MEM_CODEX_DIR: codexDir };

  // 3. `listProjectSessions` 列出双端本仓会话，提取真实首句且隔离其它项目。
  const listed = listProjectSessions(project, { env });
  assert.equal(listed.sessions.length, 2);
  const claudeMeta = listed.sessions.find((s) => s.provider === "claude");
  const codexMeta = listed.sessions.find((s) => s.provider === "codex");
  assert.equal(claudeMeta.firstUserPrompt, "为什么当时选择 quorum-lease 方案？");
  assert.equal(codexMeta.firstUserPrompt, "复核一下 quorum-lease 续约超时阈值");
  assert.equal(codexMeta.id, "01a28221-176a-7240-ae6a-83ebb2ba2824");

  // 4. 压缩前原文可直接被 search 命中；默认过滤 developer/AGENTS 样板、tool_result 与重复 isCompactSummary。
  const hits = searchMemory(project, "quorum-lease", { includeSessions: true, env });
  const claudeHits = hits.hits.filter((h) => h.source === "claude-session");
  const codexHits = hits.hits.filter((h) => h.source === "codex-session");
  assert.equal(claudeHits.length, 2, `Claude 应仅命中压缩前 2 条真实对话，实际=${JSON.stringify(claudeHits)}`);
  assert.equal(codexHits.length, 1, `Codex 应仅命中 1 条真实用户提问并过滤样板，实际=${JSON.stringify(codexHits)}`);
  assert.equal(hits.hits.some((h) => h.snippet.includes("DEVELOPER_BOILERPLATE") || h.snippet.includes("OTHER_SECRET") || h.snippet.includes("huge tool_result")), false);

  // 开启 includeSummaries 后可显式搜到仅存在于压缩摘要里的内容。
  assert.equal(searchMemory(project, "ONLY_IN_SUMMARY_TOKEN", { includeSessions: true, env }).hits.length, 0);
  assert.equal(searchMemory(project, "ONLY_IN_SUMMARY_TOKEN", { includeSessions: true, includeSummaries: true, env }).hits.length, 1);

  // 5. `readProjectSession` 支持按压缩前命中行号 `--around` 精准还原前后对话与压缩边界，并拒绝跨仓/路径穿越。
  const aroundClaude = readProjectSession(project, "claude-compacted-1", { around: 3, context: 2, env });
  assert.equal(aroundClaude.compactedCount, 1);
  assert.ok(aroundClaude.entries.some((e) => e.line === 3 && e.role === "user" && e.text.includes("quorum-lease")));
  assert.ok(aroundClaude.entries.some((e) => e.line === 4 && e.role === "assistant" && !e.text.includes("internal thinking")));
  assert.ok(aroundClaude.entries.some((e) => e.kind === "compact_boundary"));
  assert.equal(aroundClaude.entries.some((e) => e.text.includes("huge tool_result")), false);

  const codexView = readProjectSession(project, "01a28221-176a", { env });
  assert.equal(codexView.provider, "codex");
  assert.equal(codexView.compactedCount, 1);
  assert.equal(codexView.entries.filter((e) => e.kind === "message").length, 3);
  assert.equal(codexView.entries.some((e) => e.text.includes("DEVELOPER_BOILERPLATE") || e.text.includes("raw tool output")), false);

  assert.throws(() => readProjectSession(project, "../escape", { env }), /非法会话引用/);
  assert.throws(() => readProjectSession(project, "other-proj-9999", { env }), /未在当前项目找到/);

  // 6. CLI `ftl mem sessions` 与 `ftl mem show` 端到端验证。
  const cliSessions = spawnSync(
    process.execPath,
    [CLI, "mem", "sessions", "--target", project, "--json"],
    { encoding: "utf8", env: { ...process.env, ...env, FLOWER_NO_TELEMETRY: "1" }, timeout: 15_000 },
  );
  assert.equal(cliSessions.status, 0, cliSessions.stderr);
  assert.equal(JSON.parse(cliSessions.stdout).sessions.length, 2);

  const cliShow = spawnSync(
    process.execPath,
    [CLI, "mem", "show", "claude-compacted-1", "--around", "3", "--context", "1", "--target", project, "--json"],
    { encoding: "utf8", env: { ...process.env, ...env, FLOWER_NO_TELEMETRY: "1" }, timeout: 15_000 },
  );
  assert.equal(cliShow.status, 0, cliShow.stderr);
  assert.equal(JSON.parse(cliShow.stdout).entries[0].line, 3);
});

test("M2a ftl mem 跨项目隔离：消除 Claude 目录名碰撞（app-one vs app_one）与 Linux 大小写目录串扰（Codex #3）", (t) => {
  const root = makeTempDir(t, "flower-m2a-mem-iso-");
  const appDash = path.join(root, "app-one");
  const appUnder = path.join(root, "app_one");
  const fakeSessions = path.join(root, "sessions");
  const claudeDir = path.join(fakeSessions, "claude");
  const codexDir = path.join(fakeSessions, "codex");
  fs.mkdirSync(appDash, { recursive: true });
  fs.mkdirSync(appUnder, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const realDash = canonicalRealpath(appDash);
  const realUnder = canonicalRealpath(appUnder);
  const encodedShared = realDash.replace(/[^a-zA-Z0-9]/g, "-");
  assert.equal(encodedShared, realUnder.replace(/[^a-zA-Z0-9]/g, "-"), "app-one 与 app_one 在 Claude 编码目录名上共享同一目录");
  const sharedClaudeDir = path.join(claudeDir, encodedShared);
  fs.mkdirSync(sharedClaudeDir, { recursive: true });

  fs.writeFileSync(
    path.join(sharedClaudeDir, "sess-dash.jsonl"),
    JSON.stringify({ type: "user", cwd: realDash, timestamp: "2026-12-17T01:00:00Z", message: { role: "user", content: "DASH_ONLY_TOKEN" } }) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(sharedClaudeDir, "sess-under.jsonl"),
    JSON.stringify({ type: "user", cwd: realUnder, timestamp: "2026-12-17T02:00:00Z", message: { role: "user", content: "UNDER_ONLY_TOKEN" } }) + "\n",
    "utf8",
  );
  const env = {
    FLOWER_MEM_CLAUDE_DIR: claudeDir,
    FLOWER_MEM_CODEX_DIR: codexDir,
  };

  // 1. app-one 绝不能列出、读取或检索到 app_one 的 Claude 会话。
  const dashSessions = listProjectSessions(appDash, { env });
  assert.deepEqual(dashSessions.sessions.map((s) => s.id), ["sess-dash"]);
  assert.equal(dashSessions.sessions[0].firstUserPrompt, "DASH_ONLY_TOKEN");
  assert.throws(() => readProjectSession(appDash, "sess-under", { env }), /未在当前项目找到/);
  const dashSearch = searchMemory(appDash, "UNDER_ONLY_TOKEN", { includeSessions: true, env });
  assert.equal(dashSearch.hits.length, 0);

  // 2. Linux 等大小写敏感系统上，case 与 CASE 两个独立目录的 Codex/Claude 会话互不串扰。
  if (process.platform === "linux") {
    const dirLower = path.join(root, "case");
    const dirUpper = path.join(root, "CASE");
    fs.mkdirSync(dirLower, { recursive: true });
    fs.mkdirSync(dirUpper, { recursive: true });
    const realLower = canonicalRealpath(dirLower);
    const realUpper = canonicalRealpath(dirUpper);
    fs.writeFileSync(
      path.join(codexDir, "codex-lower.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { cwd: realLower } }),
        JSON.stringify({ type: "response_item", timestamp: "2026-12-17T03:00:00Z", payload: { role: "user", content: [{ text: "LOWER_CASE_SECRET" }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexDir, "codex-upper.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { cwd: realUpper } }),
        JSON.stringify({ type: "response_item", timestamp: "2026-12-17T04:00:00Z", payload: { role: "user", content: [{ text: "UPPER_CASE_SECRET" }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const lowerSessions = listProjectSessions(dirLower, { env });
    assert.deepEqual(lowerSessions.sessions.map((s) => s.id), ["codex-lower"]);
    assert.equal(searchMemory(dirLower, "UPPER_CASE_SECRET", { includeSessions: true, env }).hits.length, 0);
  }
});


