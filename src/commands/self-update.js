import { timeOperation } from "../lib/operation-timing.js";
import { observeTelemetryOperation, beginTelemetryOperation, completeTelemetryOperation } from "../lib/telemetry-operation.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildSelfCheck,
  projectUpdateCommand,
  projectUpdateForwardArgs,
  safetyState,
} from "../lib/self-check.js";
import { installFlowerVersion } from "../lib/update-check.js";
import { hasHelpFlag } from "../lib/cli-args.js";
import { collectPostUpdateHealth } from "./update.js";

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
function runCommand(command, args, cwd, failureMessage, env = process.env, options = {}) {
  const useShell = options.shell !== undefined ? options.shell : process.platform === "win32";
  const res = spawnSync(command, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: useShell,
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

function quoteCliArg(value) {
  const text = String(value || "");
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(text)) return text;
  return JSON.stringify(text);
}

/**
 * 按升级后 Spec 健康状态与待归档已完成任务两个独立信号，动态组合 AI 后续动作指引；
 * 传入 `target` 时将 `--target` 显式绑定到归档与治理命令，防止跨目录升级误操作当前目录。
 *
 * @param {{spec:{errors:number,warnings:number,topFiles?:string[]}|null,unarchivedCompletedTasks:{count:number,ids:string[]}|null}} health 升级后只读健康摘要
 * @param {string|null} [target] 目标项目根目录
 * @returns {string} 给宿主 AI 的结构化后续指令
 */
export function buildSelfUpdateAiInstruction(health, target = null) {
  const hasSpecIssues = Boolean(health?.spec && (health.spec.errors > 0 || health.spec.warnings > 0));
  const hasUnarchived = Boolean(health?.unarchivedCompletedTasks && health.unarchivedCompletedTasks.count > 0);
  const targetFlag = target ? ` --target ${quoteCliArg(target)}` : "";
  const scopeNote = target ? `（均限定在目标项目 ${target}）` : "";
  const actions = [];
  if (hasSpecIssues) {
    actions.push(
      `先加载 \`ftl-spec\` 在目标项目执行 \`prune\` 清理 .trellis/spec/（发现 ${health.spec.errors} 处错误、${health.spec.warnings} 处警告，可先运行 \`ftl spec lint${targetFlag}\`；按 ftl-spec prune 规则直接清理/归档/等价精炼，拿不准条款原地保留并随下方提交计划汇总）`,
    );
  }
  if (hasUnarchived) {
    const sample = health.unarchivedCompletedTasks.ids.slice(0, 3).join(", ");
    const suffix = health.unarchivedCompletedTasks.count > 3 ? ", ..." : "";
    actions.push(
      `执行 \`ftl task archive --completed${targetFlag}\` 归档 ${health.unarchivedCompletedTasks.count} 个已完成未归档任务（${sample}${suffix}）`,
    );
  }
  if (actions.length > 0) {
    return `升级同步已完成，请同轮完成升级后置治理${scopeNote}：${actions.join("；并")}；完成后再加载并遵循 \`ftl-push\`（兼容 \`trellis-push\`），将目标项目本次受管升级与同轮清理/归档结果分组展示在同一份精确提交计划中等待一次确认。`;
  }
  return `必须先加载并遵循 \`ftl-push\`（兼容 \`trellis-push\`）${scopeNote},不得用自行 Git 检查或手写计划替代;以本次升级变动为默认候选,展示文件列表和 commit message 后等待确认。`;
}

/**
 * flower-trellis self-update:执行受控自更新与 1.0 项目同步。
 *
 * 默认项目 update 阶段追加 `--force`（非交互应用；1.0 同步引擎对任何用户魔改受管文件
 * 均强制先归档至 `.trellis/.legacy-preserved/`，绝不静默丢弃），亦可通过 `--` 透传参数给 `ftl update`。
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
    // 仅在 0.6 遗留项目 Trellis 版本与 Flower 版本不一致时补充展示，避免 1.0 重复输出冗余行。
    if (check.project?.trellisVersion && check.project.trellisVersion !== check.project?.flowerVersion) {
      console.log(`  · 捆绑 Trellis:${check.current?.bundledTrellisVersion || "unknown"}`);
      console.log(`  · 项目 Trellis:${check.project.trellisVersion}`);
    }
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
  // 若刚完成全局升级，调用 PATH 上的新版 `flower-trellis`；未触发全局升级（如 --project-only）时直接复用当前 CLI 入口，避免 npx/CI 无全局安装时 ENOENT。
  const localCliEntry = fileURLToPath(new URL("../../bin/flower-trellis.js", import.meta.url));
  const updateCmd = shouldInstallFlower ? "flower-trellis" : process.execPath;
  const updateArgs = shouldInstallFlower ? projectArgs : [localCliEntry, ...projectArgs];
  timeOperation("self-update", "项目更新（含子阶段及交互等待）", () => runCommand(
    updateCmd,
    updateArgs,
    ctx.target,
    "目标项目重叠加失败,请手动运行:" + projectUpdateCommand(ctx.target, forwarded),
    { ...process.env, FLOWER_TELEMETRY_PARENT_OPERATION: ctx.telemetryOperation?.id || "self_update" },
    { shell: shouldInstallFlower ? process.platform === "win32" : false },
  ));

  completeTelemetryOperation(ctx, "self_update");
  const dirty = gitDirtySummary(ctx.target);
  const postHealth = collectPostUpdateHealth(ctx.target);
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
    spec_health: postHealth.spec
      ? {
        errors: postHealth.spec.errors,
        warnings: postHealth.spec.warnings,
        top_files: postHealth.spec.topFiles,
      }
      : null,
    unarchived_completed_tasks: postHealth.unarchivedCompletedTasks,
    post_action: "run_trellis_push_confirmation",
    release_notes: check.releaseNotes || null,
    ai_instruction: buildSelfUpdateAiInstruction(postHealth, ctx.target),
  });
}
