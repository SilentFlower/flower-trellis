/**
 * `ftl task <new|list|current|switch|clear|complete|archive>` 命令入口（纯 Node.js，零业务仓脚本）。
 */
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  archiveCompletedTasks,
  archiveTask,
  clearCurrentTask,
  completeTask,
  createTask,
  getCurrentTask,
  listTasks,
  switchTask,
} from "../core/runtime/task.js";

function printTaskHelp(output = console) {
  output.log(`flower-trellis task — 极简任务目录与状态管理

用法:
  flower-trellis task new <slug> [--title <text>] [--target <dir>] [--json]
  flower-trellis task list [--all] [--target <dir>] [--json]
  flower-trellis task current [--target <dir>] [--json]
  flower-trellis task switch <id> [--target <dir>] [--json]   # 别名 use
  flower-trellis task clear [--target <dir>] [--json]
  flower-trellis task complete [id] [--no-archive] [--target <dir>] [--json]
  flower-trellis task archive [<id> | --completed] [--target <dir>] [--json]`);
}

function parseTaskArgs(argv) {
  const sub = argv[0] && !argv[0].startsWith("-") ? argv[0] : "list";
  const positionals = [];
  let title = null;
  let all = false;
  let noArchive = false;
  let completed = false;
  let json = false;
  for (let i = argv[0] && !argv[0].startsWith("-") ? 1 : 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--title") title = argv[++i] || null;
    else if (token.startsWith("--title=")) title = token.slice("--title=".length) || null;
    else if (token === "--all" || token === "-a") all = true;
    else if (token === "--no-archive" || token === "--keep") noArchive = true;
    else if (token === "--completed") completed = true;
    else if (token === "--json") json = true;
    else if (token.startsWith("-")) throw new Error(`未知 task 参数:${token}`);
    else positionals.push(token);
  }
  return { sub, positionals, title, all, noArchive, completed, json };
}

/**
 * 执行 `ftl task` 子命令。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @param {{output?:{log:(msg:string)=>void,error:(msg:string)=>void}}} [options] 测试输出注入
 * @returns {Promise<number>} 进程退出码
 */
export async function task(ctx, options = {}) {
  const output = options.output || console;
  const passthrough = ctx.passthrough || [];
  if (hasHelpFlag(passthrough)) {
    printTaskHelp(output);
    return 0;
  }

  let parsed;
  try {
    parsed = parseTaskArgs(passthrough);
  } catch (error) {
    output.error(`❌ ${error.message}`);
    return 2;
  }

  try {
    if (parsed.sub === "new") {
      const slug = parsed.positionals[0];
      if (!slug) {
        output.error("❌ 缺少任务 slug:用法 flower-trellis task new <slug> [--title <text>]");
        return 2;
      }
      const created = createTask(ctx.target, { slug, title: parsed.title || undefined });
      if (parsed.json) output.log(JSON.stringify(created, null, 2));
      else output.log(`✓ 已创建并激活任务: ${created.path} (${created.task.title})`);
      return 0;
    }

    if (parsed.sub === "list") {
      const result = listTasks(ctx.target, { all: parsed.all });
      if (parsed.json) {
        output.log(JSON.stringify(result, null, 2));
      } else if (result.tasks.length === 0) {
        output.log("当前无活跃任务。");
      } else {
        for (const item of result.tasks) {
          const mark = item.isCurrent ? "*" : " ";
          output.log(`${mark} ${item.id}  [${item.status}]  ${item.title}`);
        }
      }
      return 0;
    }

    if (parsed.sub === "current") {
      const current = getCurrentTask(ctx.target);
      if (parsed.json) {
        output.log(JSON.stringify(current, null, 2));
      } else if (current.status === "active") {
        output.log(`${current.path} (${current.task?.title || current.id})`);
      } else if (current.status === "missing") {
        output.log(`缺失任务指针: ${current.path}`);
      } else if (current.status === "invalid") {
        output.log(`非法任务指针: ${current.path}`);
      } else {
        output.log("无活跃任务");
      }
      return current.status === "invalid" ? 1 : 0;
    }

    if (parsed.sub === "switch" || parsed.sub === "use") {
      const id = parsed.positionals[0];
      if (!id) {
        output.error("❌ 缺少任务 ID:用法 flower-trellis task switch <id>");
        return 2;
      }
      const switched = switchTask(ctx.target, { id });
      if (parsed.json) output.log(JSON.stringify(switched, null, 2));
      else output.log(`✓ 已切换当前任务: ${switched.path}${switched.task?.title ? ` (${switched.task.title})` : ""}`);
      return 0;
    }

    if (parsed.sub === "clear") {
      const cleared = clearCurrentTask(ctx.target);
      if (parsed.json) output.log(JSON.stringify(cleared, null, 2));
      else if (cleared.cleared) output.log(`✓ 已清空当前任务指针${cleared.previous ? `（原指向 ${cleared.previous}）` : ""}`);
      else output.log("当前无活跃任务指针，无需清理。");
      return 0;
    }

    if (parsed.sub === "complete") {
      const done = completeTask(ctx.target, {
        id: parsed.positionals[0] || null,
        archive: !parsed.noArchive,
      });
      if (parsed.json) output.log(JSON.stringify(done, null, 2));
      else if (done.archived) output.log(`✓ 已完成并归档任务: ${done.previousPath} → ${done.archivedTo}`);
      else output.log(`✓ 已完成任务: ${done.path}`);
      return 0;
    }

    if (parsed.sub === "archive") {
      if (parsed.completed) {
        const batch = archiveCompletedTasks(ctx.target);
        if (parsed.json) {
          output.log(JSON.stringify(batch, null, 2));
        } else if (batch.archived.length === 0 && batch.skipped.length === 0) {
          output.log("没有待归档的已完成任务。");
        } else {
          for (const item of batch.archived) {
            output.log(`✓ 已归档: ${item.from} → ${item.to}`);
          }
          for (const item of batch.skipped) {
            output.log(`· 跳过 ${item.id}: ${item.reason}`);
          }
        }
        return batch.skipped.length > 0 ? 1 : 0;
      }
      const id = parsed.positionals[0];
      if (!id) {
        output.error("❌ 缺少任务 ID:用法 flower-trellis task archive <id> 或 --completed");
        return 2;
      }
      const res = archiveTask(ctx.target, { id });
      if (parsed.json) output.log(JSON.stringify(res, null, 2));
      else output.log(`✓ 已归档任务: ${res.from} → ${res.to}`);
      return 0;
    }

    output.error(`❌ 未知 task 子命令:${parsed.sub}`);
    return 2;
  } catch (error) {
    if (parsed.json) {
      output.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
    } else {
      output.error(`❌ ${error.message}`);
    }
    return 1;
  }
}
