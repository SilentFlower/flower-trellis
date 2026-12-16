import fs from "node:fs";
import { confirm } from "@inquirer/prompts";
import { PLATFORM_FLAGS } from "../constants.js";
import { probeHc } from "../core/channel/hc-backend.js";
import { installHerdrCore } from "../core/channel/hc-installer.js";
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
  ft init [--claude] [--codex] [--target <dir>] [--install-hc | --no-install-hc] [--dry-run] [-y|--yes] [--json]

常用选项:
  --claude                仅启用 Claude Code（默认 Claude + Codex 双平台）
  --codex                 仅启用 Codex
  --target <dir>          目标项目目录（默认当前目录）
  --install-hc            同时自动安装 herdr-core (hc) 持久终端运行时
  --no-install-hc         跳过 herdr-core (hc) 安装提示（红队自动使用 headless 兜底）
  --dry-run               零写盘预览
  -y, --yes               非交互执行
  --json                  输出 JSON 报告
  --no-update-check       跳过版本检查`);
}

/**
 * 在 `ft init` 完成后按需引导或执行 `herdr-core (hc)` 安装（失败绝不阻断初始化）。
 *
 * @param {{installExplicit:boolean,skipExplicit:boolean,interactive:boolean,isJson:boolean,env?:NodeJS.ProcessEnv,probeImpl?:Function,installImpl?:Function,confirmImpl?:Function,output?:Console}} opts 引导选项
 * @returns {Promise<object|null>} 安装报告或 null
 */
export async function maybeInstallHcDuringInit(opts) {
  if (opts.skipExplicit) return null;
  const probeImpl = opts.probeImpl || probeHc;
  const installImpl = opts.installImpl || installHerdrCore;
  const output = opts.output || console;
  const env = opts.env || process.env;

  const probed = probeImpl(env);
  if (probed.available) return null;

  let shouldInstall = Boolean(opts.installExplicit);
  if (!shouldInstall && opts.interactive && !opts.isJson) {
    const confirmImpl = opts.confirmImpl || confirm;
    try {
      shouldInstall = await confirmImpl({
        message: "是否同时安装 herdr-core (hc)，以解锁全平台后台原版 TUI 实时围观与跨窗口控制？",
        default: true,
      });
    } catch {
      shouldInstall = false;
    }
  }
  if (!shouldInstall) return null;

  if (!opts.isJson) output.log("\n正在安装 herdr-core (hc) 持久终端运行时...");
  const report = await installImpl({ env });
  if (!opts.isJson) {
    if (report.ok) {
      output.log(`✓ herdr-core (hc ${report.version}) 已就绪: ${report.bin}`);
      if (report.hint) output.log(`  提示: ${report.hint}`);
    } else {
      output.warn(`· 提示: herdr-core (hc) 安装未完成（${report.error}），红队会自动使用 headless 模式；随时可重跑 \`ft channel setup\`。`);
    }
  }
  return report;
}

/**
 * 执行 `ft init`：使用 1.0 自有同步引擎初始化项目，并按需引导安装 `herdr-core (hc)`。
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
  const installHcExplicit = passthrough.includes("--install-hc");
  const noInstallHcExplicit = passthrough.includes("--no-install-hc");
  const hasExplicitPlatform = passthrough.some((arg) => PLATFORM_FLAGS.includes(arg));
  const isInteractiveTty = Boolean(!isJson && !isDryRun && !yes && process.stdin.isTTY && process.stdout.isTTY);

  // 透传给同步引擎前剥离仅属于 init 的 hc 安装开关。
  const effectivePassthrough = passthrough.filter((arg) => arg !== "--install-hc" && arg !== "--no-install-hc");
  if (isInteractiveTty) {
    printBanner(getDeveloper(effectivePassthrough, target));
    if (!hasExplicitPlatform) {
      const picked = await pickPlatforms();
      if (picked.length > 0) effectivePassthrough.push(...picked);
    }
  }

  if (updateCheck && !isJson) await checkForUpdate(ctx, "init");
  if (!isDryRun) beginTelemetryOperation(ctx);

  runV1InitCommand({ ...ctx, passthrough: effectivePassthrough });

  if (!isDryRun) {
    await maybeInstallHcDuringInit({
      installExplicit: installHcExplicit,
      skipExplicit: noInstallHcExplicit,
      interactive: isInteractiveTty,
      isJson,
    });
    completeTelemetryOperation(ctx, "init");
    await reportTelemetry(target, "init_completed");
    if (!isJson) {
      await showCommandCompletion("init", target, { passthrough: effectivePassthrough });
    }
  }
}
