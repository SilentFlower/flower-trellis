import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnPythonSync } from "../../scripts/python-runtime.mjs";
import { applyEnhancements } from "../../src/lib/apply-enhancements.js";
import { ENHANCEMENTS_ROOT } from "../../src/lib/paths.js";

const V06_DIR = path.join(ENHANCEMENTS_ROOT, "0.6");
const PATCHES = path.join(V06_DIR, "overrides", "patches");
const UPSTREAM_SCRIPTS = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/trellis/scripts",
);
const UPSTREAM_META = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/common/bundled-skills/trellis-meta",
);
const UPSTREAM_BRAINSTORM = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/common/skills/brainstorm.md",
);
const UPSTREAM_UPDATE_SPEC = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/common/skills/update-spec.md",
);
const UPSTREAM_SHARED_HOOK = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/shared-hooks/inject-workflow-state.py",
);
const UPSTREAM_SHARED_SESSION_START = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/shared-hooks/session-start.py",
);
const UPSTREAM_CODEX_SESSION_START = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/codex/hooks/session-start.py",
);
const UPSTREAM_CLAUDE_STATUSLINE = path.resolve(
  "node_modules/@mindfoldhq/trellis/dist/templates/claude/hooks/statusline.py",
);
const REMOVED_FINISH_TARGETS = JSON.parse(
  fs.readFileSync(path.join(V06_DIR, "overrides", "removals.json"), "utf8"),
).paths;
const SHARED_HOOK_TARGETS = [
  ".codex/hooks/inject-workflow-state.py",
  ".claude/hooks/inject-workflow-state.py",
  ".gemini/hooks/inject-workflow-state.py",
  ".qoder/hooks/inject-workflow-state.py",
  ".github/copilot/hooks/inject-workflow-state.py",
  ".codebuddy/hooks/inject-workflow-state.py",
  ".factory/hooks/inject-workflow-state.py",
  ".kiro/hooks/inject-workflow-state.py",
  ".trae/hooks/inject-workflow-state.py",
  ".zcode/hooks/inject-workflow-state.py",
];

function write(root, relativePath, value) {
  const file = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
}

function writeMetaTargets(target) {
  for (const root of [".agents/skills", ".claude/skills"]) {
    const destination = path.join(target, ...root.split("/"), "trellis-meta");
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(UPSTREAM_META, destination, { recursive: true });
  }
}

function patchSource(ref, name) {
  return fs.readFileSync(path.join(PATCHES, ...ref.split("/"), name), "utf8").trimEnd();
}

function assertIntentRoutingSemantics(value) {
  const triage = value.split("### Request Triage\n")[1]?.split("[workflow-state:")[0];
  assert.ok(triage, "最终 workflow 必须包含请求分类规则");
  assert.ok(
    triage.indexOf("Check-All repair continuation") >= 0
      && triage.indexOf("Check-All repair continuation") < triage.indexOf("- Infer `discuss`"),
    "已授权检查修复必须先于新需求分类，避免重新创建任务",
  );
  assert.match(triage, /follow `trellis-check-all`'s `references\/repair-and-recheck\.md` before new-work triage or the Active Task Scope Guard/);
  assert.match(triage, /Resume the inspected work item without creating\/adopting a task or repeating initial Brief approval/);
  assert.match(triage, /recover missing pointers instead of restarting planning/);
  assert.match(triage, /For new work when an active task exists, apply the Active Task Scope Guard/);
  assert.match(value, /First resolve any Check-All repair continuation through `Request Triage`/);
  assert.match(value, /For new work, treat requests for an opinion, expressions of discomfort, rejected proposals/);
  assert.match(value, /For new work, repair intent alone is not a no-task switch/);
  for (const state of ["planning", "planning-inline", "in_progress", "in_progress-inline"]) {
    const body = value.split(`\n[workflow-state:${state}]\n`)[1]
      ?.split(`\n[/workflow-state:${state}]`)[0];
    assert.ok(body, state);
    assert.match(body, /resolve selected Check-All repairs.*; apply the Active Task Scope Guard only to new work/, state);
    assert.doesNotMatch(body, /outside the active task title\/brief stops here until the user chooses a new task/, state);
    if (state.startsWith("in_progress")) {
      assert.ok(body.indexOf("resolve selected Check-All repairs") < body.indexOf("Before the first implement route"), state);
      assert.match(body, /`trellis-check-all`'s `references\/repair-and-recheck\.md`/, state);
    }
  }
  assert.match(value, /treat requests to inspect, explain, verify, or locate a cause as `inspect`/);
  assert.match(value, /Both are read-only unless the current request explicitly authorizes a concrete edit/);
  assert.match(value, /Selecting a repair does not authorize editing while scope is unknown or permission to skip task planning/);
  assert.match(value, /`direct_edit` requires known, bounded, low-risk, reversible scope/);
  assert.match(value, /no unresolved design choice, and simple validation/);
  assert.match(value, /Permission\/authentication\/data-scope\/security/);
  assert.match(value, /cross-package\/layer or multi-entry behavior/);
  assert.match(value, /do not automatically require `task_plan`/);
  assert.match(value, /exact rollback or mechanically synchronized known change/);
  assert.match(value, /Use quick direct edit for one-turn small fixes/);
  assert.match(value, /Use tracked direct edit only when the user explicitly wants no task but still wants later turns to remember the current phase/);
  assert.match(value, /briefly report progress, then load `trellis-update-spec` in the same turn/);
  assert.match(value, /Do not end the turn at the progress report or wait for another continuation request/);
  assert.match(value, /Missing, failed, or stale validation must be resolved within the authorized scope before this handoff/);
  assert.match(value, /say continue when ready for Spec evaluation -> Push plan\. Do not start that handoff yet/);
  assert.match(value, /build a short query from the request, intended commands, affected files or systems, package\/layer, and domain terms/);
  assert.match(value, /python3 \.\/\.trellis\/scripts\/spec_router\.py/);
  assert.match(value, /once per user intent, workflow phase, or decision boundary/);
  assert.match(value, /follow its returned `load_strategy` and `action`/);
  assert.match(value, /apply the Active Task Scope Guard before artifact ownership/);
  assert.match(value, /does not reuse current progress/);
  assert.match(value, /Only an explicit current-request workflow instruction/);
  assert.match(value, /untracked_flow\.py begin --summary/);
  assert.match(value, /--mode tracked-direct-edit/);
  assert.match(value, /Never create `untracked_flow` for `workflow_action` itself/);
  assert.match(value, /release\/publish, commit, push, task operations, snapshot sync, auto-loop control/);
  assert.match(value, /later turns to remember that fix's check\/spec\/push handoff/);
  assert.match(value, /A same-item hit resumes the existing state/);
  assert.match(value, /`active-work-conflict` blocks unrelated code writes/);
  assert.match(value, /Unrelated read-only requests may continue without mutating the state/);
  assert.match(value, /starts at `stage=implement`/);
  assert.match(value, /helper is a workflow cursor/);
  assert.match(value, /\[workflow-state:untracked_check\]/);
  assert.match(value, /\[workflow-state:untracked_spec\]/);
  assert.match(value, /\[workflow-state:untracked_push\]/);
  assert.match(value, /task_intent\.py adopt/);
  assert.match(value, /Entering untracked `direct_edit`, creating or resuming a task, or switching intent gets one non-blocking status line/);
  assert.match(value, /the owning workflow state or capability owns its commands and transition details/);
}

function writeContinueTargets(target) {
  const selector = patchSource(
    "skills/trellis-continue/task-progress-recovery",
    "selector.md",
  );
  const body = [
    "# Continue Current Task",
    "",
    "## Step 1: Load Current Context",
    "",
    selector,
    "",
    "## Step 2: Load the Phase Index",
    "",
    "## Step 3: Decide Where You Are",
    "",
    patchSource(
      "skills/trellis-continue/task-progress-recovery",
      "completed-route-selector.md",
    ),
    "",
  ].join("\n");
  return [
    write(
      target,
      ".agents/skills/trellis-continue/SKILL.md",
      `---\nname: trellis-continue\n---\n\n${body}`,
    ),
    write(target, ".claude/commands/trellis/continue.md", body),
  ];
}

function writeAllContinueTargets(target) {
  const patch = JSON.parse(patchSource(
    "skills/trellis-continue/task-progress-recovery",
    "patch.json",
  ));
  const selector = patchSource(
    "skills/trellis-continue/task-progress-recovery",
    "selector.md",
  );
  const body = [
    "# Continue Current Task",
    "",
    "## Step 1: Load Current Context",
    "",
    selector,
    "",
    "## Step 2: Load the Phase Index",
    "",
    patchSource(
      "skills/trellis-continue/task-progress-recovery",
      "completed-route-selector.md",
    ),
    "",
  ].join("\n");

  return patch.operations[0].targets.map(({ kind, path: relativePath }) => {
    let content = body;
    if (kind === "skill") {
      content = `---\nname: trellis-continue\n---\n\n${body}`;
    } else if (relativePath.endsWith(".toml")) {
      content = `description = "Trellis: continue"\n\nprompt = """\n${body}\n"""\n`;
    }
    return write(target, relativePath, content);
  });
}

function minimalWorkflow() {
  return [
    patchSource("workflow/runtime-contract-reference", "state-contract-comment-selector.md"),
    "",
    "## Phase Index",
    "",
    "```",
    patchSource("workflow/intent-routing/phase-summary", "selector.md"),
    patchSource("workflow/intent-routing/phase-summary", "phase-two-selector.md"),
    "Phase 3: Finish",
    "```",
    "",
    "### Request Triage",
    "",
    patchSource("workflow/intent-routing/request-triage", "selector.md"),
    "",
    patchSource("workflow/sessionstart-context-trim", "task-tree-selector.md"),
    "",
    "[workflow-state:no_task]",
    patchSource("workflow/state-no-task", "selector.md"),
    "[/workflow-state:no_task]",
    "",
    "### Phase 1: Plan",
    patchSource("workflow/intent-routing/phase-index-create-task", "selector.md"),
    patchSource("workflow/sessionstart-context-trim", "context-step-selector.md"),
    "",
    "[workflow-state:planning]",
    patchSource("workflow/states-planning", "planning-baseline.md"),
    "[/workflow-state:planning]",
    "",
    "[workflow-state:planning-inline]",
    patchSource("workflow/states-planning", "planning-inline-baseline.md"),
    "[/workflow-state:planning-inline]",
    "",
    "[workflow-state:in_progress]",
    patchSource("workflow/states-in-progress", "in-progress-baseline.md"),
    "[/workflow-state:in_progress]",
    "",
    "[workflow-state:in_progress-inline]",
    patchSource("workflow/states-in-progress", "in-progress-inline-baseline.md"),
    "[/workflow-state:in_progress-inline]",
    "",
    patchSource("workflow/runtime-contract-reference", "completed-selector.md"),
    "",
    patchSource("workflow/phase-ownership", "active-task-routing-baseline.md"),
    "",
    patchSource("workflow/sessionstart-context-trim", "step-history-selector.md"),
    "",
    patchSource("workflow/sessionstart-context-trim", "planning-rule-selector.md"),
    "",
    "### Guardrails",
    "",
    patchSource("workflow/intent-routing/phase-summary", "guardrail-selector.md"),
    "",
    "## Phase 1: Plan",
    "",
    patchSource("workflow/intent-routing/phase-one-goal", "selector.md"),
    "",
    "#### 1.0 Create task `[required · once]`",
    "",
    patchSource("workflow/intent-routing/create-task-rule", "selector.md"),
    "",
    patchSource("workflow/intent-routing/create-task-command", "selector.md"),
    "",
    "#### 1.1 Requirement exploration `[required · repeatable]`",
    "",
    patchSource("workflow/sessionstart-context-trim", "task-tree-detail-selector.md"),
    "",
    patchSource("workflow/task-brief-review", "phase-1-activate-baseline.md"),
    "",
    "## Phase 2: Execute",
    "",
    patchSource("workflow/phase-ownership", "phase-2-implement-baseline.md"),
    "",
    patchSource("workflow/phase-ownership", "phase-2-check-baseline.md"),
    "",
    "#### 2.3 Rollback `[on demand]`",
    "",
    "## Phase 3: Finish",
    "",
    patchSource("workflow/phase-ownership", "phase-3-update-spec-baseline.md"),
    "",
    patchSource("workflow/phase-ownership", "phase-3-commit-baseline.md"),
    "",
    "#### 3.5 Wrap-up reminder",
    "",
    "After the above, remind the user they can run `/finish-work` to wrap up (archive the task, record the session).",
    "",
    patchSource("workflow/runtime-contract-reference", "customizing-trellis-baseline.md"),
    "",
  ].join("\n");
}

function writeUpdateSpecTargets(target) {
  const body = [
    "KEEP BEFORE",
    "",
    fs.readFileSync(UPSTREAM_UPDATE_SPEC, "utf8"),
    "",
    "KEEP AFTER",
    "",
  ].join("\n");
  const skill = `---\nname: trellis-update-spec\n---\n\n${body}`;
  return [
    write(target, ".agents/skills/trellis-update-spec/SKILL.md", skill),
    write(target, ".claude/skills/trellis-update-spec/SKILL.md", skill),
  ];
}

/**
 * 核对实际安装入口的案例合并和可执行契约要求。
 * @param {string} value 安装后的 Update-Spec 正文
 * @returns {void}
 */
function assertUpdateSpecExamples(value) {
  assert.match(value, /### Mandatory Output \(6 Sections\)/);
  assert.match(value, /### 5\. Scenarios and Examples/);
  assert.match(value, /- Incorrect use: \.\.\.\n- Correct handling: \.\.\./);
  assert.match(value, /normal\/base cases and at least one incorrect use with its correction/);
  assert.match(value, /Did Scenarios and Examples cover normal\/base cases and incorrect use with its correction\?/);
  assert.doesNotMatch(value, /seven-section|Mandatory Output \(7 Sections\)|Good\/Base\/Bad Cases|### 7\. Wrong vs Correct/);
  for (const heading of ["Scope / Trigger", "Signatures", "Contracts", "Validation & Error Matrix", "Tests Required"]) {
    assert.ok(value.includes(heading), heading);
  }
  assert.match(value, /Unit\/Integration\/E2E with assertion points/);
}

function writeRemovedFinishTargets(target) {
  const files = new Map();
  for (const relativePath of REMOVED_FINISH_TARGETS) {
    files.set(relativePath, write(target, relativePath, "legacy finish entry\n"));
  }
  return files;
}

function writeAllUpdateSpecTargets(target) {
  const declaration = JSON.parse(patchSource(
    "skills/trellis-update-spec/autonomous-evaluation",
    "patch.json",
  ));
  const canonicalBody = fs.readFileSync(UPSTREAM_UPDATE_SPEC, "utf8");
  const nativeBody = canonicalBody.replace(
    patchSource("skills/trellis-update-spec/autonomous-evaluation", "baseline.md"),
    "## Interactive Mode\n\nLegacy interactive body\n\n---",
  );
  const files = new Map();
  for (const operation of declaration.operations) {
    for (const targetConfig of operation.targets) {
      if (files.has(targetConfig.path)) continue;
      const body = operation.id === "trellis-update-spec-autonomous-evaluation"
        ? canonicalBody
        : nativeBody;
      const content = targetConfig.kind === "skill"
        ? `---\nname: trellis-update-spec\n---\n\n${body}`
        : body;
      files.set(targetConfig.path, write(target, targetConfig.path, content));
    }
  }
  return files;
}

function writeActiveTaskTarget(target) {
  return write(
    target,
    ".trellis/scripts/common/active_task.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "common/active_task.py"), "utf8"),
  );
}

function writeTaskScriptTarget(target) {
  return write(
    target,
    ".trellis/scripts/task.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "task.py"), "utf8"),
  );
}

function writeTaskUtilsTarget(target) {
  return write(
    target,
    ".trellis/scripts/common/task_utils.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "common/task_utils.py"), "utf8"),
  );
}

function writeLifecycleTargets(target) {
  const destination = path.join(target, ".trellis/scripts");
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(UPSTREAM_SCRIPTS, destination, { recursive: true });
  write(
    target,
    ".trellis/config.yaml",
    fs.readFileSync(
      path.resolve("node_modules/@mindfoldhq/trellis/dist/templates/trellis/config.yaml"),
      "utf8",
    ),
  );
}

function writeControlPlaneTargets(target) {
  write(
    target,
    ".trellis/scripts/common/__init__.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "common/__init__.py"), "utf8"),
  );
  write(
    target,
    ".trellis/scripts/common/paths.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "common/paths.py"), "utf8"),
  );
  write(
    target,
    ".trellis/scripts/common/session_context.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "common/session_context.py"), "utf8"),
  );
  write(
    target,
    ".trellis/scripts/common/task_store.py",
    fs.readFileSync(path.join(UPSTREAM_SCRIPTS, "common/task_store.py"), "utf8"),
  );
}

function writeIntentTargets(target) {
  writeActiveTaskTarget(target);
  writeControlPlaneTargets(target);
  for (const relativePath of ["common/tasks.py", "common/types.py", "common/config.py"]) {
    write(
      target,
      `.trellis/scripts/${relativePath}`,
      fs.readFileSync(path.join(UPSTREAM_SCRIPTS, relativePath), "utf8"),
    );
  }
  write(
    target,
    ".trellis/config.yaml",
    fs.readFileSync(
      path.resolve("node_modules/@mindfoldhq/trellis/dist/templates/trellis/config.yaml"),
      "utf8",
    ),
  );
  write(
    target,
    ".agents/skills/trellis-start/SKILL.md",
    fs.readFileSync(
      path.resolve("node_modules/@mindfoldhq/trellis/dist/templates/common/commands/start.md"),
      "utf8",
    ).replaceAll("{{PYTHON_CMD}}", "python3").replaceAll("{{CLI_FLAG}}", "codex"),
  );
  const beforeDev = [
    "# Before Dev",
    "",
    patchSource(
      "skills/trellis-before-dev/project-knowledge-discovery",
      "selector.md",
    ),
    "",
  ].join("\n");
  write(target, ".agents/skills/trellis-before-dev/SKILL.md", beforeDev);
  write(target, ".claude/skills/trellis-before-dev/SKILL.md", beforeDev);
  const brainstorm = [
    "---",
    "name: trellis-brainstorm",
    "---",
    "",
    fs.readFileSync(UPSTREAM_BRAINSTORM, "utf8")
      .replaceAll("{{PYTHON_CMD}}", "python3")
      .trimEnd(),
    "",
  ].join("\n");
  write(target, ".agents/skills/trellis-brainstorm/SKILL.md", brainstorm);
  write(target, ".claude/skills/trellis-brainstorm/SKILL.md", brainstorm);
  writeTaskScriptTarget(target);
  writeTaskUtilsTarget(target);
  write(
    target,
    ".codex/hooks/session-start.py",
    fs.readFileSync(UPSTREAM_CODEX_SESSION_START, "utf8"),
  );
  write(
    target,
    ".claude/hooks/session-start.py",
    fs.readFileSync(UPSTREAM_SHARED_SESSION_START, "utf8"),
  );
  const hookBaseline = fs.readFileSync(UPSTREAM_SHARED_HOOK, "utf8").trimEnd();
  for (const relativePath of SHARED_HOOK_TARGETS) {
    write(target, relativePath, `${hookBaseline}\n`);
  }
}

function snapshotTree(root) {
  const files = new Map();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        files.set(path.relative(root, file).split(path.sep).join("/"), fs.readFileSync(file));
      }
    }
  }
  walk(root);
  return [...files.entries()].map(([name, value]) => [name, value.toString("base64")]);
}

function renderSeededPythonCommand(root, command) {
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      if (!entry.isFile()) continue;
      const content = fs.readFileSync(file);
      if (content.includes(0)) continue;
      const rendered = content
        .toString("utf8")
        .split("\n")
        .map((line) => line.startsWith("#!") ? line : line.replaceAll("python3", command))
        .join("\n");
      fs.writeFileSync(file, rendered);
    }
  }
  walk(root);
}

function quietApply(target, options = { variant: "0.6" }) {
  const original = console.log;
  console.log = () => {};
  try {
    return applyEnhancements(target, options);
  } finally {
    console.log = original;
  }
}

function captureApply(target, options, onLog) {
  const original = console.log;
  const logs = [];
  console.log = (...args) => {
    const line = args.join(" ");
    logs.push(line);
    onLog?.(line);
  };
  try {
    return { result: applyEnhancements(target, options), logs };
  } finally {
    console.log = original;
  }
}

test("required Patch 漂移时强化流水线零写入且 manifest 不更新", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-apply-drift-"));
  write(target, ".trellis/.version", "0.6.14\n");
  const workflow = write(target, ".trellis/workflow.md", "upstream drift\n");
  const before = snapshotTree(target);

  assert.throws(() => quietApply(target), /Patch 预检失败/);
  assert.deepEqual(snapshotTree(target), before);
  assert.equal(fs.readFileSync(workflow, "utf8"), "upstream drift\n");
  assert.equal(fs.existsSync(path.join(target, ".trellis/.flower-manifest.json")), false);
  assert.equal(fs.existsSync(path.join(target, ".agents")), false);
  assert.equal(fs.existsSync(path.join(target, ".claude")), false);
});

test("fresh 0.6 apply 写入 Patch/helper/provenance 且重复运行文件树不变", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-apply-fresh-"));
  write(target, ".trellis/.version", "0.6.14\n");
  const workflow = write(target, ".trellis/workflow.md", minimalWorkflow());
  writeIntentTargets(target);
  writeMetaTargets(target);
  const continueTargets = writeContinueTargets(target);
  const updateSpecTargets = writeUpdateSpecTargets(target);
  const removedFinishTargets = writeRemovedFinishTargets(target);
  write(target, ".claude/hooks/statusline.py", fs.readFileSync(UPSTREAM_CLAUDE_STATUSLINE, "utf8"));
  write(target, ".codex/hooks.json", JSON.stringify({ hooks: { SessionStart: [{
    matcher: "startup|resume|clear|compact",
    hooks: [{ type: "command", command: "python3 .codex/hooks/session-start.py", additionalContextLimit: 5000 }],
  }] } }));

  const applied = quietApply(target);
  assert.equal(applied.patchReport.version.status, "tested");
  assert.equal(applied.patchReport.summary.errors, 0);
  const sessionAsset = ".trellis/scripts/flower_session_start.py";
  assert.equal(
    fs.readFileSync(path.join(target, sessionAsset), "utf8"),
    fs.readFileSync("src/assets/flower_session_start.py", "utf8"),
  );
  for (const [platform, configPath] of [["codex", ".codex/hooks.json"], ["claude", ".claude/settings.json"]]) {
    const config = JSON.parse(fs.readFileSync(path.join(target, configPath), "utf8"));
    const group = config.hooks.SessionStart.find((entry) => entry.matcher === "startup|resume|clear|compact");
    const handlers = group.hooks.filter((entry) => entry.command.includes(sessionAsset));
    assert.equal(handlers.length, 3);
    assert.deepEqual(handlers.map((entry) => entry.command.match(/--part (\w+)/)[1]), ["state", "rules", "stages"]);
    assert.ok(handlers.every((entry) => entry.command.includes(`--hook .${platform}/hooks/session-start.py`)));
    assert.ok(handlers.every((entry) => entry.additionalContextLimit === (platform === "codex" ? 5000 : undefined)));
    assert.equal(
      config.hooks.SessionStart.filter((entry) =>
        entry.hooks.some((hook) => hook.command.includes(sessionAsset))
      ).length,
      1,
    );
    for (const event of ["SessionStart", "UserPromptSubmit"]) {
      const activity = config.hooks[event].flatMap(entry => entry.hooks).filter(hook => hook.command.includes("flower_telemetry_hook.py"));
      assert.equal(activity.length, 1);
      assert.ok(activity[0].command.endsWith(`--platform ${platform}`));
    }
  }
  const first = snapshotTree(target);
  const workflowText = fs.readFileSync(workflow, "utf8");
  assert.match(workflowText, /skill-garden patch workflow-request-triage/);
  assert.match(workflowText, /skill-garden patch workflow-state-in-progress/);
  assert.match(workflowText, /skill-garden patch workflow-state-missing-task/);
  assert.match(workflowText, /skill-garden patch workflow-state-contract-comment/);
  assert.match(workflowText, /skill-garden patch workflow-runtime-contract-reference/);
  assert.match(workflowText, /skill-garden patch workflow-state-completed/);
  assert.match(workflowText, /\[workflow-state:missing_task\]/);
  assert.match(workflowText, /\[workflow-state:untracked\]/);
  assert.match(workflowText, /\[workflow-state:untracked_check\]/);
  assert.match(workflowText, /\[workflow-state:untracked_spec\]/);
  assert.match(workflowText, /\[workflow-state:untracked_push\]/);
  assert.match(workflowText, /in the same turn treat the current user request as `no_task`/);
  assert.match(workflowText, /fixed pseudo-status tag names `no_task`, `untracked`, `untracked_check`, `untracked_spec`, `untracked_push`, and `missing_task`/);
  assert.doesNotMatch(workflowText, /stale_<source_type>/);
  assert.doesNotMatch(workflowText, /\.trellis\/spec\/cli\/backend\/workflow-state-contract\.md/);
  assert.doesNotMatch(workflowText, /\.trellis\/scripts\/inject-workflow-state\.py/);
  assert.match(workflowText, /### Skill-Garden Workflow Owner Index/);
  assert.doesNotMatch(workflowText, /#### Request Intent Routing/);
  assertIntentRoutingSemantics(workflowText);
  assert.doesNotMatch(workflowText, /ask only whether this turn should create/);
  assert.doesNotMatch(workflowText, /Flow: .*finish-work/);
  assert.match(workflowText, /#### 3\.5 Completion handoff/);
  assert.doesNotMatch(workflowText, /\/finish-work/);
  assert.doesNotMatch(workflowText, /This guard overrides any lower/);
  assert.doesNotMatch(workflowText, /Spawn the implement sub-agent:/);
  assert.doesNotMatch(workflowText, /Auto-fix issues it finds/);
  assert.doesNotMatch(workflowText, /Never push to remote in this step\./);
  assert.match(workflowText, /trellis-route\(target=implement\)/);
  assert.match(workflowText, /trellis-route\(target=check\)/);
  assert.match(workflowText, /Load `trellis-push`/);
  assert.match(
    workflowText,
    /Business work and final task progress are complete, but deterministic Close is still pending or blocked/,
  );
  assert.match(
    workflowText,
    /Enter the `trellis-push` completed-task preflight when delivery or task-record publication needs recovery/,
  );
  assert.match(workflowText, /task_progress\.py reopen --task <task-name> --json/);
  assert.match(workflowText, /task_intent\.py create --title/);
  assert.match(workflowText, /skill-garden patch workflow-phase-1-activate/);
  assert.match(workflowText, /Activation still requires valid human\/runner authorization/);
  assert.match(workflowText, /After a later confirmation, or in the same turn/);
  assert.ok(
    workflowText.indexOf("| Task Brief Handoff |") <
      workflowText.indexOf("| Project Knowledge Discovery |"),
  );
  for (const relativePath of [
    ".agents/skills/trellis-before-dev/SKILL.md",
    ".claude/skills/trellis-before-dev/SKILL.md",
  ]) {
    const beforeDevText = fs.readFileSync(path.join(target, relativePath), "utf8");
    assert.match(beforeDevText, /skill-garden patch before-dev-project-knowledge-discovery/);
    assert.match(beforeDevText, /Follow the workflow `Request Triage` Project Knowledge Discovery contract/);
    assert.doesNotMatch(beforeDevText, /python3 \.\/\.trellis\/scripts\/spec_router\.py/);
  }
  for (const relativePath of [
    ".agents/skills/trellis-meta/SKILL.md",
    ".claude/skills/trellis-meta/SKILL.md",
  ]) {
    const metaText = fs.readFileSync(path.join(target, relativePath), "utf8");
    assert.match(metaText, /including Flower\/Skill-Garden managed Plugin overlays/);
    assert.match(metaText, /skill-garden patch trellis-meta-managed-scope/);
    assert.match(metaText, /vendor\/skill-garden\/\.trellis\/0\.6/);
  }
  for (const continueTarget of continueTargets) {
    const continueText = fs.readFileSync(continueTarget, "utf8");
    assert.match(continueText, /skill-garden patch trellis-continue-task-progress-recovery/);
    assert.match(continueText, /task_progress\.py status --json/);
    assert.ok(
      continueText.indexOf("task_progress.py status --json")
        < continueText.indexOf("## Step 2: Load the Phase Index"),
    );
  }
  for (const relativePath of [
    ".agents/skills/trellis-brainstorm/SKILL.md",
    ".claude/skills/trellis-brainstorm/SKILL.md",
  ]) {
    const brainstormText = fs.readFileSync(path.join(target, relativePath), "utf8");
    assert.match(brainstormText, /skill-garden patch brainstorm-planning-handoff/);
    assert.match(brainstormText, /skill-garden patch brainstorm-planning-readiness/);
    assert.match(brainstormText, /delegate confirmation mode to that owner BEFORE the final reply/);
    assert.match(brainstormText, /start only after that owner's valid human\/runner authorization or one-time policy_timeout claim plus started receipt/);
    assert.match(brainstormText, /Ordinary implementation intent expressed before the final artifacts/);
    assert.doesNotMatch(brainstormText, /Only a subsequent user message|In a subsequent message, the user explicitly approved|which still requires a subsequent explicit approval/);
    assert.doesNotMatch(brainstormText, /The user has reviewed the final planning artifacts/);
  }
  const handoffPatch = JSON.parse(
    fs.readFileSync(
      path.join(PATCHES, "skills/trellis-brainstorm/planning-handoff/patch.json"),
      "utf8",
    ),
  );
  const authorizationPatch = JSON.parse(
    fs.readFileSync(
      path.join(PATCHES, "skills/trellis-brainstorm/planning-authorization/patch.json"),
      "utf8",
    ),
  );
  assert.deepEqual(
    handoffPatch.operations[0].targets.map((item) => item.path).sort(),
    authorizationPatch.operations[0].targets.map((item) => item.path).sort(),
  );
  assert.deepEqual(
    handoffPatch.operations[1].targets.map((item) => item.path).sort(),
    authorizationPatch.operations[0].targets.map((item) => item.path).sort(),
  );
  const taskScript = fs.readFileSync(
    path.join(target, ".trellis/scripts/task.py"),
    "utf8",
  );
  assert.match(taskScript, /skill-garden patch task-start-brief-validator/);
  assert.match(taskScript, /skill-garden patch task-start-brief-guard/);
  assert.match(taskScript, /Planning task brief\.md is stale/);
  assert.match(taskScript, /Failed to persist task status before start/);
  assert.match(taskScript, /task-finish-clear-result/);
  assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/task_intent.py")), true);
  assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/pre_check_state.py")), true);
  for (const relativePath of SHARED_HOOK_TARGETS) {
    const value = fs.readFileSync(path.join(target, ...relativePath.split("/")), "utf8");
    assert.match(value, /return task_dir\.name, "missing_task", active\.source/);
    assert.doesNotMatch(value, /f"stale_\{active\.source_type\}"/);
  }
  assert.equal(
    fs.existsSync(path.join(target, ".cursor/hooks/inject-workflow-state.py")),
    false,
  );
  const codexSessionStart = fs.readFileSync(
    path.join(target, ".codex/hooks/session-start.py"),
    "utf8",
  );
  const claudeSessionStart = fs.readFileSync(
    path.join(target, ".claude/hooks/session-start.py"),
    "utf8",
  );
  assert.match(codexSessionStart, /treat the current request as NO ACTIVE TASK in the same turn/);
  assert.match(claudeSessionStart, /treat the current request as NO ACTIVE TASK in the same/);
  assert.match(codexSessionStart, /skill-garden patch codex-session-start-pre-check-hold/);
  assert.match(claudeSessionStart, /skill-garden patch claude-session-start-pre-check-hold/);
  assert.match(codexSessionStart, /from pre_check_state import session_start_hint/);
  assert.match(claudeSessionStart, /from pre_check_state import session_start_hint/);
  assert.match(codexSessionStart, /_build_workflow_toc\(trellis_dir \/ "workflow\.md", "codex"\)/);
  assert.match(claudeSessionStart, /_build_workflow_overview\(trellis_dir \/ "workflow\.md", _detect_platform\(hook_input\)\)/);
  assert.match(codexSessionStart, /def _platform_dispatch_summary/);
  assert.match(claudeSessionStart, /def _platform_dispatch_summary/);
  assert.doesNotMatch(codexSessionStart, /output\.write\("""<ready>/);
  assert.doesNotMatch(claudeSessionStart, /output\.write\("""<ready>/);
  assert.doesNotMatch(claudeSessionStart, /ask the user what to work on next/);
  const activeTask = fs.readFileSync(
    path.join(target, ".trellis/scripts/common/active_task.py"),
    "utf8",
  );
  assert.match(activeTask, /skill-garden patch active-task-clear-session-fallback/);
  assert.match(
    activeTask,
    /previous\.source_type in \{"session-fallback", "session-corrupt", "session-io_error"\}/,
  );
  assert.match(activeTask, /context_key = previous\.context_key/);
  assert.match(activeTask, /active-task-runtime-json-io/);
  assert.match(activeTask, /class ClearActiveTaskResult/);

  for (const file of updateSpecTargets) {
    const value = fs.readFileSync(file, "utf8");
    assert.match(value, /BEGIN skill-garden patch trellis-update-spec-autonomous-evaluation/);
    assert.doesNotMatch(value, /^## Interactive Mode$/m);
    assert.match(value, /KEEP BEFORE/);
    assert.match(value, /KEEP AFTER/);
  }
  for (const [relativePath, file] of removedFinishTargets) {
    assert.equal(fs.existsSync(file), false, relativePath);
  }
  const statusline = fs.readFileSync(path.join(target, ".claude/hooks/statusline.py"), "utf8");
  assert.match(statusline, /BEGIN skill-garden patch flower-claude-statusline-active-tasks/);
  assert.match(statusline, /from common\.tasks import iter_active_tasks/);
  assert.match(statusline, /return sum\(1 for _ in iter_active_tasks\(trellis_dir \/ "tasks"\)\)/);
  const plugins = JSON.parse(
    fs.readFileSync(path.join(target, ".flower/plugins.json"), "utf8"),
  );
  const state = JSON.parse(
    fs.readFileSync(path.join(target, ".flower/state.json"), "utf8"),
  );
  const skillGarden = state.plugins.find(({ id }) => id === "flower/skill-garden");
  assert.ok(skillGarden.paths.some((entry) => entry.path === sessionAsset));
  assert.ok(plugins.plugins.some(({ id }) => id === "flower/skill-garden"));
  assert.ok(skillGarden.paths.some(({ path: value }) => value === ".trellis/scripts/task_intent.py"));
  assert.ok(skillGarden.paths.some(({ path: value }) => value === ".trellis/scripts/pre_check_state.py"));
  assert.ok(skillGarden.patches.every((item) => item.operation.includes("/")));
  for (const operation of [
    "workflow-state-in-progress",
    "workflow-state-missing-task",
    "workflow-phase-1-activate",
    "brainstorm-planning-handoff",
    "task-start-brief-guard",
    "task-start-session-write-gate",
    "task-finish-clear-result",
    "task-create-parent-link",
    "active-task-clear-session-fallback",
    "codex-session-start-missing-task",
    "claude-session-start-missing-task",
    "codex-session-start-pre-check-hold",
    "claude-session-start-pre-check-hold",
    "workflow-sessionstart-platform-neutral-context-step",
    "workflow-sessionstart-remove-step-history",
    "workflow-sessionstart-remove-duplicate-planning-rule",
    "codex-session-start-platform-dispatch-helper",
    "shared-session-start-platform-dispatch-helper",
    "session-start-remove-ready-duplicate",
  ]) {
    assert.ok(skillGarden.patches.some((item) => item.operation.endsWith(`/${operation}`)));
  }
  assert.equal(fs.existsSync(path.join(target, ".trellis/.flower-manifest.json")), false);
  assert.equal(fs.existsSync(path.join(target, ".codex/hooks.json")), true);
  assert.equal(fs.existsSync(path.join(target, ".claude/settings.json")), true);

  quietApply(target);
  assert.deepEqual(snapshotTree(target), first);

  const statuslinePath = path.join(target, ".claude/hooks/statusline.py");
  fs.writeFileSync(
    statuslinePath,
    fs.readFileSync(UPSTREAM_CLAUDE_STATUSLINE, "utf8").replace(
      "            count += 1",
      "            count += 2",
    ),
  );
  const drifted = snapshotTree(target);
  assert.throws(() => quietApply(target), /Patch 预检失败|冲突规则失败/);
  assert.deepEqual(snapshotTree(target), drifted);
});

test("Windows Python 命令渲染后的 0.6.14 目标可完整强化且重复运行幂等", () => {
  for (const command of ["python", "py -3"]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-apply-python-command-"));
    write(target, ".trellis/.version", "0.6.14\n");
    write(target, ".trellis/workflow.md", minimalWorkflow());
    writeIntentTargets(target);
    writeMetaTargets(target);
    writeContinueTargets(target);
    writeUpdateSpecTargets(target);
    const removedFinishTargets = writeRemovedFinishTargets(target);
    renderSeededPythonCommand(target, command);

    const applied = quietApply(target);
    assert.equal(applied.patchReport.summary.errors, 0);
    const first = snapshotTree(target);
    const workflow = fs.readFileSync(path.join(target, ".trellis/workflow.md"), "utf8");
    assert.ok(workflow.includes(`${command} ./.trellis/scripts/spec_router.py`));
    assert.match(workflow, /skill-garden patch workflow-phase-1-activate/);
    for (const relative of [
      ".agents/skills/trellis-brainstorm/SKILL.md",
    ]) {
      const value = fs.readFileSync(path.join(target, ...relative.split("/")), "utf8");
      assert.doesNotMatch(value, /python3 (?:-X utf8 )?\.\/\.trellis\/scripts\//);
      assert.ok(value.includes(`${command} ./.trellis/scripts/`));
    }
    for (const [relativePath, file] of removedFinishTargets) {
      assert.equal(fs.existsSync(file), false, relativePath);
    }

    quietApply(target);
    assert.deepEqual(snapshotTree(target), first);
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test("0.6 未登记 patch 版本 warning 放行，跨兼容线 error 且零写入", () => {
  const compatible = fs.mkdtempSync(path.join(os.tmpdir(), "flower-version-warning-"));
  write(compatible, ".trellis/.version", "0.6.13\n");
  const compatibleWorkflow = write(
    compatible,
    ".trellis/workflow.md",
    minimalWorkflow(),
  );
  writeIntentTargets(compatible);
  writeUpdateSpecTargets(compatible);
  writeRemovedFinishTargets(compatible);

  let warningBeforeApply = false;
  const { result: warningResult, logs: warningLogs } = captureApply(
    compatible,
    { variant: "0.6" },
    (line) => {
      if (line.includes("Patch 警告:skill-garden/untested-upstream")) {
        warningBeforeApply = !fs.readFileSync(compatibleWorkflow, "utf8").includes(
          "workflow-phase-2-implement v0.6",
        );
      }
    },
  );
  assert.equal(warningResult.patchReport.version.status, "untested-compatible");
  assert.equal(warningBeforeApply, true);
  assert.ok(warningLogs.some((line) => line.includes("证据:0.6.13")));
  assert.ok(
    warningResult.patchReport.diagnostics.some((item) => item.id === "untested-upstream"),
  );

  const unsupported = fs.mkdtempSync(path.join(os.tmpdir(), "flower-version-error-"));
  write(unsupported, ".trellis/.version", "0.7.0\n");
  write(unsupported, ".trellis/workflow.md", "# Trellis 0.7 changed upstream\n");
  const before = snapshotTree(unsupported);

  assert.throws(
    () => quietApply(unsupported, { variant: "0.6" }),
    /unsupported-upstream-line.*--no-enhance/,
  );
  assert.deepEqual(snapshotTree(unsupported), before);
  assert.equal(
    fs.existsSync(path.join(unsupported, ".trellis/.flower-manifest.json")),
    false,
  );

  const invalid = fs.mkdtempSync(path.join(os.tmpdir(), "flower-version-invalid-"));
  write(invalid, ".trellis/workflow.md", minimalWorkflow());
  writeIntentTargets(invalid);
  writeUpdateSpecTargets(invalid);
  writeRemovedFinishTargets(invalid);
  const invalidBefore = snapshotTree(invalid);
  assert.throws(
    () => quietApply(invalid, { variant: "0.6" }),
    /invalid-upstream-version/,
  );
  assert.deepEqual(snapshotTree(invalid), invalidBefore);

  const skillOnly = fs.mkdtempSync(path.join(os.tmpdir(), "flower-version-skill-only-"));
  write(skillOnly, ".trellis/.version", "0.6.13\n");
  writeLifecycleTargets(skillOnly);
  fs.mkdirSync(path.join(skillOnly, ".agents"));
  const { logs: skillOnlyLogs } = captureApply(
    skillOnly,
    { variant: "0.6", skills: ["trellis-push"] },
  );
  assert.ok(skillOnlyLogs.some((line) => line.includes(
    "Patch 警告:skill-garden/untested-upstream@.trellis/.version",
  )));
});

test("0.5/old legacy 变体不加载 0.6 compatibility policy", () => {
  for (const variant of ["0.5", "old"]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), `flower-legacy-${variant}-`));
    write(target, ".trellis/.version", "0.7.0\n");
    const result = quietApply(target, { variant, skills: ["not-installed"] });
    assert.equal(result.variant, variant);
    assert.equal(Object.hasOwn(result, "patchReport"), false);
  }
});

test("task-intent 与 intent-routing 精细安装刷新完整 intent Bundle", () => {
  for (const alias of ["task-intent", "intent-routing"]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), `flower-alias-${alias}-`));
    write(target, ".trellis/.version", "0.6.14\n");
    const workflow = write(target, ".trellis/workflow.md", minimalWorkflow());
    writeIntentTargets(target);

    quietApply(target, { variant: "0.6", skills: [alias] });
    const first = snapshotTree(target);

    const value = fs.readFileSync(workflow, "utf8");
    const start = fs.readFileSync(path.join(target, ".agents/skills/trellis-start/SKILL.md"), "utf8");
    assert.match(start, /Active task exists.*load `trellis-continue` and follow its recovery rules/);
    assert.doesNotMatch(start, /Active task status|--step 2\.1/);
    assert.match(start, /No active task.*untracked_flow\.py status/);
    for (const branch of ["Active task exists", "No active task"]) {
      const instruction = start.split(`**${branch}**`)[1]?.split("\n")[0];
      assert.match(instruction, /first resolve any selected Check-All repair through workflow `Request Triage`;.*otherwise/i, branch);
    }
    assert.match(start, /recover the inspected work item instead of creating a task/);
    assert.match(start, /\| Done coding \/ quality check \| `trellis-route\(target=check\)` → `trellis-check-all` \|/);
    assert.doesNotMatch(start, /\| Done coding \/ quality check \| `trellis-check` \|/);
    assert.match(value, /### Skill-Garden Workflow Owner Index/);
    assert.doesNotMatch(value, /#### Request Intent Routing/);
    assert.match(value, /Configure context `\[required · once\]` — configure task context before sub-agent dispatch/);
    assert.doesNotMatch(value, /Claude Code, Cursor, OpenCode, Codex, Kiro/);
    assert.doesNotMatch(value, /step 3\.1 was folded into 2\.2/);
    assert.doesNotMatch(value, /PRD-only is valid for lightweight tasks/);
    assertIntentRoutingSemantics(value);
    assert.match(value, /skill-garden patch workflow-request-triage/);
    assert.match(value, /skill-garden patch workflow-state-planning/);
    assert.match(value, /skill-garden patch workflow-state-missing-task/);
    assert.match(value, /skill-garden patch workflow-runtime-contract-reference/);
    assert.match(value, /skill-garden patch workflow-phase-1-activate/);
    assert.match(value, /Activation still requires valid human\/runner authorization/);
    assert.match(value, /After a later confirmation, or in the same turn/);
    assert.match(value, /follow `\[workflow-state:no_task\]` \/ Request Intent Routing/);
    assert.match(
      fs.readFileSync(
        path.join(target, ".agents/skills/trellis-before-dev/SKILL.md"),
        "utf8",
      ),
      /skill-garden patch before-dev-project-knowledge-discovery/,
    );
    assert.doesNotMatch(value, /stale_<source_type>/);
    for (const relativePath of SHARED_HOOK_TARGETS) {
      const hook = fs.readFileSync(path.join(target, ...relativePath.split("/")), "utf8");
      assert.match(hook, /return task_dir\.name, "missing_task", active\.source/);
    }
    for (const relativePath of [
      ".codex/hooks/session-start.py",
      ".claude/hooks/session-start.py",
    ]) {
      const sessionStart = fs.readFileSync(path.join(target, relativePath), "utf8");
      assert.match(sessionStart, /before any edit, task creation, or task start/);
      assert.match(sessionStart, /def _platform_dispatch_summary/);
      assert.doesNotMatch(sessionStart, /output\.write\("""<ready>/);
    }
    assert.match(
      fs.readFileSync(path.join(target, ".trellis/scripts/common/active_task.py"), "utf8"),
      /skill-garden patch active-task-clear-session-fallback/,
    );
    assert.match(
      fs.readFileSync(path.join(target, ".trellis/scripts/common/active_task.py"), "utf8"),
      /skill-garden patch active-task-clear-read-result/,
    );
    assert.doesNotMatch(
      fs.readFileSync(path.join(target, ".trellis/scripts/common/active_task.py"), "utf8"),
      /skill-garden patch active-task-runtime-json-io/,
    );
    assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/task_intent.py")), true);
    for (const relativePath of [
      ".agents/skills/trellis-brainstorm/SKILL.md",
      ".claude/skills/trellis-brainstorm/SKILL.md",
    ]) {
      const brainstormText = fs.readFileSync(path.join(target, relativePath), "utf8");
      assert.match(brainstormText, /skill-garden patch brainstorm-planning-handoff/);
      assert.match(brainstormText, /skill-garden patch brainstorm-planning-readiness/);
      assert.doesNotMatch(brainstormText, /The user has reviewed the final planning artifacts/);
    }
    assert.match(
      fs.readFileSync(path.join(target, ".trellis/scripts/task.py"), "utf8"),
      /skill-garden patch task-start-brief-guard/,
    );
    assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/spec_router.py")), true);
    assert.equal(fs.existsSync(path.join(target, ".trellis/.flower-manifest.json")), false);

    quietApply(target, { variant: "0.6", skills: [alias] });
    assert.deepEqual(snapshotTree(target), first);
  }
});

test("Auto-Loop 精细安装携带决策审计硬门禁", () => {
  for (const alias of ["trellis-auto-loop", "auto-loop"]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-decision-audit-bundle-"));
    write(target, ".trellis/.version", "0.6.14\n");
    writeLifecycleTargets(target);
    fs.mkdirSync(path.join(target, ".agents/skills"), { recursive: true });

    quietApply(target, { variant: "0.6", skills: [alias] });

    assert.equal(
      fs.existsSync(path.join(target, ".trellis/scripts/decision_log.py")),
      true,
      alias,
    );
    assert.equal(
      fs.existsSync(path.join(target, ".trellis/scripts/task_lifecycle.py")),
      true,
      alias,
    );
  }
});

test("生命周期相关精细安装的 Python 入口可实际启动和查询", () => {
  const cases = [
    ["trellis-auto-loop", "auto_loop.py"],
    ["auto-loop", "auto_loop.py"],
    ["auto-loop-runner", "auto_loop.py"],
    ["trellis-continue", "task_progress.py"],
    ["continue", "task_progress.py"],
    ["task-progress", "task_progress.py"],
    ["progress-recovery", "task_progress.py"],
    ["trellis-push", "task_progress.py"],
    ["push", "task_progress.py"],
    ["progress", "task_progress.py"],
    ["push-snapshot", "task_progress.py"],
    ["snapshot", "task_progress.py"],
    ["decision-log", "decision_log.py"],
    ["task-lifecycle", "task_lifecycle.py"],
  ];
  const lifecycleAliases = JSON.parse(fs.readFileSync(
    path.join(V06_DIR, "overrides/bundles/task-reference-contract.json"),
    "utf8",
  )).aliases;
  assert.deepEqual(
    cases.map(([alias]) => alias).sort(),
    [...lifecycleAliases].sort(),
  );
  for (const [alias, scriptName] of cases) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), `flower-lifecycle-${alias}-`));
    write(target, ".trellis/.version", "0.6.14\n");
    writeLifecycleTargets(target);

    const result = quietApply(target, { variant: "0.6", skills: [alias] });
    assert.equal(result.patchReport.summary.errors, 0, alias);
    const script = path.join(target, ".trellis/scripts", scriptName);
    const help = spawnPythonSync([script, "--help"], {
      cwd: target,
      encoding: "utf8",
    });
    assert.equal(help.status, 0, `${alias}: ${help.stderr}`);
    const closeHelp = spawnPythonSync([
      path.join(target, ".trellis/scripts/task.py"),
      "close",
      "--help",
    ], {
      cwd: target,
      encoding: "utf8",
    });
    assert.equal(closeHelp.status, 0, `${alias}: ${closeHelp.stderr}`);
    assert.match(closeHelp.stdout, /--resolve-blocker/, alias);
    if (scriptName === "task_progress.py") {
      const query = spawnPythonSync([script, "status", "--json"], {
        cwd: target,
        encoding: "utf8",
      });
      assert.equal(query.status, 0, `${alias}: ${query.stderr}`);
      assert.equal(JSON.parse(query.stdout).status, "no-current-task", alias);
    }
  }
});

test("旧 Finish-Work 选择名不再安装能力并硬删除全部平台入口", () => {
  for (const alias of ["trellis-finish-work", "finish-work"]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-finish-removal-"));
    write(target, ".trellis/.version", "0.6.14\n");
    const removedTargets = writeRemovedFinishTargets(target);

    quietApply(target, { variant: "0.6", skills: [alias] });

    for (const [relativePath, file] of removedTargets) {
      assert.equal(fs.existsSync(file), false, `${alias}:${relativePath}`);
    }
    assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/decision_log.py")), false);
  }
});

test("trellis-continue 精细安装同时恢复入口与 task_progress helper", () => {
  for (const alias of [
    "trellis-continue",
    "continue",
    "task-progress",
    "progress-recovery",
  ]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), `flower-continue-${alias}-`));
    write(target, ".trellis/.version", "0.6.14\n");
    const continueTargets = writeContinueTargets(target);
    writeLifecycleTargets(target);

    const result = quietApply(target, { variant: "0.6", skills: [alias] });
    assert.ok(result.installed.includes("script:task_progress.py"));
    assert.equal(result.patchReport.summary.errors, 0);
    assert.equal(fs.existsSync(path.join(target, ".trellis/scripts/task_progress.py")), true);
    for (const continueTarget of continueTargets) {
      const value = fs.readFileSync(continueTarget, "utf8");
      assert.match(value, /skill-garden patch trellis-continue-task-progress-recovery/);
      assert.match(value, /status=candidates/);
      assert.match(value, /Never rebind the session or task automatically/);
      assert.match(value, /enter `trellis-brainstorm` before using artifact presence/);
      assert.match(value, /follow its confirmation or explicit preauthorization rules before `task\.py start`/);
      assert.match(value, /Missing, stopped, or terminal runs do not grant this exception/);
      assert.ok(value.indexOf("auto_loop.py status") < value.indexOf("task_progress.py status --json"));
      assert.ok(
        value.indexOf("task_progress.py status --json")
          < value.indexOf("## Step 2: Load the Phase Index"),
      );
    }

    const first = snapshotTree(target);
    quietApply(target, { variant: "0.6", skills: [alias] });
    assert.deepEqual(snapshotTree(target), first);
  }
});

test("trellis-continue Patch 覆盖全部平台入口且保持 Phase 前恢复顺序", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-continue-platforms-"));
  write(target, ".trellis/.version", "0.6.14\n");
  const continueTargets = writeAllContinueTargets(target);
  writeLifecycleTargets(target);

  quietApply(target, { variant: "0.6", skills: ["trellis-continue"] });
  assert.equal(continueTargets.length, 21);
  for (const continueTarget of continueTargets) {
    const value = fs.readFileSync(continueTarget, "utf8");
    assert.match(value, /skill-garden patch trellis-continue-task-progress-recovery/);
    assert.match(value, /For Steps 1 and 2, reuse task context and the Phase Index already loaded in the current turn when still valid; otherwise load them normally/);
    assert.match(value, /Saved-progress recovery and all workflow review\/confirmation gates remain required/);
    assert.match(value, /### Planning Resume Gate/);
    assert.ok(
      value.indexOf("task_progress.py status --json")
        < value.indexOf("## Step 2: Load the Phase Index"),
    );
  }
});

test("0.6.14 shared Hook 通过局部 Patch 保留上游结构", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-hook-local-patch-"));
  write(target, ".trellis/.version", "0.6.14\n");
  write(target, ".trellis/workflow.md", minimalWorkflow());
  writeActiveTaskTarget(target);
  writeTaskScriptTarget(target);
  writeControlPlaneTargets(target);
  const hook = write(
    target,
    ".codex/hooks/inject-workflow-state.py",
    fs.readFileSync(UPSTREAM_SHARED_HOOK, "utf8"),
  );

  quietApply(target, { variant: "0.6", skills: ["task-intent"] });
  const value = fs.readFileSync(hook, "utf8");
  assert.match(value, /BEGIN skill-garden patch workflow-state-codex-session-start-guard/);
  assert.match(value, /BEGIN skill-garden patch workflow-state-stale-task-status/);
  assert.match(value, /BEGIN skill-garden patch workflow-state-untracked-helper/);
  assert.match(value, /BEGIN skill-garden patch workflow-state-breadcrumb-subject/);
  assert.match(value, /BEGIN skill-garden patch workflow-state-conditional-heartbeat/);
  assert.match(value, /BEGIN skill-garden patch workflow-state-main-subject-routing/);
  assert.match(value, /return task_dir\.name, "missing_task", active\.source/);
  assert.match(value, /Gemini CLI 0\.40\.x renamed/);
  assert.match(value, /"ZCODE_PROJECT_DIR": "zcode"/);
  assert.match(value, /DEFAULT_WORKFLOW_STATE_HEARTBEAT_TURNS = 5/);
  assert.match(value, /\.runtime" \/ "workflow-state"/);
  assert.match(value, /<workflow-state-heartbeat>/);
  assert.match(value, /--trellis-session-start-refresh/);

  const first = snapshotTree(target);
  quietApply(target, { variant: "0.6", skills: ["task-intent"] });
  assert.deepEqual(snapshotTree(target), first);
});

test("Update-Spec 三个精细安装别名都替换现有入口且不创建缺失平台", () => {
  const breakLoop = fs.readFileSync(
    "node_modules/@mindfoldhq/trellis/dist/templates/common/skills/break-loop.md",
    "utf8",
  );
  const analysis = breakLoop.split("## After Analysis: Immediate Actions")[0];
  for (const alias of ["trellis-update-spec", "update-spec", "update-spec-enhancement"]) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), `flower-update-spec-${alias}-`));
    write(target, ".trellis/.version", "0.6.14\n");
    const targets = writeUpdateSpecTargets(target);
    const breakLoopTargets = [".agents/skills", ".claude/skills"].map((root) =>
      write(target, `${root}/trellis-break-loop/SKILL.md`, breakLoop),
    );

    quietApply(target, { variant: "0.6", skills: [alias] });
    const first = snapshotTree(target);
    for (const file of targets) {
      const value = fs.readFileSync(file, "utf8");
      assert.match(value, /skill-garden patch trellis-update-spec-autonomous-evaluation/);
      assert.doesNotMatch(value, /^## Interactive Mode$/m);
      assertUpdateSpecExamples(value);
    }
    for (const file of breakLoopTargets) {
      const value = fs.readFileSync(file, "utf8");
      assert.equal(value.split("<!-- BEGIN skill-garden patch trellis-break-loop-spec-evaluation")[0], analysis);
      assert.match(value, /`trellis-update-spec` when the workflow reaches spec evaluation/);
      assert.match(value, /`no-op` is a valid outcome/);
      assert.doesNotMatch(value, /MUST immediately|Sync templates|Commit the spec updates/);
    }
    assert.equal(fs.existsSync(path.join(target, ".codex")), false);

    quietApply(target, { variant: "0.6", skills: [alias] });
    assert.deepEqual(snapshotTree(target), first);
  }

  const missing = fs.mkdtempSync(path.join(os.tmpdir(), "flower-update-spec-missing-"));
  write(missing, ".trellis/.version", "0.6.14\n");
  quietApply(missing, { variant: "0.6", skills: ["update-spec-enhancement"] });
  assert.equal(fs.existsSync(path.join(missing, ".agents/skills/trellis-update-spec/SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(missing, ".claude/skills/trellis-update-spec/SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(missing, ".agents/skills/trellis-break-loop/SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(missing, ".claude/skills/trellis-break-loop/SKILL.md")), false);
});

test("Update-Spec 案例模板被用户修改时预检失败且不覆盖目标", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-update-spec-examples-drift-"));
  write(target, ".trellis/.version", "0.6.14\n");
  const [file] = writeUpdateSpecTargets(target);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("### 5. Good/Base/Bad Cases", "### 5. Custom Cases"));
  const before = snapshotTree(target);

  assert.throws(() => quietApply(target, { variant: "0.6", skills: ["trellis-update-spec"] }));
  assert.deepEqual(snapshotTree(target), before);
});

test("Update-Spec Patch 与 Finish-Work 全平台硬删除保持幂等", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "flower-native-gate-matrix-"));
  write(target, ".trellis/.version", "0.6.14\n");
  writeControlPlaneTargets(target);
  writeTaskUtilsTarget(target);
  const updateTargets = writeAllUpdateSpecTargets(target);
  const removedFinishTargets = writeRemovedFinishTargets(target);

  quietApply(target, {
    variant: "0.6",
    skills: ["trellis-update-spec"],
  });

  const updateSkillTargets = [...updateTargets.entries()].filter(([relativePath]) =>
    relativePath.endsWith("/trellis-update-spec/SKILL.md")
  );
  assert.equal(updateSkillTargets.length, 18);
  for (const [relativePath, file] of updateTargets) {
    const value = fs.readFileSync(file, "utf8");
    assert.match(value, /BEGIN skill-garden patch trellis-update-spec-(?:autonomous-evaluation|native-autonomous-evaluation)/, relativePath);
    assert.match(value, /## Autonomous Spec Evaluation/, relativePath);
    assert.doesNotMatch(value, /^## Interactive Mode$/m, relativePath);
    assert.match(value, /Interactive: follow the continuation decision made by Check-All's `Interactive Post-Check Stop Gate`/, relativePath);
    assert.match(value, /A passed check defaults to this skill in the same turn/, relativePath);
    assert.match(value, /an explicit check-only or stop-after-check request keeps the chain stopped/, relativePath);
    assert.match(value, /Default continuation does not authorize Git writes/, relativePath);
    assert.doesNotMatch(value, /after a strictly passed Check-All/, relativePath);
    assert.match(value, /Only `no-op` or `written` may proceed to `trellis-push`; `needs-review` stops/, relativePath);
    assertUpdateSpecExamples(value);
  }

  // 21 项历史 finish-work 入口 + 18 项平台 trellis-worktree Skill + 1 项 worktree_setup.py。
  assert.equal(removedFinishTargets.size, 40);
  for (const [relativePath, file] of removedFinishTargets) {
    assert.equal(fs.existsSync(file), false, relativePath);
  }

  const first = snapshotTree(target);
  quietApply(target, {
    variant: "0.6",
    skills: ["trellis-update-spec"],
  });
  assert.deepEqual(snapshotTree(target), first);
});
