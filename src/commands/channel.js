/**
 * `ftl channel` 多 Agent 持久终端通道 CLI 入口（基于 `herdr-core` / `hc` 极简原语）。
 */
import fs from "node:fs";
import { hasHelpFlag } from "../lib/cli-args.js";
import { assertOrdinaryProjectRoot } from "../core/sync/hash.js";
import {
  buildInteractiveProviderInvocation,
  probeProviderAvailability,
  resolveProviderExecutablePath,
} from "../core/channel/adapters.js";
import { assemblePrompt, computeProjectTag, loadLastRedTeamSession } from "../core/channel/config.js";
import {
  findLiveRedTeamTerminal,
  hcAttach,
  hcGet,
  hcInterrupt,
  hcKill,
  hcList,
  hcRead,
  hcRm,
  hcRun,
  hcSend,
  hcWait,
  probeHc,
} from "../core/channel/hc-backend.js";
import { ensureHerdrCoreInstalled, installHerdrCore } from "../core/channel/hc-installer.js";
import { openInteractiveAgent, openObserveSplitPane } from "../core/channel/open-tui.js";

function printChannelHelp(output = console) {
  output.log(`flower-trellis channel — 基于 herdr-core (hc) 的跨平台持久终端与 Agent 协作通道

用法:
  ftl channel setup [--dry-run] [--force] [--version <v>] [--dir <dir>] [--json]
  ftl channel doctor [--target <dir>] [--json]
  ftl channel run [--bg] [--name <n>] [--provider <codex|claude>] [--model <m>] [--read-only]
                 [--cwd <dir>] [--rm] [--label <k=v>...] [--file <p>...] [--jsonl <p>...] [--json] [<prompt> | -- <cmd...>]
  ftl channel ls [--all] [--label <k=v>...] [--json]
  ftl channel get <target> [--json]
  ftl channel attach [<target> | --last] [--split] [--observe] [--history <n>] [--target <dir>] [--json]
  ftl channel read [<target> | --last] [--lines <n>] [--target <dir>] [--json]
  ftl channel send <target> <text> [--if <idle|working>] [--force] [--wait] [--timeout <sec>] [--json]
  ftl channel wait <target> [--output <text>] [--timeout <sec>] [--json]
  ftl channel interrupt <target> [--timeout <sec>] [--json]
  ftl channel kill <target> [--json]
  ftl channel rm <target> [--json]
  ftl channel open --last --split [--observe] [--history <n>] [--target <dir>] [--json]
  ftl channel open [--last] [--provider <codex|claude>] [--model <m>] [--read-only|--writable]
                  [--observe] [--resume <sid>] [--file <p>...] [--jsonl <p>...] [--target <dir>] [<prompt>]

说明:
  • 运行中随时用 \`ftl channel attach --last --split\` 一键在右侧分屏实时围观（支持 tmux / WezTerm / Windows Terminal / WSL / macOS iTerm2 & Terminal，按 Ctrl+\\ 退围观绝不杀后台）；
  • 交互终端内也可直接运行 \`ftl channel attach --last\`（加 \`--observe\` 纯只读不改尺寸）；
  • 随时用 \`ftl channel read <name>\` / \`ftl channel send <name> <text>\` 查看或干预其他运行中窗口；
  • 尚未安装 hc 时执行 \`ftl channel setup\` 一键安装（未装 hc 时 ftl red-team 自动走 headless 兜底）。`);
}

function parseChannelArgs(argv) {
  const opts = {
    subcommand: null,
    positionals: [],
    rawCmd: [],
    target: process.cwd(),
    cwd: null,
    name: null,
    provider: null,
    model: null,
    readOnly: false,
    writable: false,
    split: false,
    observe: false,
    observeExplicit: false,
    bg: true,
    rm: false,
    all: false,
    last: false,
    force: false,
    dryRun: false,
    wait: false,
    json: false,
    version: null,
    dir: null,
    resume: null,
    ifState: null,
    output: null,
    lines: 40,
    history: 0,
    timeoutSec: undefined,
    labels: [],
    files: [],
    jsonlFiles: [],
  };

  if (argv.length === 0) return opts;
  opts.subcommand = argv[0];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.rawCmd.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--cwd") opts.cwd = argv[++i];
    else if (arg === "--name") opts.name = argv[++i];
    else if (arg === "--provider") opts.provider = argv[++i];
    else if (arg === "--model") opts.model = argv[++i];
    else if (arg === "--read-only") opts.readOnly = true;
    else if (arg === "--writable") opts.writable = true;
    else if (arg === "--split") opts.split = true;
    else if (arg === "--observe") {
      opts.observe = true;
      opts.observeExplicit = true;
    } else if (arg === "--no-bg" || arg === "--fg") opts.bg = false;
    else if (arg === "--bg") opts.bg = true;
    else if (arg === "--rm") opts.rm = true;
    else if (arg === "--all") opts.all = true;
    else if (arg === "--last") opts.last = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--wait") opts.wait = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--version") opts.version = argv[++i];
    else if (arg === "--dir") opts.dir = argv[++i];
    else if (arg === "--resume") opts.resume = argv[++i];
    else if (arg === "--if") opts.ifState = argv[++i];
    else if (arg === "--output") opts.output = argv[++i];
    else if (arg === "--lines") opts.lines = Number(argv[++i]);
    else if (arg === "--history") opts.history = Number(argv[++i]);
    else if (arg === "--timeout") opts.timeoutSec = Number(argv[++i]);
    else if (arg === "--label") opts.labels.push(argv[++i]);
    else if (arg === "--file") opts.files.push(argv[++i]);
    else if (arg === "--jsonl") opts.jsonlFiles.push(argv[++i]);
    else if (arg.startsWith("-")) throw new Error(`未知参数:${arg}`);
    else opts.positionals.push(arg);
  }
  return opts;
}

function readOptionalStdinText() {
  if (process.stdin.isTTY) return "";
  try {
    return fs.readFileSync(0, "utf8").trim();
  } catch {
    return "";
  }
}

function resolveTargetTerminal(opts, { allowImplicitLast = false, subcommand = "" } = {}) {
  if (opts.positionals[0] && !opts.last) return opts.positionals[0];
  if (!opts.last && !allowImplicitLast) {
    throw new Error(`用法: ftl channel ${subcommand || "<cmd>"} <target>（如需操作最近红队终端，请显式传 --last）`);
  }
  const realRoot = assertOrdinaryProjectRoot(opts.target);
  const live = findLiveRedTeamTerminal(computeProjectTag(realRoot));
  if (live) return live.name || live.address;
  const last = loadLastRedTeamSession(realRoot);
  if (last?.terminalName) return last.terminalName;
  throw new Error("未找到活跃的 hc 终端（请指定终端名，或先运行 ftl channel ls 查看）");
}

function parseLabelPairs(labels) {
  const out = {};
  for (const raw of labels || []) {
    const idx = String(raw || "").indexOf("=");
    if (idx <= 0) throw new Error(`非法 --label 参数（需为 key=value）:${raw}`);
    out[raw.slice(0, idx)] = raw.slice(idx + 1);
  }
  return out;
}

/**
 * 执行 `ftl channel` 子命令。
 *
 * @param {string[]} argv 子命令及参数
 * @returns {Promise<void>}
 */
export async function channel(argv = []) {
  // 仅检查 `--` 之前的频道自身参数，防止 `ftl channel run -- df -h` / `run -- node --help` 被截胡。
  const dashIdx = argv.indexOf("--");
  const preDashArgv = dashIdx === -1 ? argv : argv.slice(0, dashIdx);
  if (argv.length === 0 || hasHelpFlag(preDashArgv)) {
    printChannelHelp();
    return;
  }

  let opts;
  try {
    opts = parseChannelArgs(argv);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
    return;
  }

  const sub = opts.subcommand;
  const HC_DEPENDENT_SUBS = new Set(["run", "ls", "list", "get", "status", "attach", "read", "send", "wait", "interrupt", "kill", "rm"]);
  const needsHc = HC_DEPENDENT_SUBS.has(sub) || (sub === "open" && opts.split);

  try {
    if (needsHc && !probeHc().available) {
      const ensured = await ensureHerdrCoreInstalled({
        onStart: () => {
          if (!opts.json) console.error("[channel] 首次运行未检测到 herdr-core (hc)，正在自动安装...");
        },
      });
      if (ensured.installed && !opts.json) {
        console.error(`[channel] ✓ 已自动安装 herdr-core (hc ${ensured.version}): ${ensured.bin}`);
      }
    }

    if (sub === "setup") {
      const report = await installHerdrCore({
        dryRun: opts.dryRun,
        force: opts.force,
        version: opts.version,
        installDir: opts.dir,
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else if (report.ok) {
        if (report.dryRun) {
          console.log(`[dry-run] ${report.hint}`);
        } else if (report.alreadyInstalled) {
          console.log(`✓ herdr-core (hc ${report.version}) 已安装: ${report.bin}`);
        } else {
          console.log(`✓ 已安装 herdr-core (hc ${report.version}): ${report.bin}`);
        }
        if (report.hint && !report.dryRun) console.log(`  提示: ${report.hint}`);
      } else {
        console.error(`✕ ${report.error}`);
        if (report.hint) console.error(`  提示: ${report.hint}`);
      }
      if (!report.ok) process.exitCode = 1;
      return;
    }

    if (sub === "doctor") {
      const hc = probeHc();
      const codexPath = resolveProviderExecutablePath("codex");
      const claudePath = resolveProviderExecutablePath("claude");
      const liveTerms = hc.available ? hcList().terminals : [];
      const report = {
        hc,
        providers: {
          codex: { available: probeProviderAvailability("codex"), path: codexPath },
          claude: { available: probeProviderAvailability("claude"), path: claudePath },
        },
        liveTerminals: liveTerms.length,
        redTeamMode: hc.available ? "hc (后台原版只读 TUI)" : "headless (零依赖流式兜底)",
      };
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`herdr-core (hc): ${hc.available ? `✓ v${hc.version} (${hc.bin})` : "✕ 未安装（执行 ftl channel setup 可一键安装）"}`);
        console.log(`codex:           ${report.providers.codex.available ? `✓ ${codexPath}` : "✕ 未检测到"}`);
        console.log(`claude:          ${report.providers.claude.available ? `✓ ${claudePath}` : "✕ 未检测到"}`);
        console.log(`活跃托管终端:    ${report.liveTerminals}`);
        console.log(`红队默认模式:    ${report.redTeamMode}`);
      }
      return;
    }

    if (sub === "run") {
      const workCwd = assertOrdinaryProjectRoot(opts.cwd || opts.target);
      const labels = parseLabelPairs(opts.labels);
      let cmdArgv = opts.rawCmd;
      if (opts.provider) {
        const promptText = assemblePrompt(workCwd, {
          prompt: opts.positionals.join(" ").trim() || readOptionalStdinText(),
          files: opts.files,
          jsonlFiles: opts.jsonlFiles,
        });
        const inv = buildInteractiveProviderInvocation({
          provider: opts.provider,
          cwd: workCwd,
          readOnly: opts.readOnly,
          model: opts.model,
          resumeSessionId: opts.resume,
          prompt: promptText,
        });
        if (process.platform === "win32" && inv.isBatch && /[\r\n]/.test(promptText)) {
          throw new Error("Windows .cmd 批处理入口不支持经 hc run 传递多行 Prompt；请改为单行指令或用 `ftl red-team` 自动降级 stdin 模式");
        }
        cmdArgv = [inv.command, ...inv.args];
        labels.ft_provider = opts.provider;
      } else if (cmdArgv.length === 0) {
        cmdArgv = opts.positionals;
      }

      const term = hcRun({
        argv: cmdArgv,
        cwd: workCwd,
        name: opts.name || undefined,
        bg: opts.bg,
        rm: opts.rm,
        labels,
        timeoutSec: opts.timeoutSec,
      });
      if (opts.json) console.log(JSON.stringify(term, null, 2));
      else console.log(`${term.name || term.address} (${term.state || "live"})  cwd=${term.cwd || workCwd}`);
      return;
    }

    if (sub === "ls" || sub === "list") {
      const data = hcList({ all: opts.all, label: opts.labels });
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
      } else if (data.terminals.length === 0) {
        console.log("(无托管终端)");
      } else {
        for (const t of data.terminals) {
          const idTag = t.name ? `${t.name} (${t.address})` : t.address;
          console.log(`${idTag}  [${t.state || "live"}]  agent=${t.agent || "-"}  cwd=${t.cwd || "-"}`);
        }
      }
      return;
    }

    if (sub === "get" || sub === "status") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: true, subcommand: sub });
      const info = hcGet(target);
      if (!info) throw new Error(`未找到终端:${target}`);
      if (opts.json) console.log(JSON.stringify(info, null, 2));
      else console.log(`${info.name || info.address}  state=${info.state}  pid=${info.pid ?? "-"}  exit=${info.exit_code ?? "-"}  cwd=${info.cwd || "-"}`);
      return;
    }

    const formatAttachFallbackCommand = (target, observeFlag, historyLines) => {
      const parts = ["ftl", "channel", "attach", target];
      if (observeFlag) parts.push("--observe");
      if (Number.isInteger(historyLines) && historyLines > 0) parts.push("--history", String(historyLines));
      return parts.join(" ");
    };

    const runSplitAttach = (target, observeFlag, historyLines = 0) => {
      const hc = probeHc();
      if (!hc.available || !hc.bin) {
        throw new Error("未检测到 herdr-core (hc)，无法打开围观分屏（请先运行 ftl channel setup）");
      }
      const cwd = assertOrdinaryProjectRoot(opts.target);
      const validHistory = Number.isInteger(historyLines) && historyLines > 0 ? historyLines : 0;
      const splitHost = openObserveSplitPane(hc.bin, target, cwd, {
        observe: observeFlag,
        history: validHistory,
        allowExternalWindow: true,
      });
      if (splitHost) {
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, splitHost, target, observe: observeFlag, history: validHistory }, null, 2));
        } else {
          console.log(`✓ 已在 ${splitHost} 中打开围观窗口: ${target}（按 Ctrl+\\ 退围观绝不杀后台）`);
        }
        return;
      }
      process.exitCode = 1;
      const fallbackCommand = formatAttachFallbackCommand(target, observeFlag, validHistory);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, splitHost: null, target, fallbackCommand }, null, 2));
      } else {
        console.error(
          `未检测到支持分屏的终端宿主（支持 tmux / WezTerm / Windows Terminal / WSL / macOS iTerm2 & Terminal），请在交互终端运行: ${fallbackCommand}`,
        );
      }
    };

    if (sub === "attach") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: true, subcommand: sub });
      const historyLines = Number.isInteger(opts.history) && opts.history > 0 ? opts.history : 0;
      if (opts.split) {
        runSplitAttach(target, opts.observe, historyLines);
        return;
      }
      // 非交互子进程（如 AI Agent Bash 工具）前台 attach 会挂起直到命令超时，直接快速报错指引改用 --split。
      if (!process.stdin.isTTY && !process.stdout.isTTY) {
        const splitHint = `${formatAttachFallbackCommand(target, opts.observe, historyLines)} --split`;
        const fgHint = formatAttachFallbackCommand(target, opts.observe, historyLines);
        throw new Error(
          `当前处于非交互终端，无法前台 attach；请改用 \`${splitHint}\` 在分屏围观，或在交互终端运行 \`${fgHint}\``,
        );
      }
      const res = hcAttach(target, { observe: opts.observe, history: historyLines });
      process.exitCode = res.exitCode;
      return;
    }

    if (sub === "read") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: true, subcommand: sub });
      const res = hcRead(target, { lines: Number.isFinite(opts.lines) ? opts.lines : 40 });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else if (res.text) console.log(res.text);
      return;
    }

    if (sub === "send") {
      const [target, ...rest] = opts.positionals;
      if (!target) throw new Error("用法: ftl channel send <target> <text>");
      const text = rest.join(" ").trim() || readOptionalStdinText();
      if (!text) throw new Error("发送内容不能为空");
      const res = hcSend(target, text, {
        force: opts.force,
        ifState: opts.ifState || undefined,
        wait: opts.wait,
        timeoutSec: opts.timeoutSec,
      });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`sent to ${target}`);
      return;
    }

    if (sub === "wait") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: false, subcommand: sub });
      const res = hcWait(target, { output: opts.output || undefined, timeoutSec: opts.timeoutSec });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(JSON.stringify(res));
      return;
    }

    if (sub === "interrupt") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: false, subcommand: sub });
      const res = hcInterrupt(target, { timeoutSec: opts.timeoutSec });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`interrupted ${target}: ${res.outcome || "ok"}`);
      return;
    }

    if (sub === "kill") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: false, subcommand: sub });
      const res = hcKill(target);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`killed ${target}`);
      return;
    }

    if (sub === "rm") {
      const target = resolveTargetTerminal(opts, { allowImplicitLast: false, subcommand: sub });
      const removed = hcRm(target);
      if (opts.json) console.log(JSON.stringify({ removed, target }, null, 2));
      else console.log(`removed ${target}`);
      return;
    }

    if (sub === "open") {
      if (opts.split) {
        const hasSessionOverride = Boolean(
          opts.provider
          || opts.model
          || opts.resume
          || opts.files.length > 0
          || opts.jsonlFiles.length > 0
          || opts.positionals.length > 0,
        );
        if (hasSessionOverride) {
          throw new Error(
            "ftl channel open --split 仅用于分屏围观已有活跃终端，不可同时传入 --provider/--model/--resume/--file/prompt（请改用 `ftl channel open --last --split` 或 `ftl channel attach <target> --split`）",
          );
        }
        const target = resolveTargetTerminal({ ...opts, last: true, positionals: [] }, { allowImplicitLast: true, subcommand: "open" });
        const historyLines = Number.isInteger(opts.history) && opts.history > 0 ? opts.history : 0;
        runSplitAttach(target, opts.observeExplicit ? opts.observe : false, historyLines);
        return;
      }
      const prompt = opts.positionals.join(" ").trim() || readOptionalStdinText();
      const pureLiveObserve = !opts.provider && !opts.resume && !prompt;
      if (!process.stdin.isTTY && !process.stdout.isTTY) {
        if (pureLiveObserve) {
          throw new Error(
            "当前处于非交互终端，无法前台接管原版 TUI；请改用 `ftl channel attach --last --split`（或 `ftl channel open --last --split`）在分屏围观",
          );
        }
        throw new Error(
          "当前处于非交互终端，无法前台启动交互式 Agent TUI；后台运行请改用 `ftl channel run --bg --provider <codex|claude> ...`，或在交互终端运行 `ftl channel open`",
        );
      }
      const res = openInteractiveAgent(opts.target, {
        last: opts.last || pureLiveObserve,
        provider: opts.provider,
        model: opts.model,
        readOnly: opts.writable ? false : true,
        writable: opts.writable,
        observe: opts.observeExplicit ? opts.observe : false,
        resumeSessionId: opts.resume,
        prompt,
        files: opts.files,
        jsonlFiles: opts.jsonlFiles,
      });
      process.exitCode = res.exitCode;
      return;
    }

    throw new Error(`未知 channel 子命令:${sub}（可用: setup / doctor / run / ls / get / attach / read / send / wait / interrupt / kill / rm / open）`);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
  }
}
