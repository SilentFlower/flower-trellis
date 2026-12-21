/**
 * `ftl red-team` 一等公民物理只读红队审查命令入口（支持异步可观测通信 `start/list/status/wait/send/recover/stop` 与同步直跑）。
 */
import fs from "node:fs";
import { hasHelpFlag } from "../lib/cli-args.js";
import { runRedTeam } from "../core/channel/red-team.js";
import {
  getRedTeamJobStatus,
  listRedTeamJobs,
  recoverRedTeamJob,
  sendRedTeamJobMessage,
  startRedTeamJob,
  stopRedTeamJob,
  waitRedTeamJob,
} from "../core/channel/red-team-jobs.js";
import { summarizeToolAction } from "../core/channel/tool-summary.js";

const ASYNC_SUBCOMMANDS = new Set(["start", "list", "ls", "status", "wait", "send", "recover", "stop"]);
const JOB_REF_RE = /^(?:last|rt-[a-z0-9_-]+)$/;
const SUBCOMMAND_LIKE_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
// 仅包含真正专属同步审查、绝不与 `recover`/`send`/`wait`/`status` 共享的选项；
// 排除 `--headless`/`--model`/`--effort`/`--hard-timeout`，防止 `recvoer --headless` 等拼错被误放行。
const SYNC_ONLY_FLAGS = new Set([
  "--mode", "--host", "--provider", "--resume",
  "--role", "--context", "--file", "--jsonl", "--stall-timeout",
  "--allow-revise", "--hc", "--tui", "--open", "--interactive", "-i",
]);
// 仅保留小写且在自然语言提示词中极少作为句首出现的明确作业控制动词/模式名，避免误杀多词英文提示词。
const UNAMBIGUOUS_SUBCOMMAND_VERBS = new Set([
  "jobs", "ps", "logs", "log", "attach", "kill", "cancel", "abort",
  "rm", "remove", "delete", "prune", "inspect", "describe", "diff", "design",
]);

function hasHelpBeforeDoubleDash(argv) {
  const sep = argv.indexOf("--");
  return hasHelpFlag(sep === -1 ? argv : argv.slice(0, sep));
}

function hasExplicitSyncFlag(rest) {
  for (const arg of rest) {
    if (arg === "--") break;
    if (SYNC_ONLY_FLAGS.has(arg)) return true;
  }
  return false;
}

/**
 * 在参数开头跳过前置共享选项（`--target <dir>` / `--json`），提取首位子命令候选与剩余参数。
 * 若遇到 `--` 或其他同步审查选项（如 `--mode` / `--headless`），视为显式同步直跑模式，不提取子命令候选。
 *
 * @param {string[]} argv 原始参数列表
 * @returns {{token:string|null,prefixFlags:string[],rest:string[]}} 前置选项与首位非选项候选
 */
export function extractLeadingRedTeamCandidate(argv = []) {
  const prefixFlags = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--") {
      return { token: null, prefixFlags, rest: argv.slice(i) };
    }
    if (arg === "--json") {
      prefixFlags.push(arg);
      i += 1;
      continue;
    }
    if (arg === "--target") {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("-")) {
        return { token: null, prefixFlags: [], rest: argv };
      }
      prefixFlags.push(arg, val);
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      return { token: null, prefixFlags: [], rest: argv };
    }
    return {
      token: arg,
      prefixFlags,
      rest: argv.slice(i + 1),
    };
  }
  return { token: null, prefixFlags, rest: [] };
}

/**
 * 判定首位位置参数是否疑似误敲的未知子命令，避免静默落入同步直跑被当成审查提示词。
 *
 * @param {string|null|undefined} token 候选首位位置参数
 * @param {string[]} [rest] 该参数之后的参数列表
 * @param {{isTargetRef?:(arg:string)=>boolean}} [options] 额外引用识别器（如 loop 任务 ID 判定）
 * @returns {boolean} 是否应按未知子命令拦截
 */
export function isSuspectedUnknownSubcommand(token, rest = [], options = {}) {
  if (!token || token.startsWith("-") || !SUBCOMMAND_LIKE_TOKEN_RE.test(token)) {
    return false;
  }
  const next = rest[0];
  // 紧跟明确的作业引用（last / rt-*）或 loop 任务 ID 时优先按误拼子命令拦截，绝不被后续选项绕过。
  if (next && (JOB_REF_RE.test(next) || (typeof options.isTargetRef === "function" && options.isTargetRef(next)))) {
    return true;
  }
  // 已显式传递同步专属审查选项（如 `ftl red-team Audit --mode diff`）时放行，避免误拒既有脚本。
  if (hasExplicitSyncFlag(rest)) {
    return false;
  }
  if (UNAMBIGUOUS_SUBCOMMAND_VERBS.has(token)) {
    return true;
  }
  if (rest.length === 0) return true;
  return next.startsWith("-");
}

/**
 * 构造未知红队子命令的清晰错误对象，引导用户使用正确子命令或 `--` 分隔自定义提示词。
 *
 * @param {string} token 被拦截的未知子命令词
 * @param {{commandPrefix?:string,includeTaskIdHint?:boolean}} [options] 错误文案上下文
 * @returns {Error} 带恢复引导的错误对象
 */
export function buildUnknownRedTeamSubcommandError(token, options = {}) {
  const prefix = options.commandPrefix || "red-team";
  const subject = options.includeTaskIdHint ? `未知 ${prefix} 子命令或任务 ID` : `未知 ${prefix} 子命令`;
  const lower = String(token || "").toLowerCase();
  const modeHint = (lower === "diff" || lower === "design")
    ? `；如需指定审查模式请用 --mode ${lower}`
    : "";
  return new Error(
    `${subject}:${token}（可用子命令: start / list(ls) / status / wait / send / recover / stop / help${modeHint}；如需同步直跑自定义提示词请传 --mode 或使用 -- 分隔）`,
  );
}

function printRedTeamHelp(output = console) {
  output.log(`flower-trellis red-team — 物理只读跨端技术红队审查（支持异步观测、双向通信与自愈）

异步观测与通信（主 Agent 推荐，告别黑箱干等）:
  ftl red-team start [--mode <design|diff>] [--target <dir>] [选项] [--] [<prompt>]
  ftl red-team list [--active] [--all] [--limit <n>] [--target <dir>] [--json]   # 别名 ls
  ftl red-team status [<jobId|last>] [--target <dir>] [--screen] [--lines <n>] [--json]
  ftl red-team wait [<jobId|last>] [--target <dir>] [--timeout <sec>] [--attention-idle <sec>] [--attention-tools <n>] [--json]
  ftl red-team send [<jobId|last>] "<消息>" [--target <dir>] [--hard-timeout <sec>] [--json]
  ftl red-team recover [<jobId|last>] [--headless | --homogenous] [--model <m>] [--effort <level>] [--target <dir>] [--json]
  ftl red-team stop [<jobId|last>] [--target <dir>] [--json]
  ftl red-team help

同步直跑（兼容既有脚本与单次调用）:
  ftl red-team [--mode <design|diff>] [--target <dir>]
              [--provider <codex|claude>] [--model <model>] [--effort <level>] [--host <claude|codex>]
              [--resume <session-id|last>] [--role <file>] [--context <text-or-file>]
              [--file <path>...] [--jsonl <path>...]
              [--stall-timeout <sec>] [--hard-timeout <sec>]
              [--hc [--open] | --headless | --interactive]
              [--allow-revise] [--json] [--] [<prompt>]

说明:
  • 已信任目录默认在 hc 后台零弹窗运行原版只读 TUI，随时可用 \`ftl channel attach --last --observe\` 实时围观；
  • 未信任目录在 auto 模式下 0 秒预判切 headless 防卡死并给出信任指引；显式 --hc 时 3~5 秒保活提醒人工确认；
  • 异构主选模型与思考强度可在项目 \`.trellis/config.yaml\` 的 \`red_team.by_host.<host>.{model,effort}\` 配置（不配则沿用目标 CLI 默认）；
  • 异构红队遇到模型不可用/鉴权失败/限流/额度耗尽时自动降级为同构同模型，或输出精确自愈命令；
  • 异步 wait 默认每 45s 返回进度心跳，遇卡住/阻塞屏/临近硬超时立即提前唤醒主 Agent 介入通信。

终态退出码:
  0   VERDICT: PASS（或带 --allow-revise；异步 wait 未终结心跳亦返回 0 并标注 STATE）
  2   VERDICT: REVISE
  3   --interactive 已移交人工交互接管（未产出自动 VERDICT，不可作门禁通过）
  10  双端 Provider / 模型 / 额度不可用或鉴权失败
  11  子进程崩溃 / 提前异常退出
  12  回复为空或缺失合法 VERDICT（追问后仍无效）
  13  只读越界 / 工作区内容指纹漂移
  124 hard_timeout 总超时
  125 stall_timeout 无新事件早退`);
}

function parseRedTeamArgs(argv) {
  const opts = {
    mode: "diff",
    target: process.cwd(),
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
    allowRevise: false,
    transport: null,
    open: false,
    interactive: false,
    json: false,
    positionals: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--mode") opts.mode = argv[++i];
    else if (arg === "--target") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("参数 --target 缺少必填值");
      opts.target = val;
    }
    else if (arg === "--host") opts.host = argv[++i];
    else if (arg === "--provider") opts.provider = argv[++i];
    else if (arg === "--model") opts.model = argv[++i];
    else if (arg === "--effort") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("参数 --effort 缺少必填值");
      opts.effort = val;
    }
    else if (arg === "--resume") opts.resumeSessionId = argv[++i];
    else if (arg === "--role") opts.roleFile = argv[++i];
    else if (arg === "--context") opts.context = argv[++i];
    else if (arg === "--file") opts.files.push(argv[++i]);
    else if (arg === "--jsonl") opts.jsonlFiles.push(argv[++i]);
    else if (arg === "--stall-timeout") opts.stallTimeoutSec = Number(argv[++i]);
    else if (arg === "--hard-timeout") opts.hardTimeoutSec = Number(argv[++i]);
    else if (arg === "--allow-revise") opts.allowRevise = true;
    else if (arg === "--hc" || arg === "--tui") opts.transport = "hc";
    else if (arg === "--open") opts.open = true;
    else if (arg === "--headless") opts.transport = "headless";
    else if (arg === "--interactive" || arg === "-i") opts.interactive = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("-")) throw new Error(`未知参数:${arg}`);
    else opts.positionals.push(arg);
  }
  if (opts.mode !== "design" && opts.mode !== "diff") {
    throw new Error(`--mode 仅支持 design 或 diff:${opts.mode}`);
  }
  return opts;
}

function parseAsyncControlArgs(sub, argv) {
  const opts = {
    target: process.cwd(),
    json: false,
    screen: false,
    lines: 25,
    activeOnly: false,
    all: false,
    limit: undefined,
    timeoutSec: undefined,
    attentionIdleSec: undefined,
    attentionToolThreshold: undefined,
    hardTimeoutSec: undefined,
    strategy: "auto",
    model: null,
    effort: null,
    positionals: [],
  };
  const isListSub = sub === "list" || sub === "ls";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("参数 --target 缺少必填值");
      opts.target = val;
    } else if (arg === "--json") opts.json = true;
    else if (arg === "--active") {
      if (!isListSub) throw new Error(`子命令 ${sub} 不支持参数 --active`);
      opts.activeOnly = true;
    } else if (arg === "--all" || arg === "-a") {
      if (!isListSub) throw new Error(`子命令 ${sub} 不支持参数 ${arg}`);
      opts.all = true;
    } else if (arg === "--limit") {
      if (!isListSub) throw new Error(`子命令 ${sub} 不支持参数 --limit`);
      const raw = argv[++i];
      const n = Number.parseInt(String(raw ?? ""), 10);
      if (!raw || !/^\d+$/.test(raw) || n <= 0) throw new Error(`参数 --limit 必须为正整数:${raw ?? ""}`);
      opts.limit = n;
    } else if (isListSub && arg.startsWith("-")) {
      // list/ls 与 loop red-team list 对齐：严格拒绝其他子命令专属参数，防止静默忽略或误吞 --json。
      throw new Error(`子命令 ${sub} 不支持参数 ${arg}`);
    } else if (arg === "--screen") opts.screen = true;
    else if (arg === "--lines") opts.lines = Number(argv[++i]);
    else if (arg === "--timeout") opts.timeoutSec = Number(argv[++i]);
    else if (arg === "--attention-idle") opts.attentionIdleSec = Number(argv[++i]);
    else if (arg === "--attention-tools") opts.attentionToolThreshold = Number(argv[++i]);
    else if (arg === "--hard-timeout") opts.hardTimeoutSec = Number(argv[++i]);
    else if (arg === "--headless") opts.strategy = "headless";
    else if (arg === "--homogenous" || arg === "--same-provider") opts.strategy = "homogenous";
    else if (arg === "--model") {
      if (sub !== "recover") throw new Error(`子命令 ${sub} 不支持参数 --model`);
      opts.model = argv[++i];
    } else if (arg === "--effort") {
      if (sub !== "recover") throw new Error(`子命令 ${sub} 不支持参数 --effort`);
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("参数 --effort 缺少必填值");
      opts.effort = val;
    } else if (arg.startsWith("-")) throw new Error(`未知参数:${arg}`);
    else opts.positionals.push(arg);
  }
  return opts;
}

function readPromptWithStdinFallback(positionals) {
  const joined = positionals.join(" ").trim();
  if (joined) return joined;
  if (!process.stdin.isTTY) {
    try {
      return fs.readFileSync(0, "utf8").trim();
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * 输出红队结构化恢复引导信息至 stderr（供 `ftl red-team` 与 `ftl loop red-team` 复用）。
 *
 * @param {{summary?:string,attachCommand?:string,suggestedCommand?:string,trustHint?:string}|null|undefined} hint 恢复引导对象
 * @returns {void}
 */
export function printRecoveryHint(hint) {
  if (!hint) return;
  console.error(`[red-team] 恢复引导: ${hint.summary}`);
  if (hint.attachCommand) console.error(`[red-team] 保留围观: ${hint.attachCommand}`);
  if (hint.suggestedCommand) console.error(`[red-team] 建议命令: ${hint.suggestedCommand}`);
  if (hint.trustHint) console.error(`[red-team] 信任说明: ${hint.trustHint}`);
}

function formatModelEffortTag(model, effort) {
  const parts = [];
  if (model) parts.push(model);
  if (effort) parts.push(`effort=${effort}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/**
 * 格式化输出异步红队作业实时快照（供 `ftl red-team` 与 `ftl loop red-team` 复用）。
 *
 * @param {object} snap 作业状态快照
 * @param {{includeScreen?:boolean,prefix?:string}} [options] 显示选项
 * @returns {void}
 */
export function printJobSnapshot(snap, options = {}) {
  const prefix = options.prefix || "[red-team]";
  const stateLabel = snap.done
    ? snap.status.toUpperCase()
    : (snap.attention ? "ATTENTION_NEEDED" : snap.status.toUpperCase());
  const modelTag = formatModelEffortTag(snap.model, snap.effort);
  const fallbackTag = snap.fallbackUsed ? " [已降级同构]" : "";
  console.log(
    `${prefix} STATE=${stateLabel} job=${snap.jobId} provider=${snap.provider || "-"}${modelTag}${fallbackTag} transport=${snap.transport || "-"} elapsed=${snap.elapsedSec}s/${snap.hardTimeoutSec}s tools=${snap.toolCount || 0}`,
  );
  if (snap.attachCommand) {
    console.log(`  · 实时围观: ${snap.attachCommand}（Ctrl+\\ 退围观绝不杀后台）`);
  }
  if (snap.sessionId) {
    console.log(`  · 会话 ID: ${snap.sessionId}`);
  }
  if (snap.notices?.length > 0) {
    console.log(`  · 近期事件: ${snap.notices[snap.notices.length - 1]}`);
  }
  if (snap.lastMessage) {
    const compactMsg = snap.lastMessage.replace(/\s+/g, " ").slice(0, 180);
    console.log(`  · 最新思考: ${compactMsg}`);
  }
  if (snap.recentTools?.length > 0) {
    const tail = snap.recentTools.slice(-5);
    console.log("  · 最近动作:");
    for (const item of tail) {
      console.log(`    - ${item.icon} ${item.label}: ${item.summary}`);
    }
  }
  if (snap.attention && !snap.done) {
    console.log(`  ⚠ 需要介入 [${snap.attention.kind}]: ${snap.attention.message}`);
    console.log(`    → ${snap.attention.suggestedAction}`);
    if (snap.attention.attachCommand) console.log(`    → 围观接管: ${snap.attention.attachCommand}`);
    if (snap.attention.suggestedCommand) console.log(`    → 自愈/干预命令: ${snap.attention.suggestedCommand}`);
  }
  if (snap.screenTail && (options.includeScreen || snap.attention)) {
    console.log("  · 屏幕尾部:");
    for (const line of snap.screenTail.split(/\r?\n/).slice(-10)) {
      console.log(`    | ${line}`);
    }
  }
}

/**
 * 格式化输出异步红队作业列表（供 `ftl red-team list` 与 `ftl loop red-team list` 复用）。
 *
 * @param {object} listResult `listRedTeamJobs()` 返回对象
 * @param {{prefix?:string,activeOnly?:boolean,hasExplicitLimit?:boolean}} [options] 显示选项
 * @returns {void}
 */
export function printJobList(listResult, options = {}) {
  const prefix = options.prefix || "[red-team]";
  if (listResult.total === 0) {
    console.log(`${prefix} 当前项目暂无异步红队作业记录。`);
    return;
  }
  if (listResult.jobs.length === 0) {
    const hint = options.activeOnly
      ? `（历史记录共 ${listResult.total} 条，去掉 --active 查看全部）`
      : "";
    console.log(`${prefix} 当前无匹配的红队作业${hint}。`);
    return;
  }
  const truncatedNote = listResult.truncated
    ? (options.hasExplicitLimit
      ? `，仅显示前 ${listResult.showing} 条，去掉 --limit 并使用 --all 查看全部`
      : `，仅显示前 ${listResult.showing} 条，追加 --all 查看全部`)
    : "";
  console.log(
    `${prefix} 作业列表（共 ${listResult.total} 条，活跃 ${listResult.activeCount} 条${truncatedNote}）：`,
  );
  for (const item of listResult.jobs) {
    const mark = item.isLast ? "*" : " ";
    let stateLabel = !item.done && item.attention
      ? "ATTENTION_NEEDED"
      : item.status.toUpperCase();
    if (item.verdict) stateLabel = `${stateLabel}/${item.verdict}`;
    const modelTag = formatModelEffortTag(item.model, item.effort);
    const fallbackTag = item.fallbackUsed ? " [同构降级]" : "";
    const timeTag = item.startedAt ? `  ${item.startedAt.replace(/\.\d{3}Z$/, "Z")}` : "";
    console.log(
      `  ${mark} ${item.jobId}  [${stateLabel}]  mode=${item.mode}  provider=${item.provider || "-"}${modelTag}${fallbackTag}  transport=${item.transport || "-"}  elapsed=${item.elapsedSec}s  tools=${item.toolCount}${timeTag}`,
    );
    if (item.attachCommand) {
      console.log(`      · 实时围观: ${item.attachCommand}`);
    }
  }
}

async function handleAsyncSubcommand(sub, rest) {
  if (hasHelpBeforeDoubleDash(rest)) {
    printRedTeamHelp();
    return;
  }

  if (sub === "start") {
    const opts = parseRedTeamArgs(rest);
    if (opts.interactive) {
      throw new Error("ftl red-team start 仅用于异步后台审查；人工交互请直接运行 ftl red-team --interactive");
    }
    const prompt = readPromptWithStdinFallback(opts.positionals);
    const snap = await startRedTeamJob(opts.target, { ...opts, prompt });
    if (opts.json) {
      console.log(JSON.stringify(snap, null, 2));
      if (snap.done) {
        process.exitCode = snap.result?.exitCode ?? (snap.status === "completed" ? 0 : 11);
      }
      return;
    }
    printJobSnapshot(snap);
    if (snap.done) {
      if (snap.result?.output) console.log(snap.result.output);
      if (snap.result?.error) console.error(`[red-team] 失败: ${snap.result.error}`);
      if (snap.result?.recoveryHint || snap.recoveryHint) {
        printRecoveryHint(snap.result?.recoveryHint || snap.recoveryHint);
      }
      process.exitCode = snap.result?.exitCode ?? (snap.status === "completed" ? 0 : 11);
      return;
    }
    console.log(
      `  · 下一步观测: ftl red-team wait ${snap.jobId} --target ${JSON.stringify(snap.projectRoot)}`,
    );
    console.log(
      "  · 窗口提示: 默认 45s，可按任务复杂度追加 --timeout <秒>（如 30~120s；提前终结或遇异常会立刻返回）",
    );
    return;
  }

  const ctrl = parseAsyncControlArgs(sub, rest);

  if (sub === "list" || sub === "ls") {
    if (ctrl.positionals.length > 0) {
      throw new Error(`子命令 ${sub} 不接受位置参数:${ctrl.positionals.join(" ")}`);
    }
    const listed = listRedTeamJobs(ctrl.target, {
      activeOnly: ctrl.activeOnly,
      all: ctrl.all,
      limit: ctrl.limit,
    });
    if (ctrl.json) {
      console.log(JSON.stringify(listed, null, 2));
      return;
    }
    printJobList(listed, { activeOnly: ctrl.activeOnly, hasExplicitLimit: ctrl.limit !== undefined });
    return;
  }

  if (sub === "status") {
    const jobRef = ctrl.positionals[0] || "last";
    const snap = getRedTeamJobStatus(ctrl.target, jobRef, {
      includeScreen: ctrl.screen,
      screenLines: ctrl.lines,
      attentionIdleSec: ctrl.attentionIdleSec,
      attentionToolThreshold: ctrl.attentionToolThreshold,
    });
    if (ctrl.json) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    printJobSnapshot(snap, { includeScreen: ctrl.screen });
    if (snap.done && snap.result?.error) {
      console.error(`[red-team] 失败: ${snap.result.error}`);
    }
    if (snap.recoveryHint) printRecoveryHint(snap.recoveryHint);
    return;
  }

  if (sub === "wait") {
    const jobRef = ctrl.positionals[0] || "last";
    const waited = await waitRedTeamJob(ctrl.target, jobRef, {
      timeoutSec: ctrl.timeoutSec,
      attentionIdleSec: ctrl.attentionIdleSec,
      attentionToolThreshold: ctrl.attentionToolThreshold,
    });
    const snap = waited.snapshot;
    if (ctrl.json) {
      console.log(JSON.stringify(waited, null, 2));
      if (waited.done) {
        process.exitCode = snap.result?.exitCode ?? (snap.status === "completed" ? 0 : 11);
      }
      return;
    }
    if (!waited.done) {
      printJobSnapshot(snap, { includeScreen: waited.attentionTriggered });
      return;
    }
    const res = snap.result;
    if (res?.output) console.log(res.output);
    if (res?.error) console.error(`[red-team] 失败: ${res.error}`);
    console.error(
      `[red-team] job=${snap.jobId} transport=${res?.transport || snap.transport || "-"} provider=${res?.provider || snap.provider || "-"} fallback=${Boolean(res?.fallbackUsed || snap.fallbackUsed)} verdict=${res?.verdict || "NONE"} session=${res?.sessionId || snap.sessionId || "-"} elapsed=${snap.elapsedSec}s`,
    );
    if (res?.recoveryHint || snap.recoveryHint) {
      printRecoveryHint(res?.recoveryHint || snap.recoveryHint);
    }
    process.exitCode = res?.exitCode ?? (snap.status === "completed" ? 0 : 11);
    return;
  }

  if (sub === "send") {
    let jobRef = "last";
    let messageParts = ctrl.positionals;
    if (ctrl.positionals.length >= 2 && JOB_REF_RE.test(ctrl.positionals[0])) {
      jobRef = ctrl.positionals[0];
      messageParts = ctrl.positionals.slice(1);
    }
    const message = readPromptWithStdinFallback(messageParts);
    const sent = await sendRedTeamJobMessage(ctrl.target, jobRef, message, {
      hardTimeoutSec: ctrl.hardTimeoutSec,
    });
    if (ctrl.json) {
      console.log(JSON.stringify(sent, null, 2));
      return;
    }
    const modeLabel = sent.mode === "hc_send"
      ? "已实时注入原版 hc TUI"
      : `已基于原会话无缝 --resume 续接为新作业 ${sent.jobId}`;
    console.log(`[red-team] 通信已送达（${modeLabel}）`);
    printJobSnapshot(sent.snapshot);
    return;
  }

  if (sub === "recover") {
    const jobRef = ctrl.positionals[0] || "last";
    const recovered = await recoverRedTeamJob(ctrl.target, jobRef, {
      strategy: ctrl.strategy,
      model: ctrl.model,
      effort: ctrl.effort,
      hardTimeoutSec: ctrl.hardTimeoutSec,
    });
    if (ctrl.json) {
      console.log(JSON.stringify(recovered, null, 2));
      return;
    }
    console.log(`[red-team] 已触发一键自愈（strategy=${recovered.strategy}，原作业=${recovered.previousJobId} → 新作业=${recovered.snapshot.jobId}）`);
    printJobSnapshot(recovered.snapshot);
    return;
  }

  if (sub === "stop") {
    const jobRef = ctrl.positionals[0] || "last";
    const stopped = stopRedTeamJob(ctrl.target, jobRef);
    if (ctrl.json) {
      console.log(JSON.stringify(stopped, null, 2));
      return;
    }
    console.log(`[red-team] 已停止作业 ${stopped.jobId}（status=${stopped.status}）`);
  }
}

/**
 * 执行 `ftl red-team` 命令。
 *
 * @param {string[]} argv 参数列表
 * @returns {Promise<void>}
 */
export async function redTeam(argv = []) {
  const candidate = extractLeadingRedTeamCandidate(argv);
  if (candidate.token === "help") {
    printRedTeamHelp();
    return;
  }
  if (candidate.token && ASYNC_SUBCOMMANDS.has(candidate.token)) {
    try {
      await handleAsyncSubcommand(candidate.token, [...candidate.prefixFlags, ...candidate.rest]);
    } catch (error) {
      console.error(`错误:${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (hasHelpBeforeDoubleDash(argv)) {
    printRedTeamHelp();
    return;
  }

  // 防落穿护栏：拦截未注册的子命令词或拼写错误，避免静默落入同步直跑被当成审查提示词启动多余作业。
  if (candidate.token && isSuspectedUnknownSubcommand(candidate.token, candidate.rest)) {
    const err = buildUnknownRedTeamSubcommandError(candidate.token);
    console.error(`错误:${err.message}`);
    process.exitCode = 1;
    return;
  }

  let opts;
  try {
    opts = parseRedTeamArgs(argv);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
    return;
  }

  const prompt = readPromptWithStdinFallback(opts.positionals);

  try {
    const result = await runRedTeam(opts.target, {
      ...opts,
      prompt,
      onEvent: opts.json
        ? undefined
        : (ev) => {
          if (ev.type === "tui_started") {
            const modelTag = formatModelEffortTag(ev.model, ev.effort);
            const viewHint = ev.openedWindow
              ? `已在 ${ev.openedWindow} 右侧分屏挂载围观`
              : `随时执行 ftl channel attach ${ev.terminalName} --observe 实时围观（Ctrl+\\ 退围观不杀后台）`;
            console.error(`[red-team] 已在 hc 后台启动原版 ${ev.provider}${modelTag} [read-only] TUI（${ev.terminalName}；${viewHint}）...`);
          } else if (ev.type === "worker_started") {
            console.error(`[red-team] 启动 ${ev.provider}${formatModelEffortTag(ev.model, ev.effort)} [read-only, headless]...`);
          } else if (ev.type === "transport_fallback" || ev.type === "provider_fallback" || ev.type === "trust_warning") {
            console.error(`[red-team] ${ev.reason}`);
          } else if (ev.type === "tool_use") {
            const info = summarizeToolAction(ev.tool, ev.detail, { projectRoot: opts.target, maxLen: 88 });
            console.error(`[red-team] ${info.icon} ${info.label}: ${info.summary}`);
          } else if (ev.type === "commentary" && ev.text) {
            const compact = String(ev.text).replace(/\s+/g, " ").trim().slice(0, 140);
            if (compact) console.error(`[red-team] 💭 ${compact}`);
          }
        },
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.transport !== "interactive") {
      if (result.output) console.log(result.output);
      if (result.error) console.error(`[red-team] 失败: ${result.error}`);
      console.error(
        `[red-team] transport=${result.transport || "headless"} provider=${result.provider || "-"} fallback=${result.fallbackUsed} verdict=${result.verdict || "NONE"} session=${result.sessionId || "-"} elapsed=${Math.round(result.durationMs / 1000)}s`,
      );
      if (result.recoveryHint) {
        printRecoveryHint(result.recoveryHint);
      }
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
  }
}
