/**
 * 原版交互式 Codex / Claude TUI 官方本地落盘 JSONL 监听器。
 *
 * 用于 `ftl red-team` 默认 `tui` 传输模式：在右侧分屏弹出原版只读 TUI 供人类实时旁观与接管，
 * 同时主进程通过监听官方落盘文件自动收回完整回复、`sessionId` 与 `VERDICT`，实现闭环。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyProviderError } from "./adapters.js";
import { registerParentCleanup } from "./process-tree.js";

/**
 * 将项目路径编码为 Claude `~/.claude/projects/<encoded>/` 子目录名。
 * 实测对齐 Claude Code 2.x：所有非 ASCII 字母数字字符均替换为 `-`。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {string} 编码后的目录名
 */
export function encodeClaudeProjectDir(realRoot) {
  return String(realRoot || "").replace(/[^a-zA-Z0-9]/g, "-");
}

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * 解析 Codex 本地 sessions 根目录（支持环境变量覆写用于离线单测）。
 *
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {string} sessions 目录绝对路径
 */
export function resolveCodexSessionsRoot(env = process.env) {
  if (env.FLOWER_TUI_CODEX_SESSIONS_DIR) return env.FLOWER_TUI_CODEX_SESSIONS_DIR;
  if (env.CODEX_HOME) return path.join(env.CODEX_HOME, "sessions");
  return path.join(os.homedir(), ".codex", "sessions");
}

/**
 * 解析 Claude 本地 projects 根目录（支持环境变量覆写用于离线单测）。
 *
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {string} projects 目录绝对路径
 */
export function resolveClaudeProjectsRoot(env = process.env) {
  if (env.FLOWER_TUI_CLAUDE_PROJECTS_DIR) return env.FLOWER_TUI_CLAUDE_PROJECTS_DIR;
  if (env.CLAUDE_CONFIG_DIR) return path.join(env.CLAUDE_CONFIG_DIR, "projects");
  return path.join(os.homedir(), ".claude", "projects");
}

/**
 * 获取 Claude 指定会话的 JSONL 绝对路径。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string} sessionId 会话 UUID
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {string} JSONL 文件路径
 */
export function getClaudeSessionFilePath(realRoot, sessionId, env = process.env) {
  return path.join(resolveClaudeProjectsRoot(env), encodeClaudeProjectDir(realRoot), `${sessionId}.jsonl`);
}

function collectRecentCodexDateDirs(sessionsRoot, nowMs) {
  const dirs = new Set();
  // 同时收集本地与 UTC 的今天/昨天/明天日期目录，避免午夜跨日或时区差漏扫新建 rollout 文件。
  for (const offsetDay of [-1, 0, 1]) {
    const d = new Date(nowMs + offsetDay * 86_400_000);
    const localDir = path.join(
      sessionsRoot,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    );
    const utcDir = path.join(
      sessionsRoot,
      String(d.getUTCFullYear()),
      String(d.getUTCMonth() + 1).padStart(2, "0"),
      String(d.getUTCDate()).padStart(2, "0"),
    );
    dirs.add(localDir);
    dirs.add(utcDir);
  }
  return [...dirs].filter((d) => fs.existsSync(d));
}

/**
 * 按 `sessionId` 定位已有的 Codex rollout JSONL 文件（用于 `--resume` 续接记录基线行数）。
 *
 * @param {string} sessionId Codex 会话 ID
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {string|null} 命中的 rollout 文件路径；未找到返回 null
 */
export function findCodexRolloutBySessionId(sessionId, env = process.env) {
  if (!sessionId) return null;
  const root = resolveCodexSessionsRoot(env);
  if (!fs.existsSync(root)) return null;
  const suffix = `-${sessionId}.jsonl`;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile() && (entry.name.endsWith(suffix) || entry.name === `${sessionId}.jsonl`)) {
        return abs;
      }
    }
  }
  return null;
}

/**
 * 计算文件当前完整行数（用于 `--resume` 启动前拍下基线偏移量）。
 *
 * @param {string|null} filePath 文件路径
 * @returns {number} 行数
 */
export function countFileLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw) return 0;
    return raw.split(/\r?\n/).filter((l) => l.length > 0).length;
  } catch {
    return 0;
  }
}

function readJsonlLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch {
    return [];
  }
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if ((block.type === "text" || block.type === "output_text" || block.type === "input_text") && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function findMatchingNewCodexRollout(realRoot, startedMs, marker, env) {
  const root = resolveCodexSessionsRoot(env);
  if (!fs.existsSync(root)) return null;
  const normRoot = normalizePath(realRoot);
  const dirs = collectRecentCodexDateDirs(root, startedMs);
  // 兼容单测把 rollout 直接放在 sessionsRoot 顶层目录的情况。
  dirs.push(root);
  const candidates = [];

  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const abs = path.join(dir, entry.name);
      try {
        const st = fs.statSync(abs);
        if (st.mtimeMs < startedMs - 5000) continue;
        candidates.push({ abs, mtimeMs: st.mtimeMs });
      } catch {
        // 忽略竞态删除的文件。
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of candidates) {
    const raw = (() => {
      try {
        return fs.readFileSync(item.abs, "utf8");
      } catch {
        return "";
      }
    })();
    if (!raw || (marker && !raw.includes(marker))) continue;
    const firstLine = raw.split(/\r?\n/, 1)[0];
    try {
      const meta = JSON.parse(firstLine);
      if (meta?.type === "session_meta" && meta.payload?.cwd) {
        if (normalizePath(meta.payload.cwd) !== normRoot) continue;
      }
    } catch {
      // 首行尚未完整写入时等待下一次轮询。
      continue;
    }
    return item.abs;
  }
  return null;
}

function extractCodexToolDetail(payload) {
  if (typeof payload.arguments === "string" && payload.arguments.trim()) {
    try {
      const parsedArgs = JSON.parse(payload.arguments);
      const raw = parsedArgs.cmd || parsedArgs.command || parsedArgs.path || payload.arguments;
      return String(raw || "").slice(0, 120);
    } catch {
      return payload.arguments.slice(0, 120);
    }
  }
  if (typeof payload.input === "string" && payload.input.trim()) {
    // Codex `custom_tool_call`（name="exec"）常把命令包在 `exec_command({cmd:`...`})` 中，抽出核心命令防空白摘要。
    const cmdBacktick = payload.input.match(/cmd\s*:\s*`([^`]+)`/);
    if (cmdBacktick) return cmdBacktick[1].slice(0, 120);
    const cmdQuote = payload.input.match(/cmd\s*:\s*(["'])((?:\\.|(?!\1).)+)\1/);
    if (cmdQuote) return cmdQuote[2].slice(0, 120);
    return payload.input.trim().slice(0, 120);
  }
  return "";
}

function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 429) return "rate_limit";
  return null;
}

/**
 * 解析 Codex rollout 文件从 `fromLine` 开始的增量状态，判断是否已触发本轮 `task_complete`。
 *
 * 为什么同时结合 `marker` 与 `turn_id`：
 * `--resume` 续接旧文件或并发触发时，只在遇到本次唯一 `marker` 后认领同一 `turn_id` 的
 * `task_complete` / `turn_aborted`，既不误读历史旧轮次也不串用并发轮次结论。
 *
 * @param {string} filePath rollout JSONL 路径
 * @param {number} [fromLine] 起始行号（0-based）
 * @param {string} [marker] 本轮 prompt 唯一标识
 * @returns {{sessionId:string|null,totalLines:number,done:boolean,aborted:boolean,text:string,error:string|null,errorKind:string|null,tools:Array<{tool:string,detail:string}>}} 增量解析结果
 */
export function parseCodexRolloutDelta(filePath, fromLine = 0, marker = "") {
  const lines = readJsonlLines(filePath);
  let sessionId = null;
  let lastAssistantText = "";
  let done = false;
  let aborted = false;
  let finalText = "";
  let error = null;
  let errorKind = null;
  const tools = [];
  let seenMarker = !marker;
  let currentTurnId = null;
  let boundTurnId = null;

  if (lines.length > 0) {
    try {
      const first = JSON.parse(lines[0]);
      if (first?.type === "session_meta") {
        sessionId = first.payload?.id || first.payload?.session_id || null;
      }
    } catch {
      // 忽略残行。
    }
  }

  for (let i = Math.max(0, fromLine); i < lines.length; i += 1) {
    let obj = null;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      obj = null;
    }
    const payload = obj?.payload || {};
    if (obj?.type === "event_msg" && payload.type === "task_started" && payload.turn_id) {
      currentTurnId = payload.turn_id;
    }
    if (!seenMarker) {
      if (lines[i].includes(marker)) {
        seenMarker = true;
        boundTurnId = currentTurnId;
      }
      continue;
    }
    if (!obj) continue;

    if (obj.type === "session_meta" && !sessionId) {
      sessionId = payload.id || payload.session_id || null;
      continue;
    }
    if (obj.type === "event_msg" && payload.type === "task_started" && payload.turn_id && !boundTurnId) {
      boundTurnId = payload.turn_id;
      continue;
    }
    // 严格按绑定的 turn_id 隔离所有事件（消息、工具、错误与终态），防止并发续接的其他轮次污染当前结论。
    const eventTurnId = payload.turn_id || obj.turn_id || currentTurnId;
    if (boundTurnId && eventTurnId && eventTurnId !== boundTurnId) {
      continue;
    }

    if (obj.type === "response_item") {
      if (payload.type === "message" && payload.role === "assistant") {
        const text = extractMessageText(payload.content);
        if (text) lastAssistantText = text;
      } else if (payload.type === "function_call" || payload.type === "custom_tool_call" || payload.type === "local_shell_call") {
        const toolName = (payload.name === "exec_command" || payload.name === "exec")
          ? "command_execution"
          : (payload.name || "command_execution");
        tools.push({
          tool: toolName,
          detail: extractCodexToolDetail(payload),
        });
      }
    } else if (obj.type === "event_msg") {
      if (payload.type === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
        lastAssistantText = payload.message.trim();
      } else if (payload.type === "error") {
        const msg = payload.message || payload.error || "Codex 交互执行出错";
        error = String(msg);
        errorKind = classifyProviderError(error) || errorKind;
      } else if (payload.type === "task_complete") {
        done = true;
        finalText = (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim())
          ? payload.last_agent_message.trim()
          : lastAssistantText;
        break;
      } else if (payload.type === "turn_aborted") {
        done = true;
        aborted = true;
        error = payload.reason || error || "Codex 交互轮次被中止";
        errorKind = classifyProviderError(error) || errorKind;
        break;
      }
    }
  }

  return {
    sessionId,
    totalLines: lines.length,
    done,
    aborted,
    text: finalText || lastAssistantText,
    error,
    errorKind,
    tools,
  };
}

function extractClaudeHumanPromptText(obj) {
  // Claude 自动压缩摘要（isCompactSummary）与内部元消息（isMeta / isVisibleInTranscriptOnly）均写入 type:"user"，绝非人工接管输入。
  if (obj?.isCompactSummary || obj?.isMeta || obj?.isVisibleInTranscriptOnly) return "";
  const content = obj?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  // Claude 的 `tool_result` 也记录在 `type: "user"` 中，绝不能把读取源码里的 `<!-- ft-rt:` 当作新轮次。
  if (content.some((b) => b?.type === "tool_result")) return "";
  return extractMessageText(content);
}

/**
 * 解析 Claude 会话 JSONL 文件从 `fromLine` 开始的增量状态，判断是否已触发本轮完结或 API 异常。
 *
 * @param {string} filePath Claude 会话 JSONL 路径
 * @param {number} [fromLine] 起始行号（0-based）
 * @param {string} [marker] 本轮 prompt 唯一标识
 * @returns {{sessionId:string|null,totalLines:number,done:boolean,softEndTurn:boolean,text:string,error:string|null,errorKind:string|null,tools:Array<{tool:string,detail:string}>}} 增量解析结果
 */
export function parseClaudeSessionDelta(filePath, fromLine = 0, marker = "") {
  const lines = readJsonlLines(filePath);
  let sessionId = null;
  let lastAssistantText = "";
  let done = false;
  let softEndTurn = false;
  let error = null;
  let errorKind = null;
  const tools = [];
  let seenMarker = !marker;

  for (let i = 0; i < lines.length; i += 1) {
    if (!sessionId && lines[i].includes("sessionId")) {
      try {
        const tmp = JSON.parse(lines[i]);
        if (typeof tmp.sessionId === "string" && tmp.sessionId) sessionId = tmp.sessionId;
      } catch {
        // 忽略残行。
      }
    }
    if (i < fromLine) continue;
    if (!seenMarker) {
      if (lines[i].includes(marker)) seenMarker = true;
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }

    if (obj.isApiErrorMessage || obj.type === "error") {
      const msgText = extractMessageText(obj.message?.content) || obj.error?.message || obj.error || "Claude API 错误";
      error = String(msgText);
      errorKind = classifyHttpStatus(obj.apiErrorStatus)
        || classifyProviderError(error)
        || (obj.apiErrorStatus ? "api_error" : errorKind);
      lastAssistantText = "";
      softEndTurn = false;
      continue;
    }

    if (obj.type === "assistant" && obj.message) {
      const content = obj.message.content;
      if (Array.isArray(content)) {
        const textParts = [];
        for (const block of content) {
          if (block?.type === "tool_use") {
            tools.push({
              tool: block.name || "tool",
              detail: block.input?.file_path || block.input?.path || block.input?.pattern || "",
            });
            softEndTurn = false;
          } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
            textParts.push(block.text.trim());
          }
        }
        if (textParts.length > 0) {
          lastAssistantText = textParts.join("\n");
          error = null;
          errorKind = null;
        }
      }
      if (obj.message.stop_reason === "end_turn" && lastAssistantText) {
        softEndTurn = true;
      }
    } else if (obj.type === "user") {
      // 仅对真实人类输入（排除 tool_result 源码内容）检查并发其他轮次或中途人工追问，防静默期内人工接管污染自动 VERDICT。
      const humanText = extractClaudeHumanPromptText(obj);
      if (humanText && (!marker || !humanText.includes(marker))) {
        if (softEndTurn && lastAssistantText) {
          // 首轮已产生完整 end_turn 回复，立即冻结首轮结果，绝不吸收后续人工追问。
          done = true;
          break;
        }
        if (marker && humanText.includes("<!-- ft-rt:")) {
          break;
        }
        // 首轮尚未完结即遭遇人工插话：明确按人工接管中止自动判定，防止后续人工对话误刷出 PASS。
        error = "检测到人工在红队首轮完成前接管输入，自动审查中止（请以人工评审为准）";
        errorKind = "human_takeover";
        lastAssistantText = "";
        softEndTurn = false;
        done = true;
        break;
      }
      // 工具结果返回或本轮提示消息本身，继续等待本轮助手输出。
      softEndTurn = false;
    } else if (obj.type === "system" && obj.subtype === "turn_duration") {
      done = true;
      break;
    }
  }

  return {
    sessionId,
    totalLines: lines.length,
    done,
    softEndTurn,
    text: lastAssistantText,
    error,
    errorKind,
    tools,
  };
}

/**
 * 监听 `hc` 托管原版交互 TUI 的官方本地落盘 JSONL，直到本轮回复完成、终端退出或触发双超时。
 *
 * 为什么用 `checkTerminalAlive` 回调取代旧版 `.tui-status-*.json`：
 * 状态权威唯一归属 `herdr-core` (`hc get`)，彻底消除本地状态文件读写与同步清理之间的竞态。
 *
 * @param {{provider:"codex"|"claude",realRoot:string,startedMs:number,marker:string,sessionId?:string|null,sessionFile?:string|null,baselineLines?:number,stallTimeoutMs?:number,hardTimeoutMs?:number,pollMs?:number,softEndTurnQuietMs?:number,env?:NodeJS.ProcessEnv,onEvent?:(ev:object)=>void,checkTerminalAlive?:()=>{alive:boolean,exitCode?:number|null,error?:string|null}|null,checkScreenBlocker?:()=>{kind:string,message:string,interactivePrompt?:boolean,screenTail?:string}|null,waitOnInteractiveBlocker?:boolean,screenCheckInitialDelayMs?:number,screenCheckIntervalMs?:number,screenCheckConfirmCount?:number,onForceCleanup?:()=>void}} options 监听选项
 * @returns {Promise<{exitCode:number,sessionId:string|null,sessionObserved:boolean,output:string,error:string|null,errorKind:string|null,interactivePrompt?:boolean,screenTail?:string,currentTool:string|null}>} 本轮执行结果
 */
export async function waitForTuiTurnCompletion(options) {
  const {
    provider,
    realRoot,
    startedMs,
    marker,
    stallTimeoutMs = 120_000,
    hardTimeoutMs = 600_000,
    pollMs = 250,
    softEndTurnQuietMs = 1500,
    env = process.env,
    onEvent,
    checkTerminalAlive = null,
    checkScreenBlocker = null,
    waitOnInteractiveBlocker = false,
    screenCheckInitialDelayMs = 3000,
    screenCheckIntervalMs = 2000,
    screenCheckConfirmCount = 2,
    onForceCleanup = null,
  } = options;

  const deadline = startedMs + hardTimeoutMs;
  let targetFile = options.sessionFile || null;
  const baselineLines = options.baselineLines ?? 0;
  let knownSessionId = options.sessionId || null;
  let reportedSessionId = null;
  let sessionObserved = false;
  let reportedToolCount = 0;
  let reportedCommentary = "";
  let currentTool = null;
  let softEndTurnSinceMs = null;
  let lastTotalLines = baselineLines;
  let lastMtimeMs = 0;
  let lastActivityMs = startedMs;
  let lastScreenCheckMs = 0;
  let consecutiveBlockerKind = null;
  let consecutiveBlockerHits = 0;
  let waitingBlockerKind = null;

  if (!targetFile && provider === "claude" && knownSessionId) {
    targetFile = getClaudeSessionFilePath(realRoot, knownSessionId, env);
  }

  const runForceCleanup = () => {
    if (typeof onForceCleanup === "function") {
      try {
        onForceCleanup();
      } catch {
        // 忽略清理回调异常，避免掩盖超时退出码。
      }
    }
  };

  const unregisterCleanup = registerParentCleanup(
    () => [],
    typeof onForceCleanup === "function" ? onForceCleanup : null,
  );

  const touchActivityIfProgressed = (filePath, totalLines) => {
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    if (totalLines > lastTotalLines || mtimeMs > lastMtimeMs) {
      lastMtimeMs = Math.max(lastMtimeMs, mtimeMs);
      lastActivityMs = Date.now();
    }
  };

  const pollOnce = (acceptSoftEndTurn = false) => {
    if (!targetFile && provider === "codex") {
      targetFile = knownSessionId
        ? findCodexRolloutBySessionId(knownSessionId, env)
        : findMatchingNewCodexRollout(realRoot, startedMs, marker, env);
    }
    if (!targetFile || !fs.existsSync(targetFile)) return null;
    if (waitingBlockerKind) {
      waitingBlockerKind = null;
      lastActivityMs = Date.now();
      onEvent?.({ type: "intervention_resolved", reason: "检测到会话落盘，红队已恢复自动审查" });
    }
    sessionObserved = true;

    if (provider === "codex") {
      const state = parseCodexRolloutDelta(targetFile, baselineLines, marker);
      if (state.sessionId) {
        knownSessionId = state.sessionId;
        if (reportedSessionId !== knownSessionId) {
          reportedSessionId = knownSessionId;
          onEvent?.({ type: "session_observed", sessionId: knownSessionId });
        }
      }
      touchActivityIfProgressed(targetFile, state.totalLines);
      lastTotalLines = Math.max(lastTotalLines, state.totalLines);
      while (reportedToolCount < state.tools.length) {
        const t = state.tools[reportedToolCount++];
        currentTool = t.tool;
        onEvent?.({ type: "tool_use", tool: t.tool, detail: t.detail });
      }
      if (!state.done && state.text && state.text !== reportedCommentary) {
        reportedCommentary = state.text;
        onEvent?.({ type: "commentary", text: state.text });
      }
      if (state.done) {
        if (state.aborted || state.errorKind) {
          const unavailable = state.errorKind === "auth_failed"
            || state.errorKind === "model_unavailable"
            || state.errorKind === "quota_exceeded";
          const code = unavailable ? 10 : 11;
          return {
            exitCode: code,
            sessionId: knownSessionId,
            sessionObserved,
            output: state.text,
            error: state.error || "Codex 交互轮次被中止",
            errorKind: state.errorKind,
            currentTool,
          };
        }
        return {
          exitCode: 0,
          sessionId: knownSessionId,
          sessionObserved,
          output: state.text,
          error: null,
          errorKind: null,
          currentTool: null,
        };
      }
      return null;
    }

    const state = parseClaudeSessionDelta(targetFile, baselineLines, marker);
    if (state.sessionId) {
      knownSessionId = state.sessionId;
      if (reportedSessionId !== knownSessionId) {
        reportedSessionId = knownSessionId;
        onEvent?.({ type: "session_observed", sessionId: knownSessionId });
      }
    }
    touchActivityIfProgressed(targetFile, state.totalLines);
    while (reportedToolCount < state.tools.length) {
      const t = state.tools[reportedToolCount++];
      currentTool = t.tool;
      onEvent?.({ type: "tool_use", tool: t.tool, detail: t.detail });
    }
    if (!state.done && state.text && state.text !== reportedCommentary) {
      reportedCommentary = state.text;
      onEvent?.({ type: "commentary", text: state.text });
    }
    const hasApiFailure = Boolean(state.errorKind || (state.error && !state.text));
    const isProviderUnavailable = state.errorKind === "auth_failed"
      || state.errorKind === "model_unavailable"
      || state.errorKind === "quota_exceeded";
    if (state.done || (acceptSoftEndTurn && (hasApiFailure || (state.softEndTurn && state.text)))) {
      if (hasApiFailure) {
        const code = isProviderUnavailable ? 10 : 11;
        return {
          exitCode: code,
          sessionId: knownSessionId,
          sessionObserved,
          output: state.text,
          error: state.error,
          errorKind: state.errorKind,
          currentTool,
        };
      }
      return {
        exitCode: 0,
        sessionId: knownSessionId,
        sessionObserved,
        output: state.text,
        error: null,
        errorKind: null,
        currentTool: null,
      };
    }
    if (state.softEndTurn || hasApiFailure) {
      if (state.totalLines !== lastTotalLines || softEndTurnSinceMs === null) {
        lastTotalLines = state.totalLines;
        softEndTurnSinceMs = Date.now();
      } else if ((Date.now() - softEndTurnSinceMs) >= softEndTurnQuietMs) {
        if (hasApiFailure) {
          return {
            exitCode: isProviderUnavailable ? 10 : 11,
            sessionId: knownSessionId,
            sessionObserved,
            output: state.text,
            error: state.error,
            errorKind: state.errorKind,
            currentTool,
          };
        }
        return {
          exitCode: 0,
          sessionId: knownSessionId,
          sessionObserved,
          output: state.text,
          error: null,
          errorKind: null,
          currentTool: null,
        };
      }
    } else {
      softEndTurnSinceMs = null;
      lastTotalLines = Math.max(lastTotalLines, state.totalLines);
    }
    return null;
  };

  try {
    while (Date.now() < deadline) {
      const finished = pollOnce(false);
      if (finished) return finished;

      if (typeof checkTerminalAlive === "function") {
        const probe = checkTerminalAlive();
        if (probe && probe.alive === false) {
          const lastCheck = pollOnce(true);
          if (lastCheck) return lastCheck;
          const errMsg = probe.error
            ? `后台 ${provider} 终端异常退出: ${probe.error}`
            : `后台 ${provider} 终端已提前退出（exit=${probe.exitCode ?? "unknown"}），未收到完成结果`;
          return {
            exitCode: 11,
            sessionId: knownSessionId,
            sessionObserved,
            output: "",
            error: errMsg,
            errorKind: classifyProviderError(errMsg),
            currentTool,
          };
        }
      }

      // 尚未落盘会话（启动期）或持续无进展超过 15s 时低频巡检 TUI 屏幕，
      // 3~5 秒内极速识别目录信任屏 / Hooks 审查屏 / 登录与模型报错，彻底告别 120s 死等。
      if (typeof checkScreenBlocker === "function") {
        const now = Date.now();
        const shouldProbe = (!sessionObserved && (now - startedMs) >= screenCheckInitialDelayMs)
          || (sessionObserved && (now - lastActivityMs) >= 15_000);
        if (shouldProbe && (now - lastScreenCheckMs) >= screenCheckIntervalMs) {
          lastScreenCheckMs = now;
          const blocker = checkScreenBlocker();
          if (blocker && blocker.kind) {
            if (blocker.kind === consecutiveBlockerKind) {
              consecutiveBlockerHits += 1;
            } else {
              consecutiveBlockerKind = blocker.kind;
              consecutiveBlockerHits = 1;
            }
            if (consecutiveBlockerHits >= Math.max(1, screenCheckConfirmCount)) {
              // 异步显式 --hc 模式下遇到目录信任/Hooks 审查屏：保留原版终端存活并持续守候，
              // 发射 waiting_intervention 立即唤醒主 Agent/用户，待用户 attach 确认后无缝继续。
              if (waitOnInteractiveBlocker && blocker.interactivePrompt) {
                if (waitingBlockerKind !== blocker.kind) {
                  waitingBlockerKind = blocker.kind;
                  onEvent?.({
                    type: "waiting_intervention",
                    kind: blocker.kind,
                    message: blocker.message,
                    screenTail: blocker.screenTail || "",
                  });
                }
                lastActivityMs = Date.now();
              } else {
                const unavailable = blocker.kind === "auth_failed"
                  || blocker.kind === "model_unavailable"
                  || blocker.kind === "quota_exceeded";
                onEvent?.({
                  type: "screen_blocker",
                  kind: blocker.kind,
                  message: blocker.message,
                  interactivePrompt: Boolean(blocker.interactivePrompt),
                });
                return {
                  exitCode: unavailable ? 10 : 11,
                  sessionId: knownSessionId,
                  sessionObserved,
                  output: "",
                  error: blocker.message,
                  errorKind: blocker.kind,
                  interactivePrompt: Boolean(blocker.interactivePrompt),
                  screenTail: blocker.screenTail || "",
                  currentTool,
                };
              }
            }
          } else {
            if (waitingBlockerKind) {
              waitingBlockerKind = null;
              lastActivityMs = Date.now();
              onEvent?.({ type: "intervention_resolved", reason: "交互确认屏已解除，红队继续运行" });
            }
            consecutiveBlockerKind = null;
            consecutiveBlockerHits = 0;
          }
        }
      }

      if (!waitingBlockerKind && stallTimeoutMs > 0 && (Date.now() - lastActivityMs) >= stallTimeoutMs) {
        runForceCleanup();
        return {
          exitCode: 125,
          sessionId: knownSessionId,
          sessionObserved,
          output: "",
          error: `原版 ${provider} 交互红队无新事件超时（stall_timeout），当前工具:${currentTool || "none"}`,
          errorKind: null,
          currentTool,
        };
      }

      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    runForceCleanup();
    return {
      exitCode: 124,
      sessionId: knownSessionId,
      sessionObserved,
      output: "",
      error: `原版 ${provider} 交互红队等待完成超时（hard_timeout）`,
      errorKind: null,
      currentTool,
    };
  } finally {
    unregisterCleanup();
  }
}
