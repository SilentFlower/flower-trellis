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

/**
 * 尝试在当前终端复用器（`tmux`、原生 Windows Terminal 或 WSL + Windows Terminal）的右侧竖分屏中打开 `hc attach`。
 *
 * 为什么默认不加 `--observe` 且 Windows Terminal 用 `-V`（竖分屏）：
 * 1. `--observe` 会禁止调整 PTY 尺寸，200×120 后台画面在窄分屏里会严重错行叠字；正常 `hc attach` 自动按分屏重绘且按 `Ctrl+\` 退围观绝不杀后台；
 * 2. Windows Terminal 中 `-V` 才是左右分屏（`-H` 为上下分屏）。
 *
 * @param {string} hcBin `hc` 可执行路径
 * @param {string} terminalName `hc` 终端名称
 * @param {string} cwd 工作目录
 * @param {{observe?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 选项
 * @returns {"tmux"|"wt"|"wt-wsl"|null} 打开的分屏宿主类型；未打开返回 null
 */
export function openObserveSplitPane(hcBin, terminalName, cwd, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const attachArgs = options.observe ? ["attach", "--observe", terminalName] : ["attach", terminalName];
  if (!hcBin || !terminalName) return null;

  if (env.TMUX) {
    const res = spawnSyncImpl("tmux", ["split-window", "-h", "-c", cwd, hcBin, ...attachArgs], {
      env,
      stdio: "ignore",
      timeout: 5000,
    });
    if (!res.error && res.status === 0) return "tmux";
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

  return null;
}

/**
 * 打开原版交互式 Agent TUI（或优先实时挂接正在运行的 `hc` 红队终端）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{last?:boolean,provider?:string|null,model?:string|null,inheritHostModel?:boolean,readOnly?:boolean,writable?:boolean,observe?:boolean,resumeSessionId?:string|null,prompt?:string,files?:string[],jsonlFiles?:string[],env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 打开选项
 * @returns {{attachedLive:boolean,terminalName:string|null,provider:string|null,model:string|null,resumeSessionId:string|null,exitCode:number}} 执行结果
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
        resumeSessionId: null,
        exitCode: res.exitCode,
      };
    }
  }

  // 2. 无活跃后台终端或显式续接/新开时，直接同步运行原版只读/可写交互 TUI。
  let provider = options.provider || null;
  let model = options.model || null;
  let resumeSessionId = options.resumeSessionId || null;
  let readOnly = options.writable ? false : (options.readOnly !== false);

  if (options.last || (!provider && !resumeSessionId)) {
    const last = loadLastRedTeamSession(realRoot);
    if (!last && !provider) {
      throw new Error("未找到运行中的红队终端或最近红队记录（请先执行 `ftl red-team` 或显式传入 --provider <codex|claude>）");
    }
    if (last) {
      provider = provider || last.provider;
      model = model ?? last.model;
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
    resumeSessionId,
    exitCode: res.status ?? 0,
  };
}
