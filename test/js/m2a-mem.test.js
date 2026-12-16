import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendMemoryNote,
  listRecentMemory,
  searchMemory,
} from "../../src/core/mem/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "bin", "flower-trellis.js");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("M2a ft mem search / recent / note 覆盖范围过滤、--since 日期过滤、Git 与双端本地会话项目隔离", (t) => {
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
  const realProject = fs.realpathSync(project);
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
