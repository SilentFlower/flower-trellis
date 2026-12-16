/**
 * `codex` / `claude` 双 Provider CLI 适配层与流式 JSONL 事件归一化器。
 *
 * 严格对齐实测 CLI 契约：
 * - Codex：`codex exec [--sandbox read-only] -C <cwd> [resume <sessionId>] --json --skip-git-repo-check [--model <m>] -`
 *   （`--sandbox` 与 `-C` 必须位于 `resume` 之前，且绝不传 `--ephemeral` 以保障历史会话续接与追问）；
 * - Claude：`claude -p --output-format stream-json --verbose [--tools Read,Glob,Grep,LS --disallowedTools Bash,Edit,Write,NotebookEdit] [--model <m>] [--resume <sid>]`
 *   （用 `--tools` 物理限定可用内置工具集合而非仅 `--allowedTools`，prompt 经 stdin 传入）。
 */
import fs from "node:fs";
import path from "node:path";

/** 支持的内置 Provider 集合。 */
export const SUPPORTED_PROVIDERS = Object.freeze(["codex", "claude"]);

const CLAUDE_READONLY_TOOLS = "Read,Glob,Grep,LS";
const CLAUDE_WRITE_TOOLS = "Bash,Edit,Write,NotebookEdit";
const RATE_LIMIT_RE = /\b429\b|rate[\s_-]*limit|too many requests|overloaded|econnreset|etimedout|socket hang up/i;
const AUTH_ERROR_RE = /\b(?:401|403)\b|unauthorized|unauthenticated|invalid[\s_-]*api[\s_-]*key|authentication|login required|not logged in/i;

/**
 * 解析 Provider 对应的可执行命令（支持环境变量覆写用于离线替身测试）。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {string} 可执行命令或脚本路径
 */
export function resolveProviderBinary(provider, env = process.env) {
  if (provider === "codex") return env.FLOWER_CHANNEL_CODEX_BIN || "codex";
  if (provider === "claude") return env.FLOWER_CHANNEL_CLAUDE_BIN || "claude";
  throw new Error(`不支持的 Provider:${provider}（仅支持 codex / claude）`);
}

function findExecutableInPath(bin, env = process.env) {
  if (!bin) return null;
  if (bin.includes("/") || bin.includes("\\") || path.isAbsolute(bin)) {
    return fs.existsSync(bin) ? bin : null;
  }
  const pathVar = env.PATH || env.Path || "";
  const dirs = pathVar.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32"
    ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 解析指定 Provider 在 PATH 中的实际可执行路径（用于在新分屏环境中补齐 PATH 并定位二进制）。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {string|null} 命中的可执行文件路径，未找到返回 null
 */
export function resolveProviderExecutablePath(provider, env = process.env) {
  if (!SUPPORTED_PROVIDERS.includes(provider)) return null;
  if (env[`FLOWER_CHANNEL_DISABLE_${provider.toUpperCase()}`] === "1") return null;
  const bin = resolveProviderBinary(provider, env);
  return findExecutableInPath(bin, env);
}

/**
 * 探测指定 Provider 在当前环境是否可用。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {boolean} 是否可用
 */
export function probeProviderAvailability(provider, env = process.env) {
  return Boolean(resolveProviderExecutablePath(provider, env));
}

function matchesProviderCommand(provider, argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const base0 = path.basename(String(argv[0] || "")).toLowerCase();
  const base1 = path.basename(String(argv[1] || "")).toLowerCase();
  if (provider === "claude") {
    return /^claude(?:\.(?:exe|cmd|bat))?$/.test(base0)
      || ((base0 === "node" || base0 === "bun") && /claude/i.test(String(argv[1] || "")))
      || /^claude(?:\.(?:exe|cmd|bat))?$/.test(base1);
  }
  if (provider === "codex") {
    return /^codex(?:\.(?:exe|cmd|bat))?$/.test(base0)
      || ((base0 === "node" || base0 === "bun") && /codex/i.test(String(argv[1] || "")))
      || /^codex(?:\.(?:exe|cmd|bat))?$/.test(base1);
  }
  return false;
}

function extractModelFlagFromArgv(provider, argv) {
  const shortAllowed = provider === "codex";
  for (let i = 1; i < argv.length; i += 1) {
    const token = String(argv[i] || "");
    if (token === "--") break;
    if (token === "--model" || (shortAllowed && token === "-m")) {
      const next = String(argv[i + 1] || "").trim();
      if (next && !next.startsWith("-")) return next;
    }
    if (token.startsWith("--model=")) {
      const val = token.slice("--model=".length).trim();
      if (val) return val;
    }
    if (shortAllowed && token.startsWith("-m=")) {
      const val = token.slice("-m=".length).trim();
      if (val) return val;
    }
  }
  return null;
}

function readLinuxProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const argv = rawCmd.split("\0").filter(Boolean);
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    const ppid = closeIdx >= 0 ? Number.parseInt(stat.slice(closeIdx + 2).split(" ")[1], 10) : 0;
    return { argv, ppid: Number.isInteger(ppid) ? ppid : 0 };
  } catch {
    return null;
  }
}

/**
 * 探测当前宿主窗口正在使用的同厂模型（用于同厂唤起时默认继承同窗口模型，跨厂返回 null 保持对端默认）。
 *
 * 探测顺序：
 * 1. 同厂专属环境变量（Claude：`ANTHROPIC_MODEL` / `CLAUDE_MODEL`；Codex：`CODEX_MODEL`）；
 * 2. 沿父进程链（Linux/WSL `/proc/<pid>/cmdline`，最多 8 层）读取外层同厂 CLI 的 `--model` / `-m` 参数。
 *
 * @param {"codex"|"claude"} provider 目标 Provider
 * @param {{env?:NodeJS.ProcessEnv,startPid?:number,readProcessInfo?:(pid:number)=>{argv:string[],ppid:number}|null}} [options] 探测选项
 * @returns {string|null} 继承的模型名；未检测到返回 null
 */
export function detectInheritedHostModel(provider, options = {}) {
  const env = options.env || process.env;
  if (provider === "claude") {
    const fromEnv = (env.ANTHROPIC_MODEL || env.CLAUDE_MODEL || "").trim();
    if (fromEnv) return fromEnv;
  } else if (provider === "codex") {
    // 仅读 Codex 专属变量，避免其他工具设置的通用 OPENAI_MODEL 误覆盖 Codex 默认模型。
    const fromEnv = (env.CODEX_MODEL || "").trim();
    if (fromEnv) return fromEnv;
  } else {
    return null;
  }

  const readProc = options.readProcessInfo || (process.platform === "linux" ? readLinuxProcessInfo : null);
  if (!readProc) return null;

  let pid = options.startPid ?? process.ppid;
  const visited = new Set();
  for (let depth = 0; depth < 8 && Number.isInteger(pid) && pid > 1 && !visited.has(pid); depth += 1) {
    visited.add(pid);
    const info = readProc(pid);
    if (!info) break;
    if (matchesProviderCommand(provider, info.argv)) {
      const model = extractModelFlagFromArgv(provider, info.argv);
      if (model) return model;
    }
    pid = info.ppid;
  }
  return null;
}

/**
 * 构造原版交互式 TUI 的 Provider 调用命令与参数（供 `ft channel open` 与 `ft red-team --interactive` 人工接管）。
 *
 * 为什么在位置参数前显式加 `--`：
 * 角色卡（如 `red-team.md`）常以 YAML frontmatter `---` 开头，不加 `--` 会被 CLI 解析器误判为未知选项。
 *
 * @param {{provider:"codex"|"claude",cwd:string,readOnly?:boolean,model?:string|null,sessionId?:string|null,resumeSessionId?:string|null,prompt?:string,env?:NodeJS.ProcessEnv}} spec 启动规格
 * @returns {{command:string,args:string[]}} `spawn` 参数
 */
export function buildInteractiveProviderInvocation(spec) {
  const {
    provider,
    cwd,
    readOnly = false,
    model = null,
    sessionId = null,
    resumeSessionId = null,
    prompt = "",
    env = process.env,
  } = spec;
  const rawBin = resolveProviderBinary(provider, env);
  const resolvedBin = findExecutableInPath(rawBin, env) || rawBin;
  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  let args;

  if (provider === "codex") {
    args = [];
    if (resumeSessionId) args.push("resume");
    if (readOnly) args.push("-s", "read-only");
    args.push("-C", cwd);
    if (model) args.push("-m", model);
    if (resumeSessionId || cleanPrompt) {
      args.push("--");
      if (resumeSessionId) args.push(resumeSessionId);
      if (cleanPrompt) args.push(cleanPrompt);
    }
  } else if (provider === "claude") {
    args = [];
    if (readOnly) {
      args.push("--tools", CLAUDE_READONLY_TOOLS, "--disallowedTools", CLAUDE_WRITE_TOOLS);
    }
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    else if (sessionId) args.push("--session-id", sessionId);
    if (cleanPrompt) args.push("--", cleanPrompt);
  } else {
    throw new Error(`不支持的 Provider:${provider}`);
  }

  if (/\.(?:m?js|cjs)$/i.test(rawBin)) {
    return { command: process.execPath, args: [rawBin, ...args] };
  }
  return { command: resolvedBin, args };
}

/**
 * 构造单轮 Provider 子进程调用命令与参数。
 *
 * @param {{provider:"codex"|"claude",cwd:string,readOnly?:boolean,model?:string|null,resumeSessionId?:string|null,env?:NodeJS.ProcessEnv}} spec 启动规格
 * @returns {{command:string,args:string[]}} `spawn` 参数
 */
export function buildProviderInvocation(spec) {
  const { provider, cwd, readOnly = false, model = null, resumeSessionId = null, env = process.env } = spec;
  const rawBin = resolveProviderBinary(provider, env);
  let args;

  if (provider === "codex") {
    args = ["exec"];
    if (readOnly) args.push("--sandbox", "read-only");
    args.push("-C", cwd);
    if (resumeSessionId) {
      args.push("resume", resumeSessionId, "--json", "--skip-git-repo-check");
    } else {
      args.push("--json", "--skip-git-repo-check");
    }
    if (model) args.push("--model", model);
    args.push("-");
  } else if (provider === "claude") {
    args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (readOnly) {
      args.push("--tools", CLAUDE_READONLY_TOOLS, "--disallowedTools", CLAUDE_WRITE_TOOLS);
    }
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
  } else {
    throw new Error(`不支持的 Provider:${provider}`);
  }

  // 若替身路径为 `.js`/`.mjs` 脚本，统一经当前 Node 解释器启动，保证 Linux/macOS/Windows 零权限差异。
  if (/\.(?:m?js|cjs)$/i.test(rawBin)) {
    return { command: process.execPath, args: [rawBin, ...args] };
  }
  return { command: rawBin, args };
}

/**
 * 对错误文本进行瞬态限流 / 鉴权失败分类，供红队重试与自动降级决策使用。
 *
 * @param {string} text 错误或 stderr 文本
 * @returns {"rate_limit"|"auth_failed"|null} 错误类别
 */
export function classifyProviderError(text) {
  if (!text) return null;
  if (AUTH_ERROR_RE.test(text)) return "auth_failed";
  if (RATE_LIMIT_RE.test(text)) return "rate_limit";
  return null;
}

/**
 * 将单行 Codex 或 Claude JSONL 输出归一化为统一的事件列表。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {string} rawLine 原始 stdout 单行
 * @returns {Array<{type:"session"|"tool_use"|"text"|"final_text"|"error",sessionId?:string,tool?:string,detail?:string,text?:string,error?:string,errorKind?:string|null}>} 归一化事件
 */
export function parseProviderJsonlLine(provider, rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object") return [];

  const events = [];
  const sid = obj.thread_id || obj.session_id || obj.sessionId;
  if (typeof sid === "string" && sid) {
    events.push({ type: "session", sessionId: sid });
  }

  if (provider === "codex") {
    if (obj.type === "error" || obj.type === "turn.failed") {
      const msg = obj.message || obj.error?.message || String(obj.error || "codex turn failed");
      events.push({ type: "error", error: msg, errorKind: classifyProviderError(msg) });
      return events;
    }
    const item = obj.item;
    if (item && typeof item === "object") {
      if (obj.type === "item.started" && (item.type === "command_execution" || item.type === "tool_call" || item.type === "mcp_tool_call")) {
        events.push({
          type: "tool_use",
          tool: item.name || item.tool || item.type,
          detail: item.command || item.path || "",
        });
      }
      if ((obj.type === "item.completed" || obj.type === "item.updated") && item.type === "agent_message") {
        const text = typeof item.text === "string"
          ? item.text
          : Array.isArray(item.content)
            ? item.content.map((c) => c?.text || "").join("")
            : "";
        if (text) {
          events.push({ type: obj.type === "item.completed" ? "final_text" : "text", text });
        }
      }
    }
    if (obj.type === "agent_message" && typeof obj.text === "string" && obj.text) {
      events.push({ type: "final_text", text: obj.text });
    }
    return events;
  }

  // Claude stream-json 格式解析。
  if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (block?.type === "tool_use") {
        events.push({
          type: "tool_use",
          tool: block.name || "tool",
          detail: block.input?.file_path || block.input?.path || block.input?.pattern || "",
        });
      } else if (block?.type === "text" && typeof block.text === "string" && block.text) {
        events.push({ type: "text", text: block.text });
      }
    }
  } else if (obj.type === "content_block_delta" && typeof obj.delta?.text === "string" && obj.delta.text) {
    events.push({ type: "text", text: obj.delta.text });
  } else if (obj.type === "result") {
    if (obj.is_error) {
      const msg = typeof obj.result === "string" ? obj.result : (obj.error || "claude result error");
      events.push({ type: "error", error: msg, errorKind: classifyProviderError(msg) });
    } else if (typeof obj.result === "string" && obj.result) {
      events.push({ type: "final_text", text: obj.result });
    }
  } else if (obj.type === "error") {
    const msg = obj.error?.message || obj.message || "claude error";
    events.push({ type: "error", error: msg, errorKind: classifyProviderError(msg) });
  }

  return events;
}
