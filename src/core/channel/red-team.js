/**
 * 一等公民物理只读红队审查编排器（`ftl red-team`）。
 *
 * 极简双轨架构：
 * 1. **轨 1（首选）· `herdr-core (hc)` 后台原版只读 TUI**：零弹窗运行原版 Claude/Codex，
 *    运行中随时 `ftl channel attach --last` 实时围观（自动适配窗口尺寸，按 `Ctrl+\` 退围观绝不杀后台）；
 * 2. **轨 2（零依赖兜底）· Headless 流式管道**：未安装 `hc`、传 `--headless`、超 argv 上限或
 *    Windows `.cmd` 多行/环境隔离边界时，直连 `claude -p --output-format stream-json` / `codex exec --json`（stdin）。
 *
 * 确定性退出码契约（严格 fail-closed，绝不静默跳过或误放行）：
 * - `0`：`VERDICT: PASS`（或传 `--allow-revise` 时正常产出 `REVISE`）
 * - `2`：`VERDICT: REVISE`
 * - `3`：`--interactive` 已交由人工在交互 TUI 中接管（未产出自动 `VERDICT`）
 * - `10`：双端 Provider 均不可用或鉴权失败
 * - `11`：子进程崩溃 / 提前异常退出
 * - `12`：空回复或缺失/非法 `VERDICT`（自动追问 1 次后仍无效）
 * - `13`：只读越界 / 工作区内容指纹漂移
 * - `124`：`hard_timeout`（跨重试与追问共享同一总预算）
 * - `125`：`stall_timeout`
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PKG_ROOT } from "../../lib/paths.js";
import { assertOrdinaryProjectRoot, resolveSafeProjectPath } from "../sync/hash.js";
import {
  buildInteractiveProviderInvocation,
  detectInheritedHostModel,
  probeProviderAvailability,
  resolveProviderBinary,
  SUPPORTED_PROVIDERS,
} from "./adapters.js";
import {
  assemblePrompt,
  computeProjectTag,
  loadLastRedTeamSession,
  readChannelAndRedTeamConfig,
  saveLastRedTeamSession,
} from "./config.js";
import { captureWorkspaceFingerprint, diffWorkspaceFingerprints } from "./fingerprint.js";
import { hcKill, hcList, hcProbeTerminal, hcRead, hcRm, hcRun, probeHc } from "./hc-backend.js";
import { ensureHerdrCoreInstalled } from "./hc-installer.js";
import { runHeadlessTurn } from "./headless-runner.js";
import { openInteractiveAgent, openObserveSplitPane } from "./open-tui.js";
import { registerParentCleanup } from "./process-tree.js";
import {
  checkProviderDirectoryTrust,
  detectTuiScreenBlocker,
  formatTrustGuidance,
  INTERACTIVE_BLOCKER_KINDS,
} from "./trust-check.js";
import {
  countFileLines,
  findCodexRolloutBySessionId,
  getClaudeSessionFilePath,
  waitForTuiTurnCompletion,
} from "./tui-session-watcher.js";

const VERDICT_LINE_RE = /^VERDICT:\s*(PASS|REVISE)\s*$/;
const MAX_HC_PROMPT_BYTES = process.platform === "win32" ? 20_000 : 96_000;
const FOLLOW_UP_VERDICT_PROMPT = "Your previous response did not end with the mandatory verdict line. Respond strictly with `VERDICT: PASS` or `VERDICT: REVISE` on the final line.";
const FALLBACK_TRIGGER_ERROR_KINDS = new Set([
  "provider_not_installed",
  "auth_failed",
  "model_unavailable",
  "quota_exceeded",
  "rate_limit",
  "network_error",
]);
const TRANSIENT_RETRY_ERROR_KINDS = new Set(["rate_limit", "network_error"]);

// 跨会话非敏感路径/模型隔离键：绝不把 *_API_KEY / *_AUTH_TOKEN 明文拼进 argv（防 ps / hc get 泄露）。
const NON_SECRET_ISOLATED_ENV_KEYS = Object.freeze([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "FLOWER_TUI_CODEX_SESSIONS_DIR",
  "FLOWER_TUI_CLAUDE_PROJECTS_DIR",
  "ANTHROPIC_MODEL",
  "CLAUDE_MODEL",
  "CODEX_MODEL",
]);

// Windows 上若调用方显式覆写了会话落盘目录，因无法经 POSIX env 透传给共享 hc 守护进程，直接走 headless 保一致。
const WINDOWS_DIVERGENT_ENV_KEYS = Object.freeze([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "FLOWER_TUI_CODEX_SESSIONS_DIR",
  "FLOWER_TUI_CLAUDE_PROJECTS_DIR",
]);

/** 进程内按项目根追踪的并发红队数（叠加 `hc ls` 活跃终端数共同执行 `max_live_workers` 预算）。 */
const inFlightByProject = new Map();

/**
 * 从红队输出文本的最后非空行严格解析 `VERDICT: PASS` 或 `VERDICT: REVISE`。
 *
 * @param {string} text 红队输出文本
 * @returns {"PASS"|"REVISE"|null} 解析出的结论；无效返回 null
 */
export function parseRedTeamVerdict(text) {
  if (typeof text !== "string") return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  const match = lines[lines.length - 1].match(VERDICT_LINE_RE);
  return match ? match[1] : null;
}

/**
 * 推导当前发起红队的宿主名称（用于按 `red_team.by_host.<host>` 选择异构主选与降级端）。
 *
 * @param {string|null|undefined} explicitHost 显式 `--host`
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {"claude"|"codex"} 当前宿主
 */
export function detectCurrentHost(explicitHost, env = process.env) {
  if (explicitHost === "claude" || explicitHost === "codex") return explicitHost;
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_HOME) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  return "claude";
}

function loadRedTeamRolePrompt(realRoot, roleFile = null) {
  if (roleFile) {
    const abs = resolveSafeProjectPath(realRoot, roleFile);
    if (!fs.existsSync(abs)) throw new Error(`红队角色卡文件不存在:${roleFile}`);
    return fs.readFileSync(abs, "utf8").trim();
  }
  const projectRole = path.join(realRoot, ".trellis", "agents", "red-team.md");
  if (fs.existsSync(projectRole)) return fs.readFileSync(projectRole, "utf8").trim();
  const templateRole = path.join(PKG_ROOT, "templates", "agents", "red-team.md");
  if (fs.existsSync(templateRole)) return fs.readFileSync(templateRole, "utf8").trim();
  return "You are a strictly read-only Red Team technical reviewer. End your response with `VERDICT: PASS` or `VERDICT: REVISE`.";
}

function resolveContextText(realRoot, contextArg) {
  if (!contextArg) return "";
  const raw = String(contextArg).trim();
  if (!raw) return "";
  if (raw.startsWith("@")) {
    const abs = resolveSafeProjectPath(realRoot, raw.slice(1));
    if (!fs.existsSync(abs)) throw new Error(`红队上下文文件不存在:${raw.slice(1)}`);
    return fs.readFileSync(abs, "utf8").trim();
  }
  return raw;
}

function buildRedTeamPrompt(realRoot, options) {
  const mode = options.mode === "design" ? "design" : "diff";
  const parts = [];
  if (!options.resumeSessionId) {
    parts.push(loadRedTeamRolePrompt(realRoot, options.roleFile));
  }
  if (options.resumeSessionId) {
    parts.push(
      `# Follow-Up Review (\`--mode ${mode}\`, resuming prior session)\n\nStay strictly read-only. Re-check only the updated areas or follow-up questions below, respect prior triage decisions, and end the final line strictly with \`VERDICT: PASS\` or \`VERDICT: REVISE\`.`,
    );
  } else {
    parts.push(
      mode === "design"
        ? "# Audit Task (`--mode design`)\n\nPerform a Mode 1 pre-code design review. Focus on over-engineering, realistic failure modes, and cross-layer contract alignment. Stay strictly read-only and end the final line strictly with `VERDICT: PASS` or `VERDICT: REVISE`."
        : "# Audit Task (`--mode diff`)\n\nPerform a Mode 2 post-code diff review. Verify real behavior, contracts, rollback safety, test authenticity, and proportionality (flag harmful fallbacks and defensive bloat). Stay strictly read-only and end the final line strictly with `VERDICT: PASS` or `VERDICT: REVISE`.",
    );
  }
  const contextText = resolveContextText(realRoot, options.context);
  if (contextText) parts.push(`## Additional Context / Prior Triage Notes\n\n${contextText}`);
  if (options.prompt) parts.push(`## Target Instructions\n\n${String(options.prompt).trim()}`);
  return parts.join("\n\n");
}

/**
 * 解析红队候选 Provider 顺序（优先异构主选，再降级同厂商独立只读上下文）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{host?:string,provider?:string,model?:string,effort?:string,env?:NodeJS.ProcessEnv}} [options] 选项
 * @returns {{host:string,candidates:Array<{provider:string,model:string|null,effort:string|null,isFallback:boolean}>,maxRounds:number}} 路由方案
 */
export function resolveRedTeamCandidates(realRoot, options = {}) {
  const env = options.env || process.env;
  const { redTeam } = readChannelAndRedTeamConfig(realRoot);
  const host = detectCurrentHost(options.host, env);
  const hostCfg = redTeam.byHost[host] || redTeam.byHost.claude;

  // 配置项 `by_host.<host>.{model,effort}` 归属于该宿主对应的主选 Provider（`hostCfg.primary`），
  // 命令行显式 `--model` / `--effort` 也仅作用于首选候选；降级同构或显式 `--provider` 切非主选端时绝不串台。
  const resolveModelFor = (provider, isFallback) => {
    const usePrimaryCfg = !isFallback && provider === hostCfg?.primary;
    const cliModel = isFallback ? null : options.model;
    const raw = cliModel ?? (usePrimaryCfg ? (hostCfg?.model ?? null) : null);
    const configured = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    if (configured) return configured;
    return provider === host ? detectInheritedHostModel(provider, { env }) : null;
  };
  const resolveEffortFor = (provider, isFallback) => {
    const usePrimaryCfg = !isFallback && provider === hostCfg?.primary;
    const cliEffort = isFallback ? null : options.effort;
    const raw = cliEffort ?? (usePrimaryCfg ? (hostCfg?.effort ?? null) : null);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  };

  if (options.provider) {
    if (!SUPPORTED_PROVIDERS.includes(options.provider)) {
      throw new Error(`不支持的红队 Provider:${options.provider}`);
    }
    return {
      host,
      maxRounds: redTeam.maxRounds,
      candidates: [{
        provider: options.provider,
        model: resolveModelFor(options.provider, false),
        effort: resolveEffortFor(options.provider, false),
        isFallback: false,
      }],
    };
  }

  const ordered = [];
  const seen = new Set();
  const pushCandidate = (provider, isFallback) => {
    if (!provider || !SUPPORTED_PROVIDERS.includes(provider) || seen.has(provider)) return;
    seen.add(provider);
    ordered.push({
      provider,
      model: resolveModelFor(provider, isFallback),
      effort: resolveEffortFor(provider, isFallback),
      isFallback,
    });
  };
  pushCandidate(hostCfg?.primary, false);
  pushCandidate(hostCfg?.fallback, true);
  return { host, maxRounds: redTeam.maxRounds, candidates: ordered };
}

/**
 * 构造经 `hc run` 启动原版只读 TUI 的安全 argv。
 *
 * 为什么所有 `-u` 必须全部排在 `KEY=VAL` 之前且绝不透传敏感凭据：
 * 1. POSIX `env` 在遇到首个 `NAME=VALUE` 后会立即停止选项解析，后续 `-u` 会被误当命令名报 exit 127；
 * 2. `hc get --json` 与 `ps` 会展示完整 `argv`，严禁把 API Key / Auth Token 写入命令行参数。
 *
 * @param {string} command Provider 可执行路径
 * @param {string[]} args Provider 参数列表
 * @param {NodeJS.ProcessEnv} [env] 调用方环境变量
 * @param {NodeJS.Platform} [platform] 目标平台
 * @returns {string[]} 最终传给 `hc run` 的 argv
 */
export function buildHcIsolatedArgv(command, args, env = process.env, platform = process.platform) {
  if (platform === "win32") return [command, ...args];
  const unsetArgs = ["-u", "CLAUDECODE", "-u", "CLAUDE_CODE_ENTRYPOINT", "-u", "CLAUDE_CODE_SSE_PORT"];
  const setArgs = [];
  for (const key of NON_SECRET_ISOLATED_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key]) setArgs.push(`${key}=${env[key]}`);
  }
  return ["env", ...unsetArgs, ...setArgs, command, ...args];
}

function buildResult(fields) {
  return {
    ok: false,
    exitCode: 11,
    verdict: null,
    transport: "headless",
    mode: "diff",
    host: "claude",
    provider: null,
    model: null,
    effort: null,
    fallbackUsed: false,
    sessionId: null,
    terminalName: null,
    waitingIntervention: false,
    output: "",
    error: null,
    errorKind: null,
    recoveryHint: null,
    currentTool: null,
    stderrTail: "",
    durationMs: 0,
    ...fields,
  };
}

function shellQuoteArg(value) {
  const s = String(value ?? "");
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

/**
 * 为失败、超时或交互阻塞结果构造结构化自愈与降级引导，方便主 Agent 自动恢复或清晰提示用户。
 *
 * @param {{realRoot:string,mode:string,host:string,provider:string|null,model:string|null,exitCode:number,errorKind:string|null,sessionId:string|null,terminalName:string|null,fallbackUsed:boolean,env?:NodeJS.ProcessEnv}} ctx 失败上下文
 * @returns {{action:string,summary:string,suggestedCommand?:string,homogenousCommand?:string,resumeCommand?:string,attachCommand?:string,trustHint?:string}|null} 恢复引导
 */
export function buildRecoveryHint(ctx) {
  const {
    realRoot,
    mode = "diff",
    host = "claude",
    provider,
    exitCode,
    errorKind,
    sessionId,
    terminalName,
    env = process.env,
  } = ctx;

  if (exitCode === 0 || exitCode === 2 || exitCode === 3) return null;

  const targetFlag = `--target ${shellQuoteArg(realRoot)}`;
  const inheritedHostModel = detectInheritedHostModel(host, { env });
  const modelFlag = inheritedHostModel ? ` --model ${shellQuoteArg(inheritedHostModel)}` : "";
  const homogenousCommand = `ftl red-team start --mode ${mode} --provider ${host}${modelFlag} ${targetFlag} "<原审查指令>"`;

  if (INTERACTIVE_BLOCKER_KINDS.has(errorKind)) {
    const trustHint = provider ? formatTrustGuidance(provider, realRoot) : null;
    const attachCommand = terminalName ? `ftl channel attach ${terminalName}` : null;
    const headlessCmd = `ftl red-team start --headless --mode ${mode}${provider ? ` --provider ${provider}` : ""} ${targetFlag} "<原审查指令>"`;
    const actionLabel = {
      hooks_review: "完成 Hooks 审查确认（保留 hc 围观）或改用 headless 自动自愈",
      mcp_review: "完成项目 .mcp.json 确认（保留 hc 围观）或改用 headless 自动自愈",
      onboarding_prompt: "完成首次启动引导确认（保留 hc 围观）或改用 headless 自动自愈",
      api_key_prompt: "完成自定义 API Key 确认（保留 hc 围观）或改用 headless 自动自愈",
      permission_prompt: "完成工具权限确认（保留 hc 围观）或改用 headless 自动自愈",
      daemon_conflict: "确认 Codex daemon 特性配置或改用 headless 自动自愈",
      update_prompt: "跳过版本升级弹窗（保留 hc 围观）或改用 headless 自动自愈",
      trust_prompt: "信任目标目录（保留 hc 围观）或改用 headless 自动自愈",
    }[errorKind] || "完成交互确认（保留 hc 围观）或改用 headless 自动自愈";
    return {
      action: errorKind,
      summary: attachCommand
        ? `原版 ${provider} TUI 等待确认：可执行 \`${attachCommand}\` 确认以保留实时围观，或改用 \`${headlessCmd}\` 立即无头自愈`
        : `${actionLabel}：可改用 \`${headlessCmd}\` 立即自愈`,
      suggestedCommand: headlessCmd,
      ...(attachCommand ? { attachCommand } : {}),
      ...(trustHint ? { trustHint } : {}),
    };
  }

  if ((exitCode === 124 || exitCode === 125) && sessionId) {
    const resumeCommand = `ftl red-team --headless --mode ${mode}${provider ? ` --provider ${provider}` : ""} --resume ${sessionId} --hard-timeout 180 ${targetFlag} "停止调用新工具，立即基于已查证证据输出最终审查结论与 VERDICT"`;
    return {
      action: "resume_and_converge",
      summary: `已保留会话 ${sessionId}，可直接续接要求红队停止调工具并立即收口输出 VERDICT（建议后续使用 \`ftl red-team start\` + \`wait\` + \`send\` 提前介入）`,
      suggestedCommand: resumeCommand,
      resumeCommand,
    };
  }

  if (
    exitCode === 10
    || FALLBACK_TRIGGER_ERROR_KINDS.has(errorKind)
    || (exitCode === 11 && provider && provider !== host)
  ) {
    const reasonText = {
      provider_not_installed: `本机未检测到 ${provider || "目标"} CLI（尚未安装或不在 PATH 中）`,
      model_unavailable: "异构模型不可用或无访问权限",
      auth_failed: "异构 Provider 未登录或鉴权失败",
      quota_exceeded: "异构 Provider 额度耗尽",
      rate_limit: "异构 Provider 触发限流",
      network_error: "异构 Provider 网络连接异常",
    }[errorKind] || "异构 Provider 调用失败";

    const hostAvailable = probeProviderAvailability(host, env);
    if (provider && provider !== host && (errorKind !== "provider_not_installed" || hostAvailable)) {
      return {
        action: "fallback_homogenous",
        summary: `${reasonText}；建议改用同构同模型（${host}${inheritedHostModel ? ` / ${inheritedHostModel}` : ""}）独立只读红队继续审查`,
        suggestedCommand: homogenousCommand,
        homogenousCommand,
      };
    }
    const installNote = errorKind === "provider_not_installed"
      ? "请先安装 codex 或 claude CLI 并确保其在 PATH 中，再运行 `ftl channel doctor` 检查环境"
      : "请运行 `ftl channel doctor` 检查登录态、模型名与网络";
    return {
      action: "check_provider_health",
      summary: `${reasonText}（本机无可用同构后备或双端均不可用）；${installNote}，严禁静默跳过红队门禁`,
      suggestedCommand: "ftl channel doctor",
    };
  }

  if (exitCode === 13) {
    return {
      action: "inspect_workspace_drift",
      summary: "红队触发物理只读越界拦截，请立即执行 `git status` / `git diff` 核查被改动文件后再决定是否复跑",
      suggestedCommand: "git status --short",
    };
  }

  if (provider && provider !== host) {
    return {
      action: "fallback_homogenous",
      summary: `异构 ${provider} 执行未完成（exit ${exitCode}）；可切换同构同模型（${host}${inheritedHostModel ? ` / ${inheritedHostModel}` : ""}）独立只读审查`,
      suggestedCommand: homogenousCommand,
      homogenousCommand,
    };
  }

  return null;
}

function shouldAutoFallbackToNextCandidate(res, hasNextFallback) {
  if (!hasNextFallback || !res || res.exitCode === 0) return false;
  if (res.exitCode === 13 || res.errorKind === "human_takeover") return false;
  if (INTERACTIVE_BLOCKER_KINDS.has(res.errorKind)) return false;
  if (FALLBACK_TRIGGER_ERROR_KINDS.has(res.errorKind)) return true;
  if (res.exitCode === 10) return true;
  // 异构进程尚未产出任何正文即早期崩溃（如二进制损坏、不兼容参数）也自动平滑降级同构后备。
  if (res.exitCode === 11 && !res.output && !res.sessionId) return true;
  return false;
}

function assertConcurrencyBudget(realRoot, maxLiveWorkers, { env, platform, hcAvailable }) {
  const limit = Number.isInteger(maxLiveWorkers) && maxLiveWorkers > 0 ? maxLiveWorkers : 4;
  const inProc = inFlightByProject.get(realRoot) || 0;
  let hcLive = 0;
  if (hcAvailable) {
    try {
      const tag = computeProjectTag(realRoot);
      const { terminals } = hcList({ label: ["ft=red-team", `ft_project=${tag}`], env, platform });
      hcLive = terminals.filter((t) => t?.state === "live").length;
    } catch {
      hcLive = 0;
    }
  }
  const active = Math.max(inProc, hcLive);
  if (active >= limit) {
    throw new Error(`当前项目活跃红队并发数已达上限（active=${active}, max_live_workers=${limit}），请等待现有审查结束或调整 .trellis/config.yaml`);
  }
  inFlightByProject.set(realRoot, inProc + 1);
  return () => {
    const cur = inFlightByProject.get(realRoot) || 0;
    if (cur <= 1) inFlightByProject.delete(realRoot);
    else inFlightByProject.set(realRoot, cur - 1);
  };
}

async function runRedTeamViaHc({
  realRoot,
  startedMs,
  overallDeadlineMs,
  mode,
  host,
  candidate,
  prompt,
  options,
  stallTimeoutSec,
  env,
  platform,
  hcBin,
}) {
  const provider = candidate.provider;
  const runId = crypto.randomBytes(6).toString("hex");
  const terminalName = `ft-rt-${runId}`;
  const marker = `<!-- ft-rt:${runId} -->`;
  const resumeSessionId = options.resumeSessionId || null;
  const newClaudeSessionId = (!resumeSessionId && provider === "claude") ? crypto.randomUUID() : null;
  const knownSessionId = resumeSessionId || newClaudeSessionId || null;

  let existingSessionFile = null;
  let baselineLines = 0;
  if (resumeSessionId) {
    existingSessionFile = provider === "claude"
      ? getClaudeSessionFilePath(realRoot, resumeSessionId, env)
      : findCodexRolloutBySessionId(resumeSessionId, env);
    baselineLines = countFileLines(existingSessionFile);
  }

  const assembledPrompt = assemblePrompt(realRoot, {
    prompt: `${prompt}\n\n${marker}`,
    files: options.files,
    jsonlFiles: options.jsonlFiles,
  });

  const inv = buildInteractiveProviderInvocation({
    provider,
    cwd: realRoot,
    readOnly: true,
    model: candidate.model,
    effort: candidate.effort,
    sessionId: newClaudeSessionId,
    resumeSessionId,
    prompt: assembledPrompt,
    env,
    platform,
  });

  if (!options.hcLauncher && platform === "win32") {
    // herdr-core Windows 批处理启动器明确拒绝含换行参数，且 8KB 截断风险不可控 -> 平滑切 headless stdin。
    if (inv.isBatch && (/[\r\n]/.test(assembledPrompt) || Buffer.byteLength(assembledPrompt, "utf8") > 6000)) {
      return null;
    }
    // Windows 下调用方若显式覆盖会话目录，因无法向共享 hc 守护进程透传 env -> 平滑切 headless 保目录一致。
    if (WINDOWS_DIVERGENT_ENV_KEYS.some((k) => typeof env[k] === "string" && env[k].trim())) {
      return null;
    }
  }

  const remainingMs = () => overallDeadlineMs - Date.now();
  if (remainingMs() <= 0) {
    return buildResult({
      exitCode: 124,
      transport: "hc",
      mode,
      host,
      provider,
      model: candidate.model,
      effort: candidate.effort,
      fallbackUsed: candidate.isFallback,
      error: "红队总执行时间已耗尽（hard_timeout）",
      durationMs: Date.now() - startedMs,
    });
  }

  const baselineFp = captureWorkspaceFingerprint(realRoot);
  const projectTag = computeProjectTag(realRoot);
  const argv = buildHcIsolatedArgv(inv.command, inv.args, env, platform);

  let launched = false;
  let keepTerminalAlive = false;
  let cleaned = false;
  let terminalPid = null;

  // 单一幂等清理入口：仅由编排器在抓取完诊断后统一执行，绝不在 watcher 内重复清理或破坏读屏。
  const cleanupTerminal = (cleanupOpts = {}) => {
    if (cleaned || !launched || keepTerminalAlive) return;
    cleaned = true;
    if (typeof options.hcCleaner === "function") {
      try {
        options.hcCleaner(terminalName);
      } catch {
        // 忽略测试清理钩子异常。
      }
      return;
    }
    try {
      hcKill(terminalName, {
        ignoreMissing: true,
        rootPid: terminalPid,
        graceMs: cleanupOpts.graceMs ?? 200,
        env,
        platform,
      });
    } catch {
      // 忽略 kill 失败，继续尝试 rm。
    }
    try {
      hcRm(terminalName, { ignoreMissing: true, env, platform });
    } catch {
      // 忽略 rm 失败。
    }
  };

  const unregisterCleanup = registerParentCleanup(() => [], () => cleanupTerminal({ graceMs: 0 }));
  const attemptStartedMs = Date.now();

  try {
    if (typeof options.hcLauncher === "function") {
      const ok = await options.hcLauncher({
        terminalName,
        provider,
        model: candidate.model,
        effort: candidate.effort,
        cwd: realRoot,
        sessionId: newClaudeSessionId,
        resumeSessionId,
        argv,
        prompt: assembledPrompt,
      });
      if (!ok) return null;
      launched = true;
    } else {
      try {
        const created = hcRun({
          name: terminalName,
          cwd: realRoot,
          bg: true,
          noParent: true,
          noNotify: true,
          labels: { ft: "red-team", ft_provider: provider, ft_project: projectTag },
          argv,
          env,
          platform,
        });
        launched = true;
        if (Number.isInteger(created?.pid) && created.pid > 1) {
          terminalPid = created.pid;
        } else {
          // `hc run --json` 默认不返回 pid，启动后立即读一次留存根 PID，
          // 确保即便终端提前自行退出，收尾仍可按会话 SID 清扫被收养的跨 PGID MCP 孤儿。
          try {
            const probed = hcProbeTerminal(terminalName, { env, platform });
            if (Number.isInteger(probed.info?.pid) && probed.info.pid > 1) {
              terminalPid = probed.info.pid;
            }
          } catch {
            // 忽略初始探测异常，hcKill 执行前仍会再探测一次。
          }
        }
      } catch {
        // `hc run` 可能已拉起进程后在持久化阶段失败，尝试按名回收防止重复扣费/孤儿残留。
        try { hcKill(terminalName, { ignoreMissing: true, rootPid: terminalPid, graceMs: 0, env, platform }); } catch { /* 忽略 */ }
        try { hcRm(terminalName, { ignoreMissing: true, env, platform }); } catch { /* 忽略 */ }
        return null;
      }
    }

    const openedWindow = options.open && hcBin
      ? openObserveSplitPane(hcBin, terminalName, realRoot, { env, platform })
      : null;

    options.onEvent?.({
      type: "tui_started",
      provider,
      model: candidate.model,
      effort: candidate.effort,
      backend: "hc",
      terminalName,
      openedWindow,
    });

    let consecutiveNotFound = 0;
    let consecutiveErrors = 0;
    const checkAlive = typeof options.hcAliveChecker === "function"
      ? () => options.hcAliveChecker(terminalName)
      : () => {
        const probe = hcProbeTerminal(terminalName, { env, platform });
        if (probe.kind === "live") {
          consecutiveNotFound = 0;
          consecutiveErrors = 0;
          return { alive: true };
        }
        if (probe.kind === "finished") {
          return { alive: false, exitCode: probe.info?.exit_code ?? null, error: probe.info?.reason || null };
        }
        if (probe.kind === "not_found") {
          consecutiveNotFound += 1;
          if (consecutiveNotFound >= 2) {
            return { alive: false, exitCode: null, error: probe.error || "终端记录已消失" };
          }
          return { alive: true };
        }
        // 单次瞬态 IPC 错误容错最多 3 轮，防止守护进程短暂繁忙触发误杀。
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          return { alive: false, exitCode: null, error: probe.error || "hc 探测连续失败" };
        }
        return { alive: true };
      };

    const checkScreenBlocker = typeof options.hcScreenBlockerChecker === "function"
      ? () => options.hcScreenBlockerChecker(terminalName)
      : (!options.hcLauncher
        ? () => {
          try {
            const screenTail = hcRead(terminalName, { lines: 25, env, platform }).text.trim().slice(-1500);
            const detected = detectTuiScreenBlocker(provider, screenTail);
            return detected ? { ...detected, screenTail } : null;
          } catch {
            return null;
          }
        }
        : null);

    const watchRes = await waitForTuiTurnCompletion({
      provider,
      realRoot,
      startedMs: attemptStartedMs,
      marker,
      sessionId: knownSessionId,
      sessionFile: existingSessionFile,
      baselineLines,
      stallTimeoutMs: stallTimeoutSec * 1000,
      hardTimeoutMs: Math.max(100, remainingMs()),
      pollMs: options.pollMs ?? 250,
      softEndTurnQuietMs: options.softEndTurnQuietMs ?? 1500,
      screenCheckInitialDelayMs: options.screenCheckInitialDelayMs ?? 3000,
      screenCheckIntervalMs: options.screenCheckIntervalMs ?? 2000,
      screenCheckConfirmCount: options.screenCheckConfirmCount ?? 2,
      env,
      onEvent: (ev) => {
        if (ev?.type === "waiting_intervention") {
          options.onEvent?.({
            ...ev,
            provider,
            terminalName,
            recoveryHint: buildRecoveryHint({
              realRoot,
              mode,
              host,
              provider,
              model: candidate.model,
              exitCode: 11,
              errorKind: ev.kind,
              sessionId: knownSessionId,
              terminalName,
              fallbackUsed: candidate.isFallback,
              env,
            }),
          });
          return;
        }
        options.onEvent?.(ev);
      },
      checkTerminalAlive: checkAlive,
      checkScreenBlocker,
      waitOnInteractiveBlocker: Boolean(options.keepAliveOnBlocker),
    });

    const isInteractiveBlocker = INTERACTIVE_BLOCKER_KINDS.has(watchRes.errorKind);
    const preserveForIntervention = Boolean(isInteractiveBlocker && options.keepAliveOnBlocker);
    if (watchRes.errorKind === "human_takeover" || preserveForIntervention) {
      keepTerminalAlive = true;
    }

    const checkReadOnlyDrift = (currentOutput, currentSid, currentTool) => {
      const afterFp = captureWorkspaceFingerprint(realRoot);
      const drifted = diffWorkspaceFingerprints(baselineFp, afterFp);
      if (drifted.length === 0) return null;
      keepTerminalAlive = false;
      const hasHeadShift = drifted.includes(".git/HEAD");
      const driftError = hasHeadShift
        ? `检测到审查期间工作区基线变化（含主仓 HEAD 提交或切换，审查结论已过期并触发 fail-closed 拦截）: ${drifted.slice(0, 8).join(", ")}`
        : `检测到只读红队修改了工作区文件（已触发 fail-closed 拦截）: ${drifted.slice(0, 8).join(", ")}`;
      return buildResult({
        exitCode: 13,
        transport: "hc",
        mode,
        host,
        provider,
        model: candidate.model,
        effort: candidate.effort,
        fallbackUsed: candidate.isFallback,
        sessionId: currentSid,
        terminalName: null,
        output: currentOutput,
        error: driftError,
        recoveryHint: buildRecoveryHint({
          realRoot,
          mode,
          host,
          provider,
          model: candidate.model,
          exitCode: 13,
          errorKind: null,
          sessionId: currentSid,
          terminalName: null,
          fallbackUsed: candidate.isFallback,
          env,
        }),
        currentTool,
        durationMs: Date.now() - startedMs,
      });
    };

    const firstDrift = checkReadOnlyDrift(watchRes.output, watchRes.sessionId, watchRes.currentTool);
    if (firstDrift) return firstDrift;

    if (watchRes.exitCode !== 0) {
      let screenTail = watchRes.screenTail || "";
      if (!screenTail && !options.hcLauncher) {
        try {
          screenTail = hcRead(terminalName, { lines: 25, env, platform }).text.trim().slice(-1500);
        } catch {
          screenTail = "";
        }
      }
      // 若已真实观察到落盘会话（如人工接管或超时前已有进度），记录可续接会话以便主 Agent 一键 `--resume` 收口。
      if (watchRes.sessionObserved && watchRes.sessionId) {
        saveLastRedTeamSession(realRoot, {
          provider,
          model: candidate.model,
          effort: candidate.effort,
          sessionId: watchRes.sessionId,
          mode,
          verdict: null,
          terminalName: keepTerminalAlive ? terminalName : null,
        });
      }
      const effectiveTerminal = keepTerminalAlive ? terminalName : null;
      const effectiveSid = watchRes.sessionObserved ? watchRes.sessionId : null;
      return buildResult({
        exitCode: watchRes.exitCode,
        transport: "hc",
        mode,
        host,
        provider,
        model: candidate.model,
        effort: candidate.effort,
        fallbackUsed: candidate.isFallback,
        sessionId: effectiveSid,
        terminalName: effectiveTerminal,
        waitingIntervention: preserveForIntervention,
        output: watchRes.output,
        error: screenTail ? `${watchRes.error} | 屏幕输出: ${screenTail.slice(-300)}` : watchRes.error,
        errorKind: watchRes.errorKind,
        recoveryHint: buildRecoveryHint({
          realRoot,
          mode,
          host,
          provider,
          model: candidate.model,
          exitCode: watchRes.exitCode,
          errorKind: watchRes.errorKind,
          sessionId: effectiveSid,
          terminalName: effectiveTerminal,
          fallbackUsed: candidate.isFallback,
          env,
        }),
        currentTool: watchRes.currentTool,
        stderrTail: screenTail,
        durationMs: Date.now() - startedMs,
      });
    }

    let output = watchRes.output || "";
    let verdict = parseRedTeamVerdict(output);
    const sid = watchRes.sessionObserved ? (watchRes.sessionId || knownSessionId) : null;

    if (!verdict && sid) {
      const remSec = remainingMs() / 1000;
      if (remSec <= 0) {
        return buildResult({
          exitCode: 124,
          transport: "hc",
          mode,
          host,
          provider,
          model: candidate.model,
          effort: candidate.effort,
          fallbackUsed: candidate.isFallback,
          sessionId: sid,
          output,
          error: "追问 VERDICT 前总超时预算已耗尽（hard_timeout）",
          durationMs: Date.now() - startedMs,
        });
      }

      // 统一经无头 `--resume <sid>` + stdin 执行 1 次 VERDICT 追问：
      // 避开 Windows/Unix 交互 TUI 在 `task_complete` 瞬间输入焦点未就绪或多行粘贴不提交的脆点。
      const fRes = await runHeadlessTurn({
        provider,
        cwd: realRoot,
        prompt: FOLLOW_UP_VERDICT_PROMPT,
        readOnly: true,
        model: candidate.model,
        effort: candidate.effort,
        resumeSessionId: sid,
        stallTimeoutSec,
        hardTimeoutSec: Math.max(0.1, remSec),
        env,
        platform,
        onEvent: options.onEvent,
      });
      const followUpCode = fRes.exitCode;
      const followUpOutput = fRes.output || "";
      const followUpErr = fRes.error;
      const followUpErrorKind = fRes.errorKind;

      // 追问结束后再次核验工作区 SHA-256 指纹，彻底堵住追问期间的只读漂移缺口。
      const followDrift = checkReadOnlyDrift(followUpOutput || output, sid, null);
      if (followDrift) return followDrift;

      if (followUpCode !== 0) {
        return buildResult({
          exitCode: followUpCode,
          transport: "hc",
          mode,
          host,
          provider,
          model: candidate.model,
          effort: candidate.effort,
          fallbackUsed: candidate.isFallback,
          sessionId: sid,
          terminalName: keepTerminalAlive ? terminalName : null,
          output: followUpOutput || output,
          error: followUpErr || `追问 VERDICT 失败（exit ${followUpCode}）`,
          errorKind: followUpErrorKind,
          durationMs: Date.now() - startedMs,
        });
      }
      verdict = parseRedTeamVerdict(followUpOutput);
      output = output ? `${output}\n\n${followUpOutput}`.trim() : followUpOutput;
    }

    if (sid) {
      saveLastRedTeamSession(realRoot, {
        provider,
        model: candidate.model,
        effort: candidate.effort,
        sessionId: sid,
        mode,
        verdict,
        terminalName: keepTerminalAlive ? terminalName : null,
      });
    }

    if (!verdict) {
      return buildResult({
        exitCode: 12,
        transport: "hc",
        mode,
        host,
        provider,
        model: candidate.model,
        effort: candidate.effort,
        fallbackUsed: candidate.isFallback,
        sessionId: sid,
        output,
        error: "红队回复为空或缺失合法终行 VERDICT: PASS / VERDICT: REVISE（追问后仍无效）",
        durationMs: Date.now() - startedMs,
      });
    }

    const exitCode = verdict === "PASS" ? 0 : (options.allowRevise ? 0 : 2);
    return buildResult({
      ok: verdict === "PASS" || Boolean(options.allowRevise),
      exitCode,
      verdict,
      transport: "hc",
      mode,
      host,
      provider,
      model: candidate.model,
      effort: candidate.effort,
      fallbackUsed: candidate.isFallback,
      sessionId: sid,
      terminalName: keepTerminalAlive ? terminalName : null,
      output,
      durationMs: Date.now() - startedMs,
    });
  } finally {
    unregisterCleanup();
    cleanupTerminal();
  }
}

/**
 * 执行一次完整的物理只读红队审查（`hc` 后台原版 TUI 优先 → 无 `hc` 平滑降级 `headless`）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{mode?:"design"|"diff",host?:string,provider?:string,model?:string,effort?:string,transport?:string,open?:boolean,interactive?:boolean,resumeSessionId?:string,roleFile?:string,prompt?:string,context?:string,files?:string[],jsonlFiles?:string[],stallTimeoutSec?:number,hardTimeoutSec?:number,retryDelayMs?:number,allowRevise?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,onEvent?:(ev:object)=>void,hcLauncher?:Function,hcAliveChecker?:Function,hcCleaner?:Function,maxHcPromptBytes?:number,pollMs?:number,softEndTurnQuietMs?:number,spawnSyncImpl?:Function}} [options] 审查选项
 * @returns {Promise<object>} 结构化红队审查报告
 */
export async function runRedTeam(projectRoot, options = {}) {
  const startedMs = Date.now();
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const mode = options.mode === "design" ? "design" : "diff";
  const retryDelayMs = options.retryDelayMs ?? 1500;

  let effectiveOptions = options;
  if (options.resumeSessionId === "last") {
    const last = loadLastRedTeamSession(realRoot);
    if (!last?.sessionId) {
      throw new Error("暂无可续接的最近一次红队会话（请先运行一次 ftl red-team，或显式传入 --resume <session-id>）");
    }
    if (options.provider && last.provider && options.provider !== last.provider) {
      throw new Error(`最近一次红队会话属于 ${last.provider}，无法用 --provider ${options.provider} 续接`);
    }
    effectiveOptions = {
      ...options,
      resumeSessionId: last.sessionId,
      provider: options.provider || last.provider,
      model: options.model ?? last.model,
      effort: options.effort ?? last.effort,
    };
  }

  const { host, candidates } = resolveRedTeamCandidates(realRoot, { ...effectiveOptions, env });
  const available = candidates.filter((item) => probeProviderAvailability(item.provider, env));

  if (available.length === 0) {
    const missingNames = candidates.map((c) => c.provider).join(", ");
    return buildResult({
      exitCode: 10,
      mode,
      host,
      provider: candidates[0]?.provider || null,
      model: candidates[0]?.model || null,
      effort: candidates[0]?.effort || null,
      error: `未检测到可用红队 Provider（尚未安装或不在 PATH 中，已探测: ${missingNames}）`,
      errorKind: "provider_not_installed",
      recoveryHint: buildRecoveryHint({
        realRoot,
        mode,
        host,
        provider: candidates[0]?.provider || null,
        model: candidates[0]?.model || null,
        exitCode: 10,
        errorKind: "provider_not_installed",
        sessionId: null,
        terminalName: null,
        fallbackUsed: false,
        env,
      }),
      durationMs: Date.now() - startedMs,
    });
  }

  // 若异构首选（如 codex）未安装而直接落到后备候选（同构同模型），立刻播报降级原因，
  // 避免用户和主 Agent 在同步日志或异步 notices 里看不清为何未走异构。
  if (candidates.length > 0 && available[0].provider !== candidates[0].provider) {
    const missingPrimary = candidates[0];
    const chosen = available[0];
    const modelLabel = chosen.model ? ` (${chosen.model})` : "";
    effectiveOptions.onEvent?.({
      type: "provider_fallback",
      fromProvider: missingPrimary.provider,
      toProvider: chosen.provider,
      toModel: chosen.model,
      toEffort: chosen.effort,
      errorKind: "provider_not_installed",
      reason: `本机未检测到异构 ${missingPrimary.provider} CLI（尚未安装或不在 PATH 中），已自动降级为同构${chosen.model ? "同模型" : ""} ${chosen.provider}${modelLabel} 独立只读审查（如需异构互审请安装 ${missingPrimary.provider}）`,
    });
  }

  const prompt = buildRedTeamPrompt(realRoot, effectiveOptions);

  // 人工交互接管模式（`-i` / `--interactive`）：直接启动原版只读 TUI，固定返回 exit 3（严禁当作门禁通过）。
  if (effectiveOptions.interactive) {
    const primary = available[0];
    const opened = openInteractiveAgent(realRoot, {
      provider: primary.provider,
      model: primary.model,
      effort: primary.effort,
      inheritHostModel: false,
      readOnly: true,
      resumeSessionId: effectiveOptions.resumeSessionId || null,
      prompt,
      files: effectiveOptions.files,
      jsonlFiles: effectiveOptions.jsonlFiles,
      env,
      platform,
      spawnSyncImpl: effectiveOptions.spawnSyncImpl,
    });
    return buildResult({
      ok: false,
      exitCode: opened.exitCode === 0 ? 3 : opened.exitCode,
      transport: "interactive",
      mode,
      host,
      provider: primary.provider,
      model: primary.model,
      effort: primary.effort,
      fallbackUsed: primary.isFallback,
      sessionId: opened.resumeSessionId,
      durationMs: Date.now() - startedMs,
    });
  }

  const { channel: channelCfg, redTeam: redTeamCfg } = readChannelAndRedTeamConfig(realRoot);
  const stallTimeoutSec = effectiveOptions.stallTimeoutSec ?? channelCfg.stallTimeoutSec;
  const hardTimeoutSec = effectiveOptions.hardTimeoutSec ?? channelCfg.hardTimeoutSec;
  const overallDeadlineMs = startedMs + hardTimeoutSec * 1000;
  const wantsOpen = Boolean(effectiveOptions.open);

  const rawRequested = effectiveOptions.transport
    || (wantsOpen ? "hc" : null)
    || env.FLOWER_RED_TEAM_TRANSPORT
    || redTeamCfg.transport
    || "auto";
  const requestedTransport = rawRequested === "tui" ? "hc" : rawRequested;

  const primaryRawBin = resolveProviderBinary(available[0].provider, env);
  const isStubBinary = /\.(?:m?js|cjs)$/i.test(primaryRawBin) && !effectiveOptions.hcLauncher;
  let hcProbe = isStubBinary ? { available: false, bin: null } : probeHc(env, { platform });
  const wantsHc = requestedTransport === "auto" || requestedTransport === "hc";

  // 首次执行 `ftl red-team` 时若本机未装 `hc`，默认自动懒安装一次（带 24h 离线失败冷却，绝不阻断 headless 兜底）。
  let hcAutoInstallError = null;
  if (wantsHc && !isStubBinary && !effectiveOptions.hcLauncher && !hcProbe.available) {
    const ensureImpl = effectiveOptions.hcEnsureImpl || ensureHerdrCoreInstalled;
    const ensured = await ensureImpl({
      env,
      platform,
      onStart: () => {
        effectiveOptions.onEvent?.({
          type: "transport_fallback",
          from: "hc",
          to: "hc",
          reason: "首次运行未检测到 herdr-core (hc)，正在自动安装持久终端运行时...",
        });
      },
    });
    if (ensured?.available) {
      hcProbe = { available: true, bin: ensured.bin, version: ensured.version };
    } else if (ensured?.error) {
      hcAutoInstallError = ensured.error;
    }
  }

  const releaseSlot = assertConcurrencyBudget(realRoot, channelCfg.maxLiveWorkers, {
    env,
    platform,
    hcAvailable: hcProbe.available,
  });

  try {
    let useHc = wantsHc && (Boolean(effectiveOptions.hcLauncher) || hcProbe.available);
    if (useHc) {
      const assembledBytes = Buffer.byteLength(
        assemblePrompt(realRoot, {
          prompt: `${prompt}\n\n<!-- ft-rt:000000000000 -->`,
          files: effectiveOptions.files,
          jsonlFiles: effectiveOptions.jsonlFiles,
        }),
        "utf8",
      );
      const maxBytes = effectiveOptions.maxHcPromptBytes ?? MAX_HC_PROMPT_BYTES;
      if (assembledBytes > maxBytes) {
        useHc = false;
        effectiveOptions.onEvent?.({
          type: "transport_fallback",
          from: "hc",
          to: "headless",
          reason: `上下文体积（${assembledBytes} B）超过交互 CLI 参数上限，自动降级为 headless 流式模式（stdin）`,
        });
      }
    } else if (wantsHc && !isStubBinary) {
      const detail = hcAutoInstallError ? `（自动安装失败: ${hcAutoInstallError}）` : "";
      effectiveOptions.onEvent?.({
        type: "transport_fallback",
        from: "hc",
        to: "headless",
        reason: `未检测到 herdr-core (hc)${detail}，自动使用 headless 流式模式（随时可执行 \`ftl channel setup\` 手动安装）`,
      });
    }

    for (let idx = 0; idx < available.length; idx += 1) {
      const candidate = available[idx];
      const nextCandidate = available[idx + 1] || null;
      const hasNextFallback = Boolean(nextCandidate);
      const isCrossProviderFallback = idx > 0 && candidate.provider !== available[0].provider;
      const attemptResumeId = isCrossProviderFallback ? null : (effectiveOptions.resumeSessionId || null);
      const attemptPrompt = (isCrossProviderFallback && effectiveOptions.resumeSessionId)
        ? buildRedTeamPrompt(realRoot, { ...effectiveOptions, resumeSessionId: null })
        : prompt;

      // 按候选独立评估 hc 轨道可用性：在 `transport=auto` 下先做 1ms 只读信任预检，
      // 未信任目录直接零干等切 headless 并给安全信任指引；显式 `--hc`/`--open` 则尊重围观诉求走 hc + 保活提醒。
      let candidateUseHc = useHc;
      const isExplicitHc = requestedTransport === "hc";
      if (candidateUseHc && !effectiveOptions.hcLauncher && !effectiveOptions.skipTrustPrecheck) {
        const trustChecker = typeof effectiveOptions.trustChecker === "function"
          ? effectiveOptions.trustChecker
          : checkProviderDirectoryTrust;
        const trustInfo = trustChecker(candidate.provider, realRoot, { env, platform });
        if (trustInfo && trustInfo.trusted === false) {
          const trustGuide = formatTrustGuidance(candidate.provider, realRoot, trustInfo);
          if (!isExplicitHc) {
            candidateUseHc = false;
            effectiveOptions.onEvent?.({
              type: "transport_fallback",
              from: "hc",
              to: "headless",
              reason: `目标目录尚未加入 ${candidate.provider} 信任列表（避免 TUI 卡在信任确认屏，已自动使用 headless 流式模式；${trustGuide}）`,
            });
          } else {
            effectiveOptions.onEvent?.({
              type: "trust_warning",
              provider: candidate.provider,
              reason: `目标目录尚未加入 ${candidate.provider} 信任列表；因显式指定 --hc，将继续拉起原版 TUI 并在弹出确认屏时立即提醒接管（${trustGuide}）`,
            });
          }
        }
      }

      const emitProviderFallback = (failedRes) => {
        if (!nextCandidate) return;
        const reason = failedRes?.error || failedRes?.errorKind || `exit ${failedRes?.exitCode}`;
        const modelLabel = nextCandidate.model ? ` (${nextCandidate.model})` : "";
        effectiveOptions.onEvent?.({
          type: "provider_fallback",
          fromProvider: candidate.provider,
          toProvider: nextCandidate.provider,
          toModel: nextCandidate.model,
          toEffort: nextCandidate.effort,
          errorKind: failedRes?.errorKind || null,
          reason: `异构 ${candidate.provider} 不可用（${reason}），已自动降级为同构${nextCandidate.model ? "同模型" : ""} ${nextCandidate.provider}${modelLabel} 独立只读审查...`,
        });
      };

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const remBeforeAttemptMs = overallDeadlineMs - Date.now();
        if (remBeforeAttemptMs <= 0) {
          return buildResult({
            exitCode: 124,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            effort: candidate.effort,
            fallbackUsed: candidate.isFallback || idx > 0,
            error: `红队总超时已耗尽（hard_timeout=${hardTimeoutSec}s）`,
            recoveryHint: buildRecoveryHint({
              realRoot,
              mode,
              host,
              provider: candidate.provider,
              model: candidate.model,
              exitCode: 124,
              errorKind: null,
              sessionId: attemptResumeId,
              terminalName: null,
              fallbackUsed: candidate.isFallback || idx > 0,
              env,
            }),
            durationMs: Date.now() - startedMs,
          });
        }

        if (candidateUseHc) {
          const hcRes = await runRedTeamViaHc({
            realRoot,
            startedMs,
            overallDeadlineMs,
            mode,
            host,
            candidate: { ...candidate, isFallback: candidate.isFallback || idx > 0 },
            prompt: attemptPrompt,
            options: {
              ...effectiveOptions,
              resumeSessionId: attemptResumeId,
              keepAliveOnBlocker: Boolean(effectiveOptions.keepAliveOnBlocker && isExplicitHc),
            },
            stallTimeoutSec,
            env,
            platform,
            hcBin: hcProbe.bin,
          });
          if (hcRes) {
            // `transport=auto` 下若 TUI 仍意外遇到交互确认屏（如 Hooks need review / 目录信任屏）：
            // 3~5s 极速检测后立刻清屏并无缝切同 Provider 的 headless 轨道自愈续跑，不干等也不丢异构审查。
            if (hcRes.exitCode !== 0 && INTERACTIVE_BLOCKER_KINDS.has(hcRes.errorKind) && !isExplicitHc) {
              candidateUseHc = false;
              const guide = formatTrustGuidance(candidate.provider, realRoot);
              effectiveOptions.onEvent?.({
                type: "transport_fallback",
                from: "hc",
                to: "headless",
                reason: `${hcRes.error.split(" | ")[0]}，已自动切换同 Provider headless 模式自愈续跑（${guide}）`,
              });
            } else {
              if (hcRes.exitCode !== 0 && TRANSIENT_RETRY_ERROR_KINDS.has(hcRes.errorKind) && attempt < 2) {
                const sleepMs = Math.min(retryDelayMs, Math.max(0, overallDeadlineMs - Date.now()));
                if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
                continue;
              }
              if (shouldAutoFallbackToNextCandidate(hcRes, hasNextFallback)) {
                emitProviderFallback(hcRes);
                break;
              }
              return hcRes;
            }
          } else {
            candidateUseHc = false;
            effectiveOptions.onEvent?.({
              type: "transport_fallback",
              from: "hc",
              to: "headless",
              reason: "hc 后台终端不适用或拉起未成功，自动降级为 headless 流式模式（stdin）",
            });
          }
        }

        effectiveOptions.onEvent?.({
          type: "worker_started",
          provider: candidate.provider,
          model: candidate.model,
          effort: candidate.effort,
          transport: "headless",
        });

        const fullPrompt = assemblePrompt(realRoot, {
          prompt: attemptPrompt,
          files: effectiveOptions.files,
          jsonlFiles: effectiveOptions.jsonlFiles,
        });

        const remHeadlessSec = Math.max(0.05, (overallDeadlineMs - Date.now()) / 1000);
        const res = await runHeadlessTurn({
          provider: candidate.provider,
          cwd: realRoot,
          prompt: fullPrompt,
          readOnly: true,
          model: candidate.model,
          effort: candidate.effort,
          resumeSessionId: attemptResumeId,
          stallTimeoutSec,
          hardTimeoutSec: remHeadlessSec,
          env,
          platform,
          onEvent: effectiveOptions.onEvent,
        });

        if (res.exitCode !== 0) {
          // 非只读漂移的超时/中途中断若已有 sessionId，同步留存 last session，方便主 Agent 秒级 `--resume` 收口。
          if (res.sessionId && res.exitCode !== 13) {
            saveLastRedTeamSession(realRoot, {
              provider: candidate.provider,
              model: candidate.model,
              effort: candidate.effort,
              sessionId: res.sessionId,
              mode,
              verdict: null,
              terminalName: null,
            });
          }
          if (TRANSIENT_RETRY_ERROR_KINDS.has(res.errorKind) && attempt < 2) {
            const sleepMs = Math.min(retryDelayMs, Math.max(0, overallDeadlineMs - Date.now()));
            if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
            continue;
          }
          if (shouldAutoFallbackToNextCandidate(res, hasNextFallback)) {
            emitProviderFallback(res);
            break;
          }
          return buildResult({
            exitCode: res.exitCode,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            effort: candidate.effort,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: res.sessionId,
            output: res.output,
            error: res.error,
            errorKind: res.errorKind || null,
            recoveryHint: buildRecoveryHint({
              realRoot,
              mode,
              host,
              provider: candidate.provider,
              model: candidate.model,
              exitCode: res.exitCode,
              errorKind: res.errorKind || null,
              sessionId: res.sessionId,
              terminalName: null,
              fallbackUsed: candidate.isFallback || idx > 0,
              env,
            }),
            currentTool: res.currentTool,
            stderrTail: res.stderrTail,
            durationMs: Date.now() - startedMs,
          });
        }

        let output = res.output || "";
        let verdict = parseRedTeamVerdict(output);

        if (!verdict && res.sessionId) {
          const remFollowMs = overallDeadlineMs - Date.now();
          if (remFollowMs <= 0) {
            return buildResult({
              exitCode: 124,
              mode,
              host,
              provider: candidate.provider,
              model: candidate.model,
              effort: candidate.effort,
              fallbackUsed: candidate.isFallback || idx > 0,
              sessionId: res.sessionId,
              output,
              error: `追问 VERDICT 前总超时已耗尽（hard_timeout=${hardTimeoutSec}s）`,
              stderrTail: res.stderrTail,
              durationMs: Date.now() - startedMs,
            });
          }
          const followRes = await runHeadlessTurn({
            provider: candidate.provider,
            cwd: realRoot,
            prompt: FOLLOW_UP_VERDICT_PROMPT,
            readOnly: true,
            model: candidate.model,
            effort: candidate.effort,
            resumeSessionId: res.sessionId,
            stallTimeoutSec,
            hardTimeoutSec: Math.max(0.05, remFollowMs / 1000),
            env,
            platform,
            onEvent: effectiveOptions.onEvent,
          });
          if (followRes.exitCode !== 0) {
            return buildResult({
              exitCode: followRes.exitCode,
              mode,
              host,
              provider: candidate.provider,
              model: candidate.model,
              effort: candidate.effort,
              fallbackUsed: candidate.isFallback || idx > 0,
              sessionId: followRes.sessionId || res.sessionId,
              output: followRes.output || output,
              error: followRes.error || `追问 VERDICT 时失败（exit ${followRes.exitCode}）`,
              currentTool: followRes.currentTool,
              stderrTail: followRes.stderrTail,
              durationMs: Date.now() - startedMs,
            });
          }
          const followText = followRes.output || "";
          verdict = parseRedTeamVerdict(followText);
          output = output ? `${output}\n\n${followText}`.trim() : followText;
        }

        if (res.sessionId) {
          saveLastRedTeamSession(realRoot, {
            provider: candidate.provider,
            model: candidate.model,
            effort: candidate.effort,
            sessionId: res.sessionId,
            mode,
            verdict,
            terminalName: null,
          });
        }

        if (!verdict) {
          return buildResult({
            exitCode: 12,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            effort: candidate.effort,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: res.sessionId,
            output,
            error: "红队回复为空或缺失合法终行 VERDICT: PASS / VERDICT: REVISE（追问后仍无效）",
            stderrTail: res.stderrTail,
            durationMs: Date.now() - startedMs,
          });
        }

        const exitCode = verdict === "PASS" ? 0 : (effectiveOptions.allowRevise ? 0 : 2);
        return buildResult({
          ok: verdict === "PASS" || Boolean(effectiveOptions.allowRevise),
          exitCode,
          verdict,
          transport: "headless",
          mode,
          host,
          provider: candidate.provider,
          model: candidate.model,
          effort: candidate.effort,
          fallbackUsed: candidate.isFallback || idx > 0,
          sessionId: res.sessionId,
          output,
          stderrTail: res.stderrTail,
          durationMs: Date.now() - startedMs,
        });
      }
    }

    return buildResult({
      exitCode: 10,
      mode,
      host,
      error: "所有候选红队 Provider 均调用失败",
      recoveryHint: buildRecoveryHint({
        realRoot,
        mode,
        host,
        provider: host,
        model: null,
        exitCode: 10,
        errorKind: "auth_failed",
        sessionId: null,
        terminalName: null,
        fallbackUsed: true,
        env,
      }),
      durationMs: Date.now() - startedMs,
    });
  } finally {
    releaseSlot();
  }
}
