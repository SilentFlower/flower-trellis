/**
 * Provider 目录信任只读预检与原版交互 TUI 阻塞屏极速识别器。
 *
 * 为什么需要前置预检 + 运行期屏幕探测双保险：
 * 1. Codex / Claude 原版交互 TUI 在未信任目录或首次遇到项目 hooks 时会停在交互确认屏；
 *    只靠监听落盘 JSONL 会干等完整 `stall_timeout`（默认 120s）才暴露问题；
 * 2. 本模块全程严格只读，绝不自动篡改用户全局 `~/.codex/config.toml` 或 `~/.claude.json`；
 *    既能 0 秒预判未信任目录并在 `auto` 模式无缝切 `headless`，也能在显式 `--hc` 模式下
 *    3~5 秒内识别阻塞屏并保活终端提醒用户 `attach` 确认，不轻易放弃 `hc` 围观体验。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

function normalizeComparePath(p, platform = process.platform) {
  const resolved = path.resolve(String(p || ""));
  const posix = resolved.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  return platform === "win32" ? posix.toLowerCase() : posix;
}

/**
 * 生成目录信任查找链：从当前目录向上回溯，遇到 `.git` 仓库根边界即停止。
 *
 * 为什么遇到 `.git` 边界必须停止：
 * Codex 对每个独立 Git 仓库根要求单独信任，不会越过 `.git` 边界去继承外层无关目录（如 `/tmp`）的
 * `trust_level = "trusted"`；同仓子目录则会正常向上查到其所属 Git 仓库根。
 *
 * @param {string} dirPath 目标目录路径
 * @param {NodeJS.Platform} [platform] 操作系统平台
 * @returns {string[]} 规范化查找路径列表（由近及远）
 */
function listTrustLookupChain(dirPath, platform = process.platform) {
  const chain = [];
  let cur = path.resolve(String(dirPath || ""));
  const visited = new Set();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    chain.push(normalizeComparePath(cur, platform));
    if (fs.existsSync(path.join(cur, ".git"))) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return chain;
}

function checkCodexDirectoryTrust(realRoot, env = process.env, platform = process.platform) {
  const codexHome = env.CODEX_HOME && env.CODEX_HOME.trim()
    ? path.resolve(env.CODEX_HOME.trim())
    : path.join(os.homedir(), ".codex");
  const configPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configPath)) {
    return { trusted: false, reason: "config_missing", configPath, matchedPath: null };
  }

  let parsed;
  try {
    parsed = parseToml(fs.readFileSync(configPath, "utf8"), { integersAsBigInt: true });
  } catch {
    return { trusted: null, reason: "config_unreadable", configPath, matchedPath: null };
  }

  const projects = parsed?.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
    return { trusted: false, reason: "not_in_trusted_projects", configPath, matchedPath: null };
  }

  const normalizedMap = new Map();
  for (const [rawKey, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object") continue;
    const key = normalizeComparePath(rawKey, platform);
    const level = typeof entry.trust_level === "string" ? entry.trust_level.trim().toLowerCase() : "";
    if (level) normalizedMap.set(key, { level, rawKey });
  }

  // 从目标目录向所属 Git 仓库根逐级查找：最近一层显式配置优先，且不越过 `.git` 边界误继承外层目录。
  for (const candidate of listTrustLookupChain(realRoot, platform)) {
    const hit = normalizedMap.get(candidate);
    if (!hit) continue;
    if (hit.level === "trusted") {
      return { trusted: true, reason: "trusted", configPath, matchedPath: hit.rawKey };
    }
    return { trusted: false, reason: `explicit_${hit.level}`, configPath, matchedPath: hit.rawKey };
  }

  return { trusted: false, reason: "not_in_trusted_projects", configPath, matchedPath: null };
}

function checkClaudeDirectoryTrust(realRoot, env = process.env, platform = process.platform) {
  const candidates = [];
  if (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim()) {
    candidates.push(path.join(path.resolve(env.CLAUDE_CONFIG_DIR.trim()), ".claude.json"));
  }
  candidates.push(path.join(os.homedir(), ".claude.json"));

  const configPath = candidates.find((p) => fs.existsSync(p));
  if (!configPath) {
    // 从未运行过 Claude Code 的机器缺失 `.claude.json`，启动交互 TUI 必然停在首次引导或目录信任确认屏。
    return { trusted: false, reason: "config_missing", configPath: candidates[0], matchedPath: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return { trusted: null, reason: "config_unreadable", configPath, matchedPath: null };
  }

  if (parsed?.hasCompletedOnboarding === false) {
    return { trusted: false, reason: "onboarding_incomplete", configPath, matchedPath: null };
  }

  const projects = parsed?.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
    return { trusted: false, reason: "not_in_trusted_projects", configPath, matchedPath: null };
  }

  const normalizedMap = new Map();
  for (const [rawKey, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object") continue;
    normalizedMap.set(normalizeComparePath(rawKey, platform), {
      accepted: entry.hasTrustDialogAccepted === true,
      explicitFalse: entry.hasTrustDialogAccepted === false,
      rawKey,
    });
  }

  for (const candidate of listTrustLookupChain(realRoot, platform)) {
    const hit = normalizedMap.get(candidate);
    if (!hit) continue;
    if (hit.accepted) {
      return { trusted: true, reason: "trusted", configPath, matchedPath: hit.rawKey };
    }
    if (hit.explicitFalse) {
      return { trusted: false, reason: "explicit_untrusted", configPath, matchedPath: hit.rawKey };
    }
  }

  return { trusted: false, reason: "not_in_trusted_projects", configPath, matchedPath: null };
}

/**
 * 只读预检目标目录是否已在对应 Provider 的本地信任列表中。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {string} realRoot 项目根规范路径
 * @param {{env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} [options] 检测选项
 * @returns {{trusted:boolean|null,reason:string,configPath:string|null,matchedPath:string|null}} 信任预检结果（`null` 表示无法判断）
 */
export function checkProviderDirectoryTrust(provider, realRoot, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  try {
    if (provider === "codex") return checkCodexDirectoryTrust(realRoot, env, platform);
    if (provider === "claude") return checkClaudeDirectoryTrust(realRoot, env, platform);
  } catch {
    // 预检容错：异常时返回未知，交给运行期屏幕检测兜底。
  }
  return { trusted: null, reason: "unknown", configPath: null, matchedPath: null };
}

/**
 * 格式化面向用户与主 Agent 的目录信任安全引导（不篡改任何用户配置）。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {string} realRoot 项目根规范路径
 * @param {{configPath?:string|null}} [trustInfo] 预检结果
 * @returns {string} 可读引导说明
 */
export function formatTrustGuidance(provider, realRoot, trustInfo = {}) {
  if (provider === "codex") {
    const cfg = trustInfo?.configPath || "~/.codex/config.toml";
    return `如需在原版 Codex TUI 实时围观，请在 ${cfg} 添加 [projects.${JSON.stringify(realRoot)}] 与 trust_level = "trusted"，或先执行一次 \`ftl channel open --provider codex --read-only --target ${JSON.stringify(realRoot)}\` 完成首次信任确认`;
  }
  return `如需在原版 Claude TUI 实时围观，请先在该目录运行一次 \`ftl channel open --provider claude --read-only --target ${JSON.stringify(realRoot)}\` 完成首次目录信任确认`;
}

/** 属于交互确认屏的阻塞类型集合（`auto` 自动切 headless 自愈，显式 `--hc` 保活等待用户确认）。 */
export const INTERACTIVE_BLOCKER_KINDS = Object.freeze(new Set([
  "trust_prompt",
  "hooks_review",
  "daemon_conflict",
  "update_prompt",
  "mcp_review",
  "onboarding_prompt",
  "api_key_prompt",
  "permission_prompt",
]));

const TRUST_PROMPT_RES = [
  /Trust this folder\?[\s\S]*Trust and continue/i,
  /Folder access[\s\S]*Trust and continue/i,
  /Do you trust the files in this folder/i,
  /Yes,\s*I trust this folder/i,
  /Accessing workspace:[\s\S]*Quick safety check/i,
  /Quick safety check[\s\S]*Yes,\s*proceed/i,
];

const HOOKS_REVIEW_RES = [
  /Hooks need review[\s\S]*(?:Review hooks|Trust all and continue|Continue without trusting)/i,
  /hooks are new or changed[\s\S]*Continue without trusting/i,
];

const DAEMON_CONFLICT_RES = [
  /Background server has incompatible feature settings/i,
];

const UPDATE_PROMPT_RES = [
  /Update available![\s\S]*(?:Update now|Skip(?: until next version)?|Press enter)/i,
  /New version available[\s\S]*(?:Update now|Skip(?: until next version)?|Continue)/i,
];

const MCP_REVIEW_RES = [
  /New MCP server found in this project/i,
  /Continue without using this MCP server/i,
];

const ONBOARDING_PROMPT_RES = [
  /Choose the text style[\s\S]*(?:Dark mode|Light mode|Enter)/i,
  /Select login method[\s\S]*(?:Claude account|Anthropic Console|Enter)/i,
  /Welcome to Claude Code[\s\S]*(?:Let's get started|Enter to confirm)/i,
];

const API_KEY_PROMPT_RES = [
  /Detected a custom API key in your environment/i,
  /Do you want to use this API key\?/i,
];

const PERMISSION_PROMPT_RES = [
  /Do you want to (?:proceed|allow)\?[\s\S]*(?:Allow once|Allow for this session|Yes,\s*allow)/i,
];

const SCREEN_AUTH_RES = [
  /Sign in with (?:ChatGPT|OpenAI|Anthropic|Claude)/i,
  /Run `?(?:codex|claude) login`?/i,
  /Please run \/login|Not logged in\s*[·•-]\s*(?:Please )?run \/login/i,
  /Please log in to continue/i,
  /Invalid API key|401 Unauthorized|Authentication failed|Not logged in/i,
];

const SCREEN_MODEL_RES = [
  /model\s+['"`]?[A-Za-z0-9._:/-]+['"`]?\s+(?:not found|does not exist|is not supported|is unavailable)/i,
  /(?:unknown|invalid|unsupported)\s+model\b/i,
  /does not have access to (?:the )?model/i,
];

const SCREEN_QUOTA_RES = [
  /insufficient[_\s-]*quota|quota exceeded|credit balance is too low|usage limit reached/i,
];

/**
 * 从原版交互 TUI 的 `hc read` 屏幕尾部识别明确的交互阻塞屏或致命启动错误。
 *
 * @param {"codex"|"claude"} provider Provider 名称
 * @param {string} screenText `hc read` 返回的屏幕文本
 * @returns {{kind:"trust_prompt"|"hooks_review"|"daemon_conflict"|"mcp_review"|"onboarding_prompt"|"api_key_prompt"|"permission_prompt"|"auth_failed"|"model_unavailable"|"quota_exceeded",message:string,interactivePrompt:boolean}|null} 阻塞诊断；未命中返回 null
 */
export function detectTuiScreenBlocker(provider, screenText) {
  const text = String(screenText || "").trim();
  if (!text) return null;

  if (TRUST_PROMPT_RES.some((re) => re.test(text))) {
    return {
      kind: "trust_prompt",
      message: `原版 ${provider} TUI 停在目录信任确认屏（未信任该目录）`,
      interactivePrompt: true,
    };
  }
  if (HOOKS_REVIEW_RES.some((re) => re.test(text))) {
    return {
      kind: "hooks_review",
      message: `原版 ${provider} TUI 停在 Hooks 审查确认屏（项目 .codex/hooks.json 尚待确认）`,
      interactivePrompt: true,
    };
  }
  if (MCP_REVIEW_RES.some((re) => re.test(text))) {
    return {
      kind: "mcp_review",
      message: `原版 ${provider} TUI 停在项目 .mcp.json 确认屏（存在未批准的 MCP 服务器）`,
      interactivePrompt: true,
    };
  }
  if (ONBOARDING_PROMPT_RES.some((re) => re.test(text))) {
    return {
      kind: "onboarding_prompt",
      message: `原版 ${provider} TUI 停在首次启动引导/主题或登录方式选择屏`,
      interactivePrompt: true,
    };
  }
  if (API_KEY_PROMPT_RES.some((re) => re.test(text))) {
    return {
      kind: "api_key_prompt",
      message: `原版 ${provider} TUI 停在自定义 API Key 确认屏`,
      interactivePrompt: true,
    };
  }
  if (PERMISSION_PROMPT_RES.some((re) => re.test(text))) {
    return {
      kind: "permission_prompt",
      message: `原版 ${provider} TUI 停在工具权限确认弹窗`,
      interactivePrompt: true,
    };
  }
  if (DAEMON_CONFLICT_RES.some((re) => re.test(text))) {
    return {
      kind: "daemon_conflict",
      message: `原版 ${provider} TUI 遇到后台共享服务特性设置冲突确认屏`,
      interactivePrompt: true,
    };
  }
  if (UPDATE_PROMPT_RES.some((re) => re.test(text))) {
    return {
      kind: "update_prompt",
      message: `原版 ${provider} TUI 停在版本升级提示确认屏`,
      interactivePrompt: true,
    };
  }
  if (SCREEN_AUTH_RES.some((re) => re.test(text))) {
    return {
      kind: "auth_failed",
      message: `原版 ${provider} TUI 提示未登录或鉴权失败`,
      interactivePrompt: false,
    };
  }
  if (SCREEN_MODEL_RES.some((re) => re.test(text))) {
    return {
      kind: "model_unavailable",
      message: `原版 ${provider} TUI 提示目标模型不可用或无权限`,
      interactivePrompt: false,
    };
  }
  if (SCREEN_QUOTA_RES.some((re) => re.test(text))) {
    return {
      kind: "quota_exceeded",
      message: `原版 ${provider} TUI 提示额度耗尽或余额不足`,
      interactivePrompt: false,
    };
  }
  return null;
}
