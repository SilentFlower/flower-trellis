/**
 * 原版交互式 TUI 打开与围观挂接助手（供 `ftl channel open`、`ftl red-team -i` 与 `ftl red-team --open`）。
 *
 * 设计原则：
 * 1. 纯观测 `ftl channel open --last` 优先实时挂接活跃的 `hc` 红队终端（`Ctrl+\` 退围观绝不杀后台）；
 * 2. 无活跃终端或用户显式指定 `--provider`/`--resume`/`--writable`/prompt 时，直接拉起官方
 *    `codex [resume <sid>]` / `claude [--resume <sid>]` 交互进程，零中间 `.tui-launch` 文件；
 * 3. 严禁对 `wt.exe` 执行 `--help` 探测以免在 Windows 下触发弹窗。
 */
import { spawnSync } from "node:child_process";
import { assertOrdinaryProjectRoot } from "../sync/hash.js";
import { buildInteractiveProviderInvocation, detectInheritedHostModel } from "./adapters.js";
import { assemblePrompt, computeProjectTag, loadLastRedTeamSession } from "./config.js";
import { findLiveRedTeamTerminal, hcAttach } from "./hc-backend.js";
import { formatWindowsCmdCommand } from "./headless-runner.js";

const NESTED_HOST_ENV_KEYS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];

function buildCleanInteractiveEnv(baseEnv) {
  const clean = { ...baseEnv };
  for (const key of NESTED_HOST_ENV_KEYS) delete clean[key];
  return clean;
}

function shellQuotePosix(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

function escapeAppleScriptString(text) {
  return String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * 尝试在当前终端复用器或宿主终端（`tmux`、`WezTerm`、原生 Windows Terminal、WSL + Windows Terminal、
 * macOS `iTerm2` 竖分屏或 `Terminal.app` 新窗口）中打开 `hc attach` 围观窗格。
 *
 * 为什么默认不加 `--observe` 且 Windows Terminal 用 `-V`（竖分屏）：
 * 1. `--observe` 会禁止调整 PTY 尺寸，200×120 后台画面在窄分屏里会严重错行叠字；正常 `hc attach` 自动按分屏重绘且按 `Ctrl+\` 退围观绝不杀后台；
 * 2. Windows Terminal 中 `-V` 才是左右分屏（`-H` 为上下分屏）；
 * 3. macOS 下优先在 `iTerm2` 原窗口竖分屏；仅当处于 `Apple_Terminal` 或调用方显式传 `allowExternalWindow: true`
 *    （如用户主动执行 `--split`）时才拉起系统 `Terminal.app` 新窗口，避免后台自动流程误弹无关应用。
 *
 * @param {string} hcBin `hc` 可执行路径
 * @param {string} terminalName `hc` 终端名称
 * @param {string} cwd 工作目录
 * @param {{observe?:boolean,history?:number,allowExternalWindow?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 选项
 * @returns {"tmux"|"wezterm"|"wezterm-wsl"|"wt"|"wt-wsl"|"macos-iterm2"|"macos-terminal"|null} 打开的分屏宿主类型；未打开返回 null
 */
export function openObserveSplitPane(hcBin, terminalName, cwd, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const history = Number.isInteger(options.history) && options.history > 0 ? options.history : 0;
  const attachArgs = ["attach"];
  if (options.observe) attachArgs.push("--observe");
  if (history > 0) attachArgs.push("--history", String(history));
  attachArgs.push(terminalName);
  if (!hcBin || !terminalName) return null;

  if (env.TMUX) {
    const res = spawnSyncImpl("tmux", ["split-window", "-h", "-c", cwd, hcBin, ...attachArgs], {
      env,
      stdio: "ignore",
      timeout: 5000,
    });
    if (!res.error && res.status === 0) return "tmux";
  }

  if (env.WEZTERM_PANE) {
    const nativeRes = spawnSyncImpl(
      "wezterm",
      ["cli", "split-pane", "--right", "--cwd", cwd, "--", hcBin, ...attachArgs],
      { env, stdio: "ignore", timeout: 5000, windowsHide: true },
    );
    if (!nativeRes.error && nativeRes.status === 0) return "wezterm";
    if (platform === "linux" && env.WSL_DISTRO_NAME) {
      const wslRes = spawnSyncImpl(
        "wezterm.exe",
        ["cli", "split-pane", "--right", "--", "wsl.exe", "-d", env.WSL_DISTRO_NAME, "--cd", cwd, "--", hcBin, ...attachArgs],
        { env, stdio: "ignore", timeout: 5000 },
      );
      if (!wslRes.error && wslRes.status === 0) return "wezterm-wsl";
    }
  }

  if (platform === "win32" && env.WT_SESSION) {
    const res = spawnSyncImpl("wt.exe", ["-w", "0", "split-pane", "-V", "-d", cwd, hcBin, ...attachArgs], {
      env,
      stdio: "ignore",
      timeout: 5000,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) return "wt";
  }

  if (platform === "linux" && env.WT_SESSION && env.WSL_DISTRO_NAME) {
    const res = spawnSyncImpl(
      "wt.exe",
      ["-w", "0", "split-pane", "-V", "--", "wsl.exe", "-d", env.WSL_DISTRO_NAME, "--cd", cwd, "--", hcBin, ...attachArgs],
      { env, stdio: "ignore", timeout: 5000 },
    );
    if (!res.error && res.status === 0) return "wt-wsl";
  }

  if (platform === "darwin") {
    const innerCmd = `cd ${shellQuotePosix(cwd)} && exec ${shellQuotePosix(hcBin)} ${attachArgs.map(shellQuotePosix).join(" ")}`;
    if (env.TERM_PROGRAM === "iTerm.app") {
      // iTerm2 `command` 直接替换会话启动程序而不经 Shell，必须显式以 `/bin/sh -c` 包裹才能解释 `cd && exec`。
      const itermCommand = `/bin/sh -c ${shellQuotePosix(innerCmd)}`;
      const res = spawnSyncImpl(
        "osascript",
        [
          "-e",
          `tell application "iTerm2" to tell current session of current window to split vertically with default profile command "${escapeAppleScriptString(itermCommand)}"`,
        ],
        { env, stdio: "ignore", timeout: 5000 },
      );
      if (!res.error && res.status === 0) return "macos-iterm2";
    }
    if (env.TERM_PROGRAM === "Apple_Terminal" || options.allowExternalWindow === true) {
      const termCmd = `cd ${shellQuotePosix(cwd)} && ${shellQuotePosix(hcBin)} ${attachArgs.map(shellQuotePosix).join(" ")}`;
      const res = spawnSyncImpl(
        "osascript",
        [
          "-e",
          'tell application "Terminal"',
          "-e",
          "activate",
          "-e",
          `do script "${escapeAppleScriptString(termCmd)}"`,
          "-e",
          "end tell",
        ],
        { env, stdio: "ignore", timeout: 5000 },
      );
      if (!res.error && res.status === 0) return "macos-terminal";
    }
  }

  return null;
}

/**
 * 打开原版交互式 Agent TUI（或优先实时挂接正在运行的 `hc` 红队终端）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{last?:boolean,provider?:string|null,model?:string|null,effort?:string|null,inheritHostModel?:boolean,readOnly?:boolean,writable?:boolean,observe?:boolean,resumeSessionId?:string|null,prompt?:string,files?:string[],jsonlFiles?:string[],env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 打开选项
 * @returns {{attachedLive:boolean,terminalName:string|null,provider:string|null,model:string|null,effort:string|null,resumeSessionId:string|null,exitCode:number}} 执行结果
 */
export function openInteractiveAgent(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const cleanPrompt = typeof options.prompt === "string" ? options.prompt.trim() : "";

  const wantsExplicitNewOrOverride = Boolean(
    options.provider
    || options.model
    || options.effort
    || options.resumeSessionId
    || cleanPrompt
    || (options.files && options.files.length > 0)
    || (options.jsonlFiles && options.jsonlFiles.length > 0),
  );

  // 1. 纯围观/接管 `open --last` 时，优先实时挂接当前项目活跃的 `hc` 红队终端。
  if ((options.last || !wantsExplicitNewOrOverride) && !wantsExplicitNewOrOverride) {
    const liveTerm = findLiveRedTeamTerminal(computeProjectTag(realRoot), { env, platform, spawnSyncImpl });
    if (liveTerm) {
      const target = liveTerm.name || liveTerm.address;
      const observe = options.writable ? false : Boolean(options.observe);
      const res = hcAttach(target, { observe, env, platform, spawnSyncImpl });
      return {
        attachedLive: true,
        terminalName: target,
        provider: liveTerm.labels?.ft_provider || liveTerm.agent || null,
        model: null,
        effort: null,
        resumeSessionId: null,
        exitCode: res.exitCode,
      };
    }
  }

  // 2. 无活跃后台终端或显式续接/新开时，直接同步运行原版只读/可写交互 TUI。
  let provider = options.provider || null;
  let model = options.model || null;
  let effort = options.effort || null;
  let resumeSessionId = options.resumeSessionId || null;
  let readOnly = options.writable ? false : (options.readOnly !== false);

  if (options.last || (!provider && !resumeSessionId)) {
    const last = loadLastRedTeamSession(realRoot);
    if (!last && !provider) {
      throw new Error("未找到运行中的红队终端或最近红队记录（请先执行 `ftl red-team` 或显式传入 --provider <codex|claude>）");
    }
    if (last) {
      if (options.last && provider && last.provider && provider !== last.provider) {
        throw new Error(`最近一次红队会话属于 ${last.provider}，无法用 --provider ${provider} 续接`);
      }
      provider = provider || last.provider;
      model = model ?? last.model;
      effort = effort ?? last.effort ?? null;
      resumeSessionId = resumeSessionId || last.sessionId || null;
    }
  }

  if (!provider) {
    throw new Error("请指定 --provider <codex|claude> 或使用 --last 续接最近红队会话");
  }

  if (!model && options.inheritHostModel !== false) {
    model = detectInheritedHostModel(provider, { env });
  }

  const prompt = assemblePrompt(realRoot, {
    prompt: cleanPrompt,
    files: options.files,
    jsonlFiles: options.jsonlFiles,
  });

  const inv = buildInteractiveProviderInvocation({
    provider,
    cwd: realRoot,
    readOnly,
    model,
    effort,
    resumeSessionId,
    prompt,
    env,
    platform,
  });

  const childEnv = buildCleanInteractiveEnv(env);
  let res;
  if (platform === "win32" && inv.isBatch) {
    res = spawnSyncImpl(
      env.ComSpec || env.COMSPEC || "cmd.exe",
      ["/d", "/s", "/c", formatWindowsCmdCommand(inv.command, inv.args)],
      { cwd: realRoot, env: childEnv, stdio: "inherit", windowsVerbatimArguments: true },
    );
  } else {
    res = spawnSyncImpl(inv.command, inv.args, { cwd: realRoot, env: childEnv, stdio: "inherit" });
  }
  if (res.error) throw res.error;

  return {
    attachedLive: false,
    terminalName: null,
    provider,
    model: model || null,
    effort: effort || null,
    resumeSessionId,
    exitCode: res.status ?? 0,
  };
}
