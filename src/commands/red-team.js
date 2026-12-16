/**
 * `ft red-team` 一等公民物理只读红队审查命令入口。
 */
import fs from "node:fs";
import { hasHelpFlag } from "../lib/cli-args.js";
import { runRedTeam } from "../core/channel/red-team.js";
import { summarizeToolAction } from "../core/channel/tool-summary.js";

function printRedTeamHelp(output = console) {
  output.log(`flower-trellis red-team — 物理只读跨端技术红队审查

用法:
  ft red-team [--mode <design|diff>] [--target <dir>]
              [--provider <codex|claude>] [--model <model>] [--host <claude|codex>]
              [--resume <session-id|last>] [--role <file>] [--context <text-or-file>]
              [--file <path>...] [--jsonl <path>...]
              [--stall-timeout <sec>] [--hard-timeout <sec>]
              [--hc [--open] | --headless | --interactive]
              [--allow-revise] [--json] [<prompt>]

说明:
  已安装 herdr-core (hc) 时默认在后台零弹窗运行原版只读 TUI，随时可用
  \`ft channel attach --last --observe\` 实时只读围观（Ctrl+\\ 退围观绝不杀后台）；
  未装 hc 或传 --headless 时自动使用零依赖流式模式（-p / codex exec），跑完可用 \`ft channel open --last\` 续聊。

退出码:
  0   VERDICT: PASS（或带 --allow-revise）
  2   VERDICT: REVISE
  3   --interactive 已移交人工交互接管（未产出自动 VERDICT，不可作门禁通过）
  10  双端 Provider 均不可用或鉴权失败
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
    if (arg === "--mode") opts.mode = argv[++i];
    else if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--host") opts.host = argv[++i];
    else if (arg === "--provider") opts.provider = argv[++i];
    else if (arg === "--model") opts.model = argv[++i];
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

/**
 * 执行 `ft red-team` 命令。
 *
 * @param {string[]} argv 参数列表
 * @returns {Promise<void>}
 */
export async function redTeam(argv = []) {
  if (hasHelpFlag(argv)) {
    printRedTeamHelp();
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

  let prompt = opts.positionals.join(" ").trim();
  if (!prompt && !process.stdin.isTTY) {
    try {
      prompt = fs.readFileSync(0, "utf8").trim();
    } catch {
      prompt = "";
    }
  }

  try {
    const result = await runRedTeam(opts.target, {
      ...opts,
      prompt,
      onEvent: opts.json
        ? undefined
        : (ev) => {
          if (ev.type === "tui_started") {
            const modelTag = ev.model ? ` (${ev.model})` : "";
            const viewHint = ev.openedWindow
              ? `已在 ${ev.openedWindow} 右侧分屏挂载围观`
              : `随时执行 ft channel attach ${ev.terminalName} 实时围观（Ctrl+\\ 退围观不杀后台）`;
            console.error(`[red-team] 已在 hc 后台启动原版 ${ev.provider}${modelTag} [read-only] TUI（${ev.terminalName}；${viewHint}）...`);
          } else if (ev.type === "worker_started") {
            console.error(`[red-team] 启动 ${ev.provider}${ev.model ? ` (${ev.model})` : ""} [read-only, headless]...`);
          } else if (ev.type === "transport_fallback") {
            console.error(`[red-team] ${ev.reason}`);
          } else if (ev.type === "tool_use") {
            const info = summarizeToolAction(ev.tool, ev.detail, { projectRoot: opts.target, maxLen: 88 });
            console.error(`[red-team] ${info.icon} ${info.label}: ${info.summary}`);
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
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
  }
}
