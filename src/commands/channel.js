/**
 * `ft channel` 多 Agent 轻量协作通道 CLI 入口。
 */
import fs from "node:fs";
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  createChannel,
  execTuiLaunchFile,
  getChannelStatus,
  interruptWorker,
  killChannel,
  listChannels,
  listMessages,
  openInteractiveAgent,
  pruneChannels,
  readWorkerLogs,
  sendToWorker,
  spawnWorker,
  waitChannel,
  watchChannel,
} from "../core/channel/runner.js";
import { loadChannelMeta } from "../core/channel/store.js";
import { assertOrdinaryProjectRoot } from "../core/sync/hash.js";
import { createWatchRenderer, summarizeToolAction } from "../core/channel/watch-renderer.js";

function printChannelHelp(output = console) {
  output.log(`flower-trellis channel — 纯 Node.js 多 Agent 协作通道（零 node-pty）

用法:
  ft channel create [--id <id>] [--ephemeral] [--target <dir>] [--json]
  ft channel spawn <id> --provider <codex|claude> [--name <w>] [--model <m>] [--read-only]
                        [--file <path>...] [--jsonl <path>...] [--resume <sid>] [--wait] [<prompt>]
  ft channel send <id> <worker> [--file <path>...] [--jsonl <path>...] [--resume <sid>] [--wait] [<prompt>]
  ft channel wait <id> [--worker <w>] [--stream] [--heartbeat <sec>] [--json]
  ft channel status <id> [--json]
  ft channel watch [<id>] [--follow-latest] [--open-window] [--verbose]
  ft channel open [<id> [<worker>]] [--last] [--provider <codex|claude>] [--model <m>]
                        [--read-only | --writable] [--resume <sid>]
                        [--file <path>...] [--jsonl <path>...] [--inline] [<prompt>]
  ft channel messages <id> [--worker <w>] [--json]
  ft channel logs <id> <worker> [--lines <n>]
  ft channel interrupt <id> [<worker>] [--json]
  ft channel kill <id> [--remove] [--json]
  ft channel list [--json]
  ft channel prune [--all] [--force] [--older-than <sec>] [--json]`);
}

function parseChannelArgs(argv) {
  const opts = {
    subcommand: null,
    positionals: [],
    target: process.cwd(),
    id: null,
    ephemeral: false,
    provider: null,
    name: null,
    worker: null,
    model: null,
    readOnly: false,
    readOnlyExplicit: undefined,
    resume: null,
    files: [],
    jsonlFiles: [],
    wait: false,
    stream: false,
    heartbeatSec: 0,
    followLatest: false,
    openWindow: false,
    last: false,
    inline: false,
    launchFile: null,
    verbose: false,
    lines: 100,
    all: false,
    force: false,
    remove: undefined,
    olderThanSec: 0,
    stallTimeoutSec: undefined,
    hardTimeoutSec: undefined,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!opts.subcommand && !arg.startsWith("-")) {
      opts.subcommand = arg;
      continue;
    }
    if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--id") opts.id = argv[++i];
    else if (arg === "--ephemeral") opts.ephemeral = true;
    else if (arg === "--provider") opts.provider = argv[++i];
    else if (arg === "--name") opts.name = argv[++i];
    else if (arg === "--worker") opts.worker = argv[++i];
    else if (arg === "--model") opts.model = argv[++i];
    else if (arg === "--read-only") {
      opts.readOnly = true;
      opts.readOnlyExplicit = true;
    } else if (arg === "--writable") {
      opts.readOnly = false;
      opts.readOnlyExplicit = false;
    } else if (arg === "--resume") opts.resume = argv[++i];
    else if (arg === "--file") opts.files.push(argv[++i]);
    else if (arg === "--jsonl") opts.jsonlFiles.push(argv[++i]);
    else if (arg === "--wait") opts.wait = true;
    else if (arg === "--stream") opts.stream = true;
    else if (arg === "--heartbeat") opts.heartbeatSec = Number(argv[++i]);
    else if (arg === "--follow-latest") opts.followLatest = true;
    else if (arg === "--open-window") opts.openWindow = true;
    else if (arg === "--last") opts.last = true;
    else if (arg === "--inline") opts.inline = true;
    else if (arg === "--launch-file") opts.launchFile = argv[++i];
    else if (arg === "--verbose" || arg === "-v") opts.verbose = true;
    else if (arg === "--lines") opts.lines = Number(argv[++i]);
    else if (arg === "--all") opts.all = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--remove") opts.remove = true;
    else if (arg === "--older-than") opts.olderThanSec = Number(argv[++i]);
    else if (arg === "--stall-timeout") opts.stallTimeoutSec = Number(argv[++i]);
    else if (arg === "--hard-timeout") opts.hardTimeoutSec = Number(argv[++i]);
    else if (arg === "--json") opts.json = true;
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

function formatEventLine(ev, projectRoot = "") {
  if (ev.type === "worker_start") return `[${ev.worker}] start (${ev.provider}${ev.readOnly ? ", read-only" : ""})`;
  if (ev.type === "tool_use") {
    const info = summarizeToolAction(ev.tool, ev.detail, { projectRoot, maxLen: 88 });
    return `[${ev.worker}] ${info.icon} ${info.label}: ${info.summary}`;
  }
  if (ev.type === "turn_done") return `[${ev.worker}] done (${ev.chars} chars, session=${ev.sessionId || "-"})`;
  if (ev.type === "error") return `[${ev.worker}] error: ${ev.error}`;
  if (ev.type === "interrupted") return `[${ev.worker}] interrupted`;
  if (ev.type === "worker_exit") return `[${ev.worker}] exit: state=${ev.state} code=${ev.exitCode}`;
  return null;
}

/**
 * 执行 `ft channel` 子命令。
 *
 * @param {string[]} argv 子命令参数
 * @returns {Promise<void>}
 */
export async function channel(argv = []) {
  if (argv.length === 0 || hasHelpFlag(argv)) {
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

  try {
    const sub = opts.subcommand;
    if (sub === "create") {
      const meta = createChannel(opts.target, { id: opts.id, ephemeral: opts.ephemeral });
      if (opts.json) console.log(JSON.stringify(meta, null, 2));
      else console.log(meta.id);
      return;
    }

    if (sub === "spawn") {
      const [channelId, ...rest] = opts.positionals;
      if (!channelId || !opts.provider) throw new Error("用法: ft channel spawn <id> --provider <codex|claude> [prompt]");
      const prompt = rest.join(" ") || readOptionalStdinText();
      const worker = spawnWorker(opts.target, channelId, {
        name: opts.name,
        provider: opts.provider,
        model: opts.model,
        readOnly: opts.readOnly,
        prompt,
        files: opts.files,
        jsonlFiles: opts.jsonlFiles,
        resumeSessionId: opts.resume,
        stallTimeoutSec: opts.stallTimeoutSec,
        hardTimeoutSec: opts.hardTimeoutSec,
      });
      if (opts.wait && worker.state === "running") {
        const waited = await waitChannel(opts.target, channelId, {
          worker: worker.name,
          killOnParentExit: true,
          heartbeatMs: opts.heartbeatSec > 0 ? opts.heartbeatSec * 1000 : 0,
          onEvent: opts.stream && !opts.json ? (ev) => { const line = formatEventLine(ev, opts.target); if (line) console.error(line); } : undefined,
        });
        if (opts.json) console.log(JSON.stringify(waited, null, 2));
        else console.log(waited.workers[0]?.lastOutput || "");
        process.exitCode = waited.exitCode;
        return;
      }
      if (opts.json) console.log(JSON.stringify(worker, null, 2));
      else console.log(`${channelId}/${worker.name} (${worker.state})`);
      return;
    }

    if (sub === "send") {
      const [channelId, workerName, ...rest] = opts.positionals;
      if (!channelId || !workerName) throw new Error("用法: ft channel send <id> <worker> [prompt]");
      const prompt = rest.join(" ") || readOptionalStdinText();
      const worker = sendToWorker(opts.target, channelId, workerName, {
        prompt,
        files: opts.files,
        jsonlFiles: opts.jsonlFiles,
        resumeSessionId: opts.resume,
        stallTimeoutSec: opts.stallTimeoutSec,
        hardTimeoutSec: opts.hardTimeoutSec,
      });
      if (opts.wait) {
        const waited = await waitChannel(opts.target, channelId, {
          worker: workerName,
          killOnParentExit: true,
          heartbeatMs: opts.heartbeatSec > 0 ? opts.heartbeatSec * 1000 : 0,
          onEvent: opts.stream && !opts.json ? (ev) => { const line = formatEventLine(ev, opts.target); if (line) console.error(line); } : undefined,
        });
        if (opts.json) console.log(JSON.stringify(waited, null, 2));
        else console.log(waited.workers[0]?.lastOutput || "");
        process.exitCode = waited.exitCode;
        return;
      }
      if (opts.json) console.log(JSON.stringify(worker, null, 2));
      else console.log(`sent to ${channelId}/${workerName}`);
      return;
    }

    if (sub === "wait") {
      const [channelId] = opts.positionals;
      if (!channelId) throw new Error("用法: ft channel wait <id>");
      const waited = await waitChannel(opts.target, channelId, {
        worker: opts.worker || undefined,
        heartbeatMs: opts.heartbeatSec > 0 ? opts.heartbeatSec * 1000 : 0,
        onEvent: opts.stream && !opts.json ? (ev) => { const line = formatEventLine(ev); if (line) console.error(line); } : undefined,
        onHeartbeat: (st) => {
          const summary = st.workers.map((w) => `${w.name}:${w.state}(idle=${w.idleSeconds}s,tool=${w.currentTool || "-"})`).join(" ");
          console.error(`[heartbeat] ${summary}`);
        },
      });
      if (opts.json) console.log(JSON.stringify(waited, null, 2));
      else {
        for (const w of waited.workers) {
          console.log(w.lastOutput || `[${w.name}] state=${w.state} exit=${w.exitCode}`);
        }
      }
      process.exitCode = waited.exitCode;
      return;
    }

    if (sub === "status") {
      const [channelId] = opts.positionals;
      if (!channelId) throw new Error("用法: ft channel status <id>");
      const status = getChannelStatus(opts.target, channelId);
      if (opts.json) console.log(JSON.stringify(status, null, 2));
      else {
        console.log(`Channel ${status.channelId} (ephemeral=${status.ephemeral})`);
        for (const w of status.workers) {
          console.log(`  - ${w.name} [${w.provider}] state=${w.state} alive=${w.alive} tool=${w.currentTool || "-"} idle=${w.idleSeconds}s chars=${w.charsStreamed}`);
        }
      }
      return;
    }

    if (sub === "watch") {
      const [channelId] = opts.positionals;
      const renderer = createWatchRenderer({
        projectRoot: opts.target,
        verbose: opts.verbose,
      });
      const onSignal = () => {
        renderer.dispose();
        process.exit(0);
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      try {
        const res = await watchChannel(opts.target, {
          channelId: channelId || undefined,
          followLatest: opts.followLatest,
          openWindow: opts.openWindow,
          verbose: opts.verbose,
          onStart: (info) => renderer.onStart(info),
          onChannelSwitch: (info) => renderer.onChannelSwitch(info),
          onEvent: (ev) => renderer.onEvent(ev),
          onTick: (info) => renderer.onTick(info),
        });
        if (res.openedWindow) {
          const place = /(?:new|window)$/.test(res.openedWindow) ? "新窗口" : "分屏";
          console.log(`已在 ${res.openedWindow} ${place}打开频道观察台`);
        }
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        renderer.dispose();
      }
      return;
    }

    if (sub === "open") {
      if (opts.launchFile) {
        const res = await execTuiLaunchFile(opts.target, opts.launchFile);
        process.exitCode = res.exitCode;
        return;
      }

      let channelId = null;
      let workerName = opts.worker || null;
      let promptParts = opts.positionals;

      if (!opts.last && opts.positionals.length > 0) {
        const realRoot = assertOrdinaryProjectRoot(opts.target);
        const firstArg = opts.positionals[0];
        let matchedMeta = null;
        try {
          matchedMeta = loadChannelMeta(realRoot, firstArg);
        } catch {
          matchedMeta = null;
        }
        // 未指定 --provider，或首参明确命中已有频道 ID 时，均按接管频道处理（支持 `--provider` 覆写）。
        if (!opts.provider || matchedMeta) {
          channelId = firstArg;
          promptParts = opts.positionals.slice(1);
          if (!workerName && promptParts.length > 0 && matchedMeta?.workers) {
            if (Object.prototype.hasOwnProperty.call(matchedMeta.workers, promptParts[0])) {
              workerName = promptParts[0];
              promptParts = promptParts.slice(1);
            }
          }
        }
      }

      const prompt = promptParts.join(" ").trim() || readOptionalStdinText();
      const res = openInteractiveAgent(opts.target, {
        channelId,
        worker: workerName,
        last: opts.last,
        provider: opts.provider,
        model: opts.model,
        readOnly: opts.readOnlyExplicit,
        resumeSessionId: opts.resume,
        prompt,
        files: opts.files,
        jsonlFiles: opts.jsonlFiles,
        inline: opts.inline,
      });

      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.openedWindow) {
        const modelTag = res.model ? ` (${res.model})` : "";
        const modeTag = res.readOnly ? " [只读]" : "";
        const resumeTag = res.resumeSessionId ? ` (resume ${String(res.resumeSessionId).slice(0, 8)})` : "";
        const place = /(?:new|window)$/.test(res.openedWindow) ? "新窗口" : "分屏";
        console.log(`已在 ${res.openedWindow} ${place}打开原版 ${res.provider}${modelTag}${modeTag}${resumeTag} 交互终端`);
      }
      process.exitCode = res.exitCode;
      return;
    }

    if (sub === "messages") {
      const [channelId] = opts.positionals;
      if (!channelId) throw new Error("用法: ft channel messages <id>");
      const msgs = listMessages(opts.target, channelId, { worker: opts.worker || undefined });
      if (opts.json) console.log(JSON.stringify(msgs, null, 2));
      else {
        for (const m of msgs) console.log(`[${m.ts}] ${m.worker} ${m.type}: ${m.text || m.preview || m.error || ""}`);
      }
      return;
    }

    if (sub === "logs") {
      const [channelId, workerName] = opts.positionals;
      if (!channelId || !workerName) throw new Error("用法: ft channel logs <id> <worker>");
      console.log(readWorkerLogs(opts.target, channelId, workerName, { lines: opts.lines }));
      return;
    }

    if (sub === "interrupt") {
      const [channelId, workerName] = opts.positionals;
      if (!channelId) throw new Error("用法: ft channel interrupt <id> [<worker>]");
      const res = await interruptWorker(opts.target, channelId, workerName || null);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`interrupted: ${res.interrupted.join(", ") || "(none)"}`);
      return;
    }

    if (sub === "kill") {
      const [channelId] = opts.positionals;
      if (!channelId) throw new Error("用法: ft channel kill <id>");
      const res = await killChannel(opts.target, channelId, { removeDir: opts.remove });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`killed ${res.channelId} (workers=${res.killed.join(",") || "none"}, removed=${res.removed})`);
      return;
    }

    if (sub === "list") {
      const items = listChannels(opts.target);
      if (opts.json) console.log(JSON.stringify(items, null, 2));
      else if (items.length === 0) console.log("无频道记录");
      else {
        for (const ch of items) {
          const states = ch.workers.map((w) => `${w.name}:${w.state}`).join(", ") || "empty";
          console.log(`${ch.channelId}  ${ch.createdAt}  [${states}]`);
        }
      }
      return;
    }

    if (sub === "prune") {
      const res = pruneChannels(opts.target, {
        all: opts.all,
        force: opts.force,
        olderThanSec: opts.olderThanSec,
      });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`已清理 ${res.removed.length} 个频道，保留 ${res.kept.length} 个`);
      return;
    }

    throw new Error(`未知 channel 子命令:${sub}`);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
  }
}
