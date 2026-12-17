import fs from "node:fs";
import { PLATFORM_FLAGS } from "../constants.js";
import { ensureHerdrCoreInstalled } from "../core/channel/hc-installer.js";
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
  ftl init [--claude] [--codex] [--target <dir>] [--install-hc | --no-install-hc] [--dry-run] [-y|--yes] [--json]

常用选项:
  --claude                仅启用 Claude Code（默认 Claude + Codex 双平台）
  --codex                 仅启用 Codex
  --target <dir>          目标项目目录（默认当前目录）
  --install-hc            强制检查并安装 herdr-core (hc)（忽略失败冷却）
  --no-install-hc         跳过默认自动安装 herdr-core (hc)（红队自动使用 headless 兜底）
  --dry-run               零写盘预览
  -y, --yes               非交互执行
  --json                  输出 JSON 报告
  --no-update-check       跳过版本检查`);
}

/**
 * 在 `ftl init` / `ftl update` 完成后默认自动确保 `herdr-core (hc)` 已安装（离线/失败绝不阻断主流程）。
 *
 * @param {{installExplicit?:boolean,skipExplicit?:boolean,isJson?:boolean,env?:NodeJS.ProcessEnv,probeImpl?:Function,installImpl?:Function,cooldownFile?:string|null,output?:Console}} opts 安装选项
 * @returns {Promise<object|null>} 安装报告或 null
 */
export async function maybeInstallHcDuringInit(opts = {}) {
  const output = opts.output || console;
  const res = await ensureHerdrCoreInstalled({
    explicit: Boolean(opts.installExplicit),
    skip: Boolean(opts.skipExplicit),
    env: opts.env,
    probeImpl: opts.probeImpl,
    installImpl: opts.installImpl,
    cooldownFile: opts.cooldownFile,
    onStart: () => {
      if (!opts.isJson) output.log("\n正在默认自动安装 herdr-core (hc) 持久终端运行时...");
    },
  });

  if (res.skipped || res.alreadyInstalled) return null;
  if (!opts.isJson) {
    if (res.available) {
      output.log(`✓ herdr-core (hc ${res.version}) 已就绪: ${res.bin}`);
      if (res.hint) output.log(`  提示: ${res.hint}`);
    } else {
      output.warn(`· 提示: herdr-core (hc) 自动安装未完成（${res.error}），红队会自动使用 headless 模式；随时可手动执行 \`ftl channel setup\`。`);
    }
  }
  return res;
}

/**
 * 执行 `ftl init`：使用 1.0 自有同步引擎初始化项目，并默认自动安装 `herdr-core (hc)`。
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

  // --dry-run 严格零写盘，跳过可能刷新 .flower/update-check.tmp 的版本探测。
  if (updateCheck && !isJson && !isDryRun) await checkForUpdate(ctx, "init");
  if (!isDryRun) beginTelemetryOperation(ctx);

  runV1InitCommand({ ...ctx, passthrough: effectivePassthrough });

  if (!isDryRun) {
    await maybeInstallHcDuringInit({
      installExplicit: installHcExplicit,
      skipExplicit: noInstallHcExplicit,
      isJson,
    });
    completeTelemetryOperation(ctx, "init");
    await reportTelemetry(target, "init_completed");
    if (!isJson) {
      await showCommandCompletion("init", target, { passthrough: effectivePassthrough });
    }
  }
}
