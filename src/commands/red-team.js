/**
 * `ft red-team` 一等公民物理只读红队审查命令入口。
 */
import fs from "node:fs";
import { hasHelpFlag } from "../lib/cli-args.js";
import { runRedTeam } from "../core/channel/red-team.js";
import { summarizeToolAction } from "../core/channel/watch-renderer.js";

function printRedTeamHelp(output = console) {
  output.log(`flower-trellis red-team — 物理只读跨端技术红队审查

用法:
  ft red-team [--mode <design|diff>] [--target <dir>]
              [--provider <codex|claude>] [--model <model>] [--host <claude|codex>]
              [--resume <session-id|last>] [--role <file>] [--context <text-or-file>]
              [--file <path>...] [--jsonl <path>...]
              [--stall-timeout <sec>] [--hard-timeout <sec>]
              [--tui | --headless | --interactive [--inline]]
              [--allow-revise] [--keep-channel] [--json] [<prompt>]

说明:
  默认静默后台运行（--headless，零弹窗且自动保存会话），仅在显式指定 --tui / --interactive
  或配置 red_team.transport: tui 时打开原版 TUI；跑完可随时执行 ft channel open --last 打开查看/接管。

退出码:
  0   VERDICT: PASS（或带 --allow-revise）
  2   VERDICT: REVISE
  3   --interactive 已移交人工交互接管（未产出自动 VERDICT，不可作门禁通过）
  10  双端 Provider 均不可用或鉴权失败
  11  Worker 崩溃 / 幽灵 PID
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
    keepChannel: false,
    transport: null,
    interactive: false,
    inline: false,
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
    else if (arg === "--keep-channel") opts.keepChannel = true;
    else if (arg === "--tui") opts.transport = "tui";
    else if (arg === "--headless") opts.transport = "headless";
    else if (arg === "--interactive" || arg === "-i") opts.interactive = true;
    else if (arg === "--inline") opts.inline = true;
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
          if (ev.type === "worker_start") {
            if (ev.transport === "tui") {
              const place = /(?:new|window)$/.test(ev.openedWindow || "") ? "新窗口" : "右侧分屏";
              console.error(`[red-team] 已在 ${ev.openedWindow} ${place}弹出原版 ${ev.provider}${ev.model ? ` (${ev.model})` : ""} [read-only] TUI，等待回复并自动回收 VERDICT...`);
            } else {
              console.error(`[red-team] 启动 ${ev.provider}${ev.model ? ` (${ev.model})` : ""} [read-only]...`);
            }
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
    } else if (result.interactive) {
      if (result.openedWindow) {
        const modelTag = result.model ? ` (${result.model})` : "";
        const place = /(?:new|window)$/.test(result.openedWindow) ? "新窗口" : "分屏";
        console.log(`已在 ${result.openedWindow} ${place}打开原版 ${result.provider}${modelTag} 只读交互终端（人工接管）`);
      }
    } else {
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
