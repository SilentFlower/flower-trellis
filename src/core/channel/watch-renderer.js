/**
 * `ft channel watch` 与 `ft red-team` 的高可读终端渲染器（纯 Node + chalk，零重型 TUI 依赖）。
 *
 * 设计目标：
 * 1. 将 Codex 多行 `/bin/bash -lc "..."` 原始脚本清洗折叠为单行摘要，杜绝刷屏；
 * 2. 将 Claude 工具里的项目内绝对路径缩短为相对路径；
 * 3. 区分瞬态 `Reconnecting...` 与致命错误，给新频道、P0/P1/P2 标题与 VERDICT 徽章清晰分层；
 * 4. 在 TTY 模式下底部原地刷新单行运行状态条（思考/执行秒数、工具次数、字数），非 TTY 自动退化为干净逐行日志。
 */
import path from "node:path";
import chalk from "chalk";
import { parseRedTeamVerdict } from "./red-team.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const RECONNECT_RE = /^reconnecting\b/i;

function formatClock(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (Number.isNaN(d.getTime())) return "--:--:--";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function formatChars(count) {
  const n = Number(count) || 0;
  if (n < 1000) return `${n} chars`;
  return `${(n / 1000).toFixed(1)}k chars`;
}

function truncateLine(text, maxLen) {
  if (!text || text.length <= maxLen) return text || "";
  if (maxLen <= 1) return "…";
  return `${text.slice(0, maxLen - 1)}…`;
}

function shortenPathInProject(raw, projectRoot) {
  if (!raw || !projectRoot) return raw || "";
  const normRoot = projectRoot.replace(/\/+$/, "");
  if (raw === normRoot) return ".";
  if (raw.startsWith(`${normRoot}/`) || raw.startsWith(`${normRoot}${path.sep}`)) {
    return raw.slice(normRoot.length + 1);
  }
  return raw;
}

function stripShellWrapper(raw) {
  let s = String(raw || "").trim();
  const match = s.match(/^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)\s+-(?:l?c|c)\s+([\s\S]+)$/);
  if (!match) return s;
  s = match[1].trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith("\"") && s.endsWith("\""))) {
    s = s.slice(1, -1);
  }
  return s.trim();
}

/**
 * 将工具调用清洗为紧凑、可读的单行摘要（用于 `watch` 与 `red-team` 进度流）。
 *
 * @param {string} tool 工具原始名称
 * @param {string} detail 工具原始参数/命令详情
 * @param {{projectRoot?:string,maxLen?:number,verbose?:boolean}} [options] 渲染选项
 * @returns {{label:string,icon:string,summary:string,extraLines:number}} 归一化摘要
 */
export function summarizeToolAction(tool, detail = "", options = {}) {
  const rawTool = String(tool || "tool");
  const maxLen = options.maxLen ?? 76;
  const verbose = Boolean(options.verbose);

  if (rawTool === "command_execution" || rawTool === "Bash") {
    const cleaned = stripShellWrapper(detail);
    if (verbose) {
      return { label: "shell", icon: "⚙", summary: cleaned, extraLines: 0 };
    }
    const lines = cleaned
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const first = (lines[0] || "").replace(/\s+/g, " ");
    const extraLines = Math.max(0, lines.length - 1);
    const suffix = extraLines > 0 ? ` (+${extraLines} lines)` : "";
    const budget = Math.max(20, maxLen - suffix.length);
    return {
      label: "shell",
      icon: "⚙",
      summary: `${truncateLine(first, budget)}${suffix}`,
      extraLines,
    };
  }

  const iconMap = {
    Read: "📖",
    Glob: "🔍",
    Grep: "🔎",
    LS: "📂",
    Edit: "✏",
    Write: "📝",
  };
  const icon = iconMap[rawTool] || "🔧";
  const compactDetail = rawTool === "Read" || rawTool === "LS" || rawTool === "Edit" || rawTool === "Write" || rawTool === "Grep" || rawTool === "Glob"
    ? shortenPathInProject(String(detail || "").trim(), options.projectRoot)
    : String(detail || "").trim().replace(/\s+/g, " ");
  return {
    label: rawTool,
    icon,
    summary: verbose ? compactDetail : truncateLine(compactDetail, maxLen),
    extraLines: 0,
  };
}

function formatWorkerBadge(workerName, provider) {
  const name = workerName || provider || "worker";
  if (provider === "claude" || name.includes("claude")) return chalk.magenta.bold(name);
  if (provider === "codex" || name.includes("codex")) return chalk.cyan.bold(name);
  return chalk.blue.bold(name);
}

function renderOutputBlock(text, { verbose = false, maxLines = 24 } = {}) {
  const lines = String(text || "").replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (lines.length === 0 || (lines.length === 1 && !lines[0])) return [];
  const limit = verbose ? lines.length : maxLines;
  const shown = lines.slice(0, limit);
  const out = [];
  const bar = chalk.dim("  │ ");
  for (const line of shown) {
    if (/^#{1,3}\s+.*\bP0\b/.test(line)) {
      out.push(`${bar}${chalk.red.bold(line)}`);
    } else if (/^#{1,3}\s+.*\bP1\b/.test(line)) {
      out.push(`${bar}${chalk.yellow.bold(line)}`);
    } else if (/^#{1,3}\s+/.test(line)) {
      out.push(`${bar}${chalk.cyan.bold(line)}`);
    } else if (parseRedTeamVerdict(line)) {
      const verdict = parseRedTeamVerdict(line) === "PASS"
        ? chalk.bgGreen.black.bold(` ${line.trim()} `)
        : chalk.bgYellow.black.bold(` ${line.trim()} `);
      out.push(`${bar}${verdict}`);
    } else {
      out.push(`${bar}${line}`);
    }
  }
  const hidden = lines.length - shown.length;
  if (hidden > 0) {
    out.push(`${bar}${chalk.dim(`…（已折叠其余 ${hidden} 行，传 --verbose 展开全文）`)}`);
  }
  return out;
}

/**
 * 创建 `ft channel watch` 终端实时渲染器实例。
 *
 * @param {{stream?:NodeJS.WriteStream,projectRoot?:string,verbose?:boolean,isTTY?:boolean,columns?:number}} [options] 渲染器选项
 * @returns {{onStart:(info:object)=>void,onChannelSwitch:(info:object)=>void,onEvent:(ev:object)=>void,onTick:(info:object)=>void,dispose:()=>void}} 渲染器控制句柄
 */
export function createWatchRenderer(options = {}) {
  const stream = options.stream || process.stdout;
  const isTTY = options.isTTY ?? Boolean(stream.isTTY);
  const verbose = Boolean(options.verbose);
  const projectRoot = options.projectRoot || "";
  const workerStats = new Map();
  let spinnerIdx = 0;
  let statusLineActive = false;

  const getWidth = () => {
    const cols = options.columns || stream.columns || 96;
    return Math.max(48, Math.min(cols, 140));
  };

  const clearStatusLine = () => {
    if (isTTY && statusLineActive) {
      stream.write("\r\x1b[2K");
      statusLineActive = false;
    }
  };

  const writeLine = (line = "") => {
    clearStatusLine();
    stream.write(`${line}\n`);
  };

  const getWorkerStat = (name) => {
    const key = name || "worker";
    let stat = workerStats.get(key);
    if (!stat) {
      stat = {
        name: key,
        provider: null,
        startedAtMs: Date.now(),
        toolCount: 0,
        currentTool: null,
        charsStreamed: 0,
        running: false,
        sawTurnDone: false,
      };
      workerStats.set(key, stat);
    }
    return stat;
  };

  const renderLiveStatusLine = () => {
    if (!isTTY) return;
    const running = [...workerStats.values()].filter((w) => w.running);
    if (running.length === 0) {
      clearStatusLine();
      return;
    }
    const frame = chalk.cyan(SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]);
    spinnerIdx += 1;
    const w = running[running.length - 1];
    const elapsed = formatDuration(Date.now() - w.startedAtMs);
    const phase = w.currentTool ? `执行 ${w.currentTool}` : "思考中";
    // 按窗格宽度保守折算中文宽字符预算，避免窄分屏折行导致 \r\x1b[2K 刷屏残留。
    const plainBody = truncateLine(
      `${w.name} · ${phase} · ${elapsed} · ${w.toolCount}次 · ${formatChars(w.charsStreamed)}`,
      Math.max(24, Math.floor((getWidth() - 4) * 0.8)),
    );
    stream.write(`\r\x1b[2K${frame} ${chalk.yellow(plainBody)}`);
    statusLineActive = true;
  };

  return {
    onStart({ realRoot, channelId, followLatest }) {
      const width = getWidth();
      const modeText = followLatest ? "自动跟播最新频道" : (channelId || "最新频道");
      const dirName = path.basename(realRoot || projectRoot || process.cwd());
      const header = `${chalk.bold.cyan("◈ ft channel watch")} ${chalk.dim("·")} ${chalk.white(modeText)} ${chalk.dim("·")} ${chalk.dim(dirName)}`;
      const hint = `  Ctrl+C 退出${verbose ? " · verbose" : ""}`;
      // 扣除右侧提示文字宽度（中文按 2 列折算），避免窄分屏下把“退出”挤到下一行。
      const ruleLen = Math.max(8, Math.min(width, 64) - hint.length - 4);
      writeLine(header);
      writeLine(chalk.dim(`${"─".repeat(ruleLen)}${hint}`));
    },

    onChannelSwitch({ channelId, createdAt }) {
      for (const s of workerStats.values()) {
        s.running = false;
        s.currentTool = null;
      }
      clearStatusLine();
      const width = getWidth();
      const label = ` 频道 ${channelId} · ${formatClock(createdAt)} `;
      const pad = Math.max(4, Math.min(width, 72) - label.length - 4);
      writeLine("");
      writeLine(`${chalk.dim("───")}${chalk.bold.white(label)}${chalk.dim("─".repeat(pad))}`);
    },

    onEvent(ev) {
      if (!ev || !ev.type) return;
      const clock = chalk.dim(formatClock(ev.ts));
      const stat = getWorkerStat(ev.worker);

      if (ev.type === "worker_start") {
        stat.provider = ev.provider || stat.provider;
        stat.startedAtMs = ev.ts ? Date.parse(ev.ts) || Date.now() : Date.now();
        stat.toolCount = 0;
        stat.currentTool = null;
        stat.charsStreamed = 0;
        stat.running = true;
        stat.sawTurnDone = false;
        const modeBadge = ev.readOnly ? chalk.green("[只读]") : chalk.yellow("[读写]");
        const modelInfo = ev.model ? chalk.dim(` (${ev.model})`) : "";
        writeLine(`${clock} ${chalk.cyan("▶")} ${formatWorkerBadge(ev.worker, ev.provider)} 启动 ${ev.provider || ""}${modelInfo} ${modeBadge}`);
        renderLiveStatusLine();
        return;
      }

      if (ev.type === "tool_use") {
        stat.toolCount += 1;
        const maxLen = Math.max(32, getWidth() - 28);
        const info = summarizeToolAction(ev.tool, ev.detail, { projectRoot, maxLen, verbose });
        stat.currentTool = info.label;
        const labelPad = chalk.cyan(info.label.padEnd(6));
        writeLine(`${clock} ${info.icon} ${labelPad} ${info.summary}`);
        renderLiveStatusLine();
        return;
      }

      if (ev.type === "text_delta") {
        stat.currentTool = null;
        stat.charsStreamed += (ev.text || "").length;
        renderLiveStatusLine();
        return;
      }

      if (ev.type === "error") {
        const msg = String(ev.error || "未知错误").trim();
        if (RECONNECT_RE.test(msg)) {
          writeLine(`${clock} ${chalk.yellow("↻")} ${chalk.yellow("重连")}   ${chalk.dim(truncateLine(msg, Math.max(36, getWidth() - 22)))}`);
        } else {
          writeLine(`${clock} ${chalk.red("✖")} ${chalk.red.bold("错误")}   ${chalk.red(msg)}`);
        }
        renderLiveStatusLine();
        return;
      }

      if (ev.type === "interrupted") {
        stat.running = false;
        stat.currentTool = null;
        writeLine(`${clock} ${chalk.yellow("⏹")} ${formatWorkerBadge(ev.worker, stat.provider)} ${chalk.yellow("已手动中断")}`);
        return;
      }

      if (ev.type === "turn_done") {
        stat.running = false;
        stat.currentTool = null;
        stat.sawTurnDone = true;
        const doneMs = ev.ts ? (Date.parse(ev.ts) || Date.now()) : Date.now();
        const elapsed = formatDuration(doneMs - stat.startedAtMs);
        const verdict = parseRedTeamVerdict(ev.text);
        const badge = verdict === "PASS"
          ? ` ${chalk.bgGreen.black.bold(" PASS ")}`
          : verdict === "REVISE"
            ? ` ${chalk.bgYellow.black.bold(" REVISE ")}`
            : "";
        const sid = ev.sessionId ? ` · sid ${String(ev.sessionId).slice(0, 8)}` : "";
        writeLine(
          `${clock} ${chalk.green("✓")} ${formatWorkerBadge(ev.worker, stat.provider)} 完成${badge} ${chalk.dim(`(${elapsed} · ${stat.toolCount} 次工具 · ${formatChars(ev.chars)}${sid})`)}`,
        );
        if (ev.text) {
          for (const line of renderOutputBlock(ev.text, { verbose })) {
            writeLine(line);
          }
        }
        return;
      }

      if (ev.type === "worker_exit") {
        stat.running = false;
        stat.currentTool = null;
        if (ev.exitCode !== 0 || !stat.sawTurnDone) {
          const isOk = ev.exitCode === 0;
          const mark = isOk ? chalk.green("✓") : chalk.red("✖");
          const color = isOk ? chalk.dim : chalk.red;
          const detail = ev.error ? ` — ${ev.error}` : "";
          writeLine(`${clock} ${mark} ${formatWorkerBadge(ev.worker, stat.provider)} ${color(`退出 state=${ev.state} code=${ev.exitCode}${detail}`)}`);
        }
      }
    },

    onTick({ meta }) {
      if (!meta || !meta.workers) {
        // 临时频道已被清理时立刻复位运行态，避免状态条永久停留在“思考中”。
        for (const s of workerStats.values()) {
          s.running = false;
          s.currentTool = null;
        }
        clearStatusLine();
        return;
      }
      for (const w of Object.values(meta.workers)) {
        const stat = getWorkerStat(w.name);
        stat.provider = w.provider || stat.provider;
        stat.running = w.state === "running";
        if (typeof w.charsStreamed === "number") stat.charsStreamed = Math.max(stat.charsStreamed, w.charsStreamed);
        if (w.currentTool) stat.currentTool = w.currentTool === "command_execution" ? "shell" : w.currentTool;
        else if (!stat.running) stat.currentTool = null;
      }
      renderLiveStatusLine();
    },

    dispose() {
      clearStatusLine();
    },
  };
}
