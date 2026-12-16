/**
 * 一等公民物理只读红队审查编排器（`ft red-team`）。
 *
 * 极简双轨架构：
 * 1. **轨 1（首选）· `herdr-core (hc)` 后台原版只读 TUI**：零弹窗运行原版 Claude/Codex，
 *    运行中随时 `ft channel attach --last` 实时围观（自动适配窗口尺寸，按 `Ctrl+\` 退围观绝不杀后台）；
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
import { hcKill, hcList, hcProbeTerminal, hcRead, hcRm, hcRun, hcSend, probeHc } from "./hc-backend.js";
import { ensureHerdrCoreInstalled } from "./hc-installer.js";
import { runHeadlessTurn } from "./headless-runner.js";
import { openInteractiveAgent, openObserveSplitPane } from "./open-tui.js";
import { registerParentCleanup } from "./process-tree.js";
import {
  countFileLines,
  findCodexRolloutBySessionId,
  getClaudeSessionFilePath,
  waitForTuiTurnCompletion,
} from "./tui-session-watcher.js";

const VERDICT_LINE_RE = /^VERDICT:\s*(PASS|REVISE)\s*$/;
const MAX_HC_PROMPT_BYTES = process.platform === "win32" ? 20_000 : 96_000;
const FOLLOW_UP_VERDICT_PROMPT = "Your previous response did not end with the mandatory verdict line. Respond strictly with `VERDICT: PASS` or `VERDICT: REVISE` on the final line.";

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
 * @param {{host?:string,provider?:string,model?:string,env?:NodeJS.ProcessEnv}} [options] 选项
 * @returns {{host:string,candidates:Array<{provider:string,model:string|null,isFallback:boolean}>,maxRounds:number}} 路由方案
 */
export function resolveRedTeamCandidates(realRoot, options = {}) {
  const env = options.env || process.env;
  const { redTeam } = readChannelAndRedTeamConfig(realRoot);
  const host = detectCurrentHost(options.host, env);
  const hostCfg = redTeam.byHost[host] || redTeam.byHost.claude;

  const resolveModelFor = (provider, isFallback) => {
    const configured = options.model ?? (isFallback ? null : (hostCfg?.model ?? null));
    if (configured) return configured;
    return provider === host ? detectInheritedHostModel(provider, { env }) : null;
  };

  if (options.provider) {
    if (!SUPPORTED_PROVIDERS.includes(options.provider)) {
      throw new Error(`不支持的红队 Provider:${options.provider}`);
    }
    return {
      host,
      maxRounds: redTeam.maxRounds,
      candidates: [{ provider: options.provider, model: resolveModelFor(options.provider, false), isFallback: false }],
    };
  }

  const ordered = [];
  const seen = new Set();
  const pushCandidate = (provider, isFallback) => {
    if (!provider || !SUPPORTED_PROVIDERS.includes(provider) || seen.has(provider)) return;
    seen.add(provider);
    ordered.push({ provider, model: resolveModelFor(provider, isFallback), isFallback });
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
    fallbackUsed: false,
    sessionId: null,
    terminalName: null,
    output: "",
    error: null,
    currentTool: null,
    stderrTail: "",
    durationMs: 0,
    ...fields,
  };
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

  // 单一幂等清理入口：仅由编排器在抓取完诊断后统一执行，绝不在 watcher 内重复清理或破坏读屏。
  const cleanupTerminal = () => {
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
      hcKill(terminalName, { ignoreMissing: true, env, platform });
    } catch {
      // 忽略 kill 失败，继续尝试 rm。
    }
    try {
      hcRm(terminalName, { ignoreMissing: true, env, platform });
    } catch {
      // 忽略 rm 失败。
    }
  };

  const unregisterCleanup = registerParentCleanup(() => [], cleanupTerminal);
  const attemptStartedMs = Date.now();

  try {
    if (typeof options.hcLauncher === "function") {
      const ok = await options.hcLauncher({
        terminalName,
        provider,
        model: candidate.model,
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
        hcRun({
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
      } catch {
        // `hc run` 可能已拉起进程后在持久化阶段失败，尝试按名回收防止重复扣费/孤儿残留。
        try { hcKill(terminalName, { ignoreMissing: true, env, platform }); } catch { /* 忽略 */ }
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
      env,
      onEvent: options.onEvent,
      checkTerminalAlive: checkAlive,
    });

    if (watchRes.errorKind === "human_takeover") {
      keepTerminalAlive = true;
    }

    const checkReadOnlyDrift = (currentOutput, currentSid, currentTool) => {
      const afterFp = captureWorkspaceFingerprint(realRoot);
      const drifted = diffWorkspaceFingerprints(baselineFp, afterFp);
      if (drifted.length === 0) return null;
      keepTerminalAlive = false;
      return buildResult({
        exitCode: 13,
        transport: "hc",
        mode,
        host,
        provider,
        model: candidate.model,
        fallbackUsed: candidate.isFallback,
        sessionId: currentSid,
        terminalName: null,
        output: currentOutput,
        error: `检测到只读红队修改了工作区文件（已触发 fail-closed 拦截）: ${drifted.slice(0, 8).join(", ")}`,
        currentTool,
        durationMs: Date.now() - startedMs,
      });
    };

    const firstDrift = checkReadOnlyDrift(watchRes.output, watchRes.sessionId, watchRes.currentTool);
    if (firstDrift) return firstDrift;

    if (watchRes.exitCode !== 0) {
      let screenTail = "";
      if (!options.hcLauncher) {
        try {
          screenTail = hcRead(terminalName, { lines: 25, env, platform }).text.trim().slice(-1500);
        } catch {
          screenTail = "";
        }
      }
      // 仅当真正观察到落盘会话且人工接管时才记录活跃会话，绝不在启动失败时覆盖旧的可续接记录。
      if (keepTerminalAlive && watchRes.sessionObserved && watchRes.sessionId) {
        saveLastRedTeamSession(realRoot, {
          provider,
          model: candidate.model,
          sessionId: watchRes.sessionId,
          mode,
          verdict: null,
          terminalName,
        });
      }
      return buildResult({
        exitCode: watchRes.exitCode,
        transport: "hc",
        mode,
        host,
        provider,
        model: candidate.model,
        fallbackUsed: candidate.isFallback,
        sessionId: watchRes.sessionObserved ? watchRes.sessionId : null,
        terminalName: keepTerminalAlive ? terminalName : null,
        output: watchRes.output,
        error: screenTail ? `${watchRes.error} | 屏幕输出: ${screenTail.slice(-300)}` : watchRes.error,
        errorKind: watchRes.errorKind,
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
          fallbackUsed: candidate.isFallback,
          sessionId: sid,
          output,
          error: "追问 VERDICT 前总超时预算已耗尽（hard_timeout）",
          durationMs: Date.now() - startedMs,
        });
      }

      let followUpOutput = "";
      let followUpCode = 0;
      let followUpErr = null;
      let followUpErrorKind = null;
      const aliveNow = checkAlive()?.alive;
      if (aliveNow && !options.hcLauncher) {
        try {
          const followMarker = `<!-- ft-rt:${runId}-f -->`;
          const curFile = provider === "claude"
            ? getClaudeSessionFilePath(realRoot, sid, env)
            : findCodexRolloutBySessionId(sid, env);
          const curLines = countFileLines(curFile);
          hcSend(terminalName, `${FOLLOW_UP_VERDICT_PROMPT}\n\n${followMarker}`, { env, platform });
          const fRes = await waitForTuiTurnCompletion({
            provider,
            realRoot,
            startedMs: Date.now(),
            marker: followMarker,
            sessionId: sid,
            sessionFile: curFile,
            baselineLines: curLines,
            stallTimeoutMs: stallTimeoutSec * 1000,
            hardTimeoutMs: Math.max(100, remainingMs()),
            pollMs: options.pollMs ?? 250,
            softEndTurnQuietMs: options.softEndTurnQuietMs ?? 1500,
            env,
            onEvent: options.onEvent,
            checkTerminalAlive: checkAlive,
          });
          followUpCode = fRes.exitCode;
          followUpOutput = fRes.output || "";
          followUpErr = fRes.error;
          followUpErrorKind = fRes.errorKind;
        } catch (err) {
          followUpCode = 11;
          followUpErr = err?.message || String(err);
        }
      } else {
        const fRes = await runHeadlessTurn({
          provider,
          cwd: realRoot,
          prompt: FOLLOW_UP_VERDICT_PROMPT,
          readOnly: true,
          model: candidate.model,
          resumeSessionId: sid,
          stallTimeoutSec,
          hardTimeoutSec: Math.max(0.1, remSec),
          env,
          platform,
          onEvent: options.onEvent,
        });
        followUpCode = fRes.exitCode;
        followUpOutput = fRes.output || "";
        followUpErr = fRes.error;
        followUpErrorKind = fRes.errorKind;
      }

      if (followUpErrorKind === "human_takeover") {
        keepTerminalAlive = true;
      }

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
 * @param {{mode?:"design"|"diff",host?:string,provider?:string,model?:string,transport?:string,open?:boolean,interactive?:boolean,resumeSessionId?:string,roleFile?:string,prompt?:string,context?:string,files?:string[],jsonlFiles?:string[],stallTimeoutSec?:number,hardTimeoutSec?:number,retryDelayMs?:number,allowRevise?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,onEvent?:(ev:object)=>void,hcLauncher?:Function,hcAliveChecker?:Function,hcCleaner?:Function,maxHcPromptBytes?:number,pollMs?:number,softEndTurnQuietMs?:number,spawnSyncImpl?:Function}} [options] 审查选项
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
      throw new Error("暂无可续接的最近一次红队会话（请先运行一次 ft red-team，或显式传入 --resume <session-id>）");
    }
    effectiveOptions = {
      ...options,
      resumeSessionId: last.sessionId,
      provider: options.provider || last.provider,
      model: options.model ?? last.model,
    };
  }

  const { host, candidates } = resolveRedTeamCandidates(realRoot, { ...effectiveOptions, env });
  const available = candidates.filter((item) => probeProviderAvailability(item.provider, env));

  if (available.length === 0) {
    return buildResult({
      exitCode: 10,
      mode,
      host,
      error: `无可用红队 Provider（已探测: ${candidates.map((c) => c.provider).join(", ")}）`,
      durationMs: Date.now() - startedMs,
    });
  }

  const prompt = buildRedTeamPrompt(realRoot, effectiveOptions);

  // 人工交互接管模式（`-i` / `--interactive`）：直接启动原版只读 TUI，固定返回 exit 3（严禁当作门禁通过）。
  if (effectiveOptions.interactive) {
    const primary = available[0];
    const opened = openInteractiveAgent(realRoot, {
      provider: primary.provider,
      model: primary.model,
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

  // 首次执行 `ft red-team` 时若本机未装 `hc`，默认自动懒安装一次（带 24h 离线失败冷却，绝不阻断 headless 兜底）。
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
        reason: `未检测到 herdr-core (hc)${detail}，自动使用 headless 流式模式（随时可执行 \`ft channel setup\` 手动安装）`,
      });
    }

    for (let idx = 0; idx < available.length; idx += 1) {
      const candidate = available[idx];
      const hasNextFallback = idx + 1 < available.length;
      const isCrossProviderFallback = idx > 0 && candidate.provider !== available[0].provider;
      const attemptResumeId = isCrossProviderFallback ? null : (effectiveOptions.resumeSessionId || null);
      const attemptPrompt = (isCrossProviderFallback && effectiveOptions.resumeSessionId)
        ? buildRedTeamPrompt(realRoot, { ...effectiveOptions, resumeSessionId: null })
        : prompt;

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const remBeforeAttemptMs = overallDeadlineMs - Date.now();
        if (remBeforeAttemptMs <= 0) {
          return buildResult({
            exitCode: 124,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            fallbackUsed: candidate.isFallback || idx > 0,
            error: `红队总超时已耗尽（hard_timeout=${hardTimeoutSec}s）`,
            durationMs: Date.now() - startedMs,
          });
        }

        if (useHc) {
          const hcRes = await runRedTeamViaHc({
            realRoot,
            startedMs,
            overallDeadlineMs,
            mode,
            host,
            candidate: { ...candidate, isFallback: candidate.isFallback || idx > 0 },
            prompt: attemptPrompt,
            options: { ...effectiveOptions, resumeSessionId: attemptResumeId },
            stallTimeoutSec,
            env,
            platform,
            hcBin: hcProbe.bin,
          });
          if (hcRes) {
            if (hcRes.exitCode !== 0 && hcRes.errorKind === "rate_limit" && attempt < 2) {
              const sleepMs = Math.min(retryDelayMs, Math.max(0, overallDeadlineMs - Date.now()));
              if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
              continue;
            }
            if (hcRes.exitCode !== 0 && (hcRes.errorKind === "rate_limit" || hcRes.errorKind === "auth_failed") && hasNextFallback) {
              break;
            }
            return hcRes;
          }
          useHc = false;
          effectiveOptions.onEvent?.({
            type: "transport_fallback",
            from: "hc",
            to: "headless",
            reason: "hc 后台终端不适用或拉起未成功，自动降级为 headless 流式模式（stdin）",
          });
        }

        effectiveOptions.onEvent?.({
          type: "worker_started",
          provider: candidate.provider,
          model: candidate.model,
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
          resumeSessionId: attemptResumeId,
          stallTimeoutSec,
          hardTimeoutSec: remHeadlessSec,
          env,
          platform,
          onEvent: effectiveOptions.onEvent,
        });

        if (res.exitCode !== 0) {
          if (res.errorKind === "rate_limit" && attempt < 2) {
            const sleepMs = Math.min(retryDelayMs, Math.max(0, overallDeadlineMs - Date.now()));
            if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
            continue;
          }
          if ((res.errorKind === "rate_limit" || res.errorKind === "auth_failed") && hasNextFallback) {
            break;
          }
          return buildResult({
            exitCode: res.exitCode,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: res.sessionId,
            output: res.output,
            error: res.error,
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
      durationMs: Date.now() - startedMs,
    });
  } finally {
    releaseSlot();
  }
}
