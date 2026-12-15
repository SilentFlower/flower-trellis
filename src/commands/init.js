import fs from "node:fs";
import { PLATFORM_FLAGS } from "../constants.js";
import { runV1InitCommand } from "../core/sync/cli-adapter.js";
import { getDeveloper, printBanner } from "../lib/banner.js";
import { hasHelpFlag } from "../lib/cli-args.js";
import { showCommandCompletion } from "../lib/command-completion.js";
import { pickPlatforms } from "../lib/pick-platforms.js";
import { reportTelemetry } from "../lib/telemetry.js";
import { beginTelemetryOperation, completeTelemetryOperation, observeTelemetryOperation } from "../lib/telemetry-operation.js";
import { checkForUpdate } from "../lib/update-check.js";

function printInitHelp() {
  console.log(`flower-trellis init — 初始化 1.0 独立精简工程框架（零上游、零 Python）

用法:
  ft init [--claude] [--codex] [--target <dir>] [--dry-run] [-y|--yes] [--json]

常用选项:
  --claude                仅启用 Claude Code（默认 Claude + Codex 双平台）
  --codex                 仅启用 Codex
  --target <dir>          目标项目目录（默认当前目录）
  --dry-run               零写盘预览
  -y, --yes               非交互执行
  --json                  输出 JSON 报告
  --no-update-check       跳过版本检查`);
}

/**
 * 执行 `ft init`：使用 1.0 自有同步引擎初始化项目。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @returns {Promise<void>}
 */
export async function init(ctx) {
  if (hasHelpFlag(ctx.passthrough)) {
    printInitHelp();
    return;
  }
  if (!ctx.telemetryOperation && !process.env.FLOWER_TELEMETRY_PARENT_OPERATION) {
    await observeTelemetryOperation(ctx, "init", (nested) => init(nested));
    return;
  }

  if (ctx.variant) {
    console.warn(`· 提示: --variant (${ctx.variant}) 在 1.0 已废弃并忽略。`);
  }

  const { target, passthrough, updateCheck } = ctx;
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`目标目录不存在:${target}`);
  }

  const isJson = passthrough.includes("--json");
  const isDryRun = passthrough.includes("--dry-run");
  const yes = passthrough.includes("-y") || passthrough.includes("--yes");
  const hasExplicitPlatform = passthrough.some((arg) => PLATFORM_FLAGS.includes(arg));

  let effectivePassthrough = [...passthrough];
  if (!isJson && !isDryRun && !yes && process.stdin.isTTY && process.stdout.isTTY) {
    printBanner(getDeveloper(passthrough, target));
    if (!hasExplicitPlatform) {
      const picked = await pickPlatforms();
      if (picked.length > 0) effectivePassthrough.push(...picked);
    }
  }

  if (updateCheck && !isJson) await checkForUpdate(ctx, "init");
  if (!isDryRun) beginTelemetryOperation(ctx);

  runV1InitCommand({ ...ctx, passthrough: effectivePassthrough });

  if (!isDryRun) {
    completeTelemetryOperation(ctx, "init");
    await reportTelemetry(target, "init_completed");
    if (!isJson) {
      await showCommandCompletion("init", target, { passthrough: effectivePassthrough });
    }
  }
}
