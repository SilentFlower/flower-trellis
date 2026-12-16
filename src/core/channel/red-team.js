/**
 * 一等公民只读红队审查编排器（`ft red-team`）。
 *
 * 确定性退出码契约（严格 fail-closed，绝不静默跳过或误放行）：
 * - `0`：`VERDICT: PASS`（或传 `--allow-revise` 时正常产出 `REVISE`）
 * - `2`：`VERDICT: REVISE`
 * - `3`：`--interactive` 已交由人工在交互 TUI 中接管（未产出自动 `VERDICT`，严禁当作门禁放行）
 * - `10`：双端 Provider 均不可用或鉴权失败
 * - `11`：worker 崩溃 / 幽灵 PID
 * - `12`：空回复或缺失/非法 `VERDICT`（自动追问 1 次后仍无效）
 * - `13`：只读越界 / 工作区内容指纹漂移
 * - `124`：`hard_timeout`
 * - `125`：`stall_timeout`
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PKG_ROOT } from "../../lib/paths.js";
import { assertOrdinaryProjectRoot, resolveSafeProjectPath } from "../sync/hash.js";
import {
  detectInheritedHostModel,
  probeProviderAvailability,
  resolveProviderBinary,
  SUPPORTED_PROVIDERS,
} from "./adapters.js";
import {
  assembleWorkerPrompt,
  buildSplitPaneCommand,
  createChannel,
  killChannel,
  openInteractiveAgent,
  sendToWorker,
  spawnWorker,
  waitChannel,
} from "./runner.js";
import {
  getChannelsRoot,
  loadLastRedTeamSession,
  readChannelAndRedTeamConfig,
  reserveTuiSlot,
  saveLastRedTeamSession,
} from "./store.js";
import {
  countFileLines,
  findCodexRolloutBySessionId,
  getClaudeSessionFilePath,
  waitForTuiTurnCompletion,
} from "./tui-session-watcher.js";
import { captureWorkspaceFingerprint, diffWorkspaceFingerprints } from "./worker-host.mjs";

const VERDICT_LINE_RE = /^VERDICT:\s*(PASS|REVISE)\s*$/;
// 留出 argv 余量防止 Linux MAX_ARG_STRLEN(128KB) / Windows CreateProcess(32KB) 触发同步 E2BIG。
const MAX_TUI_PROMPT_BYTES = process.platform === "win32" ? 20_000 : 96_000;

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
    const customPath = resolveSafeProjectPath(realRoot, roleFile, { expectKind: "file" });
    if (!fs.existsSync(customPath)) throw new Error(`指定的临时红队角色文件不存在:${roleFile}`);
    return fs.readFileSync(customPath, "utf8").trim();
  }
  const projectRole = path.join(realRoot, ".trellis", "agents", "red-team.md");
  if (fs.existsSync(projectRole)) return fs.readFileSync(projectRole, "utf8").trim();
  const bundledRole = path.join(PKG_ROOT, "templates", "agents", "red-team.md");
  if (fs.existsSync(bundledRole)) return fs.readFileSync(bundledRole, "utf8").trim();
  return "# Technical Red-Team Role\n\nStrictly read-only reviewer. End the final line with VERDICT: PASS or VERDICT: REVISE.";
}

function resolveContextText(realRoot, contextArg) {
  if (!contextArg) return "";
  // 若传入路径指向项目内已存在文件则读取，否则直接作为内联文本（供第 2 轮透传上轮驳回摘要）。
  try {
    const abs = resolveSafeProjectPath(realRoot, contextArg, { expectKind: "file" });
    if (fs.existsSync(abs)) return fs.readFileSync(abs, "utf8").trim();
  } catch {
    // 非路径文本按内联说明处理。
  }
  return String(contextArg).trim();
}

function buildRedTeamPrompt(realRoot, options) {
  const mode = options.mode === "design" ? "design" : "diff";
  const isResuming = Boolean(options.resumeSessionId);
  const parts = [];

  if (!isResuming || options.roleFile) {
    parts.push(loadRedTeamRolePrompt(realRoot, options.roleFile), "---");
  }

  if (isResuming) {
    // 续接同一会话时不再重复灌整份角色卡，保持多轮上下文清爽，并明确要求继续遵守只读与终行 VERDICT 契约。
    parts.push(
      `# Follow-Up Review (\`--mode ${mode}\`, resuming prior session)\n\nStay strictly read-only. Re-check only the updated areas or follow-up questions below, respect prior triage decisions, and end the final line strictly with \`VERDICT: PASS\` or \`VERDICT: REVISE\`.`,
    );
  } else {
    // 无论是否使用 `--role` 自定义角色卡，均在任务头声明只读与终行 VERDICT 契约。
    parts.push(
      mode === "design"
        ? "# Audit Task (`--mode design`)\n\nPerform a Mode 1 pre-code design review. Focus on over-engineering, realistic failure modes, and cross-layer contract alignment. Stay strictly read-only and end the final line strictly with `VERDICT: PASS` or `VERDICT: REVISE`."
        : "# Audit Task (`--mode diff`)\n\nPerform a Mode 2 post-code diff review. Verify real behavior, contracts, rollback safety, test authenticity, and proportionality (flag harmful fallbacks and defensive bloat). Stay strictly read-only and end the final line strictly with `VERDICT: PASS` or `VERDICT: REVISE`.",
    );
  }

  const contextText = resolveContextText(realRoot, options.context);
  if (contextText) {
    parts.push(`## Additional Context / Prior Triage Notes\n\n${contextText}`);
  }
  if (options.prompt) {
    parts.push(`## Target Instructions\n\n${String(options.prompt).trim()}`);
  }
  return parts.join("\n\n");
}

/**
 * 解析红队候选 Provider 顺序（优先异构主选，再降级同厂商独立只读上下文）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{host?:string,provider?:string,model?:string,env?:NodeJS.ProcessEnv}} options 选项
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
    // 同厂唤起（显式指定同厂或降级同厂）且未配显式模型时，自动继承当前宿主窗口模型。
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
    ordered.push({
      provider,
      model: resolveModelFor(provider, isFallback),
      isFallback,
    });
  };
  pushCandidate(hostCfg?.primary, false);
  pushCandidate(hostCfg?.fallback, true);
  return { host, maxRounds: redTeam.maxRounds, candidates: ordered };
}

/**
 * 执行一次完整的物理只读红队审查（含自动降级、429 退避重试 1 次、非法 VERDICT 追问 1 次与工作区指纹核对）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{mode?:"design"|"diff",host?:string,provider?:string,model?:string,resumeSessionId?:string,prompt?:string,context?:string,files?:string[],jsonlFiles?:string[],stallTimeoutSec?:number,hardTimeoutSec?:number,retryDelayMs?:number,allowRevise?:boolean,keepChannel?:boolean,env?:NodeJS.ProcessEnv,onEvent?:(event:object)=>void}} [options] 审查选项
 * @returns {Promise<{ok:boolean,exitCode:number,verdict:"PASS"|"REVISE"|null,mode:string,host:string,provider:string|null,model:string|null,fallbackUsed:boolean,sessionId:string|null,channelId:string|null,output:string,error:string|null,currentTool:string|null,stderrTail:string,durationMs:number}>} 审查报告
 */
export async function runRedTeam(projectRoot, options = {}) {
  const startedMs = Date.now();
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const mode = options.mode === "design" ? "design" : "diff";
  const retryDelayMs = options.retryDelayMs ?? 1500;

  // 支持 `--resume last` 自动续接最近一次红队的原 Provider 与 sessionId，无需手工复制 UUID。
  let effectiveOptions = options;
  if (options.resumeSessionId === "last") {
    const last = loadLastRedTeamSession(realRoot);
    if (!last) {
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
    return {
      ok: false,
      exitCode: 10,
      verdict: null,
      mode,
      host,
      provider: null,
      model: null,
      fallbackUsed: false,
      sessionId: null,
      channelId: null,
      output: "",
      error: `无可用红队 Provider（已探测: ${candidates.map((c) => c.provider).join(", ")}）`,
      currentTool: null,
      stderrTail: "",
      durationMs: Date.now() - startedMs,
    };
  }

  const prompt = buildRedTeamPrompt(realRoot, effectiveOptions);

  // 交互接管模式（--interactive）：优先右侧弹出原版只读 codex/claude 交互 TUI 交给人类直接深度评审。
  // 为什么返回退出码 3 且 ok=false：人工接管尚未产出自动 VERDICT，严禁返回 0 被门禁误判为 PASS。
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
      inline: Boolean(effectiveOptions.inline),
      env,
    });
    return {
      ok: false,
      exitCode: opened.exitCode === 0 ? 3 : opened.exitCode,
      verdict: null,
      transport: "interactive",
      interactive: true,
      openedWindow: opened.openedWindow,
      inline: opened.inline,
      mode,
      host,
      provider: primary.provider,
      model: primary.model,
      fallbackUsed: primary.isFallback,
      sessionId: opened.resumeSessionId,
      channelId: null,
      output: "",
      error: null,
      currentTool: null,
      stderrTail: "",
      durationMs: Date.now() - startedMs,
    };
  }

  // 默认静默后台流式执行（`-p` / `codex exec`，零弹窗且落盘保存 sessionId，事后可随时 `ft channel open --last` 打开原版 TUI 接管）；
  // 仅当显式指定 `--tui` / `FLOWER_RED_TEAM_TRANSPORT=tui` / `red_team.transport: tui` 时才弹出原版只读 TUI，
  // 且在无分屏宿主 / 拉起失败 / 上下文超 argv 阈值 / `--keep-channel` 时自动平滑降级回 headless。
  const { channel: channelCfg, redTeam: redTeamCfg } = readChannelAndRedTeamConfig(realRoot);
  const requestedTransport = effectiveOptions.transport
    || env.FLOWER_RED_TEAM_TRANSPORT
    || redTeamCfg.transport
    || "headless";
  const primaryCandidate = available[0];
  const isStubBinary = /\.(?:m?js|cjs)$/i.test(resolveProviderBinary(primaryCandidate.provider, env));
  const splitAvailable = Boolean(effectiveOptions.tuiLauncher)
    || (!isStubBinary && Boolean(buildSplitPaneCommand(realRoot, [], { env })));
  let useTui = requestedTransport === "tui" && splitAvailable;

  if (useTui && effectiveOptions.keepChannel) {
    useTui = false;
    effectiveOptions.onEvent?.({
      type: "transport_fallback",
      from: "tui",
      to: "headless",
      reason: "检测到 --keep-channel，自动使用频道流式模式（-p / exec）以保留频道事件与 stderr 归档",
    });
  } else if (useTui) {
    const assembledBytes = Buffer.byteLength(
      assembleWorkerPrompt(realRoot, {
        prompt: `${prompt}\n\n<!-- ft-rt:000000000000 -->`,
        files: effectiveOptions.files,
        jsonlFiles: effectiveOptions.jsonlFiles,
      }),
      "utf8",
    );
    const maxBytes = effectiveOptions.maxTuiPromptBytes ?? MAX_TUI_PROMPT_BYTES;
    if (assembledBytes > maxBytes) {
      useTui = false;
      effectiveOptions.onEvent?.({
        type: "transport_fallback",
        from: "tui",
        to: "headless",
        reason: `上下文体积（${assembledBytes} B）超出 TUI 命令行参数安全上限，自动降级为流式模式（-p / exec）`,
      });
    }
  } else if (requestedTransport === "tui" && !splitAvailable && !isStubBinary) {
    effectiveOptions.onEvent?.({
      type: "transport_fallback",
      from: "tui",
      to: "headless",
      reason: "当前终端无分屏宿主（tmux / Windows Terminal），自动降级为流式模式（-p / exec）",
    });
  }

  const drainMs = options.cleanupDrainMs ?? 220;
  const cleanupEphemeralChannel = async (channelId) => {
    if (options.keepChannel) return;
    // 为 100ms 轮询的 `ft channel watch` 留出排空窗口，确保终态 turn_done 与 VERDICT 卡片被读出后再删目录。
    if (drainMs > 0) await new Promise((resolve) => setTimeout(resolve, drainMs));
    await killChannel(realRoot, channelId, { removeDir: true });
  };

  let lastResult = null;

  for (let idx = 0; idx < available.length; idx += 1) {
    const candidate = available[idx];
    const hasNextFallback = idx + 1 < available.length;
    const maxAttemptsOnProvider = 2; // 仅在 429/网络抖动时于同端退避重试 1 次。
    // 跨厂降级（例如 Claude 401 后切 Codex）绝不把原厂 sessionId 传给异构 Provider。
    const isCrossProviderFallback = idx > 0 && candidate.provider !== available[0].provider;
    const attemptResumeId = isCrossProviderFallback ? null : (effectiveOptions.resumeSessionId || null);
    const attemptPrompt = (isCrossProviderFallback && effectiveOptions.resumeSessionId)
      ? buildRedTeamPrompt(realRoot, { ...effectiveOptions, resumeSessionId: null })
      : prompt;

    for (let attempt = 1; attempt <= maxAttemptsOnProvider; attempt += 1) {
      if (useTui) {
        const tuiResult = await runRedTeamViaTui({
          realRoot,
          startedMs,
          attemptStartedMs: Date.now(),
          mode,
          host,
          candidate: { ...candidate, isFallback: candidate.isFallback || idx > 0 },
          prompt: attemptPrompt,
          options: { ...effectiveOptions, resumeSessionId: attemptResumeId },
          maxLiveWorkers: channelCfg.maxLiveWorkers,
          stallTimeoutSec: effectiveOptions.stallTimeoutSec ?? channelCfg.stallTimeoutSec,
          hardTimeoutSec: effectiveOptions.hardTimeoutSec ?? channelCfg.hardTimeoutSec,
          env,
        });
        if (tuiResult) {
          if (tuiResult.exitCode !== 0 && tuiResult.errorKind === "rate_limit" && attempt < maxAttemptsOnProvider) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            continue;
          }
          if (tuiResult.exitCode !== 0 && (tuiResult.errorKind === "rate_limit" || tuiResult.errorKind === "auth_failed") && hasNextFallback) {
            lastResult = {
              candidate,
              worker: {
                sessionId: tuiResult.sessionId,
                lastOutput: tuiResult.output,
                error: tuiResult.error,
                currentTool: tuiResult.currentTool,
                stderrTail: "",
              },
            };
            break;
          }
          return tuiResult;
        }
        // 分屏拉起失败时立即平滑降级为 headless（-p / codex exec）继续执行当前候选端。
        useTui = false;
        effectiveOptions.onEvent?.({
          type: "transport_fallback",
          from: "tui",
          to: "headless",
          reason: "分屏拉起未成功，自动降级为流式模式（-p / exec）",
        });
      }

      const channel = createChannel(realRoot, { ephemeral: true });
      const workerName = `redteam-${candidate.provider}`;
      try {
        spawnWorker(realRoot, channel.id, {
          name: workerName,
          provider: candidate.provider,
          model: candidate.model,
          inheritHostModel: false,
          readOnly: true,
          prompt: attemptPrompt,
          files: effectiveOptions.files,
          jsonlFiles: effectiveOptions.jsonlFiles,
          resumeSessionId: attemptResumeId,
          stallTimeoutSec: effectiveOptions.stallTimeoutSec,
          hardTimeoutSec: effectiveOptions.hardTimeoutSec,
          env,
        });

        let waitRes = await waitChannel(realRoot, channel.id, {
          worker: workerName,
          killOnParentExit: true,
          onEvent: options.onEvent,
        });
        let worker = waitRes.workers[0];

        // 基础设施错误分类处理：429 退避重试 1 次后切降级端；鉴权失败直接切降级端。
        if (worker.exitCode !== 0) {
          if (worker.errorKind === "rate_limit" && attempt < maxAttemptsOnProvider) {
            await killChannel(realRoot, channel.id, { removeDir: true });
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            continue;
          }
          if ((worker.errorKind === "rate_limit" || worker.errorKind === "auth_failed") && hasNextFallback) {
            lastResult = { candidate, worker, channelId: channel.id };
            await killChannel(realRoot, channel.id, { removeDir: true });
            break;
          }
          const exitCode = worker.errorKind === "auth_failed" ? 10 : (worker.exitCode || 11);
          const result = {
            ok: false,
            exitCode,
            verdict: null,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: worker.sessionId,
            channelId: options.keepChannel ? channel.id : null,
            output: worker.lastOutput || "",
            error: worker.error || `红队执行失败（exit ${exitCode}）`,
            currentTool: worker.currentTool,
            stderrTail: worker.stderrTail || "",
            durationMs: Date.now() - startedMs,
          };
          await cleanupEphemeralChannel(channel.id);
          return result;
        }

        // 严格 VERDICT 校验：空回复或缺失/非法 VERDICT 自动同会话追问 1 次，仍非法按 exit 12 阻断。
        let output = worker.lastOutput || "";
        let verdict = parseRedTeamVerdict(output);

        if (!verdict && worker.sessionId) {
          sendToWorker(realRoot, channel.id, workerName, {
            prompt: "Your previous response did not end with the mandatory verdict line. Respond strictly with `VERDICT: PASS` or `VERDICT: REVISE` on the final line.",
            resumeSessionId: worker.sessionId,
            stallTimeoutSec: options.stallTimeoutSec,
            hardTimeoutSec: options.hardTimeoutSec,
            env,
          });
          waitRes = await waitChannel(realRoot, channel.id, {
            worker: workerName,
            killOnParentExit: true,
            onEvent: options.onEvent,
          });
          worker = waitRes.workers[0];
          if (worker.exitCode !== 0) {
            const failCode = worker.exitCode || 11;
            await cleanupEphemeralChannel(channel.id);
            return {
              ok: false,
              exitCode: failCode,
              verdict: null,
              mode,
              host,
              provider: candidate.provider,
              model: candidate.model,
              fallbackUsed: candidate.isFallback || idx > 0,
              sessionId: worker.sessionId,
              channelId: options.keepChannel ? channel.id : null,
              output: worker.lastOutput || output,
              error: worker.error || `追问 VERDICT 时失败（exit ${failCode}）`,
              currentTool: worker.currentTool,
              stderrTail: worker.stderrTail || "",
              durationMs: Date.now() - startedMs,
            };
          }
          const followUp = worker.lastOutput || "";
          verdict = parseRedTeamVerdict(followUp);
          output = output ? `${output}\n\n${followUp}`.trim() : followUp;
        }

        if (worker.sessionId) {
          saveLastRedTeamSession(realRoot, {
            provider: candidate.provider,
            model: candidate.model,
            sessionId: worker.sessionId,
            mode,
            verdict,
          });
        }

        await cleanupEphemeralChannel(channel.id);

        if (!verdict) {
          return {
            ok: false,
            exitCode: 12,
            verdict: null,
            mode,
            host,
            provider: candidate.provider,
            model: candidate.model,
            fallbackUsed: candidate.isFallback || idx > 0,
            sessionId: worker.sessionId,
            channelId: options.keepChannel ? channel.id : null,
            output,
            error: "红队回复为空或缺失合法终行 VERDICT: PASS / VERDICT: REVISE（追问后仍无效）",
            currentTool: null,
            stderrTail: worker.stderrTail || "",
            durationMs: Date.now() - startedMs,
          };
        }

        const exitCode = verdict === "PASS" ? 0 : (options.allowRevise ? 0 : 2);
        return {
          ok: verdict === "PASS" || Boolean(options.allowRevise),
          exitCode,
          verdict,
          transport: "headless",
          mode,
          host,
          provider: candidate.provider,
          model: candidate.model,
          fallbackUsed: candidate.isFallback || idx > 0,
          sessionId: worker.sessionId,
          channelId: options.keepChannel ? channel.id : null,
          output,
          error: null,
          currentTool: null,
          stderrTail: worker.stderrTail || "",
          durationMs: Date.now() - startedMs,
        };
      } catch (error) {
        if (!options.keepChannel) await killChannel(realRoot, channel.id, { removeDir: true });
        throw error;
      }
    }
  }

  return {
    ok: false,
    exitCode: 10,
    verdict: null,
    transport: "headless",
    mode,
    host,
    provider: lastResult?.candidate?.provider || null,
    model: lastResult?.candidate?.model || null,
    fallbackUsed: true,
    sessionId: lastResult?.worker?.sessionId || null,
    channelId: null,
    output: lastResult?.worker?.lastOutput || "",
    error: lastResult?.worker?.error || "所有候选红队 Provider 均不可用或调用失败",
    currentTool: lastResult?.worker?.currentTool || null,
    stderrTail: lastResult?.worker?.stderrTail || "",
    durationMs: Date.now() - startedMs,
  };
}

async function runRedTeamViaTui({
  realRoot,
  startedMs,
  attemptStartedMs,
  mode,
  host,
  candidate,
  prompt,
  options,
  maxLiveWorkers,
  stallTimeoutSec,
  hardTimeoutSec,
  env,
}) {
  const provider = candidate.provider;
  const runId = crypto.randomBytes(6).toString("hex");
  const marker = `<!-- ft-rt:${runId} -->`;
  const taggedPrompt = `${prompt}\n\n${marker}`;
  const resumeSessionId = options.resumeSessionId || null;
  const newClaudeSessionId = (!resumeSessionId && provider === "claude") ? crypto.randomUUID() : null;
  const knownSessionId = resumeSessionId || newClaudeSessionId || null;

  // 若续接已有会话，先拍下既有 JSONL 行数基线，只解析本轮新增行。
  let existingSessionFile = null;
  let baselineLines = 0;
  if (resumeSessionId) {
    existingSessionFile = provider === "claude"
      ? getClaudeSessionFilePath(realRoot, resumeSessionId, env)
      : findCodexRolloutBySessionId(resumeSessionId, env);
    baselineLines = countFileLines(existingSessionFile);
  }

  const channelsRoot = getChannelsRoot(realRoot);
  fs.mkdirSync(channelsRoot, { recursive: true });
  const statusFile = path.join(channelsRoot, `.tui-status-${runId}.json`);
  reserveTuiSlot(realRoot, statusFile, provider, { maxLiveWorkers });
  const baselineFp = captureWorkspaceFingerprint(realRoot);

  const launchArgs = {
    provider,
    model: candidate.model,
    inheritHostModel: false,
    readOnly: true,
    sessionId: newClaudeSessionId,
    resumeSessionId,
    statusFile,
    fallbackToInline: false,
    prompt: taggedPrompt,
    files: options.files,
    jsonlFiles: options.jsonlFiles,
    env,
  };

  let opened;
  try {
    opened = options.tuiLauncher
      ? await options.tuiLauncher(launchArgs)
      : openInteractiveAgent(realRoot, launchArgs);
  } catch (error) {
    try { fs.rmSync(statusFile, { force: true }); } catch { /* 忽略清理错误 */ }
    throw error;
  }

  if (!opened || !opened.openedWindow) {
    try { fs.rmSync(statusFile, { force: true }); } catch { /* 忽略清理错误 */ }
    return null;
  }

  options.onEvent?.({
    type: "worker_start",
    provider,
    model: candidate.model,
    readOnly: true,
    transport: "tui",
    openedWindow: opened.openedWindow,
  });

  let waited;
  try {
    waited = await waitForTuiTurnCompletion({
      provider,
      realRoot,
      startedMs: attemptStartedMs ?? Date.now(),
      marker,
      sessionId: knownSessionId,
      sessionFile: existingSessionFile,
      baselineLines,
      statusFile,
      stallTimeoutMs: Math.max(0, stallTimeoutSec) * 1000,
      hardTimeoutMs: Math.max(1, hardTimeoutSec) * 1000,
      pollMs: options.tuiPollMs ?? 250,
      softEndTurnQuietMs: options.tuiSoftEndTurnQuietMs ?? 1500,
      env,
      onEvent: options.onEvent,
    });
  } finally {
    try { fs.rmSync(statusFile, { force: true }); } catch { /* 忽略清理错误 */ }
  }

  const finalSessionId = waited.sessionObserved ? (waited.sessionId || knownSessionId) : null;

  // 物理只读核对：哪怕走原版交互 TUI，结束后依然核对 Git 内容指纹防越界修改。
  const afterFp = captureWorkspaceFingerprint(realRoot);
  const drifted = diffWorkspaceFingerprints(baselineFp, afterFp);
  if (drifted.length > 0) {
    return {
      ok: false,
      exitCode: 13,
      verdict: null,
      transport: "tui",
      openedWindow: opened.openedWindow,
      mode,
      host,
      provider,
      model: candidate.model,
      fallbackUsed: candidate.isFallback,
      sessionId: finalSessionId,
      channelId: null,
      output: waited.output || "",
      error: `只读越界：检测到工作区发生写入漂移（${drifted.join(", ")}）`,
      errorKind: null,
      currentTool: null,
      stderrTail: "",
      durationMs: Date.now() - startedMs,
    };
  }

  if (waited.exitCode !== 0) {
    // 仅当会话 JSONL 真实建立后才更新 .last-red-team.json，避免未启动的预分配 UUID 覆盖有效历史。
    if (finalSessionId && waited.sessionObserved) {
      saveLastRedTeamSession(realRoot, { provider, model: candidate.model, sessionId: finalSessionId, mode, verdict: null });
    }
    return {
      ok: false,
      exitCode: waited.exitCode,
      verdict: null,
      transport: "tui",
      openedWindow: opened.openedWindow,
      mode,
      host,
      provider,
      model: candidate.model,
      fallbackUsed: candidate.isFallback,
      sessionId: finalSessionId,
      channelId: null,
      output: waited.output || "",
      error: waited.error || `原版 ${provider} TUI 红队未完成（exit ${waited.exitCode}）`,
      errorKind: waited.errorKind || null,
      currentTool: waited.currentTool || null,
      stderrTail: "",
      durationMs: Date.now() - startedMs,
    };
  }

  let output = waited.output || "";
  let verdict = parseRedTeamVerdict(output);

  // TUI 模式下若缺失合法终行 VERDICT 且会话已建立，经 headless 同会话追问 1 次（不额外弹新窗格）。
  if (!verdict && finalSessionId && waited.sessionObserved && options.tuiFollowUp !== false) {
    const followChannel = createChannel(realRoot, { ephemeral: true });
    const followWorker = `redteam-${provider}-verdict`;
    try {
      spawnWorker(realRoot, followChannel.id, {
        name: followWorker,
        provider,
        model: candidate.model,
        inheritHostModel: false,
        readOnly: true,
        prompt: "Your previous response did not end with the mandatory verdict line. Respond strictly with `VERDICT: PASS` or `VERDICT: REVISE` on the final line.",
        resumeSessionId: finalSessionId,
        stallTimeoutSec,
        hardTimeoutSec,
        env,
      });
      const followWait = await waitChannel(realRoot, followChannel.id, {
        worker: followWorker,
        killOnParentExit: true,
        onEvent: options.onEvent,
      });
      const w = followWait.workers[0];
      if (!w || w.exitCode !== 0) {
        // 追问阶段发生鉴权失败、只读越界或超时时原样透传真实退出码与诊断信息，绝不改写成 exit 12。
        const failCode = w?.errorKind === "auth_failed" ? 10 : (w?.exitCode || 11);
        if (finalSessionId && waited.sessionObserved) {
          saveLastRedTeamSession(realRoot, { provider, model: candidate.model, sessionId: finalSessionId, mode, verdict: null });
        }
        return {
          ok: false,
          exitCode: failCode,
          verdict: null,
          transport: "tui",
          openedWindow: opened.openedWindow,
          mode,
          host,
          provider,
          model: candidate.model,
          fallbackUsed: candidate.isFallback,
          sessionId: finalSessionId,
          channelId: null,
          output: w?.lastOutput || output,
          error: w?.error || `追问 VERDICT 时失败（exit ${failCode}）`,
          errorKind: w?.errorKind || null,
          currentTool: w?.currentTool || null,
          stderrTail: w?.stderrTail || "",
          durationMs: Date.now() - startedMs,
        };
      }
      const followUp = w.lastOutput || "";
      verdict = parseRedTeamVerdict(followUp);
      output = output ? `${output}\n\n${followUp}`.trim() : followUp;
    } finally {
      await killChannel(realRoot, followChannel.id, { removeDir: true });
    }
  }

  if (finalSessionId && waited.sessionObserved) {
    saveLastRedTeamSession(realRoot, { provider, model: candidate.model, sessionId: finalSessionId, mode, verdict });
  }

  if (!verdict) {
    return {
      ok: false,
      exitCode: 12,
      verdict: null,
      transport: "tui",
      openedWindow: opened.openedWindow,
      mode,
      host,
      provider,
      model: candidate.model,
      fallbackUsed: candidate.isFallback,
      sessionId: finalSessionId,
      channelId: null,
      output,
      error: "右侧原版 TUI 回复为空或缺失合法终行 VERDICT: PASS / VERDICT: REVISE（追问后仍无效）",
      errorKind: null,
      currentTool: null,
      stderrTail: "",
      durationMs: Date.now() - startedMs,
    };
  }

  const exitCode = verdict === "PASS" ? 0 : (options.allowRevise ? 0 : 2);
  return {
    ok: verdict === "PASS" || Boolean(options.allowRevise),
    exitCode,
    verdict,
    transport: "tui",
    openedWindow: opened.openedWindow,
    mode,
    host,
    provider,
    model: candidate.model,
    fallbackUsed: candidate.isFallback,
    sessionId: finalSessionId,
    channelId: null,
    output,
    error: null,
    errorKind: null,
    currentTool: null,
    stderrTail: "",
    durationMs: Date.now() - startedMs,
  };
}
