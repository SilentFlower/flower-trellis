/**
 * `ftl hook <session-start|telemetry>` 命令入口（纯 Node.js，零 Python）。
 */
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  readHookStdinJson,
  runSessionStartHook,
  runTelemetryHook,
} from "../core/runtime/hook.js";

function printHookHelp(output = console) {
  output.log(`flower-trellis hook — 无 Python 宿主 Hook 运行时

用法:
  flower-trellis hook session-start [--platform <claude|codex>] [--target <dir>]
  flower-trellis hook telemetry --platform <claude|codex> [--target <dir>]

选项:
  --platform <name>  宿主平台（claude | codex）
  --target <dir>     显式目标项目目录（默认从 stdin cwd 或当前目录向上查找）`);
}

function parseHookArgs(argv) {
  const sub = argv[0] && !argv[0].startsWith("-") ? argv[0] : null;
  let platform = null;
  for (let i = sub ? 1 : 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--platform") {
      platform = argv[++i] || null;
    } else if (token.startsWith("--platform=")) {
      platform = token.slice("--platform=".length) || null;
    }
  }
  return { sub, platform };
}

/**
 * 执行 `ftl hook` 子命令。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @param {{output?:{log:(msg:string)=>void,error:(msg:string)=>void},stdin?:NodeJS.ReadableStream}} [options] 测试注入项
 * @returns {Promise<number>} 进程退出码
 */
export async function hook(ctx, options = {}) {
  const output = options.output || console;
  const passthrough = ctx.passthrough || [];
  if (hasHelpFlag(passthrough) || passthrough.length === 0) {
    printHookHelp(output);
    return 0;
  }

  const { sub, platform } = parseHookArgs(passthrough);
  if (sub === "session-start") {
    const stdinData = await readHookStdinJson(options.stdin ?? process.stdin);
    const payload = runSessionStartHook({
      target: ctx.targetExplicit ? ctx.target : null,
      cwd: ctx.target,
      platform,
      stdinData,
      allowBackgroundRefresh: true,
    });
    if (payload) {
      output.log(JSON.stringify(payload));
    }
    return 0;
  }

  if (sub === "telemetry") {
    const stdinData = await readHookStdinJson(options.stdin ?? process.stdin);
    runTelemetryHook({
      target: ctx.targetExplicit ? ctx.target : null,
      cwd: ctx.target,
      platform,
      stdinData,
    });
    return 0;
  }

  output.error(`未知 hook 子命令:${sub || "(空)"}`);
  return 2;
}
