/**
 * `TerminalBackend` 的 `herdr-core` (`hc`) 极薄适配器。
 *
 * 架构定位：
 * 1. 面向 `probe / run / ls / get / attach / read / send / wait / interrupt / kill / rm` 统一原语，
 *    将全平台持久后台 PTY/ConPTY、只读围观（`--observe`）与跨窗口收发全部委托给外部单二进制 `hc`；
 * 2. 未来若需自研 Rust `ft-pty` sidecar，只需实现同等原语接口即可原地替换，上层零改动。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureProcessTree, sweepProcessTreeSync } from "./process-tree.js";

const TERMINAL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const NESTED_HOST_ENV_KEYS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];

/**
 * 校验 `hc --name` 终端名称格式（对齐 herdr-core 规范：1~32 位小写字母/数字/`-`/`_`）。
 *
 * @param {string} name 终端名称
 * @returns {string} 校验通过的名称
 */
export function assertValidTerminalName(name) {
  if (typeof name !== "string" || !TERMINAL_NAME_RE.test(name)) {
    throw new Error(`非法终端名称:${name}（仅允许 1~32 位小写字母、数字、-、_，且以字母或数字开头）`);
  }
  return name;
}

/**
 * 构造调用 `hc` 时的干净环境变量（移除嵌套 Claude Code 标志，防止首次自动拉起 `herdr-core` 守护进程时污染后续子终端）。
 *
 * @param {NodeJS.ProcessEnv} [env] 基础环境变量
 * @returns {NodeJS.ProcessEnv} 清洗后的环境变量
 */
export function buildHcEnv(env = process.env) {
  const clean = { ...env };
  for (const key of NESTED_HOST_ENV_KEYS) delete clean[key];
  return clean;
}

function findInPath(names, env, platform) {
  const pathVar = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : path.delimiter;
  const dirs = pathVar.split(sep).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${name}${ext}`);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/**
 * 定位本机 `herdr-core` (`hc`) 可执行文件路径。
 *
 * 为什么除 `PATH` 外还要探测默认安装目录：
 * `install.sh` 默认装入 `~/.local/bin/hc` 但不改 shell 启动文件，Windows `install.ps1` 装入
 * `%LOCALAPPDATA%\Programs\herdr-core\hc.exe`；显式兜底扫描可让 `ftl init` / `ftl channel setup`
 * 刚装完立刻可用，无需用户重开终端。
 *
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @param {NodeJS.Platform} [platform] 目标平台
 * @returns {{bin:string,source:"env"|"path"|"default"}|null} 命中信息，未安装返回 null
 */
export function resolveHcBinary(env = process.env, platform = process.platform) {
  if (env.FLOWER_CHANNEL_DISABLE_HC === "1") return null;

  if (env.FLOWER_HC_BIN) {
    const explicit = env.FLOWER_HC_BIN.trim();
    if (!explicit) return null;
    if (explicit.includes("/") || explicit.includes("\\") || path.isAbsolute(explicit)) {
      return fs.existsSync(explicit) ? { bin: explicit, source: "env" } : null;
    }
    const found = findInPath([explicit], env, platform);
    return found ? { bin: found, source: "env" } : null;
  }

  const fromPath = findInPath(["hc", "herdr-core"], env, platform);
  if (fromPath) return { bin: fromPath, source: "path" };

  const defaultCandidates = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Local") : "");
    if (localAppData) {
      defaultCandidates.push(
        path.join(localAppData, "Programs", "herdr-core", "hc.exe"),
        path.join(localAppData, "Programs", "herdr-core", "herdr-core.exe"),
      );
    }
  } else {
    const home = env.HOME || os.homedir();
    if (home) {
      defaultCandidates.push(
        path.join(home, ".local", "bin", "hc"),
        path.join(home, ".local", "bin", "herdr-core"),
      );
    }
  }
  for (const candidate of defaultCandidates) {
    if (fs.existsSync(candidate)) return { bin: candidate, source: "default" };
  }
  return null;
}

function parseHcJson(stdout, fallback = null) {
  const text = String(stdout || "").trim();
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function formatHcError(res, args) {
  const errJson = parseHcJson(res.stderr) || parseHcJson(res.stdout);
  if (errJson?.error?.message) {
    const hint = errJson.error.data?.hint ? ` (${errJson.error.data.hint})` : "";
    return `${errJson.error.message}${hint}`;
  }
  if (res.error) return res.error.message;
  const stderr = String(res.stderr || "").trim();
  const stdout = String(res.stdout || "").trim();
  return stderr || stdout || `hc ${args[0] || ""} 执行失败 (exit=${res.status ?? "unknown"})`;
}

function execHcJson(args, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const resolved = options.bin ? { bin: options.bin } : resolveHcBinary(env, platform);
  if (!resolved) {
    throw new Error("未检测到 herdr-core (hc)，请先执行 `ftl channel setup` 一键安装");
  }

  const res = spawnSyncImpl(resolved.bin, args, {
    cwd: options.cwd || undefined,
    env: buildHcEnv(env),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });

  if (res.error || res.status !== 0) {
    throw new Error(formatHcError(res, args));
  }
  return parseHcJson(res.stdout, {});
}

/**
 * 探测 `herdr-core` (`hc`) 可用性与版本号。
 *
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @param {{platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 探测选项
 * @returns {{available:boolean,bin:string|null,source:string|null,version:string|null,error:string|null}} 探测结果
 */
export function probeHc(env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const resolved = resolveHcBinary(env, platform);
  if (!resolved) {
    return { available: false, bin: null, source: null, version: null, error: "hc 未安装" };
  }
  const res = spawnSyncImpl(resolved.bin, ["--version"], {
    env: buildHcEnv(env),
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return {
      available: false,
      bin: resolved.bin,
      source: resolved.source,
      version: null,
      error: res.error?.message || String(res.stderr || "").trim() || `exit=${res.status}`,
    };
  }
  const raw = String(res.stdout || "").trim();
  const match = raw.match(/(\d+\.\d+\.\d+[^\s]*)/);
  return {
    available: true,
    bin: resolved.bin,
    source: resolved.source,
    version: match ? match[1] : (raw || "unknown"),
    error: null,
  };
}

/**
 * 在 `herdr-core` 托管终端中启动程序（默认 `--bg` 零弹窗后台启动）。
 *
 * @param {{argv:string[],cwd?:string,name?:string,bg?:boolean,rm?:boolean,noParent?:boolean,noNotify?:boolean,outliveParent?:boolean,labels?:Record<string,string>,timeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} spec 启动参数
 * @returns {object} `hc run --json` 返回的终端描述
 */
export function hcRun(spec) {
  const args = ["run"];
  if (spec.bg !== false) args.push("--bg");
  if (spec.name) args.push("--name", assertValidTerminalName(spec.name));
  if (spec.cwd) args.push("--cwd", spec.cwd);
  if (spec.noParent) args.push("--no-parent");
  if (spec.noNotify) args.push("--no-notify");
  if (spec.outliveParent) args.push("--outlive-parent");
  if (spec.rm) args.push("--rm");
  if (Number.isInteger(spec.timeoutSec) && spec.timeoutSec > 0) {
    args.push("--timeout", String(spec.timeoutSec));
  }
  for (const [k, v] of Object.entries(spec.labels || {})) {
    if (k && v !== undefined && v !== null) args.push("--label", `${k}=${v}`);
  }
  args.push("--json");
  if (Array.isArray(spec.argv) && spec.argv.length > 0) {
    args.push("--", ...spec.argv);
  }
  return execHcJson(args, {
    cwd: spec.cwd,
    env: spec.env,
    platform: spec.platform,
    spawnSyncImpl: spec.spawnSyncImpl,
    timeoutMs: spec.bg === false && spec.timeoutSec ? (spec.timeoutSec + 10) * 1000 : 20_000,
  });
}

/**
 * 列出 `herdr-core` 托管终端列表。
 *
 * @param {{all?:boolean,label?:string[],env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 查询选项
 * @returns {{terminals:object[],hidden_finished:number}} 列表结果
 */
export function hcList(options = {}) {
  const args = ["ls", "--json"];
  if (options.all) args.push("--all");
  for (const item of options.label || []) {
    if (item) args.push("--label", item);
  }
  const data = execHcJson(args, options);
  return {
    terminals: Array.isArray(data?.terminals) ? data.terminals : [],
    hidden_finished: Number(data?.hidden_finished || 0),
  };
}

function isNotFoundHcError(res) {
  const errJson = parseHcJson(res.stderr) || parseHcJson(res.stdout);
  const kind = String(errJson?.error?.data?.kind || "").toLowerCase();
  const msg = String(errJson?.error?.message || res.stderr || res.stdout || "").toLowerCase();
  return kind.includes("not_found") || kind.includes("notfound") || /not found|no such terminal|unknown terminal/.test(msg);
}

/**
 * 精确探测单个 `herdr-core` 终端状态，区分“运行中 / 已结束 / 不存在 / 瞬态通信错误”。
 *
 * 为什么不能把单次瞬态错误当作终端消失：
 * 守护进程短暂繁忙或单次超时时若直接判死，会导致编排器误杀健康运行中的红队终端。
 *
 * @param {string} target 终端名或地址
 * @param {{env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function,bin?:string}} [options] 选项
 * @returns {{kind:"live"|"finished"|"not_found"|"error",info:object|null,error:string|null}} 探测结果
 */
export function hcProbeTerminal(target, options = {}) {
  if (!target) return { kind: "not_found", info: null, error: "空终端名" };
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const resolved = options.bin ? { bin: options.bin } : resolveHcBinary(env, platform);
  if (!resolved) return { kind: "error", info: null, error: "hc 未安装" };
  const res = spawnSyncImpl(resolved.bin, ["get", target, "--json"], {
    env: buildHcEnv(env),
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    if (!res.error && isNotFoundHcError(res)) {
      return { kind: "not_found", info: null, error: formatHcError(res, ["get", target]) };
    }
    return { kind: "error", info: null, error: formatHcError(res, ["get", target]) };
  }
  const info = parseHcJson(res.stdout, null);
  if (!info) return { kind: "error", info: null, error: "hc get 返回非法 JSON" };
  return {
    kind: info.state === "finished" ? "finished" : "live",
    info,
    error: null,
  };
}

/**
 * 查询单个 `herdr-core` 终端状态与元数据（终端不存在或不可达时返回 null）。
 *
 * @param {string} target 终端名或地址（如 `t1` / `ft-rt-xxxx`）
 * @param {{env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 查询选项
 * @returns {object|null} 终端详情；不存在或不可达返回 null
 */
export function hcGet(target, options = {}) {
  const probed = hcProbeTerminal(target, options);
  return probed.info;
}

/**
 * 以交互或只读围观模式挂接到运行中的 `herdr-core` 终端（按 `Ctrl+\` 安全退围观，绝不杀后台）。
 *
 * @param {string} target 终端名或地址
 * @param {{observe?:boolean,history?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 挂接选项
 * @returns {{exitCode:number}} 挂接退出码
 */
export function hcAttach(target, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const resolved = options.bin ? { bin: options.bin } : resolveHcBinary(env, platform);
  if (!resolved) {
    throw new Error("未检测到 herdr-core (hc)，请先执行 `ftl channel setup` 一键安装");
  }
  const args = ["attach"];
  if (options.observe) args.push("--observe");
  if (Number.isInteger(options.history) && options.history > 0) {
    args.push("--history", String(options.history));
  }
  if (target) args.push(target);

  const res = spawnSyncImpl(resolved.bin, args, {
    env: buildHcEnv(env),
    stdio: "inherit",
    windowsHide: false,
  });
  if (res.error) throw res.error;
  return { exitCode: res.status ?? 0 };
}

/**
 * 读取终端当前可见屏幕与历史回滚内容（不打扰正在运行的程序）。
 *
 * @param {string} target 终端名或地址
 * @param {{lines?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 读取选项
 * @returns {{text:string,complete:boolean,how?:string}} 屏幕文本对象
 */
export function hcRead(target, options = {}) {
  const args = ["read", "--json"];
  if (Number.isInteger(options.lines) && options.lines >= 0) {
    args.push("--lines", String(options.lines));
  }
  args.push(target);
  const data = execHcJson(args, options);
  return {
    text: typeof data?.text === "string" ? data.text : "",
    complete: Boolean(data?.complete ?? true),
    how: data?.how || undefined,
  };
}

/**
 * 向运行中的终端发送消息并回车（默认尊重 `herdr-core` 的 `draft_wait` 保护，防止与人类打字撞车）。
 *
 * @param {string} target 终端名或地址
 * @param {string} text 发送内容
 * @param {{force?:boolean,ifState?:"idle"|"working",wait?:boolean,timeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 发送选项
 * @returns {object} `hc send --json` 响应
 */
export function hcSend(target, text, options = {}) {
  const args = ["send", "--json"];
  if (options.force) args.push("--force");
  if (options.ifState) args.push("--if", options.ifState);
  if (options.wait) args.push("--wait");
  if (Number.isInteger(options.timeoutSec) && options.timeoutSec > 0) {
    args.push("--timeout", String(options.timeoutSec));
  }
  args.push(target, text);
  // hc send 默认草稿保护 60s、--wait 默认 180s；外层包装超时必须留足余量，绝不能提前截断导致重复发送。
  const timeoutMs = options.wait
    ? ((Number.isInteger(options.timeoutSec) && options.timeoutSec > 0 ? options.timeoutSec : 180) + 30) * 1000
    : Math.max(90_000, ((Number.isInteger(options.timeoutSec) && options.timeoutSec > 0 ? options.timeoutSec : 60) + 30) * 1000);
  return execHcJson(args, {
    ...options,
    timeoutMs,
  });
}

/**
 * 阻塞等待终端完成或匹配指定输出文本。
 *
 * @param {string} target 终端名或地址
 * @param {{output?:string,timeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 等待选项
 * @returns {object} `hc wait --json` 响应
 */
export function hcWait(target, options = {}) {
  const args = ["wait", "--json"];
  if (options.output) args.push("--output", options.output);
  if (Number.isInteger(options.timeoutSec) && options.timeoutSec > 0) {
    args.push("--timeout", String(options.timeoutSec));
  }
  if (target) args.push(target);
  return execHcJson(args, {
    ...options,
    timeoutMs: options.timeoutSec ? (options.timeoutSec + 15) * 1000 : 210_000,
  });
}

/**
 * 向运行中的终端发送中断键（如停止当前生成轮次，不强杀宿主）。
 *
 * @param {string} target 终端名或地址
 * @param {{timeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 中断选项
 * @returns {object} `hc interrupt --json` 响应
 */
export function hcInterrupt(target, options = {}) {
  const args = ["interrupt", "--json"];
  if (Number.isInteger(options.timeoutSec) && options.timeoutSec > 0) {
    args.push("--timeout", String(options.timeoutSec));
  }
  args.push(target);
  return execHcJson(args, { ...options, timeoutMs: ((options.timeoutSec || 10) + 10) * 1000 });
}

/**
 * 终止运行中的 `herdr-core` 终端进程并清扫跨进程组残留后代（默认真实抛错，仅显式 `ignoreMissing: true` 且目标已不存在时返回 null）。
 *
 * 为什么在 `hc kill` 前后额外快照并清扫后代进程树：
 * `hc kill` 仅向终端前台进程组发挂断/终止信号；Codex 等 CLI 启动 stdio MCP 时会将其放进独立 `PGID`
 * （如 `npx -> sh -> node` 三层套壳），若不先快照根进程后代并在 `hc kill` 后按 `PGID`/`SID` 补清，
 * 这些 MCP 进程会逃逸并被 `systemd --user` 收养常驻后台。
 *
 * @param {string} target 终端名或地址
 * @param {{ignoreMissing?:boolean,rootPid?:number|null,graceMs?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function,processTreeImpl?:{captureProcessTree?:Function,sweepProcessTreeSync?:Function}}} [options] 选项
 * @returns {object|null} 终态终端对象
 */
export function hcKill(target, options = {}) {
  const platform = options.platform || process.platform;
  const isRemoteTarget = typeof target === "string" && target.includes("/");
  const hasCustomTree = Boolean(options.processTreeImpl && typeof options.processTreeImpl === "object");
  // 单元测试注入 mock `spawnSyncImpl` 或目标为远端终端（`machine/t7`）时跳过本地宿主机进程探测，防止假 PID 或远端 PID 误伤本机进程。
  const shouldSweepHostTree = !isRemoteTarget && (hasCustomTree || (typeof options.spawnSyncImpl !== "function" && platform !== "win32"));
  const captureFn = options.processTreeImpl?.captureProcessTree || captureProcessTree;
  const sweepFn = options.processTreeImpl?.sweepProcessTreeSync || sweepProcessTreeSync;

  let snapshot = null;
  if (shouldSweepHostTree) {
    let rootPid = Number.isInteger(options.rootPid) && options.rootPid > 1 ? options.rootPid : null;
    try {
      const probed = hcProbeTerminal(target, options);
      if (Number.isInteger(probed.info?.pid) && probed.info.pid > 1) {
        rootPid = probed.info.pid;
      }
    } catch {
      // 探测异常时不阻断主 kill 流程，回退使用调用方传入的 rootPid。
    }
    if (rootPid) {
      try {
        snapshot = captureFn(rootPid, { includeSession: true, platform });
      } catch {
        snapshot = { rootPid, includeSession: true, entries: [], pids: [], pgids: [], sessionIds: [rootPid] };
      }
    }
  }

  let result = null;
  // 只要已从本地 `hc get` 或调用方 `rootPid` 拿到归属快照，即使随后 `hc kill` 遇守护进程 IPC 超时，
  // `finally` 仍必须对本地残留进程树执行清扫，防止 Provider 与 MCP 继续在后台失控运行。
  let shouldSweep = Boolean(snapshot);
  try {
    result = execHcJson(["kill", "--json", target], { ...options, timeoutMs: 15_000 });
    shouldSweep = true;
    if (shouldSweepHostTree && !snapshot && Number.isInteger(result?.pid) && result.pid > 1) {
      snapshot = { rootPid: result.pid, includeSession: true, entries: [], pids: [], pgids: [], sessionIds: [result.pid] };
    }
    return result;
  } catch (err) {
    if (options.ignoreMissing && /not found|no such terminal|unknown terminal/i.test(String(err?.message || ""))) {
      return null;
    }
    throw err;
  } finally {
    if (shouldSweepHostTree && shouldSweep && snapshot) {
      try {
        sweepFn(snapshot, { graceMs: options.graceMs ?? 200, platform });
      } catch {
        // 残留清扫失败不覆写主 kill 结果。
      }
    }
  }
}

/**
 * 移除已结束的 `herdr-core` 终端记录（默认真实抛错，仅显式 `ignoreMissing: true` 且目标已不存在时返回 false）。
 *
 * @param {string} target 终端名或地址
 * @param {{ignoreMissing?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 选项
 * @returns {boolean} 是否成功移除
 */
export function hcRm(target, options = {}) {
  try {
    execHcJson(["rm", "--json", target], { ...options, timeoutMs: 10_000 });
    return true;
  } catch (err) {
    if (options.ignoreMissing && /not found|no such terminal|unknown terminal/i.test(String(err?.message || ""))) {
      return false;
    }
    throw err;
  }
}

/**
 * 查找当前项目正在运行的最新红队 `hc` 终端（供 `ftl channel open --last` / `attach --last` 优先实时挂载）。
 *
 * @param {string} projectTag 项目短标签（由 `computeProjectTag` 生成）
 * @param {{env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnSyncImpl?:Function}} [options] 选项
 * @returns {object|null} 最新活跃红队终端对象；无活跃项返回 null
 */
export function findLiveRedTeamTerminal(projectTag, options = {}) {
  if (!resolveHcBinary(options.env, options.platform)) return null;
  try {
    const labels = ["ft=red-team"];
    if (projectTag) labels.push(`ft_project=${projectTag}`);
    const { terminals } = hcList({ ...options, label: labels });
    const live = terminals.filter((t) => t?.state === "live");
    if (live.length === 0) return null;
    return live[live.length - 1];
  } catch {
    return null;
  }
}
