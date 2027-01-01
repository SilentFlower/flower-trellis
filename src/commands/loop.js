/**
 * `ftl loop` 极简原生显式 DAG 任务循环 CLI 入口（纯 Node.js，零业务仓脚本）。
 */
import fs from "node:fs";
import { listRedTeamJobs } from "../core/channel/red-team-jobs.js";
import { summarizeToolAction } from "../core/channel/tool-summary.js";
import {
  commitLoopTask,
  failLoopTask,
  getLoopRedTeamJobStatus,
  getLoopStatus,
  loadLoopState,
  nextLoopTask,
  recoverLoopRedTeamJob,
  runLoopRedTeam,
  sendLoopRedTeamJobMessage,
  startLoop,
  startLoopRedTeamJob,
  stopLoop,
  stopLoopRedTeamJob,
  waitLoopRedTeamJob,
} from "../core/loop/index.js";
import { countCompletedUnarchivedTasks, normalizeTaskId } from "../core/runtime/task.js";
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  buildUnknownRedTeamSubcommandError,
  extractLeadingRedTeamCandidate,
  isSuspectedUnknownSubcommand,
  printJobList,
  printJobSnapshot,
  printRecoveryHint,
} from "./red-team.js";

const ASYNC_RT_SUBCOMMANDS = new Set(["start", "list", "ls", "wait", "status", "send", "recover", "stop"]);

function hasHelpBeforeDoubleDash(argv) {
  const sep = argv.indexOf("--");
  return hasHelpFlag(sep === -1 ? argv : argv.slice(0, sep));
}

function findTargetFlag(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--") break;
    if (argv[i] === "--target") {
      const val = argv[i + 1];
      if (val && !val.startsWith("-")) return val;
    }
  }
  return process.cwd();
}

function printLoopHelp(output = console) {
  output.log(`flower-trellis loop — 极简显式 DAG 任务队列与本地 commit-only 闭环（支持单任务挂机与多任务批跑）

用法:
  ftl loop start <t1> [t2...] [--depends-on <child:parent>...] [--max-fix-rounds <n>]
                             [--require-red-team] [--allow-open-questions] [--allow-empty-prd] [--target <dir>] [--json]
  ftl loop next [--target <dir>] [--json]
  ftl loop status [--target <dir>] [--json]
  ftl loop red-team start [id] [--task <id>] [--mode <design|diff>] [--hc|--tui [--open]|--headless]
                          [--provider <codex|claude>] [--model <m>] [--effort <level>] [--host <claude|codex>]
                          [--resume <sid|last>] [--role <file>] [--context <text-or-file>]
                          [--file <path>...] [--jsonl <path>...]
                          [--stall-timeout <sec>] [--hard-timeout <sec>] [--force] [--target <dir>] [--json] [--] [<prompt>]
  ftl loop red-team list [--active] [--all] [--limit <n>] [--target <dir>] [--json]   # 别名 ls
  ftl loop red-team wait [id] [--task <id>] [--timeout <sec>] [--attention-idle <sec>] [--attention-tools <n>] [--target <dir>] [--json]
  ftl loop red-team status [id] [--task <id>] [--screen] [--lines <n>] [--attention-idle <sec>] [--attention-tools <n>] [--target <dir>] [--json]
  ftl loop red-team send [id] [--task <id>] "<消息>" [--hard-timeout <sec>] [--target <dir>] [--json]
  ftl loop red-team recover [id] [--task <id>] [--headless|--homogenous] [--model <m>] [--effort <level>] [--hard-timeout <sec>] [--force] [--target <dir>] [--json]
  ftl loop red-team stop [id] [--task <id>] [--reason <text>] [--target <dir>] [--json]
  ftl loop red-team [id] [--task <id>] [--mode <design|diff>] [--hc|--tui [--open]|--headless] [--provider <codex|claude>]
                        [--model <m>] [--effort <level>] [--context <text-or-file>] [--force] [--target <dir>] [--json] [--] [<prompt>]
  ftl loop commit [id] [-m <msg>] [--files <p1,p2>...] [--force] [--allow-no-red-team] [--target <dir>] [--json]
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

function parsePositiveNumber(raw, flag) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} 必须为正数:${raw}`);
  }
  return n;
}

function readTextWithStdinFallback(text) {
  if (text) return text;
  if (!process.stdin.isTTY) {
    try {
      return fs.readFileSync(0, "utf8").trim();
    } catch {
      return "";
    }
  }
  return "";
}

function matchesLoopTaskId(target, token) {
  if (!token) return false;
  let state = null;
  try {
    state = loadLoopState(target);
  } catch {
    return false;
  }
  if (!state?.tasks || typeof state.tasks !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(state.tasks, token)) return true;
  try {
    const normalized = normalizeTaskId(token);
    return Object.prototype.hasOwnProperty.call(state.tasks, normalized);
  } catch {
    return false;
  }
}

/**
 * 对 `start` / `send` / 同步 `red-team` 的位置参数做任务 ID 与正文消歧：
 * 显式 `--task` 优先；否则仅当首个位置参数命中当前循环队列任务 ID 时消费为 `taskId`，
 * 避免 `ftl loop red-team start "审查当前改动"` 将 prompt 误判为非法任务 ID。
 *
 * @param {string} target 目标项目路径
 * @param {string[]} positionals 位置参数列表
 * @param {string|null} explicitTaskId 显式 `--task` 值
 * @returns {{taskId:string|null,text:string}} 解析后的任务 ID 与文本
 */
function resolveTaskIdAndText(target, positionals, explicitTaskId) {
  if (explicitTaskId) {
    return { taskId: explicitTaskId, text: positionals.join(" ").trim() };
  }
  if (!positionals || positionals.length === 0) {
    return { taskId: null, text: "" };
  }
  const first = positionals[0];
  if (matchesLoopTaskId(target, first)) {
    return { taskId: first, text: positionals.slice(1).join(" ").trim() };
  }
  return { taskId: null, text: positionals.join(" ").trim() };
}

function parseLoopRedTeamAsyncArgs(action, argv) {
  const opts = {
    action,
    target: process.cwd(),
    task: null,
    mode: "diff",
    transport: null,
    open: false,
    host: null,
    provider: null,
    model: null,
    effort: null,
    resumeSessionId: null,
    roleFile: null,
    context: null,
    files: [],
    jsonlFiles: [],
    stallTimeoutSec: undefined,
    hardTimeoutSec: undefined,
    timeoutSec: undefined,
    attentionIdleSec: undefined,
    attentionToolThreshold: undefined,
    screen: false,
    lines: 25,
    activeOnly: false,
    all: false,
    limit: undefined,
    strategy: "auto",
    reason: null,
    force: false,
    json: false,
    positionals: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--target") {
      opts.target = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (action !== "list" && action !== "ls" && arg === "--task") {
      opts.task = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--json") {
      opts.json = true;
    } else if ((action === "list" || action === "ls") && arg === "--active") {
      opts.activeOnly = true;
    } else if ((action === "list" || action === "ls") && (arg === "--all" || arg === "-a")) {
      opts.all = true;
    } else if ((action === "list" || action === "ls") && arg === "--limit") {
      const raw = requireOptionValue(argv, i, arg);
      i += 1;
      const n = Number.parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || n <= 0) {
        throw new Error(`参数 --limit 必须为正整数:${raw}`);
      }
      opts.limit = n;
    } else if (action === "start" && arg === "--mode") {
      opts.mode = requireOptionValue(argv, i, arg);
      i += 1;
      if (opts.mode !== "design" && opts.mode !== "diff") {
        throw new Error(`--mode 仅支持 design 或 diff:${opts.mode}`);
      }
    } else if (action === "start" && (arg === "--hc" || arg === "--tui")) {
      opts.transport = "hc";
    } else if (action === "start" && arg === "--open") {
      opts.open = true;
    } else if (action === "start" && arg === "--headless") {
      opts.transport = "headless";
    } else if (action === "start" && arg === "--host") {
      opts.host = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (action === "start" && arg === "--provider") {
      opts.provider = requireOptionValue(argv, i, arg);
      i += 1;
    } else if ((action === "start" || action === "recover") && arg === "--model") {
      opts.model = requireOptionValue(argv, i, arg);
      i += 1;
    } else if ((action === "start" || action === "recover") && arg === "--effort") {
      opts.effort = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (action === "start" && arg === "--resume") {
      opts.resumeSessionId = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (action === "start" && arg === "--role") {
      opts.roleFile = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (action === "start" && arg === "--context") {
      opts.context = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (action === "start" && arg === "--file") {
      opts.files.push(requireOptionValue(argv, i, arg));
      i += 1;
    } else if (action === "start" && arg === "--jsonl") {
      opts.jsonlFiles.push(requireOptionValue(argv, i, arg));
      i += 1;
    } else if (action === "start" && arg === "--stall-timeout") {
      opts.stallTimeoutSec = parsePositiveNumber(requireOptionValue(argv, i, arg), arg);
      i += 1;
    } else if ((action === "start" || action === "send" || action === "recover") && arg === "--hard-timeout") {
      opts.hardTimeoutSec = parsePositiveNumber(requireOptionValue(argv, i, arg), arg);
      i += 1;
    } else if (action === "wait" && arg === "--timeout") {
      opts.timeoutSec = parsePositiveNumber(requireOptionValue(argv, i, arg), arg);
      i += 1;
    } else if ((action === "wait" || action === "status") && arg === "--attention-idle") {
      opts.attentionIdleSec = parsePositiveNumber(requireOptionValue(argv, i, arg), arg);
      i += 1;
    } else if ((action === "wait" || action === "status") && arg === "--attention-tools") {
      opts.attentionToolThreshold = Math.floor(parsePositiveNumber(requireOptionValue(argv, i, arg), arg));
      i += 1;
    } else if (action === "status" && arg === "--screen") {
      opts.screen = true;
    } else if (action === "status" && arg === "--lines") {
      opts.lines = Math.floor(parsePositiveNumber(requireOptionValue(argv, i, arg), arg));
      i += 1;
    } else if (action === "recover" && arg === "--headless") {
      opts.strategy = "headless";
    } else if (action === "recover" && (arg === "--homogenous" || arg === "--same-provider")) {
      opts.strategy = "homogenous";
    } else if ((action === "start" || action === "recover") && arg === "--force") {
      opts.force = true;
    } else if (action === "stop" && arg === "--reason") {
      opts.reason = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知 loop red-team ${action} 参数:${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }
  return opts;
}

function parseLoopArgs(argv) {
  const opts = {
    subcommand: null,
    positionals: [],
    target: process.cwd(),
    task: null,
    dependsOn: [],
    maxFixRounds: undefined,
    requireRedTeam: false,
    allowOpenQuestions: false,
    allowEmptyPrd: false,
    mode: "diff",
    transport: null,
    open: false,
    provider: null,
    model: null,
    effort: null,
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
    if (arg === "--") {
      opts.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!opts.subcommand && !arg.startsWith("-")) {
      opts.subcommand = arg;
      continue;
    }
    if (arg === "--target") {
      opts.target = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--task") {
      opts.task = requireOptionValue(argv, i, arg);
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
    else if (arg === "--allow-empty-prd") opts.allowEmptyPrd = true;
    else if (arg === "--mode") {
      opts.mode = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--hc" || arg === "--tui") opts.transport = "hc";
    else if (arg === "--open") opts.open = true;
    else if (arg === "--headless") opts.transport = "headless";
    else if (arg === "--provider") {
      opts.provider = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--model") {
      opts.model = requireOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--effort") {
      opts.effort = requireOptionValue(argv, i, arg);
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

function resolveTerminalJobExitCode(snap) {
  return snap?.result?.exitCode ?? (snap?.status === "completed" ? 0 : 11);
}

/**
 * 将已提交任务的红队风险状态格式化为终端提示文案（无风险状态返回空串）。
 *
 * @param {string|null|undefined} status 提交时记录的红队状态
 * @returns {string} 终端告警文案
 */
function formatCommittedRedTeamWarning(status) {
  if (status === "revise_modified") return "⚠ REVISE 后改动快照已变化，提交前未再次复核";
  if (status === "failed") return "⚠ 红队审查异常未产出合法结论";
  if (status === "stale") return "⚠ PASS 后改动快照已变化，提交前未再次复核";
  if (status === "revise") return "⚠ REVISE（快照未变化，按分诊放行）";
  return "";
}

function handleStaleStateResult(res, jsonMode, actionLabel) {
  if (!res?.staleStateIgnored) return false;
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, ...res }, null, 2));
  } else {
    console.error(
      `[loop:red-team] 循环状态在 ${actionLabel} 执行窗口内已变更，本次作业已自动回收取消（task=${res.taskId}，staleStateIgnored=true）`,
    );
  }
  process.exitCode = 1;
  return true;
}

async function handleLoopRedTeamAsync(action, rest) {
  const opts = parseLoopRedTeamAsyncArgs(action, rest);
  if (action === "start") {
    const { taskId, text } = resolveTaskIdAndText(opts.target, opts.positionals, opts.task);
    const rt = await startLoopRedTeamJob(opts.target, {
      id: taskId,
      mode: opts.mode,
      transport: opts.transport,
      open: opts.open,
      host: opts.host,
      provider: opts.provider,
      model: opts.model,
      effort: opts.effort,
      resumeSessionId: opts.resumeSessionId,
      roleFile: opts.roleFile,
      context: opts.context,
      files: opts.files,
      jsonlFiles: opts.jsonlFiles,
      stallTimeoutSec: opts.stallTimeoutSec,
      hardTimeoutSec: opts.hardTimeoutSec,
      prompt: text || undefined,
      force: opts.force,
    });
    if (handleStaleStateResult(rt, opts.json, "start")) return;
    const snap = rt.snapshot;
    if (opts.json) {
      console.log(JSON.stringify(rt, null, 2));
      if (snap.done) process.exitCode = resolveTerminalJobExitCode(snap);
      return;
    }
    printJobSnapshot(snap, { prefix: "[loop:red-team]" });
    if (snap.done) {
      if (snap.result?.output) console.log(snap.result.output);
      if (snap.result?.error) console.error(`[loop:red-team] 失败: ${snap.result.error}`);
      printRecoveryHint(snap.result?.recoveryHint || snap.recoveryHint);
      process.exitCode = resolveTerminalJobExitCode(snap);
      return;
    }
    console.log(
      `  · 下一步观测: ftl loop red-team wait ${rt.taskId} --target ${JSON.stringify(snap.projectRoot)}`,
    );
    console.log(
      "  · 窗口提示: 默认 45s，可按任务复杂度追加 --timeout <秒>（如 30~120s；提前终结或遇异常会立刻返回）",
    );
    return;
  }

  if (action === "list" || action === "ls") {
    if (opts.positionals.length > 0) {
      throw new Error(`子命令 loop red-team ${action} 不接受位置参数:${opts.positionals.join(" ")}`);
    }
    const listed = listRedTeamJobs(opts.target, {
      activeOnly: opts.activeOnly,
      all: opts.all,
      limit: opts.limit,
    });
    if (opts.json) {
      console.log(JSON.stringify(listed, null, 2));
      return;
    }
    printJobList(listed, {
      prefix: "[loop:red-team]",
      activeOnly: opts.activeOnly,
      hasExplicitLimit: opts.limit !== undefined,
    });
    return;
  }

  if (action === "wait") {
    const taskId = opts.task || opts.positionals[0] || null;
    const waited = await waitLoopRedTeamJob(opts.target, {
      id: taskId,
      timeoutSec: opts.timeoutSec,
      attentionIdleSec: opts.attentionIdleSec,
      attentionToolThreshold: opts.attentionToolThreshold,
    });
    const snap = waited.snapshot;
    if (opts.json) {
      console.log(JSON.stringify(waited, null, 2));
      if (waited.done) process.exitCode = resolveTerminalJobExitCode(snap);
      return;
    }
    if (!waited.done) {
      printJobSnapshot(snap, { prefix: "[loop:red-team]", includeScreen: waited.attentionTriggered });
      return;
    }
    const res = snap.result;
    if (res?.output) console.log(res.output);
    if (res?.error) console.error(`[loop:red-team] 失败: ${res.error}`);
    const exitCode = resolveTerminalJobExitCode(snap);
    console.error(
      `[loop:red-team] task=${waited.taskId} job=${snap.jobId} verdict=${res?.verdict || "NONE"} rounds=${waited.redTeamRounds}/${waited.maxRedTeamRounds} exit=${exitCode}`,
    );
    printRecoveryHint(res?.recoveryHint || snap.recoveryHint);
    process.exitCode = exitCode;
    return;
  }

  if (action === "status") {
    const taskId = opts.task || opts.positionals[0] || null;
    const st = getLoopRedTeamJobStatus(opts.target, {
      id: taskId,
      includeScreen: opts.screen,
      screenLines: opts.lines,
      attentionIdleSec: opts.attentionIdleSec,
      attentionToolThreshold: opts.attentionToolThreshold,
    });
    const snap = st.snapshot;
    if (opts.json) {
      console.log(JSON.stringify(st, null, 2));
      return;
    }
    printJobSnapshot(snap, { prefix: "[loop:red-team]", includeScreen: opts.screen });
    if (snap.done && snap.result?.error) {
      console.error(`[loop:red-team] 失败: ${snap.result.error}`);
    }
    printRecoveryHint(snap.result?.recoveryHint || snap.recoveryHint);
    return;
  }

  if (action === "send") {
    const { taskId, text } = resolveTaskIdAndText(opts.target, opts.positionals, opts.task);
    const message = readTextWithStdinFallback(text);
    const sent = await sendLoopRedTeamJobMessage(opts.target, {
      id: taskId,
      message,
      hardTimeoutSec: opts.hardTimeoutSec,
    });
    if (handleStaleStateResult(sent, opts.json, "send")) return;
    const snap = sent.snapshot;
    if (opts.json) {
      console.log(JSON.stringify(sent, null, 2));
      if (snap?.done) process.exitCode = resolveTerminalJobExitCode(snap);
      return;
    }
    const modeLabel = sent.mode === "hc_send"
      ? "已实时注入原版 hc TUI"
      : `已基于原会话无缝 --resume 续接为新作业 ${sent.jobId}`;
    console.log(`[loop:red-team] 通信已送达（task=${sent.taskId}，${modeLabel}）`);
    printJobSnapshot(snap, { prefix: "[loop:red-team]" });
    if (snap?.done) {
      if (snap.result?.error) console.error(`[loop:red-team] 失败: ${snap.result.error}`);
      printRecoveryHint(snap.result?.recoveryHint || snap.recoveryHint);
      process.exitCode = resolveTerminalJobExitCode(snap);
    }
    return;
  }

  if (action === "recover") {
    const taskId = opts.task || opts.positionals[0] || null;
    const recovered = await recoverLoopRedTeamJob(opts.target, {
      id: taskId,
      strategy: opts.strategy,
      model: opts.model,
      effort: opts.effort,
      hardTimeoutSec: opts.hardTimeoutSec,
      force: opts.force,
    });
    if (handleStaleStateResult(recovered, opts.json, "recover")) return;
    const snap = recovered.snapshot;
    if (opts.json) {
      console.log(JSON.stringify(recovered, null, 2));
      if (snap?.done) process.exitCode = resolveTerminalJobExitCode(snap);
      return;
    }
    console.log(
      `[loop:red-team] 已触发一键自愈（task=${recovered.taskId}，strategy=${recovered.strategy}，原作业=${recovered.previousJobId} → 新作业=${snap.jobId}）`,
    );
    printJobSnapshot(snap, { prefix: "[loop:red-team]" });
    if (snap?.done) {
      if (snap.result?.error) console.error(`[loop:red-team] 失败: ${snap.result.error}`);
      printRecoveryHint(snap.result?.recoveryHint || snap.recoveryHint);
      process.exitCode = resolveTerminalJobExitCode(snap);
    }
    return;
  }

  if (action === "stop") {
    const taskId = opts.task || opts.positionals[0] || null;
    const stopped = stopLoopRedTeamJob(opts.target, {
      id: taskId,
      reason: opts.reason || undefined,
    });
    if (opts.json) {
      console.log(JSON.stringify(stopped, null, 2));
      return;
    }
    if (stopped.alreadyFinished) {
      console.log(
        `[loop:red-team] 任务 ${stopped.taskId} 的红队作业 ${stopped.jobId} 已提前终结（status=${stopped.status}），已保留并结算其终态结论`,
      );
      return;
    }
    console.log(`[loop:red-team] 已停止任务 ${stopped.taskId} 的红队作业 ${stopped.jobId}（status=${stopped.status}）`);
  }
}

/**
 * 执行 `ftl loop` 子命令。
 *
 * @param {string[]} argv 子命令参数列表
 * @returns {Promise<void>}
 */
export async function loop(argv = []) {
  if (argv.length === 0 || hasHelpBeforeDoubleDash(argv)) {
    printLoopHelp();
    return;
  }

  // 兼容前置共享选项（如 `ftl loop --target <dir> red-team list --json`），统一进入 red-team 子命令分发。
  const topCandidate = extractLeadingRedTeamCandidate(argv);
  if (topCandidate.token === "red-team") {
    const rtArgv = [...topCandidate.prefixFlags, ...topCandidate.rest];
    const candidate = extractLeadingRedTeamCandidate(rtArgv);
    if (candidate.token === "help") {
      printLoopHelp();
      return;
    }
    if (candidate.token && ASYNC_RT_SUBCOMMANDS.has(candidate.token)) {
      try {
        await handleLoopRedTeamAsync(candidate.token, [...candidate.prefixFlags, ...candidate.rest]);
      } catch (error) {
        if (argv.includes("--json")) {
          console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
        } else {
          console.error(`错误:${error.message}`);
        }
        process.exitCode = 1;
      }
      return;
    }
    // 若首位非选项词未命中合法子命令且不属于当前循环队列中的真实任务 ID，拦截以防当成 prompt 误起审查；
    // 同时把真实队列任务 ID 传入 isTargetRef，防止 `staus <taskId>` 这类拼写错误漏网。
    const candidateTarget = findTargetFlag(rtArgv);
    if (
      candidate.token
      && !matchesLoopTaskId(candidateTarget, candidate.token)
      && isSuspectedUnknownSubcommand(candidate.token, candidate.rest, {
        isTargetRef: (arg) => matchesLoopTaskId(candidateTarget, arg),
      })
    ) {
      const err = buildUnknownRedTeamSubcommandError(candidate.token, {
        commandPrefix: "loop red-team",
        includeTaskIdHint: true,
      });
      if (argv.includes("--json")) {
        console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
      } else {
        console.error(`错误:${err.message}`);
      }
      process.exitCode = 1;
      return;
    }
  }

  let opts;
  try {
    opts = parseLoopArgs(argv);
  } catch (error) {
    if (argv.includes("--json")) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
    } else {
      console.error(`错误:${error.message}`);
    }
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
        allowEmptyPrd: opts.allowEmptyPrd,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        console.error(`❌ ${res.error}`);
        for (const item of res.blockedTasks || []) {
          console.error(`  - ${item.id}:`);
          for (const q of item.questions) console.error(`      • ${q}`);
        }
        if ((res.emptyPrdTasks || []).length > 0) {
          console.error(`  - 空骨架/缺失 prd.md: ${res.emptyPrdTasks.join(", ")}`);
        }
      } else {
        const s = res.state;
        console.log(`✓ 已启动任务循环 ${s.id}（共 ${s.order.length} 项，受保护脏基线 ${Object.keys(s.protectedBaseline).length} 个路径）`);
        console.log("  下一步: ftl loop next");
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
        if (res.activeRedTeamJob?.jobId) {
          console.log(
            `  活跃红队作业: ${res.activeRedTeamJob.jobId} (mode=${res.activeRedTeamJob.mode}；运行 ftl loop red-team wait ${res.task.id} 观测)`,
          );
        }
        if (res.ownedFiles.length > 0) console.log(`  自有改动: ${res.ownedFiles.join(", ")}`);
        if (res.protectedConflicts.length > 0) console.error(`  ⚠ 受保护基线漂移: ${res.protectedConflicts.join(", ")}`);
      } else {
        const s = res.summary;
        console.log(`✓ 循环已收敛（status=${res.status}，完成 ${s.completed}/${s.total}，失败 ${s.failed}，阻塞 ${s.blocked}）`);
        for (const c of s.commits) {
          const warn = formatCommittedRedTeamWarning(c.redTeamStatus);
          const archTag = c.archivedTo
            ? (c.archiveCommitted ? ` [归档:${c.archivedTo}]` : ` [仅磁盘归档:${c.archivedTo}${c.archiveReason ? ` (${c.archiveReason})` : ""}]`)
            : "";
          console.log(`  - ${c.id}: ${c.commitSha.slice(0, 8)}${archTag}${warn ? `  ${warn}` : ""}`);
        }
        const ar = res.archiveResult;
        if (ar) {
          const committedCount = Array.isArray(ar.committedTaskIds)
            ? ar.committedTaskIds.length
            : (ar.committed ? (ar.archived?.length || 0) : 0);
          const diskOnlyCount = Math.max(0, (ar.archived?.length || 0) - committedCount);
          if (ar.committed && committedCount > 0) {
            console.log(`  · 自动归档并本地提交 ${committedCount} 项已完成任务: ${ar.commitSha.slice(0, 8)}`);
          }
          if (diskOnlyCount > 0) {
            const reasonNote = ar.reason ? `（${ar.reason}）` : "";
            console.log(`  · 已在磁盘归档 ${diskOnlyCount} 项已完成任务，跳过自动提交${reasonNote}`);
          }
          if (ar.rolledBack?.length > 0) {
            console.error(`  ⚠ 归档自动提交失败并已回滚 ${ar.rolledBack.length} 项（${ar.reason || "commit_failed"}）: ${ar.error || "可手动运行 ftl task archive --completed"}`);
          }
          for (const item of ar.skipped || []) {
            console.log(`  · 跳过归档 ${item.id}: ${item.reason}`);
          }
        }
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
          const rtTag = t.activeRedTeamJob?.jobId
            ? ` [red-team:${t.activeRedTeamJob.jobId}]`
            : (formatCommittedRedTeamWarning(t.committedRedTeamStatus) ? ` [⚠ red-team:${t.committedRedTeamStatus}]` : "");
          const extra = t.blockedBy ? ` [blocked by ${t.blockedBy}]` : (t.failureReason ? ` [${t.failureReason}]` : "");
          console.log(`  ${mark} ${t.id} [${t.status}]${deps}${sha}${rtTag}${extra}`);
        }
      }
      return;
    }

    if (sub === "red-team") {
      const { taskId, text } = resolveTaskIdAndText(opts.target, opts.positionals, opts.task);
      const rt = await runLoopRedTeam(opts.target, {
        id: taskId,
        mode: opts.mode,
        transport: opts.transport,
        open: opts.open,
        provider: opts.provider,
        model: opts.model,
        effort: opts.effort,
        context: opts.context,
        prompt: text || undefined,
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
      const taskId = opts.task || opts.positionals[0] || null;
      const res = commitLoopTask(opts.target, {
        id: taskId,
        message: opts.message,
        files: opts.filesSpecified ? opts.files : undefined,
        allowNoRedTeam: opts.allowNoRedTeam,
        force: opts.force,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        if (res.archived && res.archiveCommitted) {
          console.log(`✓ 已本地提交任务 ${res.taskId}（已归档 → ${res.archivedTo}）: ${res.commitSha.slice(0, 8)}（共 ${res.committedFiles.length} 个文件，commit-only 未推送）`);
        } else if (res.archived) {
          const reasonNote = res.archiveReason ? `，原因:${res.archiveReason}` : "";
          console.log(`✓ 已本地提交任务 ${res.taskId}: ${res.commitSha.slice(0, 8)}（共 ${res.committedFiles.length} 个文件，commit-only 未推送；任务目录已仅磁盘归档 → ${res.archivedTo}${reasonNote}）`);
        } else {
          const reasonNote = res.archiveReason ? `（${res.archiveReason}）` : "";
          console.log(`✓ 已本地提交任务 ${res.taskId}: ${res.commitSha.slice(0, 8)}（共 ${res.committedFiles.length} 个文件，commit-only 未推送；⚠ 未归档${reasonNote}）`);
        }
        if (res.redTeamNotice) console.log(`  ${res.redTeamNotice}`);
        console.log("  下一步: ftl loop next");
      }
      return;
    }

    if (sub === "fail") {
      const taskId = opts.task || opts.positionals[0] || null;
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
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(opts.reset ? `✓ 已重置循环状态（removed=${res.removed}）` : `✓ 循环状态:${res.status}`);
        try {
          const unarchived = countCompletedUnarchivedTasks(opts.target);
          if (unarchived.count > 0) {
            const sample = unarchived.ids.slice(0, 3).join(", ");
            const suffix = unarchived.count > 3 ? ", ..." : "";
            console.log(`  提示: 仍有 ${unarchived.count} 项已完成未归档任务（${sample}${suffix}），可运行 ftl task archive --completed 归档`);
          }
        } catch {
          // 停止循环后只读探测失败不影响主流程。
        }
      }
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
