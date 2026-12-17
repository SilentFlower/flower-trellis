import { runV1UninstallCommand } from "../core/sync/cli-adapter.js";
import { hasHelpFlag } from "../lib/cli-args.js";

function printUninstallHelp() {
  console.log(`flower-trellis uninstall — 干净卸载 1.0 受管资产（保留用户修改与 spec/tasks/workspace）

用法:
  ftl uninstall [--target <dir>] [--dry-run] [--json]

选项:
  --dry-run       零写盘预览清理计划
  --target <dir>  目标项目目录
  --json          输出 JSON 报告`);
}

/**
 * 执行 `ftl uninstall`：按 1.0 三方哈希干净卸载并摘除宿主 `ftl hook`。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @returns {Promise<void>}
 */
export async function uninstall(ctx) {
  if (hasHelpFlag(ctx.passthrough)) {
    printUninstallHelp();
    return;
  }
  runV1UninstallCommand(ctx);
}
