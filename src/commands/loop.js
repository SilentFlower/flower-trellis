/**
 * `ftl loop` 极简原生显式 DAG 任务循环 CLI 入口（纯 Node.js，零业务仓脚本）。
 */
import { summarizeToolAction } from "../core/channel/tool-summary.js";
import {
  commitLoopTask,
  failLoopTask,
  getLoopStatus,
  nextLoopTask,
  runLoopRedTeam,
  startLoop,
  stopLoop,
} from "../core/loop/index.js";
import { hasHelpFlag } from "../lib/cli-args.js";

function printLoopHelp(output = console) {
  output.log(`flower-trellis loop — 极简显式 DAG 任务队列与本地 commit-only 闭环

用法:
  ftl loop start <t1> [t2...] [--depends-on <child:parent>...] [--max-fix-rounds <n>]
                             [--require-red-team] [--allow-open-questions] [--target <dir>] [--json]
  ftl loop next [--target <dir>] [--json]
  ftl loop status [--target <dir>] [--json]
  ftl loop red-team [id] [--mode <design|diff>] [--tui [--open]|--headless] [--provider <codex|claude>]
                        [--model <m>] [--context <text-or-file>] [--force] [--target <dir>] [--json]
  ftl loop commit [id] [-m <msg>] [--files <p1,p2>...] [--allow-no-red-team] [--target <dir>] [--json]
  ftl loop fail [id] [--reason <text>] [--retry] [--target <dir>] [--json]
  ftl loop stop [--reset] [--target <dir>] [--json]`);
}

function requireOptionValue(argv, index, flag) {
  const val = argv[index + 1];
  if (val === undefined || (val.startsWith("-") && val !== "-")) {
    throw new Error(`参数 ${flag} 缺少必填值`);
  }
  return val;
}

function parseLoopArgs(argv) {
  const opts = {
    subcommand: null,
    positionals: [],
    target: process.cwd(),
    dependsOn: [],
    maxFixRounds: undefined,
    requireRedTeam: false,
    allowOpenQuestions: false,
    mode: "diff",
    transport: null,
    open: false,
    provider: null,
    model: null,
    context: null,
    force: false,
    message: null,
    files: [],
    filesSpecified: false,
    allowNoRedTeam: false,
    reason: null,
    retry: false,
    reset: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!opts.subcommand && !arg.startsWith("-")) {
      opts.subcommand = arg;
      continue;
    }
    if (arg === "--target") {
      opts.target = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--depends-on") {
      opts.dependsOn.push(requireOptionValue(argv, i, arg));
      i += 1;
    } else if (arg === "--max-fix-rounds") {
      const raw = requireOptionValue(argv, i, arg);
      i += 1;
      if (!/^\d+$/.test(raw)) throw new Error(`--max-fix-rounds 必须为非负整数:${raw}`);
      opts.maxFixRounds = Number.parseInt(raw, 10);
    } else if (arg === "--require-red-team") opts.requireRedTeam = true;
    else if (arg === "--allow-open-questions") opts.allowOpenQuestions = true;
    else if (arg === "--mode") {
      opts.mode = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--tui") opts.transport = "tui";
    else if (arg === "--open") opts.open = true;
    else if (arg === "--headless") opts.transport = "headless";
    else if (arg === "--provider") {
      opts.provider = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--model") {
      opts.model = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--context") {
      opts.context = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--force") opts.force = true;
    else if (arg === "-m" || arg === "--message") {
      opts.message = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--files") {
      opts.filesSpecified = true;
      const raw = requireOptionValue(argv, i, arg);
      i += 1;
      const parsed = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parsed.length === 0) throw new Error("--files 不能为空，请指定至少一个精确文件路径");
      for (const item of parsed) opts.files.push(item);
    } else if (arg === "--allow-no-red-team") opts.allowNoRedTeam = true;
    else if (arg === "--reason") {
      opts.reason = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--retry") opts.retry = true;
    else if (arg === "--reset") opts.reset = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("-")) throw new Error(`未知 loop 参数:${arg}`);
    else opts.positionals.push(arg);
  }
  return opts;
}

/**
 * 执行 `ftl loop` 子命令。
 *
 * @param {string[]} argv 子命令参数列表
 * @returns {Promise<void>}
 */
export async function loop(argv = []) {
  if (argv.length === 0 || hasHelpFlag(argv)) {
    printLoopHelp();
    return;
  }

  let opts;
  try {
    opts = parseLoopArgs(argv);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    const sub = opts.subcommand;

    if (sub === "start") {
      const res = startLoop(opts.target, {
        tasks: opts.positionals,
        dependsOn: opts.dependsOn,
        maxFixRounds: opts.maxFixRounds,
        requireRedTeam: opts.requireRedTeam,
        allowOpenQuestions: opts.allowOpenQuestions,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        console.error(`❌ ${res.error}`);
        for (const item of res.blockedTasks || []) {
          console.error(`  - ${item.id}:`);
          for (const q of item.questions) console.error(`      • ${q}`);
        }
      } else {
        const s = res.state;
        console.log(`✓ 已启动任务循环 ${s.id}（共 ${s.order.length} 项，受保护脏基线 ${Object.keys(s.protectedBaseline).length} 个路径）`);
        console.log(`  下一步: ftl loop next`);
      }
      process.exitCode = res.exitCode;
      return;
    }

    if (sub === "next") {
      const res = nextLoopTask(opts.target);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.task) {
        const tag = res.resumed ? "续跑进行中任务" : "激活下一就绪任务";
        console.log(`▶ ${tag}: ${res.task.id} (${res.task.title})`);
        console.log(`  PRD: ${res.task.path}/prd.md | fixRounds=${res.task.fixRounds} | redTeam=${res.redTeamStatus}`);
        if (res.ownedFiles.length > 0) console.log(`  自有改动: ${res.ownedFiles.join(", ")}`);
        if (res.protectedConflicts.length > 0) console.error(`  ⚠ 受保护基线漂移: ${res.protectedConflicts.join(", ")}`);
      } else {
        const s = res.summary;
        console.log(`✓ 循环已收敛（status=${res.status}，完成 ${s.completed}/${s.total}，失败 ${s.failed}，阻塞 ${s.blocked}）`);
        for (const c of s.commits) console.log(`  - ${c.id}: ${c.commitSha.slice(0, 8)}`);
      }
      return;
    }

    if (sub === "status") {
      const st = getLoopStatus(opts.target);
      if (opts.json) {
        console.log(JSON.stringify(st, null, 2));
      } else if (!st.summary) {
        console.log("当前无活跃或历史任务循环。");
      } else {
        console.log(`Loop ${st.summary.id} [${st.status}] (${st.summary.completed}/${st.summary.total} completed, protected=${st.protectedPaths.length})`);
        for (const t of st.tasks) {
          const mark = t.id === st.currentTaskId ? "*" : " ";
          const deps = t.dependsOn.length > 0 ? ` <- [${t.dependsOn.join(",")}]` : "";
          const sha = t.commitSha ? ` (${t.commitSha.slice(0, 8)})` : "";
          const extra = t.blockedBy ? ` [blocked by ${t.blockedBy}]` : (t.failureReason ? ` [${t.failureReason}]` : "");
          console.log(`  ${mark} ${t.id} [${t.status}]${deps}${sha}${extra}`);
        }
      }
      return;
    }

    if (sub === "red-team") {
      const taskId = opts.positionals[0] || null;
      const prompt = opts.positionals.slice(1).join(" ").trim() || undefined;
      const rt = await runLoopRedTeam(opts.target, {
        id: taskId,
        mode: opts.mode,
        transport: opts.transport,
        open: opts.open,
        provider: opts.provider,
        model: opts.model,
        context: opts.context,
        prompt,
        force: opts.force,
        onEvent: opts.json
          ? undefined
          : (ev) => {
            if (ev.type === "tui_started") {
              console.error(`[loop:red-team] 已在 hc 后台启动 ${ev.provider} [read-only]（${ev.terminalName}；随时执行 ftl channel attach ${ev.terminalName} 实时围观，Ctrl+\\ 退围观）...`);
            } else if (ev.type === "worker_started" || ev.type === "worker_start") {
              console.error(`[loop:red-team] 启动 ${ev.provider} [read-only]...`);
            } else if (ev.type === "transport_fallback") {
              console.error(`[loop:red-team] ${ev.reason}`);
            } else if (ev.type === "tool_use") {
              const info = summarizeToolAction(ev.tool, ev.detail, { projectRoot: opts.target, maxLen: 88 });
              console.error(`[loop:red-team] ${info.icon} ${info.label}: ${info.summary}`);
            }
          },
      });
      if (opts.json) {
        console.log(JSON.stringify(rt, null, 2));
      } else {
        if (rt.result.output) console.log(rt.result.output);
        if (rt.result.error) console.error(`[loop:red-team] 失败: ${rt.result.error}`);
        console.error(
          `[loop:red-team] task=${rt.taskId} verdict=${rt.result.verdict || "NONE"} rounds=${rt.redTeamRounds}/${rt.maxRedTeamRounds} exit=${rt.result.exitCode}`,
        );
      }
      process.exitCode = rt.result.exitCode;
      return;
    }

    if (sub === "commit") {
      const taskId = opts.positionals[0] || null;
      const res = commitLoopTask(opts.target, {
        id: taskId,
        message: opts.message,
        files: opts.filesSpecified ? opts.files : undefined,
        allowNoRedTeam: opts.allowNoRedTeam,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`✓ 已本地提交任务 ${res.taskId}: ${res.commitSha.slice(0, 8)}（共 ${res.committedFiles.length} 个文件，commit-only 未推送）`);
      }
      return;
    }

    if (sub === "fail") {
      const taskId = opts.positionals[0] || null;
      const res = failLoopTask(opts.target, {
        id: taskId,
        reason: opts.reason,
        retry: opts.retry,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.status === "in_progress") {
        console.log(`↻ 任务 ${res.taskId} 已记录第 ${res.fixRounds}/${res.maxFixRounds} 轮修复重试，可继续修复`);
      } else {
        const blk = res.blockedDownstream.length > 0 ? `；阻塞下游: ${res.blockedDownstream.join(", ")}` : "；无下游阻塞";
        console.log(`✖ 任务 ${res.taskId} 已标记 failed${blk}`);
      }
      return;
    }

    if (sub === "stop") {
      const res = stopLoop(opts.target, { reset: opts.reset });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(opts.reset ? `✓ 已重置循环状态（removed=${res.removed}）` : `✓ 循环状态:${res.status}`);
      return;
    }

    throw new Error(`未知 loop 子命令:${sub}`);
  } catch (error) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
    } else {
      console.error(`错误:${error.message}`);
    }
    process.exitCode = 1;
  }
}
