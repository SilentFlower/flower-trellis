import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { flowerVersion } from "../../src/lib/versions.js";
import { writeLegacyManifest } from "./plugin-test-helpers.js";


const ROOT = path.resolve(".");
const CLI = path.join(ROOT, "bin/flower-trellis.js");

const HELP_CASES = [
  { args: ["--help"], expected: /--backup-retention <n>.*\(默认 1,0=不清理\)/ },
  { args: ["init", "-h"], expected: /flower-trellis init/ },
  { args: ["update", "--help"], expected: /flower-trellis update/ },
  { args: ["self-check", "--help"], expected: /flower-trellis self-check/ },
  { args: ["self-update", "--help"], expected: /flower-trellis self-update/ },
  { args: ["update-all", "--help"], expected: /flower-trellis update-all/ },
  { args: ["update-check", "--help"], expected: /flower-trellis update-check/ },
  { args: ["update-check", "set", "--help"], expected: /--interval-hours/ },
  { args: ["telemetry", "--help"], expected: /flower-trellis telemetry/ },
  { args: ["telemetry", "enable", "--help"], expected: /FLOWER_NO_TELEMETRY/ },
  { args: ["trellis", "--help"], expected: /flower-trellis disable/ },
  { args: ["status", "--help"], expected: /flower-trellis status/ },
  { args: ["enable", "--help"], expected: /flower-trellis enable/ },
  { args: ["disable", "--help"], expected: /flower-trellis disable/ },
  { args: ["skill", "--help"], expected: /flower-trellis skill/ },
  { args: ["plugin", "--help"], expected: /flower-trellis plugin list/ },
  { args: ["plugin", "add", "--help"], expected: /flower-trellis plugin add/ },
  { args: ["uninstall", "--help"], expected: /flower-trellis uninstall/ },
  { args: ["hook", "--help"], expected: /flower-trellis hook/ },
  { args: ["task", "--help"], expected: /flower-trellis task/ },
  { args: ["spec", "--help"], expected: /flower-trellis spec/ },
  { args: ["channel", "--help"], expected: /flower-trellis channel/ },
  { args: ["red-team", "--help"], expected: /flower-trellis red-team/ },
  { args: ["red-team", "help"], expected: /flower-trellis red-team/ },
  { args: ["red-team", "list", "--help"], expected: /ftl red-team list/ },
  { args: ["red-team", "ls", "--help"], expected: /ftl red-team list/ },
  { args: ["loop", "--help"], expected: /flower-trellis loop/ },
  { args: ["loop", "red-team", "help"], expected: /ftl loop red-team list/ },
  { args: ["loop", "red-team", "list", "--help"], expected: /ftl loop red-team list/ },
  { args: ["mem", "--help"], expected: /flower-trellis mem/ },
];

test("Flower 一级命令和独立子命令帮助在无效目标上零写入退出", () => {
  for (const item of HELP_CASES) {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "flower-cli-help-"));
    try {
      const target = path.join(sandbox, "missing-target");
      const env = {
        ...process.env,
        HOME: path.join(sandbox, "home"),
        XDG_CONFIG_HOME: path.join(sandbox, "config"),
        APPDATA: path.join(sandbox, "appdata"),
        PATH: path.join(sandbox, "empty-path"),
      };
      const result = spawnSync(
        process.execPath,
        [CLI, ...item.args, "--target", target],
        { cwd: ROOT, env, encoding: "utf8" },
      );

      assert.equal(
        result.status,
        0,
        `${item.args.join(" ")}\n${result.stderr || result.stdout}`,
      );
      assert.equal(result.stderr, "", item.args.join(" "));
      assert.match(result.stdout, item.expected, item.args.join(" "));
      assert.deepEqual(fs.readdirSync(sandbox), [], `${item.args.join(" ")} 不应写入目标或用户配置`);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  }
});

test("帮助分支位于联网、写盘、交互和子进程入口之前", () => {
  const cases = [
    ["src/commands/init.js", "export async function init", "fs.existsSync(target)"],
    ["src/commands/update.js", "export async function update", "runV1UpdateCommand("],
    ["src/commands/self-check.js", "export async function selfCheck", "buildSelfCheck("],
    ["src/commands/self-update.js", "export async function selfUpdate", "buildSelfCheck("],
    ["src/commands/update-all.js", "export async function updateAll", "discoverFlowerProjects("],
    ["src/commands/update-check.js", "export async function updateCheck", "assertTrellisProject("],
    ["src/commands/telemetry.js", "export async function telemetry", "printStatus(process.env)"],
    ["src/commands/uninstall.js", "export async function uninstall", "runV1UninstallCommand("],
  ];

  for (const [file, signature, firstSideEffect] of cases) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    const body = source.slice(source.indexOf(signature));
    const helpIndex = body.indexOf("if (hasHelpFlag(");
    const sideEffectIndex = body.indexOf(firstSideEffect);
    assert.notEqual(helpIndex, -1, `${file} 缺少命令级帮助分支`);
    assert.notEqual(sideEffectIndex, -1, `${file} 缺少预期副作用边界`);
    assert.ok(helpIndex < sideEffectIndex, `${file} 帮助必须先于 ${firstSideEffect}`);
  }
});

test("已下线的 flower-trellis worktree 命令输出迁移引导且零写入退出", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "flower-cli-worktree-retired-"));
  try {
    const target = path.join(sandbox, "missing-target");
    const env = {
      ...process.env,
      HOME: path.join(sandbox, "home"),
      XDG_CONFIG_HOME: path.join(sandbox, "config"),
      APPDATA: path.join(sandbox, "appdata"),
      PATH: path.join(sandbox, "empty-path"),
    };
    const help = spawnSync(process.execPath, [CLI, "--help"], { cwd: ROOT, env, encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.doesNotMatch(help.stdout, /flower-trellis worktree/);

    for (const args of [["worktree"], ["worktree", "--help"], ["worktree", "status", "--target", target]]) {
      const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, env, encoding: "utf8" });
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /flower-trellis worktree 已下线/);
      assert.match(result.stderr, /git worktree/);
      assert.deepEqual(fs.readdirSync(sandbox), [], `${args.join(" ")} 不应写入目标或用户配置`);
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("CLI -v/--version 不再打印遗留 core/trellis 区块，且按 1.0 与 0.6 项目合理展示 project 版本", () => {
  const expectedCliVersion = flowerVersion();

  const runVersion = (cwd, flag = "-v") => {
    const result = spawnSync(process.execPath, [CLI, flag], {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stderr, "");
    return result.stdout.trimEnd();
  };

  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-cli-ver-plain-"));
  const v1Dir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-cli-ver-v1-"));
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-cli-ver-legacy-"));
  try {
    // 1. 非项目目录：仅输出 flower-trellis 单行，无 core/trellis 或 project 区块。
    for (const flag of ["-v", "--version"]) {
      const out = runVersion(plainDir, flag);
      assert.equal(out, `flower-trellis  ${expectedCliVersion}`);
      assert.doesNotMatch(out, /^core$|^\s+trellis\b|^project$/m);
      assert.deepEqual(fs.readdirSync(plainDir), []);
    }

    // 2. 1.0 项目目录：project 下只输出单行 .trellis，不重复打印 flower 也不含 core。
    fs.mkdirSync(path.join(v1Dir, ".trellis"), { recursive: true });
    fs.writeFileSync(path.join(v1Dir, ".trellis", ".version"), "1.0.0-next.6\n", "utf8");
    const v1Out = runVersion(v1Dir);
    assert.equal(
      v1Out,
      `flower-trellis  ${expectedCliVersion}\n\nproject\n  .trellis      1.0.0-next.6`,
    );

    // 3. 待迁移 0.6 老项目目录：保留 flower 与 .trellis 两行版本差异，但同样不含 core/trellis。
    fs.mkdirSync(path.join(legacyDir, ".trellis"), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, ".trellis", ".version"), "0.3.20\n", "utf8");
    writeLegacyManifest(legacyDir, {
      flowerVersion: "0.6.14",
      variant: "0.6",
      version: "0.3.20",
      skills: [],
      paths: [],
    });
    const legacyOut = runVersion(legacyDir);
    assert.equal(
      legacyOut,
      `flower-trellis  ${expectedCliVersion}\n\nproject\n  flower        0.6.14\n  .trellis      0.3.20`,
    );
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
    fs.rmSync(v1Dir, { recursive: true, force: true });
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});
