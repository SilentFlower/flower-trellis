/**
 * 异步可观测红队作业编排器（`ftl red-team start | list | status | wait | send | recover | stop`）。
 *
 * 为什么在原有同步 `runRedTeam` 之上提供极简异步原语：
 * 1. 前台同步 `Bash(ftl red-team ...)` 在宿主 UI 中会被折叠成静止灰框，用户体感“像卡死”，
 *    主 Agent 也在整个 2~10 分钟里失去观测与中途纠偏能力；
 * 2. 本模块零常驻守护进程，直接复用 `runRedTeam`、`hc` 与 `.trellis/.runtime/red-team/jobs/<jobId>/`
 *    原子状态快照，支持分段 `wait` 实时回报工具进度与红队思考、卡住/快超时自动唤醒主 Agent、
 *    `send` 实时双向干预（`hc send` 或无头 `sessionId` 无缝续接）以及 `recover` 一键自愈。
 */
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertOrdinaryProjectRoot, atomicWriteFile, resolveSafeProjectPath } from "../sync/hash.js";
import { detectInheritedHostModel, probeProviderAvailability } from "./adapters.js";
import { readChannelAndRedTeamConfig } from "./config.js";
import { hcKill, hcProbeTerminal, hcRead, hcRm, hcSend } from "./hc-backend.js";
import { isPidAlive, killProcessTreeSync } from "./process-tree.js";
import { buildRecoveryHint, detectCurrentHost, resolveRedTeamCandidates } from "./red-team.js";
import { INTERACTIVE_BLOCKER_KINDS } from "./trust-check.js";

const JOBS_ROOT_REL = ".trellis/.runtime/red-team/jobs";
const LAST_JOB_REL = ".trellis/.runtime/red-team/last-job.json";
const JOB_ID_RE = /^[a-z0-9][a-z0-9_-]{0,64}$/;
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "stopped", "superseded"]);
const DEFAULT_WAIT_TIMEOUT_SEC = 45;
const DEFAULT_ATTENTION_IDLE_SEC = 45;
const DEFAULT_ATTENTION_TOOL_THRESHOLD = 40;
const DEFAULT_LIST_LIMIT = 20;
const STARTUP_NO_PID_GRACE_MS = 5000;
const WORKER_SCRIPT = fileURLToPath(new URL("./red-team-worker.js", import.meta.url));

function readJsonSafe(absPath) {
  try {
    if (!fs.existsSync(absPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(absPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析作业目录绝对路径（支持显式 `jobId` 或 `"last"` / 缺省读取最近作业）。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {string|null|undefined} jobRef 作业 ID 或 `"last"`
 * @returns {{jobId:string,jobDir:string,jobFile:string,specFile:string,eventsFile:string}} 作业路径组
 */
export function resolveRedTeamJobPaths(realRoot, jobRef) {
  let jobId = jobRef ? String(jobRef).trim() : "last";
  if (!jobId || jobId === "last") {
    const lastAbs = resolveSafeProjectPath(realRoot, LAST_JOB_REL, { expectKind: "file" });
    const last = readJsonSafe(lastAbs);
    if (!last?.jobId) {
      throw new Error("当前项目暂无最近一次异步红队作业（请先执行 ftl red-team start）");
    }
    jobId = String(last.jobId);
  }
  if (!JOB_ID_RE.test(jobId)) {
    throw new Error(`非法的红队作业 ID:${jobId}`);
  }
  const relDir = `${JOBS_ROOT_REL}/${jobId}`;
  const jobDir = resolveSafeProjectPath(realRoot, relDir, { expectKind: "directory" });
  return {
    jobId,
    jobDir,
    jobFile: path.join(jobDir, "job.json"),
    specFile: path.join(jobDir, "spec.json"),
    eventsFile: path.join(jobDir, "events.jsonl"),
  };
}

function saveLastJobPointer(realRoot, jobId) {
  const lastAbs = resolveSafeProjectPath(realRoot, LAST_JOB_REL, {
    ensureParents: true,
    expectKind: "file",
  });
  atomicWriteFile(lastAbs, `${JSON.stringify({ jobId, updatedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
}

/**
 * 读取作业最新状态对象；仅当文件不存在（`ENOENT`）时标记 `RED_TEAM_JOB_NOT_FOUND`，
 * 权限/I/O/JSON 损坏等真实读取异常原样透传，绝不伪装成记录缺失。
 *
 * @param {string} jobFile `job.json` 绝对路径
 * @param {string} jobId 作业 ID
 * @returns {object} 状态对象
 */
function readJobRecordOrThrow(jobFile, jobId) {
  let raw;
  try {
    raw = fs.readFileSync(jobFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      const notFound = new Error(`未找到红队作业状态文件:${jobId}`);
      notFound.code = "RED_TEAM_JOB_NOT_FOUND";
      throw notFound;
    }
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`红队作业状态文件格式无效:${jobId}`);
  }
  return parsed;
}

/**
 * 原子更新作业状态文件。
 *
 * @param {string} jobFile `job.json` 绝对路径
 * @param {object} nextState 新状态对象
 * @returns {object} 已写入对象
 */
export function writeRedTeamJobRecord(jobFile, nextState) {
  const stamped = {
    ...nextState,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(jobFile, `${JSON.stringify(stamped, null, 2)}\n`, 0o600);
  return stamped;
}

/**
 * 追加单条结构化事件到作业 `events.jsonl`。
 *
 * @param {string} eventsFile `events.jsonl` 绝对路径
 * @param {object} event 事件对象
 * @returns {void}
 */
export function appendRedTeamJobEvent(eventsFile, event) {
  try {
    fs.appendFileSync(
      eventsFile,
      `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // 忽略事件日志追加失败，确保不影响主状态落盘。
  }
}

/**
 * 根据当前运行态动态计算是否需要主动提醒主 Agent 介入。
 *
 * 优先级：交互确认屏（`waiting_intervention`） > 临近硬超时 > 持续静默卡住 > 工具调用过密。
 *
 * @param {object} job 归一化作业状态
 * @param {{nowMs?:number,attentionIdleSec?:number,attentionToolThreshold?:number}} [options] 阈值配置
 * @returns {{key:string,kind:string,severity:"high"|"medium",message:string,suggestedAction:string,suggestedCommand?:string,attachCommand?:string}|null} 介入提醒
 */
export function computeJobAttention(job, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const attentionIdleSec = Number.isFinite(options.attentionIdleSec) && options.attentionIdleSec > 0
    ? options.attentionIdleSec
    : DEFAULT_ATTENTION_IDLE_SEC;
  const attentionToolThreshold = Number.isInteger(options.attentionToolThreshold) && options.attentionToolThreshold > 0
    ? options.attentionToolThreshold
    : DEFAULT_ATTENTION_TOOL_THRESHOLD;

  if (job.status === "waiting_intervention") {
    const kind = job.intervention?.kind || "trust_prompt";
    const attachCmd = job.terminalName ? `ftl channel attach ${job.terminalName}` : null;
    const recoverCmd = `ftl red-team recover ${job.jobId} --headless --target ${JSON.stringify(job.projectRoot)}`;
    return {
      key: `intervention:${kind}:${job.terminalName || ""}`,
      kind,
      severity: "high",
      message: job.intervention?.message || `原版 ${job.provider || "红队"} TUI 正在等待交互确认`,
      suggestedAction: attachCmd
        ? `保留 hc 围观请执行 \`${attachCmd}\` 完成确认（确认后自动续跑）；或由主 Agent 直接执行 \`${recoverCmd}\` 无头自愈`
        : `执行 \`${recoverCmd}\` 立即切换 headless 自愈续跑`,
      suggestedCommand: recoverCmd,
      ...(attachCmd ? { attachCommand: attachCmd } : {}),
    };
  }

  if (job.status !== "running" && job.status !== "starting") {
    return null;
  }

  const startedMs = Date.parse(job.startedAt || "") || nowMs;
  const lastActMs = Date.parse(job.lastActivityAt || job.startedAt || "") || startedMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const idleSec = Math.max(0, Math.floor((nowMs - lastActMs) / 1000));
  const hardTimeoutSec = Number(job.hardTimeoutSec) || 600;
  const remainingSec = Math.max(0, hardTimeoutSec - elapsedSec);
  const convergeCmd = `ftl red-team send ${job.jobId} "时间即将耗尽，请立即停止调用新工具，直接基于已有源码证据输出最终结论与 VERDICT" --target ${JSON.stringify(job.projectRoot)}`;

  // 1. 临近硬超时预警（已消耗 >= 60% 预算且剩余 <= min(90s, 25% hardTimeout)），留足窗口给主 Agent 发收口指令。
  const warnWindowSec = Math.min(90, Math.max(20, Math.floor(hardTimeoutSec * 0.25)));
  if (hardTimeoutSec >= 60 && elapsedSec >= Math.floor(hardTimeoutSec * 0.6) && remainingSec <= warnWindowSec) {
    return {
      key: `approaching_timeout:${Math.floor(remainingSec / 30)}`,
      kind: "approaching_timeout",
      severity: "high",
      message: `红队已运行 ${elapsedSec}s，距离硬超时（${hardTimeoutSec}s）仅剩约 ${remainingSec}s，尚未输出最终 VERDICT`,
      suggestedAction: "建议主 Agent 立即发送收口指令，避免被硬超时强杀丢失本轮深度分析",
      suggestedCommand: convergeCmd,
    };
  }

  // 2. 持续静默预警（比底层 stall_timeout 更早唤醒主 Agent 介入查屏或纠偏）。
  if (idleSec >= attentionIdleSec) {
    const statusCmd = `ftl red-team status ${job.jobId} --target ${JSON.stringify(job.projectRoot)}`;
    return {
      key: `stalled:${Math.floor(idleSec / attentionIdleSec)}`,
      kind: "stalled",
      severity: "medium",
      message: `红队已连续 ${idleSec}s 无新工具动作或思考进展（当前工具:${job.currentTool || "none"}）`,
      suggestedAction: "建议主 Agent 检查实时状态/屏幕输出；若疑似卡死或跑偏，可用 `ftl red-team send` 干预或 `ftl red-team recover` 切换模式",
      suggestedCommand: statusCmd,
    };
  }

  // 3. 工具调用过密预警（防止红队陷入无止境深挖或自写大段仿真脚本耗尽预算）。
  if ((job.toolCount || 0) >= attentionToolThreshold) {
    return {
      key: `excessive_tools:${Math.floor((job.toolCount || 0) / attentionToolThreshold)}`,
      kind: "excessive_tools",
      severity: "medium",
      message: `红队已累计执行 ${job.toolCount} 次只读工具调用仍未收口`,
      suggestedAction: "建议检查最近工具列表确认是否跑偏或过度深挖；必要时发送收敛指令让红队尽快给出 VERDICT",
      suggestedCommand: convergeCmd,
    };
  }

  return null;
}

/**
 * 启动一个非阻塞后台红队作业（秒级返回，不阻塞主 Agent 与用户交互）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {object} options 原 `runRedTeam` 选项及可选 `spawnWorker` 测试替身
 * @returns {Promise<object>} 作业初始状态快照
 */
export async function startRedTeamJob(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const mode = options.mode === "design" ? "design" : "diff";
  const host = detectCurrentHost(options.host, env);
  const { channel: channelCfg, redTeam: redTeamCfg } = readChannelAndRedTeamConfig(realRoot);
  // 写盘前先校验 Provider 与候选列表，避免非法 `--provider` 提前落盘 `status=starting, pid=null` 孤儿记录或覆盖 last 指针。
  const resolvedCandidates = resolveRedTeamCandidates(realRoot, {
    host,
    provider: options.provider || undefined,
    model: options.model || undefined,
    effort: options.effort || undefined,
    env,
  }).candidates;
  const stallTimeoutSec = options.stallTimeoutSec ?? channelCfg.stallTimeoutSec;
  const hardTimeoutSec = options.hardTimeoutSec ?? channelCfg.hardTimeoutSec;
  const jobId = options.jobId || `rt-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

  const relDir = `${JOBS_ROOT_REL}/${jobId}`;
  const jobDir = resolveSafeProjectPath(realRoot, relDir, { ensureParents: true, expectKind: "directory" });
  fs.mkdirSync(jobDir, { recursive: true });

  const specFile = path.join(jobDir, "spec.json");
  const jobFile = path.join(jobDir, "job.json");
  const eventsFile = path.join(jobDir, "events.jsonl");

  const spec = {
    jobId,
    projectRoot: realRoot,
    mode,
    host,
    provider: options.provider || null,
    model: options.model || null,
    effort: options.effort || null,
    resumeSessionId: options.resumeSessionId || null,
    roleFile: options.roleFile || null,
    context: options.context || null,
    files: Array.isArray(options.files) ? options.files : [],
    jsonlFiles: Array.isArray(options.jsonlFiles) ? options.jsonlFiles : [],
    prompt: options.prompt || "",
    transport: options.transport || null,
    open: Boolean(options.open),
    allowRevise: Boolean(options.allowRevise),
    stallTimeoutSec,
    hardTimeoutSec,
    parentJobId: options.parentJobId || null,
    keepAliveOnBlocker: true,
    createdAt: new Date().toISOString(),
  };
  atomicWriteFile(specFile, `${JSON.stringify(spec, null, 2)}\n`, 0o600);

  const nowIso = new Date().toISOString();
  const initialJob = {
    schemaVersion: 1,
    jobId,
    projectRoot: realRoot,
    status: "starting",
    mode,
    host,
    provider: options.provider || null,
    model: options.model || null,
    effort: options.effort || null,
    transport: options.transport || redTeamCfg.transport || "auto",
    fallbackUsed: false,
    pid: null,
    terminalName: null,
    sessionId: options.resumeSessionId && options.resumeSessionId !== "last" ? options.resumeSessionId : null,
    startedAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    finishedAt: null,
    hardTimeoutSec,
    stallTimeoutSec,
    toolCount: 0,
    currentTool: null,
    recentTools: [],
    lastMessage: null,
    notices: [],
    steeringHistory: [],
    intervention: null,
    lastAlertedAttentionKey: null,
    result: null,
    recoveryHint: null,
    parentJobId: options.parentJobId || null,
  };
  writeRedTeamJobRecord(jobFile, initialJob);
  saveLastJobPointer(realRoot, jobId);

  // 非测试替身且非 --resume last 时，启动前 0ms 预检候选 Provider 是否已安装，
  // 避免在缺失 CLI 时白白拉起后台进程或让调用方在 1.5s 内读到误导性的 STARTING 状态。
  if (typeof options.spawnWorker !== "function" && options.resumeSessionId !== "last") {
    const available = resolvedCandidates.filter((item) => probeProviderAvailability(item.provider, env));
    if (available.length === 0) {
      const missingNames = resolvedCandidates.map((c) => c.provider).join(", ");
      const primary = resolvedCandidates[0] || null;
      const errMsg = `未检测到可用红队 Provider（尚未安装或不在 PATH 中，已探测: ${missingNames}）`;
      const recoveryHint = buildRecoveryHint({
        realRoot,
        mode,
        host,
        provider: primary?.provider || null,
        model: primary?.model || null,
        exitCode: 10,
        errorKind: "provider_not_installed",
        sessionId: null,
        terminalName: null,
        fallbackUsed: false,
        env,
      });
      const finishedAt = new Date().toISOString();
      writeRedTeamJobRecord(jobFile, {
        ...initialJob,
        status: "failed",
        provider: primary?.provider || initialJob.provider,
        model: primary?.model ?? initialJob.model,
        effort: primary?.effort ?? initialJob.effort,
        finishedAt,
        lastActivityAt: finishedAt,
        recoveryHint,
        result: {
          ok: false,
          exitCode: 10,
          verdict: null,
          transport: initialJob.transport,
          mode,
          host,
          provider: primary?.provider || null,
          model: primary?.model || null,
          effort: primary?.effort || null,
          fallbackUsed: false,
          sessionId: null,
          terminalName: null,
          output: "",
          error: errMsg,
          errorKind: "provider_not_installed",
          recoveryHint,
          durationMs: 0,
        },
      });
      appendRedTeamJobEvent(eventsFile, {
        type: "job_finished",
        status: "failed",
        exitCode: 10,
        errorKind: "provider_not_installed",
        error: errMsg,
      });
      return getRedTeamJobStatus(realRoot, jobId, { env, platform: options.platform });
    }
  }

  let workerPid = null;
  if (typeof options.spawnWorker === "function") {
    const launched = await options.spawnWorker({ jobId, jobDir, specFile, jobFile, eventsFile, spec });
    workerPid = launched?.pid ?? null;
  } else {
    const child = spawn(process.execPath, [WORKER_SCRIPT, jobDir], {
      cwd: realRoot,
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    workerPid = child.pid ?? null;
  }

  if (workerPid) {
    const latest = readJsonSafe(jobFile) || initialJob;
    if (!latest.pid) {
      writeRedTeamJobRecord(jobFile, { ...latest, pid: workerPid });
    }
  }

  // 短暂等待最多 1.5s 让 worker 完成首批启动事件落盘（不能拿初始参数里自带的 provider 误判为已启动）。
  const bootWaitMs = options.bootWaitMs ?? 1500;
  const bootDeadline = Date.now() + bootWaitMs;
  while (Date.now() < bootDeadline) {
    const snap = readJsonSafe(jobFile);
    if (
      snap
      && (
        TERMINAL_JOB_STATUSES.has(snap.status)
        || snap.status === "waiting_intervention"
        || (snap.status === "running" && (snap.terminalName || snap.provider || snap.notices?.length > 0))
      )
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  return getRedTeamJobStatus(realRoot, jobId, { env, platform: options.platform });
}

/**
 * 只读查询红队异步作业的实时进度、最近工具动作、屏幕尾部与主动介入提醒。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string|null|undefined} [jobRef] 作业 ID 或 `"last"`
 * @param {{includeScreen?:boolean,screenLines?:number,attentionIdleSec?:number,attentionToolThreshold?:number,nowMs?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} [options] 查询选项
 * @returns {object} 结构化状态快照
 */
export function getRedTeamJobStatus(projectRoot, jobRef = "last", options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const paths = resolveRedTeamJobPaths(realRoot, jobRef);
  let job = readJobRecordOrThrow(paths.jobFile, paths.jobId);

  // 若作业记录仍为活跃态但 worker 进程已意外退出，自动收口为 failed 并生成恢复引导，避免永挂僵尸状态。
  const active = !TERMINAL_JOB_STATUSES.has(job.status);
  const workerAlive = job.pid ? isPidAlive(job.pid) : false;
  if (active && job.pid && !workerAlive) {
    const startedMs = Date.parse(job.startedAt || "") || nowMs;
    const isGracePeriod = (nowMs - startedMs) < 1500 && job.status === "starting";
    if (!isGracePeriod) {
      const recoveryHint = job.recoveryHint || buildRecoveryHint({
        realRoot,
        mode: job.mode,
        host: job.host,
        provider: job.provider,
        model: job.model,
        exitCode: 11,
        errorKind: null,
        sessionId: job.sessionId,
        terminalName: null,
        fallbackUsed: Boolean(job.fallbackUsed),
        env,
      });
      job = writeRedTeamJobRecord(paths.jobFile, {
        ...job,
        status: "failed",
        finishedAt: new Date(nowMs).toISOString(),
        recoveryHint,
        result: job.result || {
          ok: false,
          exitCode: 11,
          verdict: null,
          transport: job.transport,
          mode: job.mode,
          host: job.host,
          provider: job.provider,
          model: job.model,
          effort: job.effort ?? null,
          fallbackUsed: Boolean(job.fallbackUsed),
          sessionId: job.sessionId,
          terminalName: null,
          output: job.lastMessage || "",
          error: `后台红队进程已意外退出（pid=${job.pid}）`,
          recoveryHint,
          durationMs: Math.max(0, nowMs - startedMs),
        },
      });
    }
  }

  let screenTail = null;
  let terminalAlive = false;
  if (job.terminalName && (!TERMINAL_JOB_STATUSES.has(job.status) || options.includeScreen)) {
    try {
      const probe = hcProbeTerminal(job.terminalName, { env, platform });
      terminalAlive = probe.kind === "live";
      if (options.includeScreen && (terminalAlive || probe.kind === "finished")) {
        screenTail = hcRead(job.terminalName, {
          lines: options.screenLines ?? 25,
          env,
          platform,
        }).text.trim().slice(-1500);
      }
    } catch {
      terminalAlive = false;
    }
  }

  const startedMs = Date.parse(job.startedAt || "") || nowMs;
  const lastActMs = Date.parse(job.lastActivityAt || job.startedAt || "") || startedMs;
  const endMs = job.finishedAt ? (Date.parse(job.finishedAt) || nowMs) : nowMs;
  const elapsedSec = Math.max(0, Math.floor((endMs - startedMs) / 1000));
  const idleSec = TERMINAL_JOB_STATUSES.has(job.status) ? 0 : Math.max(0, Math.floor((nowMs - lastActMs) / 1000));
  const remainingSec = TERMINAL_JOB_STATUSES.has(job.status)
    ? 0
    : Math.max(0, (Number(job.hardTimeoutSec) || 600) - elapsedSec);
  const attention = computeJobAttention(job, {
    nowMs,
    attentionIdleSec: options.attentionIdleSec,
    attentionToolThreshold: options.attentionToolThreshold,
  });

  return {
    ...job,
    done: TERMINAL_JOB_STATUSES.has(job.status),
    workerAlive,
    terminalAlive,
    elapsedSec,
    idleSec,
    remainingSec,
    attention,
    ...(screenTail !== null ? { screenTail } : {}),
    attachCommand: job.terminalName && terminalAlive
      ? `ftl channel attach ${job.terminalName} --observe`
      : null,
  };
}

/**
 * 纯只读列出当前项目的异步红队作业（按“活跃优先 + 启动时间倒序”排列，零写盘副作用）。
 *
 * 为什么不复用 `getRedTeamJobStatus` 逐条落盘回收僵尸进程：
 * 1. 列表查询属于纯观测操作，绝不应改写 `.trellis/.runtime/red-team/jobs/` 磁盘状态；
 * 2. 对已退出但磁盘仍标活跃的进程仅在内存中推演为 `failed`（`staleWorker=true`），既防误导又保只读；
 * 3. 仅对真正活跃且带 `terminalName` 的作业探测 `hc`，历史终态记录零子进程开销。
 *
 * @param {string} projectRoot 项目根目录
 * @param {{activeOnly?:boolean,all?:boolean,limit?:number,nowMs?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} [options] 查询与筛选选项
 * @returns {{projectRoot:string,lastJobId:string|null,total:number,activeCount:number,showing:number,truncated:boolean,jobs:object[]}} 作业列表结果
 */
export function listRedTeamJobs(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const activeOnly = Boolean(options.activeOnly);
  const all = Boolean(options.all);
  const hasExplicitLimit = options.limit !== undefined && options.limit !== null;
  const limit = hasExplicitLimit ? Number(options.limit) : (all ? Infinity : DEFAULT_LIST_LIMIT);
  if (hasExplicitLimit && (!Number.isInteger(limit) || limit <= 0)) {
    throw new Error(`limit 必须为正整数:${options.limit}`);
  }

  const jobsRoot = resolveSafeProjectPath(realRoot, JOBS_ROOT_REL, { expectKind: "directory" });
  const lastAbs = resolveSafeProjectPath(realRoot, LAST_JOB_REL, { expectKind: "file" });
  const lastRecord = readJsonSafe(lastAbs);
  const lastJobId = lastRecord?.jobId ? String(lastRecord.jobId) : null;

  if (!fs.existsSync(jobsRoot)) {
    return {
      projectRoot: realRoot,
      lastJobId,
      total: 0,
      activeCount: 0,
      showing: 0,
      truncated: false,
      jobs: [],
    };
  }

  const entries = fs.readdirSync(jobsRoot, { withFileTypes: true });
  const allItems = [];

  for (const entry of entries) {
    // 跳过软链、普通文件及非法命名目录，防止异常残留目录干扰查询或越界读取。
    if (!entry.isDirectory() || !JOB_ID_RE.test(entry.name)) continue;
    const jobFile = path.join(jobsRoot, entry.name, "job.json");
    const stat = fs.lstatSync(jobFile, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) continue;
    // 复用 readJobRecordOrThrow：仅跳过并发删除引起的 ENOENT，权限/EISDIR/JSON 损坏等真实异常 fail-closed 透传。
    let job;
    try {
      job = readJobRecordOrThrow(jobFile, entry.name);
    } catch (error) {
      if (error?.code === "RED_TEAM_JOB_NOT_FOUND") continue;
      throw error;
    }

    const jobId = typeof job.jobId === "string" && JOB_ID_RE.test(job.jobId) ? job.jobId : entry.name;
    const startedMs = Date.parse(job.startedAt || "") || nowMs;
    let effectiveStatus = typeof job.status === "string" ? job.status : "failed";
    const rawActive = !TERMINAL_JOB_STATUSES.has(effectiveStatus);
    const workerAlive = job.pid ? isPidAlive(job.pid) : false;
    let staleWorker = false;
    if (rawActive && job.pid && !workerAlive) {
      const isGracePeriod = (nowMs - startedMs) < 1500 && effectiveStatus === "starting";
      if (!isGracePeriod) {
        effectiveStatus = "failed";
        staleWorker = true;
      }
    } else if (rawActive && !job.pid && effectiveStatus === "starting" && (nowMs - startedMs) >= STARTUP_NO_PID_GRACE_MS) {
      // 兜底历史遗留或启动期异常中断造成的无 PID 僵尸 starting 记录，纯内存判失效且不写盘。
      effectiveStatus = "failed";
      staleWorker = true;
    }
    const done = TERMINAL_JOB_STATUSES.has(effectiveStatus);

    let terminalAlive = false;
    if (!done && job.terminalName) {
      try {
        terminalAlive = hcProbeTerminal(job.terminalName, { env, platform }).kind === "live";
      } catch {
        terminalAlive = false;
      }
    }

    const endMs = job.finishedAt ? (Date.parse(job.finishedAt) || nowMs) : nowMs;
    const elapsedSec = Math.max(0, Math.floor((endMs - startedMs) / 1000));
    const lastActMs = Date.parse(job.lastActivityAt || job.startedAt || "") || startedMs;
    const idleSec = done ? 0 : Math.max(0, Math.floor((nowMs - lastActMs) / 1000));
    const remainingSec = done ? 0 : Math.max(0, (Number(job.hardTimeoutSec) || 600) - elapsedSec);
    const attention = done ? null : computeJobAttention({ ...job, status: effectiveStatus }, { nowMs });

    allItems.push({
      jobId,
      isLast: Boolean(lastJobId && jobId === lastJobId),
      status: effectiveStatus,
      done,
      staleWorker,
      mode: job.mode || "diff",
      provider: job.provider || null,
      model: job.model || null,
      effort: job.effort || null,
      transport: job.transport || null,
      fallbackUsed: Boolean(job.fallbackUsed),
      verdict: job.result?.verdict || null,
      exitCode: job.result?.exitCode ?? (staleWorker ? 11 : null),
      toolCount: job.toolCount || 0,
      elapsedSec,
      idleSec,
      remainingSec,
      startedAt: job.startedAt || null,
      updatedAt: job.updatedAt || null,
      finishedAt: job.finishedAt || null,
      workerAlive,
      terminalName: job.terminalName || null,
      terminalAlive,
      attachCommand: !done && job.terminalName && terminalAlive
        ? `ftl channel attach ${job.terminalName} --observe`
        : null,
      attention,
      sessionId: job.sessionId || job.result?.sessionId || null,
      parentJobId: job.parentJobId || null,
    });
  }

  // 活跃作业始终置顶，确保 --limit 截断时也不会遗漏正在运行的审查作业。
  allItems.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const aMs = Date.parse(a.startedAt || a.updatedAt || "") || 0;
    const bMs = Date.parse(b.startedAt || b.updatedAt || "") || 0;
    if (aMs !== bMs) return bMs - aMs;
    return b.jobId.localeCompare(a.jobId);
  });

  const activeCount = allItems.filter((item) => !item.done).length;
  const filtered = activeOnly ? allItems.filter((item) => !item.done) : allItems;
  const sliced = Number.isFinite(limit) ? filtered.slice(0, limit) : filtered;

  return {
    projectRoot: realRoot,
    lastJobId,
    total: allItems.length,
    activeCount,
    showing: sliced.length,
    truncated: sliced.length < filtered.length,
    jobs: sliced,
  };
}

/**
 * 分段等待红队异步作业：遇到终态、触发主动介入提醒（`attention`）或到达分段时长即刻返回。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string|null|undefined} [jobRef] 作业 ID 或 `"last"`
 * @param {{timeoutSec?:number,pollMs?:number,attentionIdleSec?:number,attentionToolThreshold?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} [options] 等待选项
 * @returns {Promise<{done:boolean,attentionTriggered:boolean,snapshot:object}>} 分段等待结果
 */
export async function waitRedTeamJob(projectRoot, jobRef = "last", options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const timeoutSec = Number.isFinite(options.timeoutSec) && options.timeoutSec > 0
    ? options.timeoutSec
    : DEFAULT_WAIT_TIMEOUT_SEC;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : 500;
  const paths = resolveRedTeamJobPaths(realRoot, jobRef);
  const deadline = Date.now() + timeoutSec * 1000;

  while (true) {
    const snap = getRedTeamJobStatus(realRoot, paths.jobId, {
      attentionIdleSec: options.attentionIdleSec,
      attentionToolThreshold: options.attentionToolThreshold,
      env: options.env,
      platform: options.platform,
    });
    if (snap.done) {
      return { done: true, attentionTriggered: false, snapshot: snap };
    }
    if (snap.attention) {
      // `waiting_intervention` 每次 wait 都必须立刻提醒；其余预警（如 excessive_tools）按 key 去重，
      // 防止主 Agent 评估后决定再等 45s 时立即 0ms 空转唤醒。
      const alwaysAlert = snap.status === "waiting_intervention";
      if (alwaysAlert || snap.lastAlertedAttentionKey !== snap.attention.key) {
        const latest = readJsonSafe(paths.jobFile);
        if (latest && !TERMINAL_JOB_STATUSES.has(latest.status)) {
          writeRedTeamJobRecord(paths.jobFile, {
            ...latest,
            lastAlertedAttentionKey: snap.attention.key,
          });
        }
        const withScreen = getRedTeamJobStatus(realRoot, paths.jobId, {
          includeScreen: Boolean(snap.terminalName),
          attentionIdleSec: options.attentionIdleSec,
          attentionToolThreshold: options.attentionToolThreshold,
          env: options.env,
          platform: options.platform,
        });
        return { done: false, attentionTriggered: true, snapshot: withScreen };
      }
    }
    if (Date.now() >= deadline) {
      return { done: false, attentionTriggered: false, snapshot: snap };
    }
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
  }
}

function readProcessCommandLine(pid, platform = process.platform, spawnSyncImpl = spawnSync) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform === "win32") {
    // Windows 统一经 PowerShell CIM 查询目标进程命令行（不依赖已弃用的 wmic），
    // 查询失败返回 null 触发 fail-closed，绝不盲目对复用 PID 执行 `taskkill /T /F`。
    const res = spawnSyncImpl(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
        windowsHide: true,
      },
    );
    if (res.error || res.status !== 0 || !res.stdout) return null;
    return String(res.stdout).trim() || null;
  }
  if (platform === "linux" && spawnSyncImpl === spawnSync) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const joined = raw.split("\0").filter(Boolean).join(" ").trim();
      if (joined) return joined;
    } catch {
      // 回退 ps 读取。
    }
  }
  const res = spawnSyncImpl("ps", ["-o", "args=", "-p", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  });
  if (res.error || res.status !== 0 || !res.stdout) return null;
  return String(res.stdout).trim() || null;
}

/**
 * 校验目标 PID 是否仍对应当前红队作业的 `red-team-worker.js` 进程，防止 PID 被系统复用后误杀无关应用（全平台 fail-closed）。
 *
 * @param {number} pid 目标进程 ID
 * @param {string} jobId 作业 ID
 * @param {string} jobDir 作业目录
 * @param {{platform?:NodeJS.Platform,spawnSyncImpl?:Function,readProcessCommandLineImpl?:Function}} [options] 校验选项
 * @returns {boolean} 归属校验是否通过
 */
export function isOwnedRedTeamWorkerPid(pid, jobId, jobDir, options = {}) {
  const platform = options.platform || process.platform;
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const cmdline = typeof options.readProcessCommandLineImpl === "function"
    ? options.readProcessCommandLineImpl(pid, platform)
    : readProcessCommandLine(pid, platform, options.spawnSyncImpl || spawnSync);
  if (!cmdline || typeof cmdline !== "string") return false;
  if (platform === "win32") {
    const lower = cmdline.toLowerCase();
    return lower.includes("red-team-worker.js")
      && (lower.includes(String(jobDir || "").toLowerCase()) || lower.includes(String(jobId || "").toLowerCase()));
  }
  return cmdline.includes("red-team-worker.js")
    && (cmdline.includes(jobDir) || cmdline.includes(jobId));
}

/**
 * 终止运行中的红队异步作业并清理其关联 `hc` 终端。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string|null|undefined} [jobRef] 作业 ID 或 `"last"`
 * @param {{reason?:string,nextStatus?:"stopped"|"superseded",env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform}} [options] 停止选项
 * @returns {object} 停止后的状态快照
 */
export function stopRedTeamJob(projectRoot, jobRef = "last", options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const paths = resolveRedTeamJobPaths(realRoot, jobRef);
  const job = readJobRecordOrThrow(paths.jobFile, paths.jobId);
  const nextStatus = options.nextStatus || "stopped";

  // 已进入终态（如 completed / failed / stopped / superseded）的作业不覆写状态与 result，
  // 且绝不再触碰历史 `job.pid`（防止旧 PID 被系统复用后误杀无关进程），仅对残留命名 hc 终端做清理。
  const alreadyTerminal = TERMINAL_JOB_STATUSES.has(job.status);
  let updated = job;
  if (!alreadyTerminal) {
    // 先写终态再杀进程树，避免 worker 收到信号后把已停止状态回写为 failed。
    updated = writeRedTeamJobRecord(paths.jobFile, {
      ...job,
      status: nextStatus,
      finishedAt: job.finishedAt || new Date().toISOString(),
      intervention: null,
      notices: [
        ...(Array.isArray(job.notices) ? job.notices : []),
        options.reason || (nextStatus === "superseded" ? "已由续接/恢复作业接管" : "已人工/主 Agent 主动停止"),
      ].slice(-12),
    });
    appendRedTeamJobEvent(paths.eventsFile, { type: "job_stopped", nextStatus, reason: options.reason || null });
  }

  // 先清理 hc 托管终端（趁终端尚在时快照并清扫跨 PGID MCP 后代；若 hc kill 遇 IPC 异常，保留告警事件便于诊断），
  // 再对非终态活跃作业校验 worker 身份后同步收尾整棵进程树，避免异步 SIGKILL 定时器因 CLI 退出而丢失。
  if (job.terminalName) {
    try {
      hcKill(job.terminalName, { ignoreMissing: true, env, platform });
    } catch (err) {
      appendRedTeamJobEvent(paths.eventsFile, {
        type: "cleanup_warning",
        terminalName: job.terminalName,
        error: err?.message || String(err),
      });
    }
    try { hcRm(job.terminalName, { ignoreMissing: true, env, platform }); } catch { /* 忽略 */ }
  }
  if (!alreadyTerminal && job.pid && job.pid !== process.pid && isPidAlive(job.pid)) {
    const owned = isOwnedRedTeamWorkerPid(job.pid, job.jobId || paths.jobId, paths.jobDir, {
      platform,
      spawnSyncImpl: options.spawnSyncImpl,
      readProcessCommandLineImpl: options.readProcessCommandLineImpl,
    });
    if (owned) {
      killProcessTreeSync(job.pid, { includeSession: true, graceMs: 150 });
    } else {
      appendRedTeamJobEvent(paths.eventsFile, {
        type: "cleanup_warning",
        pid: job.pid,
        reason: "worker_identity_unverified",
      });
    }
  }
  return updated;
}

/**
 * 向运行中或已留存会话的红队作业发送实时消息（纠偏、补充上下文或强制收口）。
 *
 * 双轨通信：
 * - `hc` 活终端 → 直接 `hc send` 注入原版交互 TUI（不断会话、不中断围观）；
 * - `headless` 或已超时/完结但有 `sessionId` → 优雅停止旧进程并基于同一 `sessionId` 无缝启动 `--resume` 续接作业。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string|null|undefined} jobRef 作业 ID 或 `"last"`
 * @param {string} message 要发送给红队的中文/英文消息
 * @param {{hardTimeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,hcSendImpl?:Function,spawnWorker?:Function}} [options] 发送选项
 * @returns {Promise<{delivered:boolean,mode:"hc_send"|"headless_resume",jobId:string,previousJobId?:string,snapshot:object}>} 发送结果
 */
export async function sendRedTeamJobMessage(projectRoot, jobRef, message, options = {}) {
  const text = String(message || "").trim();
  if (!text) throw new Error("发送给红队的消息内容不能为空");

  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const paths = resolveRedTeamJobPaths(realRoot, jobRef);
  const job = readJobRecordOrThrow(paths.jobFile, paths.jobId);
  const spec = readJsonSafe(paths.specFile) || {};

  // 轨 1：原版 `hc` TUI 终端仍在运行且未停在信任确认屏 → 直接实时注入消息。
  if (job.terminalName && !TERMINAL_JOB_STATUSES.has(job.status) && job.status !== "waiting_intervention") {
    const live = typeof options.hcSendImpl === "function"
      ? true
      : hcProbeTerminal(job.terminalName, { env, platform }).kind === "live";
    if (live) {
      if (typeof options.hcSendImpl === "function") {
        await options.hcSendImpl(job.terminalName, text);
      } else {
        hcSend(job.terminalName, text, { force: true, env, platform });
      }
      const nowIso = new Date().toISOString();
      writeRedTeamJobRecord(paths.jobFile, {
        ...job,
        lastActivityAt: nowIso,
        lastAlertedAttentionKey: null,
        steeringHistory: [
          ...(Array.isArray(job.steeringHistory) ? job.steeringHistory : []),
          { at: nowIso, mode: "hc_send", message: text.slice(0, 300) },
        ].slice(-10),
      });
      appendRedTeamJobEvent(paths.eventsFile, { type: "steering_sent", mode: "hc_send", message: text });
      return {
        delivered: true,
        mode: "hc_send",
        jobId: job.jobId,
        snapshot: getRedTeamJobStatus(realRoot, job.jobId, { env, platform }),
      };
    }
  }

  // 轨 2：`headless` 或已结束/超时但已拿到 sessionId → 停旧进程并无缝 `--resume` 续发新指令。
  const sessionId = job.sessionId || job.result?.sessionId || null;
  if (!sessionId) {
    throw new Error(
      `作业 ${job.jobId} 当前没有可写入的活 TUI 终端，也尚未产出可续接的 sessionId（状态=${job.status}）；请稍等几秒或使用 \`ftl red-team recover ${job.jobId} --headless\` 重启`,
    );
  }

  if (!TERMINAL_JOB_STATUSES.has(job.status)) {
    stopRedTeamJob(realRoot, job.jobId, {
      nextStatus: "superseded",
      reason: `主 Agent 发送实时纠偏/收口指令，已转入 --resume 续接会话（${sessionId}）`,
      env,
      platform,
    });
  }

  // 若作业已自动降级到另一厂商，续接时严格以实际运行态 job.{provider,model,effort} 为准，
  // 绝不经 `??` 回退读取初始 spec 里属于异构首选的 model/effort。
  const fallbackToOther = Boolean(job.fallbackUsed);
  const resumed = await startRedTeamJob(realRoot, {
    mode: spec.mode || job.mode || "diff",
    host: spec.host || job.host,
    provider: job.provider || spec.provider,
    model: fallbackToOther ? (job.model ?? null) : (job.model ?? spec.model ?? null),
    effort: fallbackToOther ? (job.effort ?? null) : (job.effort ?? spec.effort ?? null),
    resumeSessionId: sessionId,
    roleFile: spec.roleFile || null,
    context: null,
    files: [],
    jsonlFiles: [],
    prompt: text,
    transport: "headless",
    allowRevise: Boolean(spec.allowRevise),
    stallTimeoutSec: spec.stallTimeoutSec,
    hardTimeoutSec: options.hardTimeoutSec ?? Math.min(240, Number(spec.hardTimeoutSec) || 300),
    parentJobId: job.jobId,
    env,
    platform,
    spawnWorker: options.spawnWorker,
    bootWaitMs: options.bootWaitMs,
  });

  return {
    delivered: true,
    mode: "headless_resume",
    jobId: resumed.jobId,
    previousJobId: job.jobId,
    snapshot: resumed,
  };
}

/**
 * 一键自愈故障或卡屏的红队作业：支持切换 `headless` 绕过确认屏，或切换同构同模型绕过异构故障。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string|null|undefined} jobRef 原作业 ID 或 `"last"`
 * @param {{strategy?:"auto"|"headless"|"homogenous",model?:string|null,effort?:string|null,hardTimeoutSec?:number,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,spawnWorker?:Function}} [options] 自愈选项
 * @returns {Promise<{strategy:string,previousJobId:string,snapshot:object}>} 新作业状态
 */
export async function recoverRedTeamJob(projectRoot, jobRef = "last", options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const paths = resolveRedTeamJobPaths(realRoot, jobRef);
  const job = readJobRecordOrThrow(paths.jobFile, paths.jobId);
  const spec = readJsonSafe(paths.specFile) || {};

  let strategy = options.strategy || "auto";
  if (strategy === "auto") {
    const errKind = job.intervention?.kind || job.result?.errorKind || null;
    if (job.status === "waiting_intervention" || INTERACTIVE_BLOCKER_KINDS.has(errKind)) {
      strategy = "headless";
    } else {
      strategy = "homogenous";
    }
  }

  if (!TERMINAL_JOB_STATUSES.has(job.status)) {
    stopRedTeamJob(realRoot, job.jobId, {
      nextStatus: "superseded",
      reason: `主 Agent 触发一键自愈（strategy=${strategy}）`,
      env,
      platform,
    });
  }

  const host = spec.host || job.host || detectCurrentHost(null, env);
  const nextOpts = {
    mode: spec.mode || job.mode || "diff",
    host,
    roleFile: spec.roleFile || null,
    context: spec.context || null,
    files: spec.files || [],
    jsonlFiles: spec.jsonlFiles || [],
    prompt: spec.prompt || "",
    allowRevise: Boolean(spec.allowRevise),
    stallTimeoutSec: spec.stallTimeoutSec,
    hardTimeoutSec: options.hardTimeoutSec ?? spec.hardTimeoutSec,
    parentJobId: job.jobId,
    env,
    platform,
    spawnWorker: options.spawnWorker,
    bootWaitMs: options.bootWaitMs,
  };

  if (strategy === "headless") {
    const fallbackToOther = Boolean(job.fallbackUsed);
    nextOpts.provider = fallbackToOther ? (job.provider || spec.provider || null) : (spec.provider || job.provider || null);
    nextOpts.model = options.model ?? (fallbackToOther ? (job.model ?? null) : (spec.model ?? job.model ?? null));
    nextOpts.effort = options.effort ?? (fallbackToOther ? (job.effort ?? null) : (spec.effort ?? job.effort ?? null));
    nextOpts.transport = "headless";
  } else if (strategy === "homogenous") {
    nextOpts.provider = host;
    nextOpts.model = options.model ?? detectInheritedHostModel(host, { env });
    nextOpts.effort = options.effort ?? null;
    nextOpts.transport = spec.transport === "headless" ? "headless" : "auto";
  } else {
    throw new Error(`不支持的自愈策略:${strategy}（支持 auto / headless / homogenous）`);
  }

  const snapshot = await startRedTeamJob(realRoot, nextOpts);
  return {
    strategy,
    previousJobId: job.jobId,
    snapshot,
  };
}
