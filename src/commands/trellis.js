import { runV1ControlCommand } from "../core/sync/cli-adapter.js";
import {
  TRELLIS_CONTROL_ERROR_CODES,
  TrellisControlError,
} from "../lib/trellis-control-errors.js";

/**
 * 解析项目级启停控制子命令（`status` / `enable` / `disable`）。
 *
 * @param {string[]} argv 以控制子命令开头的参数
 * @returns {{command:"disable"|"enable"|"status",dryRun:boolean,force:boolean,json:boolean,help:boolean}} 解析结果
 */
export function parseTrellisControlArgs(argv) {
  const rootHelp = argv[0] === "--help" || argv[0] === "-h";
  const command = rootHelp ? "status" : (argv[0] || "status");
  if (!["disable", "enable", "status"].includes(command)) {
    throw new TrellisControlError(`未知控制命令:${command}`, {
      code: TRELLIS_CONTROL_ERROR_CODES.USAGE_ERROR,
    });
  }
  const parsed = { command, dryRun: false, force: false, json: false, help: rootHelp };
  for (const arg of argv.slice(1)) {
    if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--force" || arg === "-f") parsed.force = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else {
      throw new TrellisControlError(`未知参数:${arg}`, {
        code: TRELLIS_CONTROL_ERROR_CODES.USAGE_ERROR,
      });
    }
  }
  return parsed;
}

function printControlHelp(output = console) {
  output.log(`flower-trellis status|enable|disable — 1.0 项目级极简开关

用法:
  flower-trellis status [--target <dir>] [--json]
  flower-trellis disable [--target <dir>] [--dry-run] [--force] [--json]
  flower-trellis enable [--target <dir>] [--dry-run] [--force] [--json]`);
}

/**
 * 执行项目级 `status` / `enable` / `disable` 控制命令。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @param {{output?:{log:(message:string)=>void,error:(message:string)=>void}}} [options] 输出注入
 * @returns {Promise<number>} 进程退出码
 */
export async function trellis(ctx, options = {}) {
  const output = options.output || console;
  let parsed;
  try {
    parsed = parseTrellisControlArgs(ctx.passthrough || []);
  } catch (error) {
    output.error(`❌ ${error.message}`);
    return 2;
  }
  if (parsed.help) {
    printControlHelp(output);
    return 0;
  }
  try {
    return runV1ControlCommand(ctx, parsed, output);
  } catch (error) {
    output.error(`❌ ${error.message}`);
    return 1;
  }
}
