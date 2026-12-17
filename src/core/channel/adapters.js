/**
 * `codex` / `claude` 双 Provider CLI 适配层与流式 JSONL 事件归一化器。
 *
 * 严格对齐实测 CLI 契约：
 * - Headless 模式：
 *   - Codex：`codex exec [--sandbox read-only] -C <cwd> [resume <sessionId>] --json --skip-git-repo-check [--model <m>] -`（prompt 走 stdin）；
 *   - Claude：`claude -p --output-format stream-json --verbose [--tools Read,Glob,Grep,LS --disallowedTools Bash,Edit,Write,NotebookEdit] [--model <m>] [--resume <sid>]`（prompt 走 stdin）；
 * - 交互原版 TUI 模式（供 `hc run --bg` 与 `ftl channel open`）：
 *   - Codex：`codex [resume] [-s read-only] -C <cwd> [-m <m>] [-- [sid] [prompt]]`；
 *   - Claude：`claude [--tools ... --disallowedTools ...] [--model <m>] [--resume <sid> | --session-id <sid>] [-- <prompt>]`。
 */
import fs from "node:fs";
import path from "node:path";

/** 支持的内置 Provider 集合。 */
export const SUPPORTED_PROVIDERS = Object.freeze(["codex", "claude"]);

const CLAUDE_READONLY_TOOLS = "Read,Glob,Grep,LS";
const CLAUDE_WRITE_TOOLS = "Bash,Edit,Write,NotebookEdit";
const RATE_LIMIT_RE = /\b429\b|rate[\s_-]*limit|too many requests|overloaded/i;
const NETWORK_ERROR_RE = /econnreset|etimedout|econnrefused|enotfound|socket hang up|network error|connection (?:reset|refused|timed out|closed)|fetch failed/i;
const AUTH_ERROR_RE = /\b(?:401|403)\b|unauthorized|unauthenticated|invalid[\s_-]*api[\s_-]*key|authentication|login required|not logged in|sign in with/i;
const MODEL_UNAVAILABLE_RE = /model[\s_-]*(?:not[\s_-]*found|unavailable|unsupported|invalid)|(?:unknown|invalid|unsupported)\s+model\b|model\s+['"`]?[A-Za-z0-9._:/-]+['"`]?\s+(?:not found|does not exist|is not supported|is unavailable)|does not have access to (?:the )?model/i;
const QUOTA_EXCEEDED_RE = /insufficient[\s_-]*quota|quota[\s_-]*exceeded|usage limit reached|credit balance is too low|billing[\s_-]*(?:hard[\s_-]*limit|error|disabled)/i;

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

function findExecutableInPath(bin, env = process.env, platform = process.platform) {
  if (!bin) return null;
  if (bin.includes("/") || bin.includes("\\") || path.isAbsolute(bin)) {
    return fs.existsSync(bin) ? bin : null;
  }
  const pathVar = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : path.delimiter;
  const dirs = pathVar.split(sep).filter(Boolean);
  let exts;
  if (platform === "win32") {
    const pathext = (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
    const lowerBin = bin.toLowerCase();
    // 若已带可执行扩展名（如 codex.cmd / claude.exe），严禁重复追加 PATHEXT。
    exts = pathext.some((e) => lowerBin.endsWith(e.toLowerCase())) ? [""] : pathext;
  } else {
    exts = [""];
  }
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 解析指定 Provider 在 PATH 中的实际可执行路径。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @param {NodeJS.Platform} [platform] 目标平台
 * @returns {string|null} 命中的可执行文件路径，未找到返回 null
 */
export function resolveProviderExecutablePath(provider, env = process.env, platform = process.platform) {
  if (!SUPPORTED_PROVIDERS.includes(provider)) return null;
  if (env[`FLOWER_CHANNEL_DISABLE_${provider.toUpperCase()}`] === "1") return null;
  const bin = resolveProviderBinary(provider, env);
  return findExecutableInPath(bin, env, platform);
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
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] || "");
    if (token === "--model" || (provider === "codex" && token === "-m")) {
      const next = String(argv[i + 1] || "").trim();
      if (next && !next.startsWith("-")) return next;
    } else if (token.startsWith("--model=")) {
      const val = token.slice("--model=".length).trim();
      if (val) return val;
    } else if (provider === "codex" && token.startsWith("-m=")) {
      const val = token.slice("-m=".length).trim();
      if (val) return val;
    }
  }
  return null;
}

function readLinuxProcessInfo(pid) {
  try {
    const cmdlineRaw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const argv = cmdlineRaw.split("\0").filter(Boolean);
    const statRaw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = statRaw.lastIndexOf(")");
    if (rparen === -1) return null;
    const fields = statRaw.slice(rparen + 2).trim().split(/\s+/);
    const ppid = Number.parseInt(fields[1], 10);
    return { argv, ppid: Number.isInteger(ppid) ? ppid : 0 };
  } catch {
    return null;
  }
}

/**
 * 探测当前宿主 CLI 窗口正在使用的模型名称，供同厂唤起时自动继承模型。
 *
 * @param {"codex"|"claude"} provider 目标 Provider
 * @param {{env?:NodeJS.ProcessEnv,platform?:string,startPid?:number,readProcessInfo?:(pid:number)=>{argv:string[],ppid:number}|null}} [options] 探测选项
 * @returns {string|null} 继承的模型名，未检测到返回 null
 */
export function detectInheritedHostModel(provider, options = {}) {
  const env = options.env || process.env;
  const envKeys = provider === "claude"
    ? ["ANTHROPIC_MODEL", "CLAUDE_MODEL", "CLAUDE_CODE_MODEL"]
    : ["CODEX_MODEL", "OPENAI_MODEL"];
  for (const key of envKeys) {
    const val = typeof env[key] === "string" ? env[key].trim() : "";
    if (val) return val;
  }

  const platform = options.platform || process.platform;
  const readProc = options.readProcessInfo || (platform === "linux" ? readLinuxProcessInfo : null);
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

function finalizeInvocation(rawBin, resolvedBin, args, platform = process.platform) {
  if (/\.(?:m?js|cjs)$/i.test(rawBin)) {
    return { command: process.execPath, args: [rawBin, ...args], isBatch: false };
  }
  // 不再逆向文本解析 `.cmd`/`.bat` 包装器（避免静默丢弃用户包装脚本里的 env/附加参数）；
  // 仅如实标记 `isBatch`，由 `headless-runner` 安全转义交 `cmd.exe /d /s /c` 执行。
  const isBatch = platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin || rawBin);
  return { command: resolvedBin || rawBin, args, isBatch };
}

/**
 * 构造原版交互式 TUI 的 Provider 调用命令与参数（供 `hc run --bg`、`ftl channel open` 与 `ftl red-team -i`）。
 *
 * @param {{provider:"codex"|"claude",cwd:string,readOnly?:boolean,model?:string|null,sessionId?:string|null,resumeSessionId?:string|null,prompt?:string,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} spec 启动规格
 * @returns {{command:string,args:string[],isBatch:boolean}} 调用规格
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
    platform = process.platform,
  } = spec;
  const rawBin = resolveProviderBinary(provider, env);
  const resolvedBin = findExecutableInPath(rawBin, env, platform) || rawBin;
  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  let args;

  if (provider === "codex") {
    args = [];
    if (resumeSessionId) args.push("resume");
    if (readOnly) args.push("-s", "read-only");
    args.push("-C", cwd);
    if (model) args.push("-m", model);
    if (resumeSessionId || cleanPrompt) {
      // 显式 `--` 防止以 `---` 开头的 YAML frontmatter 角色卡被误解析为未知选项。
      args.push("--");
      if (resumeSessionId) args.push(resumeSessionId);
      if (cleanPrompt) args.push(cleanPrompt);
    }
  } else if (provider === "claude") {
    args = [];
    if (readOnly) {
      // 只读红队附加 `--strict-mcp-config` 跳过项目 `.mcp.json` 审批屏并阻断借外部可写 MCP 越界；
      // 附加 `--permission-mode dontAsk` 使未授权动作直接拒绝而不卡交互权限弹窗。
      args.push(
        "--tools",
        CLAUDE_READONLY_TOOLS,
        "--disallowedTools",
        CLAUDE_WRITE_TOOLS,
        "--strict-mcp-config",
        "--permission-mode",
        "dontAsk",
      );
    }
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    else if (sessionId) args.push("--session-id", sessionId);
    if (cleanPrompt) args.push("--", cleanPrompt);
  } else {
    throw new Error(`不支持的 Provider:${provider}`);
  }

  return finalizeInvocation(rawBin, resolvedBin, args, platform);
}

/**
 * 构造无头单轮 Provider 子进程调用命令与参数（Prompt 统一经 stdin 传入）。
 *
 * @param {{provider:"codex"|"claude",cwd:string,readOnly?:boolean,model?:string|null,resumeSessionId?:string|null,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} spec 启动规格
 * @returns {{command:string,args:string[],isBatch:boolean}} `spawn` 调用规格
 */
export function buildProviderInvocation(spec) {
  const {
    provider,
    cwd,
    readOnly = false,
    model = null,
    resumeSessionId = null,
    env = process.env,
    platform = process.platform,
  } = spec;
  const rawBin = resolveProviderBinary(provider, env);
  const resolvedBin = findExecutableInPath(rawBin, env, platform) || rawBin;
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
      args.push(
        "--tools",
        CLAUDE_READONLY_TOOLS,
        "--disallowedTools",
        CLAUDE_WRITE_TOOLS,
        "--strict-mcp-config",
        "--permission-mode",
        "dontAsk",
      );
    }
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
  } else {
    throw new Error(`不支持的 Provider:${provider}`);
  }

  return finalizeInvocation(rawBin, resolvedBin, args, platform);
}

/**
 * 对错误文本进行故障分类，供红队重试、异构自动降级与恢复引导决策使用。
 *
 * @param {string} text 错误或 stderr 文本
 * @returns {"auth_failed"|"model_unavailable"|"quota_exceeded"|"rate_limit"|"network_error"|null} 错误类别
 */
export function classifyProviderError(text) {
  if (!text) return null;
  if (AUTH_ERROR_RE.test(text)) return "auth_failed";
  if (MODEL_UNAVAILABLE_RE.test(text)) return "model_unavailable";
  if (QUOTA_EXCEEDED_RE.test(text)) return "quota_exceeded";
  if (RATE_LIMIT_RE.test(text)) return "rate_limit";
  if (NETWORK_ERROR_RE.test(text)) return "network_error";
  return null;
}

/**
 * 将单行 Codex 或 Claude JSONL 输出归一化为统一的事件列表。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {string} rawLine 原始 stdout 单行
 * @returns {Array<{type:"session"|"tool_use"|"text"|"commentary"|"final_text"|"error",sessionId?:string,tool?:string,detail?:string,text?:string,error?:string,errorKind?:string|null}>} 归一化事件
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
        const toolName = item.name || item.tool || item.type;
        const detail = item.command || item.path || "";
        // Codex 新版会为每条命令先发一个无参数的 `tool_call(tool="exec")` 占位事件，紧接着发带完整 command 的 `command_execution`；
        // 跳过该空占位事件，避免进度流里每步都多打一行无意义的 `🔧 exec:`。
        const isEmptyExecWrapper = item.type === "tool_call" && (toolName === "exec" || toolName === "exec_command") && !detail;
        if (!isEmptyExecWrapper) {
          events.push({
            type: "tool_use",
            tool: toolName,
            detail,
          });
        }
      }
      if ((obj.type === "item.completed" || obj.type === "item.updated") && item.type === "agent_message") {
        const text = typeof item.text === "string"
          ? item.text
          : Array.isArray(item.content)
            ? item.content.map((c) => c?.text || "").join("")
            : "";
        if (text) {
          if (item.phase === "commentary") {
            events.push({ type: "commentary", text });
          } else {
            events.push({ type: obj.type === "item.completed" ? "final_text" : "text", text });
          }
        }
      }
    }
    if (obj.type === "agent_message" && typeof obj.text === "string" && obj.text) {
      events.push({ type: obj.phase === "commentary" ? "commentary" : "final_text", text: obj.text });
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
