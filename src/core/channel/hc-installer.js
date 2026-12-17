/**
 * `herdr-core` (`hc`) 跨平台一键安装器（供 `ftl channel setup` 与 `ftl init` 交互式随装调用）。
 *
 * 设计考量：
 * 1. 严禁放进 `package.json` `postinstall`（守住 1.0 零 `postinstall` 门禁，且避免离线/CI 下 `npm install` 失败）；
 * 2. 通过 Node 内置 `fetch` 下载官方安装脚本到私有临时目录后执行，完整复用官方 SHA-256 校验、
 *    macOS 签名校验、Windows `conpty.dll` 释放与 `HKCU\Environment\Path` 注册逻辑；
 * 3. 安装失败只返回结构化诊断结果，绝不阻断 `ftl init` 与 `headless` 兜底路径。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeHc } from "./hc-backend.js";

const DEFAULT_RELEASES_URL = "https://releases.herdr.dev";
const DEFAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function getDefaultCooldownPath(env = process.env) {
  const baseDir = env.FLOWER_HOME
    || path.join(env.HOME || env.USERPROFILE || os.homedir() || os.tmpdir(), ".flower-trellis");
  return path.join(baseDir, "hc-install-cooldown.json");
}

function readActiveCooldown(cooldownFile, cooldownMs, nowMs = Date.now()) {
  if (!cooldownFile || cooldownMs <= 0 || !fs.existsSync(cooldownFile)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(cooldownFile, "utf8"));
    if (typeof data?.failedAt === "number" && (nowMs - data.failedAt) < cooldownMs) {
      return data;
    }
  } catch {
    // 忽略损坏的冷却文件，允许重试安装。
  }
  return null;
}

function writeCooldown(cooldownFile, errorMsg, nowMs = Date.now()) {
  if (!cooldownFile) return;
  try {
    fs.mkdirSync(path.dirname(cooldownFile), { recursive: true });
    fs.writeFileSync(cooldownFile, `${JSON.stringify({ failedAt: nowMs, error: errorMsg || "unknown" })}\n`, "utf8");
  } catch {
    // 忽略冷却文件写入失败，不影响主流程。
  }
}

function clearCooldown(cooldownFile) {
  if (!cooldownFile) return;
  try {
    fs.rmSync(cooldownFile, { force: true });
  } catch {
    // 忽略清理异常。
  }
}

/**
 * 检测当前操作系统与 CPU 架构是否受 `herdr-core` 官方预编译二进制支持。
 *
 * @param {NodeJS.Platform} [platform] 操作系统平台
 * @param {string} [arch] CPU 架构
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {{target:string,scriptPath:string,defaultInstallDir:string,isWindows:boolean}|null} 平台信息；不支持返回 null
 */
export function detectHcInstallTarget(platform = process.platform, arch = process.arch, env = process.env) {
  if (platform === "win32") {
    if (arch !== "x64") return null;
    const localAppData = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Local") : "");
    return {
      target: "windows-x86_64",
      scriptPath: "/core/install.ps1",
      defaultInstallDir: localAppData ? path.join(localAppData, "Programs", "herdr-core") : "%LOCALAPPDATA%\\Programs\\herdr-core",
      isWindows: true,
    };
  }
  if (platform === "linux" || platform === "darwin") {
    const osName = platform === "darwin" ? "macos" : "linux";
    const mappedArch = arch === "x64" ? "x86_64" : (arch === "arm64" ? "aarch64" : null);
    if (!mappedArch) return null;
    const home = env.HOME || os.homedir();
    return {
      target: `${osName}-${mappedArch}`,
      scriptPath: "/core/install.sh",
      defaultInstallDir: path.join(home || "~", ".local", "bin"),
      isWindows: false,
    };
  }
  return null;
}

function isDirInPath(dir, env = process.env, platform = process.platform) {
  if (!dir) return false;
  const pathVar = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : path.delimiter;
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
  const target = norm(dir);
  return pathVar.split(sep).filter(Boolean).some((entry) => {
    try {
      return norm(entry) === target;
    } catch {
      return false;
    }
  });
}

/**
 * 一键安装或升级 `herdr-core` (`hc`) 持久终端运行时。
 *
 * @param {{env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,arch?:string,dryRun?:boolean,force?:boolean,version?:string|null,installDir?:string|null,releasesUrl?:string|null,fetchImpl?:Function,spawnSyncImpl?:Function,probeImpl?:Function}} [options] 安装选项
 * @returns {Promise<{ok:boolean,installed:boolean,alreadyInstalled:boolean,dryRun:boolean,target:string|null,bin:string|null,version:string|null,installDir:string|null,pathInEnv:boolean,scriptUrl:string|null,hint:string|null,error:string|null}>} 安装报告
 */
export async function installHerdrCore(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const probeImpl = options.probeImpl || probeHc;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const targetInfo = detectHcInstallTarget(platform, arch, env);
  if (!targetInfo) {
    return {
      ok: false,
      installed: false,
      alreadyInstalled: false,
      dryRun: Boolean(options.dryRun),
      target: null,
      bin: null,
      version: null,
      installDir: null,
      pathInEnv: false,
      scriptUrl: null,
      hint: "当前平台暂无 herdr-core 预编译包，ftl red-team 会自动使用零依赖 headless 流式模式。",
      error: `不支持的平台架构: ${platform}/${arch}`,
    };
  }

  const existing = probeImpl(env, { platform, spawnSyncImpl });
  const installDir = options.installDir || env.HC_INSTALL_DIR || targetInfo.defaultInstallDir;
  const baseUrl = String(options.releasesUrl || env.HERDR_RELEASES_URL || DEFAULT_RELEASES_URL).replace(/\/+$/, "");
  const scriptUrl = `${baseUrl}${targetInfo.scriptPath}`;

  if (existing.available && !options.force) {
    return {
      ok: true,
      installed: false,
      alreadyInstalled: true,
      dryRun: Boolean(options.dryRun),
      target: targetInfo.target,
      bin: existing.bin,
      version: existing.version,
      installDir: path.dirname(existing.bin),
      pathInEnv: existing.source === "path" || isDirInPath(path.dirname(existing.bin), env, platform),
      scriptUrl,
      hint: null,
      error: null,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      installed: false,
      alreadyInstalled: false,
      dryRun: true,
      target: targetInfo.target,
      bin: existing.bin,
      version: options.version || existing.version || "latest",
      installDir,
      pathInEnv: isDirInPath(installDir, env, platform),
      scriptUrl,
      hint: `将下载官方安装脚本 ${scriptUrl} 并安装至 ${installDir}`,
      error: null,
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      installed: false,
      alreadyInstalled: false,
      dryRun: false,
      target: targetInfo.target,
      bin: null,
      version: null,
      installDir,
      pathInEnv: false,
      scriptUrl,
      hint: "请升级至 Node.js >= 20.17 或手动执行官方安装命令。",
      error: "当前 Node 运行时缺少内置 fetch",
    };
  }

  let scriptBody;
  try {
    const resp = await fetchImpl(scriptUrl, {
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(30_000) : undefined,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText || ""}`.trim());
    }
    scriptBody = await resp.text();
  } catch (err) {
    return {
      ok: false,
      installed: false,
      alreadyInstalled: false,
      dryRun: false,
      target: targetInfo.target,
      bin: null,
      version: null,
      installDir,
      pathInEnv: false,
      scriptUrl,
      hint: "网络不可达时无需担心，ftl red-team 会自动降级使用零依赖 headless 流式模式。",
      error: `下载 herdr-core 安装脚本失败: ${err?.message || String(err)}`,
    };
  }

  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ft-hc-install-"));
    const scriptFile = path.join(tmpDir, targetInfo.isWindows ? "install.ps1" : "install.sh");
    fs.writeFileSync(scriptFile, scriptBody, { mode: 0o700 });
    const childEnv = { ...env, HERDR_RELEASES_URL: baseUrl };
    if (options.installDir) childEnv.HC_INSTALL_DIR = options.installDir;
    if (options.version) childEnv.HC_VERSION = options.version;

    const res = targetInfo.isWindows
      ? spawnSyncImpl("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptFile], {
        env: childEnv,
        encoding: "utf8",
        timeout: 120_000,
        windowsHide: true,
      })
      : spawnSyncImpl("sh", [scriptFile], {
        env: childEnv,
        encoding: "utf8",
        timeout: 120_000,
        windowsHide: true,
      });

    if (res.error || res.status !== 0) {
      const detail = res.error?.message || String(res.stderr || res.stdout || "").trim() || `exit=${res.status}`;
      return {
        ok: false,
        installed: false,
        alreadyInstalled: false,
        dryRun: false,
        target: targetInfo.target,
        bin: null,
        version: null,
        installDir,
        pathInEnv: false,
        scriptUrl,
        hint: "可手动重跑 `ftl channel setup`；未安装 hc 时 ftl red-team 仍可正常以 headless 模式运行。",
        error: `安装 herdr-core 失败: ${detail}`,
      };
    }

    const verifyEnv = options.installDir
      ? { ...env, PATH: `${options.installDir}${platform === "win32" ? ";" : path.delimiter}${env.PATH || env.Path || ""}` }
      : env;
    const after = probeImpl(verifyEnv, { platform, spawnSyncImpl });
    if (!after.available) {
      return {
        ok: false,
        installed: false,
        alreadyInstalled: false,
        dryRun: false,
        target: targetInfo.target,
        bin: null,
        version: null,
        installDir,
        pathInEnv: false,
        scriptUrl,
        hint: `安装脚本已退出，但未探测到 hc；请确认 ${installDir} 目录权限或重启终端。`,
        error: after.error || "安装后未能验证 hc 可执行性",
      };
    }

    const actualDir = path.dirname(after.bin);
    // 严格按调用方原始 `env` 判断 PATH 覆盖情况，避免 verifyEnv 临时拼接的 PATH 制造假阳性。
    const inPath = isDirInPath(actualDir, env, platform);
    const inDefaultDir = path.resolve(actualDir).toLowerCase() === path.resolve(targetInfo.defaultInstallDir).toLowerCase();
    return {
      ok: true,
      installed: true,
      alreadyInstalled: false,
      dryRun: false,
      target: targetInfo.target,
      bin: after.bin,
      version: after.version,
      installDir: actualDir,
      pathInEnv: inPath,
      scriptUrl,
      hint: !inPath
        ? (inDefaultDir && !targetInfo.isWindows
          ? `flower-trellis 已可直接调用 ${after.bin}；如需在终端手敲 hc，可将 ${actualDir} 加入 PATH。`
          : `自定义目录 ${actualDir} 不在当前 PATH 中，请将其加入 PATH 或设置 FLOWER_HC_BIN=${after.bin}。`)
        : null,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      installed: false,
      alreadyInstalled: false,
      dryRun: false,
      target: targetInfo.target,
      bin: null,
      version: null,
      installDir,
      pathInEnv: false,
      scriptUrl,
      hint: "未安装 hc 时 ftl red-team 会自动使用 headless 模式，随时可重跑 `ftl channel setup`。",
      error: `写入或执行安装脚本失败: ${err?.message || String(err)}`,
    };
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // 忽略临时脚本清理异常。
      }
    }
  }
}

/**
 * 统一的 `herdr-core (hc)` 默认自动安装入口（供 `ftl init`、`ftl update`、`ftl channel` 与 `ftl red-team` 共用）。
 *
 * 为什么自带 24 小时失败冷却而非每次联网硬等：
 * 在离线或受限内网环境中，首次自动安装失败后记录冷却时间戳，后续命令 0ms 跳过外联并直接走
 * `headless` 兜底；用户显式执行 `ftl channel setup` 或传 `--install-hc` 时则忽略冷却立即重试。
 *
 * @param {{explicit?:boolean,skip?:boolean,env?:NodeJS.ProcessEnv,platform?:NodeJS.Platform,arch?:string,cooldownFile?:string|null,cooldownMs?:number,probeImpl?:Function,installImpl?:Function,fetchImpl?:Function,spawnSyncImpl?:Function,onStart?:()=>void}} [options] 自动安装选项
 * @returns {Promise<{available:boolean,installed:boolean,alreadyInstalled:boolean,skipped:boolean,cooledDown:boolean,bin:string|null,version:string|null,hint:string|null,error:string|null}>} 安装结果（永不抛错）
 */
export async function ensureHerdrCoreInstalled(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const probeImpl = options.probeImpl || probeHc;
  const installImpl = options.installImpl || installHerdrCore;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;

  if (options.skip || env.FLOWER_CHANNEL_DISABLE_HC === "1") {
    return {
      available: false,
      installed: false,
      alreadyInstalled: false,
      skipped: true,
      cooledDown: false,
      bin: null,
      version: null,
      hint: null,
      error: null,
    };
  }

  const existing = probeImpl(env, { platform, spawnSyncImpl });
  if (existing.available) {
    return {
      available: true,
      installed: false,
      alreadyInstalled: true,
      skipped: false,
      cooledDown: false,
      bin: existing.bin,
      version: existing.version,
      hint: null,
      error: null,
    };
  }

  if (!options.explicit && env.FLOWER_NO_AUTO_INSTALL_HC === "1") {
    return {
      available: false,
      installed: false,
      alreadyInstalled: false,
      skipped: true,
      cooledDown: false,
      bin: null,
      version: null,
      hint: null,
      error: null,
    };
  }

  const cooldownFile = options.cooldownFile !== undefined ? options.cooldownFile : getDefaultCooldownPath(env);
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!options.explicit) {
    const activeCooldown = readActiveCooldown(cooldownFile, cooldownMs);
    if (activeCooldown) {
      return {
        available: false,
        installed: false,
        alreadyInstalled: false,
        skipped: true,
        cooledDown: true,
        bin: null,
        version: null,
        hint: "上次自动安装未成功（冷却期内跳过外联，随时可手动执行 `ftl channel setup` 重试）。",
        error: activeCooldown.error || null,
      };
    }
  }

  try {
    options.onStart?.();
    const report = await installImpl({
      env,
      platform,
      arch,
      fetchImpl: options.fetchImpl,
      spawnSyncImpl,
      probeImpl,
    });
    if (report.ok) {
      clearCooldown(cooldownFile);
      return {
        available: true,
        installed: Boolean(report.installed),
        alreadyInstalled: Boolean(report.alreadyInstalled),
        skipped: false,
        cooledDown: false,
        bin: report.bin,
        version: report.version,
        hint: report.hint || null,
        error: null,
      };
    }
    writeCooldown(cooldownFile, report.error);
    return {
      available: false,
      installed: false,
      alreadyInstalled: false,
      skipped: false,
      cooledDown: false,
      bin: null,
      version: null,
      hint: report.hint || null,
      error: report.error || "安装 herdr-core 失败",
    };
  } catch (err) {
    const msg = err?.message || String(err);
    writeCooldown(cooldownFile, msg);
    return {
      available: false,
      installed: false,
      alreadyInstalled: false,
      skipped: false,
      cooledDown: false,
      bin: null,
      version: null,
      hint: "未安装 hc 时 ftl red-team 会自动使用 headless 模式，随时可手动执行 `ftl channel setup`。",
      error: msg,
    };
  }
}
