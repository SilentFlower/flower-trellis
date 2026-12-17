import { timeOperation } from "../lib/operation-timing.js";
import { observeTelemetryOperation, beginTelemetryOperation, completeTelemetryOperation } from "../lib/telemetry-operation.js";
import { spawnSync } from "node:child_process";
import {
  buildSelfCheck,
  projectUpdateCommand,
  projectUpdateForwardArgs,
  safetyState,
} from "../lib/self-check.js";
import { installFlowerVersion } from "../lib/update-check.js";
import { hasHelpFlag } from "../lib/cli-args.js";

/** 打印 self-update 命令帮助。 */
function printSelfUpdateHelp() {
  console.log(`flower-trellis self-update — 更新全局 Flower 并重叠加当前项目

用法:
  flower-trellis self-update --target <dir> --dry-run
  flower-trellis self-update --target <dir> --yes [--project-only] [-- <update flags>]

选项:
  --dry-run       只展示全局升级、项目更新与安全检查
  -y, --yes       确认真实写入
  --project-only  跳过全局包升级，仅修复项目版本差异
  --              把后续冲突策略转发给项目 update

建议先运行 --dry-run；真实更新完成后按输出进入 ftl-push。`);
}

/** 判断参数里是否包含指定 flag。 */
function hasFlag(args, name) {
  return args.includes(name);
}

/** 执行命令并在失败时给出统一错误。 */
function runCommand(command, args, cwd, failureMessage, env = process.env) {
  const res = spawnSync(command, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0) {
    const reason = res.error ? res.error.message : `退出码 ${res.status ?? 1}`;
    throw Object.assign(new Error(`${failureMessage}(${reason})`), { code: res.status === 130 ? "FLOWER_OPERATION_CANCELLED" : "FLOWER_UPSTREAM_FAILED" });
  }
}

/** 读取目标 git 工作区变动数量,只作为 self-update 后续动作提示。 */
function gitDirtySummary(target) {
  const common = {
    cwd: target,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 1500,
  };
  const root = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], common);
  if (root.error || root.status !== 0 || String(root.stdout || "").trim() !== "true") {
    return {
      checked: false,
      reason: "not_git_repo",
      dirtyCount: 0,
      changedFilesDetected: false,
      files: [],
    };
  }
  const status = spawnSync("git", ["status", "--porcelain"], common);
  if (status.error || status.status !== 0) {
    return {
      checked: false,
      reason: "git_status_failed",
      dirtyCount: 0,
      changedFilesDetected: false,
      files: [],
    };
  }
  const files = String(status.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    checked: true,
    reason: null,
    dirtyCount: files.length,
    changedFilesDetected: files.length > 0,
    files: files.slice(0, 20),
  };
}

/** 打印 release notes 预览行。 */
function printReleaseNotesPreview(releaseNotes) {
  if (!releaseNotes) return;
  const versions = Array.isArray(releaseNotes.versions) ? releaseNotes.versions : [];
  if (!versions.length) {
    if (releaseNotes.unavailable) console.log("  · 更新内容:未获取到可用 release notes");
    return;
  }
  console.log("  · 更新内容:");
  for (const entry of versions) {
    const suffix = entry.truncated ? " (已截断)" : "";
    console.log(`    - ${entry.version}${suffix}:${entry.body}`);
  }
  if (releaseNotes.moreVersions) {
    console.log("    - 还有更多版本变更未展示");
  }
}

/** 打印结构化 self-update 结果块。 */
function printFlowerUpdateResult(fields) {
  console.log("<flower-update-result>");
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (typeof value === "object" && value !== null) {
      console.log(`${key}: ${JSON.stringify(value)}`);
    } else {
      console.log(`${key}: ${value}`);
    }
  }
  console.log("</flower-update-result>");
}

/**
 * flower-trellis self-update:执行受控自更新与项目重叠加。
 *
 * 默认项目 update 阶段追加 `--force`,等价 Trellis 交互里的 Apply Overwrite to all。
 * 用户可通过 `--` 透传 `--skip-all` / `--create-new` 等上游冲突策略覆盖默认。
 *
 * @param {object} ctx 见 cli-args.js 的 parseCliArgs()
 * @returns {Promise<void>}
 */
export async function selfUpdate(ctx) {
  if (hasHelpFlag(ctx.passthrough)) return executeSelfUpdate(ctx);
  return timeOperation("self-update", "流程总计（包含子阶段及交互等待）", () => observeTelemetryOperation(ctx, "self_update", executeSelfUpdate));
}

/** 执行已建立外部操作上下文的命令。
 * @param {object} ctx 命令上下文
 * @returns {Promise<void>} 完成
 */
async function executeSelfUpdate(ctx) {
  if (hasHelpFlag(ctx.passthrough)) {
    printSelfUpdateHelp();
    return;
  }
  const dryRun = hasFlag(ctx.passthrough, "--dry-run");
  const yes = hasFlag(ctx.passthrough, "--yes") || hasFlag(ctx.passthrough, "-y");
  const projectOnly = hasFlag(ctx.passthrough, "--project-only");
  const forwarded = ctx.forwarded || [];
  const projectArgs = [
    "update",
    "--target",
    ctx.target,
    "--no-update-check",
    ...projectUpdateForwardArgs(forwarded),
  ];
  const check = await timeOperation("self-update", "预检", () => buildSelfCheck(ctx.target, {
    writeCache: !dryRun,
    forceRemote: !projectOnly,
    ignorePromptSuppression: true,
  }));
  const shouldInstallFlower = !projectOnly && check.status === "update_available" && check.recommendation;
  const isProjectAheadWithoutCliUpgrade = !shouldInstallFlower && check.project?.versionRelation === "ahead";
  const effectiveSafety = check.safety || safetyState(
    ctx.target,
    projectOnly ? "project_out_of_sync" : check.status,
    projectUpdateCommand(ctx.target, forwarded),
  );

  if (dryRun) {
    console.log("self-update dry-run:");
    if (shouldInstallFlower) {
      console.log(`  · 全局升级:${check.recommendation.command}`);
    } else {
      console.log("  · 全局升级:跳过");
    }
    if (isProjectAheadWithoutCliUpgrade) {
      console.log(`  · 项目更新:跳过（项目版本 ${check.project?.flowerVersion} 高于本机 CLI ${check.current?.flowerVersion}，拒绝降级）`);
    } else {
      console.log(`  · 项目更新:${projectUpdateCommand(ctx.target, forwarded)}`);
    }
    console.log(`  · 当前状态:${check.status}${check.project?.versionRelation ? ` (${check.project.versionRelation})` : ""}`);
    console.log(`  · 目标:${ctx.target}`);
    console.log(`  · 当前 flower:${check.current?.flowerVersion || "unknown"}`);
    console.log(`  · 项目 flower:${check.project?.flowerVersion || "unknown"}`);
    console.log(`  · 捆绑 Trellis:${check.current?.bundledTrellisVersion || "unknown"}`);
    console.log(`  · 项目 Trellis:${check.project?.trellisVersion || "unknown"}`);
    console.log(
      `  · 安全检查:${effectiveSafety.safe ? "通过" : `需确认(${effectiveSafety.reasons.join(", ") || "无可用结果"})`}`,
    );
    printReleaseNotesPreview(check.releaseNotes);
    console.log(`  · 写入:否`);
    printFlowerUpdateResult({
      status: "dry_run",
      target: ctx.target,
      write: false,
      current_status: check.status,
      version_relation: check.project?.versionRelation || null,
      post_action_preview: "run_trellis_push_after_real_update",
      release_notes: check.releaseNotes || null,
    });
    return;
  }

  if (!yes) {
    throw new Error("self-update 执行写入前需要 --yes;如需预览请使用 --dry-run");
  }

  if (isProjectAheadWithoutCliUpgrade) {
    throw new Error(
      `当前项目版本（${check.project?.flowerVersion}）高于本机 CLI（${check.current?.flowerVersion}），拒绝通过 self-update 反向降级项目；请先升级本机 CLI`,
    );
  }

  if (!shouldInstallFlower && !projectOnly && check.status !== "project_out_of_sync") {
    console.log(check.status === "project_unknown"
      ? "  · 项目 Flower 版本无法确认，未执行更新；请核对目标目录的 .flower/plugin-lock.json 或按需执行 flower-trellis init"
      : `  · 当前状态:${check.status},无需执行 self-update`);
    return;
  }

  beginTelemetryOperation(ctx);
  if (shouldInstallFlower) {
    console.log("  · 正在安装 Flower 新版本");
    const res = timeOperation("self-update", "全局安装", () => installFlowerVersion(check.recommendation.version, { cwd: ctx.target }));
    if (res.status !== 0) {
      const reason = res.error ? res.error.message : `退出码 ${res.status ?? 1}`;
      throw Object.assign(new Error(`全局 flower-trellis 升级失败(${reason})`), { code: res.status === 130 ? "FLOWER_OPERATION_CANCELLED" : "FLOWER_UPSTREAM_FAILED" });
    }
  } else {
    console.log("  · 跳过全局 flower-trellis 升级");
  }

  console.log("  · 正在更新目标项目");
  timeOperation("self-update", "项目更新（含子阶段及交互等待）", () => runCommand(
    "flower-trellis",
    projectArgs,
    ctx.target,
    "目标项目重叠加失败,请手动运行:" + projectUpdateCommand(ctx.target, forwarded),
    { ...process.env, FLOWER_TELEMETRY_PARENT_OPERATION: ctx.telemetryOperation?.id || "self_update" },
  ));

  completeTelemetryOperation(ctx, "self_update");
  const dirty = gitDirtySummary(ctx.target);
  console.log(`\n🌸 flower-trellis self-update 完成 → ${ctx.target}`);
  console.log("  · 提示: 如曾通过 0.6.x 全局安装过旧上游包，可按需手动清理: npm uninstall -g @mindfoldhq/trellis");
  printFlowerUpdateResult({
    status: "completed",
    target: ctx.target,
    write: true,
    git_dirty_count: dirty.dirtyCount,
    changed_files_detected: dirty.changedFilesDetected,
    changed_files_sample: dirty.files,
    git_check_reason: dirty.reason,
    post_action: "run_trellis_push_confirmation",
    release_notes: check.releaseNotes || null,
    ai_instruction:
      "必须先加载并遵循 `ftl-push`（兼容 `trellis-push`）,不得用自行 Git 检查或手写计划替代;以本次升级变动为默认候选,展示文件列表和 commit message 后等待确认。",
  });
}
