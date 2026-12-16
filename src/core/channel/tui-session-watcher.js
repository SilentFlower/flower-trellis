/**
 * 原版交互式 Codex / Claude TUI 官方本地落盘 JSONL 监听器。
 *
 * 用于 `ft red-team` 默认 `tui` 传输模式：在右侧分屏弹出原版只读 TUI 供人类实时旁观与接管，
 * 同时主进程通过监听官方落盘文件自动收回完整回复、`sessionId` 与 `VERDICT`，实现闭环。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive } from "./process-tree.js";

/**
 * 将项目路径编码为 Claude `~/.claude/projects/<encoded>/` 子目录名。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {string} 编码后的目录名
 */
export function encodeClaudeProjectDir(realRoot) {
  return String(realRoot || "").replace(/[\\/:\s]/g, "-");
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

/**
 * 解析 Codex rollout 文件从 `fromLine` 开始的增量状态，判断是否已触发本轮 `task_complete`。
 *
 * 为什么支持 `marker` 门禁：
 * `--resume` 续接旧文件时，即便外部未能预先算准 `fromLine`，只要在遇到本次唯一 `marker` 后
 * 才开始认领 `task_complete` / `turn_aborted`，就绝不会把历史旧轮次误判为本轮完成。
 *
 * @param {string} filePath rollout JSONL 路径
 * @param {number} [fromLine] 起始行号（0-based）
 * @param {string} [marker] 本轮 prompt 唯一标识
 * @returns {{sessionId:string|null,totalLines:number,done:boolean,aborted:boolean,text:string,error:string|null,tools:Array<{tool:string,detail:string}>}} 增量解析结果
 */
export function parseCodexRolloutDelta(filePath, fromLine = 0, marker = "") {
  const lines = readJsonlLines(filePath);
  let sessionId = null;
  let lastAssistantText = "";
  let done = false;
  let aborted = false;
  let finalText = "";
  let error = null;
  const tools = [];
  let seenMarker = !marker;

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
    const payload = obj?.payload || {};
    if (obj.type === "session_meta" && !sessionId) {
      sessionId = payload.id || payload.session_id || null;
    } else if (obj.type === "response_item") {
      if (payload.type === "message" && payload.role === "assistant") {
        const text = extractMessageText(payload.content);
        if (text) lastAssistantText = text;
      } else if (payload.type === "function_call" || payload.type === "custom_tool_call" || payload.type === "local_shell_call") {
        let detail = "";
        if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = JSON.parse(payload.arguments);
            detail = parsedArgs.cmd || parsedArgs.command || parsedArgs.path || payload.arguments;
          } catch {
            detail = payload.arguments;
          }
        }
        tools.push({
          tool: payload.name === "exec_command" ? "command_execution" : (payload.name || "command_execution"),
          detail: String(detail || "").slice(0, 120),
        });
      }
    } else if (obj.type === "event_msg") {
      if (payload.type === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
        lastAssistantText = payload.message.trim();
      } else if (payload.type === "task_complete") {
        done = true;
        finalText = (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim())
          ? payload.last_agent_message.trim()
          : lastAssistantText;
      } else if (payload.type === "turn_aborted") {
        done = true;
        aborted = true;
        error = payload.reason || "Codex 交互轮次被中止";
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
    tools,
  };
}

/**
 * 解析 Claude 会话 JSONL 文件从 `fromLine` 开始的增量状态，判断是否已触发本轮完结。
 *
 * @param {string} filePath Claude 会话 JSONL 路径
 * @param {number} [fromLine] 起始行号（0-based）
 * @param {string} [marker] 本轮 prompt 唯一标识
 * @returns {{sessionId:string|null,totalLines:number,done:boolean,softEndTurn:boolean,text:string,tools:Array<{tool:string,detail:string}>}} 增量解析结果
 */
export function parseClaudeSessionDelta(filePath, fromLine = 0, marker = "") {
  const lines = readJsonlLines(filePath);
  let sessionId = null;
  let lastAssistantText = "";
  let done = false;
  let softEndTurn = false;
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
        if (textParts.length > 0) lastAssistantText = textParts.join("\n");
      }
      if (obj.message.stop_reason === "end_turn" && lastAssistantText) {
        softEndTurn = true;
      }
    } else if (obj.type === "user") {
      // 工具结果返回或新消息开始后，清除上一个中间态的 end_turn 软标记。
      softEndTurn = false;
    } else if (obj.type === "system" && obj.subtype === "turn_duration") {
      done = true;
    }
  }

  return {
    sessionId,
    totalLines: lines.length,
    done,
    softEndTurn,
    text: lastAssistantText,
    tools,
  };
}

function readTuiStatus(statusFile) {
  if (!statusFile || !fs.existsSync(statusFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(statusFile, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 监听右侧原版交互 TUI 的官方本地落盘 JSONL，直到本轮回复完成、窗格被关闭或超时。
 *
 * @param {{provider:"codex"|"claude",realRoot:string,startedMs:number,marker:string,sessionId?:string|null,sessionFile?:string|null,baselineLines?:number,statusFile?:string|null,hardTimeoutMs?:number,pollMs?:number,softEndTurnQuietMs?:number,env?:NodeJS.ProcessEnv,onEvent?:(ev:object)=>void}} options 监听选项
 * @returns {Promise<{exitCode:number,sessionId:string|null,output:string,error:string|null}>} 本轮执行结果
 */
export async function waitForTuiTurnCompletion(options) {
  const {
    provider,
    realRoot,
    startedMs,
    marker,
    statusFile = null,
    hardTimeoutMs = 600_000,
    pollMs = 250,
    softEndTurnQuietMs = 1500,
    env = process.env,
    onEvent,
  } = options;

  const deadline = startedMs + hardTimeoutMs;
  let targetFile = options.sessionFile || null;
  let baselineLines = options.baselineLines ?? 0;
  let knownSessionId = options.sessionId || null;
  let reportedToolCount = 0;
  let softEndTurnSinceMs = null;
  let lastTotalLines = baselineLines;

  if (!targetFile && provider === "claude" && knownSessionId) {
    targetFile = getClaudeSessionFilePath(realRoot, knownSessionId, env);
  }

  const pollOnce = (acceptSoftEndTurn = false) => {
    if (!targetFile && provider === "codex") {
      targetFile = knownSessionId
        ? findCodexRolloutBySessionId(knownSessionId, env)
        : findMatchingNewCodexRollout(realRoot, startedMs, marker, env);
    }
    if (!targetFile || !fs.existsSync(targetFile)) return null;

    if (provider === "codex") {
      const state = parseCodexRolloutDelta(targetFile, baselineLines, marker);
      if (state.sessionId) knownSessionId = state.sessionId;
      while (reportedToolCount < state.tools.length) {
        const t = state.tools[reportedToolCount++];
        onEvent?.({ type: "tool_use", tool: t.tool, detail: t.detail });
      }
      if (state.done) {
        if (state.aborted) {
          return { exitCode: 11, sessionId: knownSessionId, output: state.text, error: state.error || "Codex 交互轮次被中止" };
        }
        return { exitCode: 0, sessionId: knownSessionId, output: state.text, error: null };
      }
      return null;
    }

    const state = parseClaudeSessionDelta(targetFile, baselineLines, marker);
    if (state.sessionId) knownSessionId = state.sessionId;
    while (reportedToolCount < state.tools.length) {
      const t = state.tools[reportedToolCount++];
      onEvent?.({ type: "tool_use", tool: t.tool, detail: t.detail });
    }
    if (state.done || (acceptSoftEndTurn && state.softEndTurn && state.text)) {
      return { exitCode: 0, sessionId: knownSessionId, output: state.text, error: null };
    }
    if (state.softEndTurn) {
      if (state.totalLines !== lastTotalLines || softEndTurnSinceMs === null) {
        lastTotalLines = state.totalLines;
        softEndTurnSinceMs = Date.now();
      } else if ((Date.now() - softEndTurnSinceMs) >= softEndTurnQuietMs) {
        return { exitCode: 0, sessionId: knownSessionId, output: state.text, error: null };
      }
    } else {
      softEndTurnSinceMs = null;
      lastTotalLines = state.totalLines;
    }
    return null;
  };

  while (Date.now() < deadline) {
    const finished = pollOnce(false);
    if (finished) return finished;

    // 感知右侧原版 TUI 窗格是否已被用户提前关闭或异常退出，避免傻等 hardTimeout。
    const st = readTuiStatus(statusFile);
    if (st) {
      const exited = st.state === "exited" || (Number.isInteger(st.pid) && !isPidAlive(st.pid));
      if (exited) {
        // 退出后再补读一次落盘（接受 Claude 的 end_turn 软完结，防止用户在静默期关窗丢回复）。
        const lastCheck = pollOnce(true);
        if (lastCheck) return lastCheck;
        return {
          exitCode: 11,
          sessionId: knownSessionId,
          output: "",
          error: `右侧原版 ${provider} 交互窗格已提前退出（exit=${st.exitCode ?? "unknown"}），未收到完成结果`,
        };
      }
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return {
    exitCode: 124,
    sessionId: knownSessionId,
    output: "",
    error: `原版 ${provider} 交互红队等待完成超时（hard_timeout）`,
  };
}
