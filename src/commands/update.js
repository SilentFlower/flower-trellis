import fs from "node:fs";
import path from "node:path";
import { LEGACY_SKILL_GARDEN_PLUGIN_ID } from "../constants.js";
import { lintProjectSpecs } from "../core/runtime/spec-lint.js";
import { countCompletedUnarchivedTasks } from "../core/runtime/task.js";
import { runV1UpdateCommand } from "../core/sync/cli-adapter.js";
import { getDeveloper, printBanner } from "../lib/banner.js";
import { hasHelpFlag } from "../lib/cli-args.js";
import { showCommandCompletion } from "../lib/command-completion.js";
import { copyPath, ensureDir, rmrf } from "../lib/fs-utils.js";
import { describeInstalledCommonSkillSync } from "../lib/skill-catalog.js";
import { reportTelemetry } from "../lib/telemetry.js";
import { beginTelemetryOperation, completeTelemetryOperation, observeTelemetryOperation } from "../lib/telemetry-operation.js";
import { checkForUpdate } from "../lib/update-check.js";
import { ProjectStore } from "../plugin/state/project-store.js";
import { maybeInstallHcDuringInit } from "./init.js";
import { plugin } from "./plugin.js";

function printUpdateHelp() {
  console.log(`flower-trellis update — 升级项目至 1.0（自动执行 0.5/0.6 → 1.0 五步事务迁移）

用法:
  ft update [--target <dir>] [--install-hc | --no-install-hc] [--dry-run] [--force] [--claude] [--codex] [--json]

常用选项:
  --dry-run               零写盘三栏透明预览（新增/更新、自动清理、保留/归档）
  --force, -f             非交互静默执行（魔改文件仍强制归档至 .trellis/.legacy-preserved/）
  --enhance-only          仅重放已安装的第三方外部 Plugin（不触碰核心模板与版本）
  --install-hc            强制检查并安装 herdr-core (hc)（忽略失败冷却）
  --no-install-hc         跳过默认自动安装 herdr-core (hc)
  --backup-retention <n>  事务成功提交后最多保留 n 份升级备份目录
  --target <dir>          目标项目目录
  --json                  输出 JSON 报告
  --no-update-check       跳过版本检查`);
}

function migrateLegacyRenamedCommonSkillsSafely(target) {
  // 只对历史旧名（如 aliyun-dms-query → aliyun-ops）且目标目录尚不存在时执行迁移，
  // 绝不覆盖用户已安装且可能修改过的现有 common 垂直工具；旧目录移除前先归档至 .trellis/.legacy-preserved/。
  const { refreshes, removedTargets } = describeInstalledCommonSkillSync(target);
  const removedSet = new Set(removedTargets);
  for (const item of refreshes) {
    const dst = path.join(target, ...item.target.split("/"));
    if (fs.existsSync(dst)) continue;
    ensureDir(path.dirname(dst));
    copyPath(item.source, dst);
  }
  for (const oldRel of removedSet) {
    const oldAbs = path.join(target, ...oldRel.split("/"));
    if (!fs.existsSync(oldAbs)) continue;
    const archiveAbs = path.join(target, ".trellis", ".legacy-preserved", ...oldRel.split("/"));
    if (!fs.existsSync(archiveAbs)) {
      ensureDir(path.dirname(archiveAbs));
      copyPath(oldAbs, archiveAbs);
    }
    rmrf(oldAbs);
  }
}

function hasExternalPlugins(target) {
  try {
    const store = new ProjectStore(target);
    const pluginsFile = store.readPlugins();
    const lock = store.readLock();
    return (
      (pluginsFile?.plugins || []).some(({ id }) => id !== LEGACY_SKILL_GARDEN_PLUGIN_ID)
      || (lock?.plugins || []).some(({ id }) => id !== LEGACY_SKILL_GARDEN_PLUGIN_ID)
    );
  } catch {
    return false;
  }
}

/**
 * 执行 `ft update`：默认走 1.0 同步与 5 步事务迁移引擎；`--enhance-only` 仅重放外部插件。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @returns {Promise<void>}
 */
export async function update(ctx) {
  if (hasHelpFlag(ctx.passthrough)) {
    printUpdateHelp();
    return;
  }
  if (!ctx.telemetryOperation && !process.env.FLOWER_TELEMETRY_PARENT_OPERATION) {
    await observeTelemetryOperation(ctx, "update", (nested) => update(nested));
    return;
  }

  const { target, passthrough, updateCheck, enhance, enhanceOnly, variant } = ctx;
  const isJson = passthrough.includes("--json");
  const isDryRun = passthrough.includes("--dry-run");
  const installHcExplicit = passthrough.includes("--install-hc");
  const noInstallHcExplicit = passthrough.includes("--no-install-hc");
  const effectivePassthrough = passthrough.filter((arg) => arg !== "--install-hc" && arg !== "--no-install-hc");

  if (variant && !isJson) {
    console.warn(`· 提示: --variant (${variant}) 在 1.0 已废弃并忽略。`);
  }
  if (!enhance && !isJson) {
    console.warn("· 提示: --no-enhance 在 1.0 仅跳过外部插件重放。");
  }

  // `--enhance-only` 显式分流：仅重放外部插件（跳过已退役的 flower/skill-garden），绝不触发核心文件/版本写入。
  if (enhanceOnly) {
    if (!hasExternalPlugins(target)) {
      if (isJson) console.log(JSON.stringify({ status: "unchanged", replayed: 0 }));
      else console.log("· 未发现需要重放的第三方外部 Plugin");
      return;
    }
    const replayArgs = ["replay", ...(isDryRun ? ["--dry-run"] : []), ...(isJson ? ["--json"] : [])];
    const code = await plugin(
      { ...ctx, passthrough: replayArgs },
      { preserveIds: [LEGACY_SKILL_GARDEN_PLUGIN_ID] },
    );
    if (code !== 0) process.exitCode = code;
    return;
  }

  if (!isJson && !isDryRun && !passthrough.includes("-y") && !passthrough.includes("--yes") && process.stdin.isTTY && process.stdout.isTTY) {
    printBanner(getDeveloper(passthrough, target));
  }
  // --dry-run 严格零写盘，跳过可能落盘 .flower/update-check.tmp 的版本探测。
  if (updateCheck && !isJson && !isDryRun) await checkForUpdate(ctx, "update");
  if (!isDryRun) beginTelemetryOperation(ctx);

  const report = runV1UpdateCommand(
    { ...ctx, passthrough: effectivePassthrough },
    isJson ? { log() {} } : console,
  );
  let fatalReplayError = null;

  if (!isDryRun) {
    // 仅对旧名（aliyun-dms-query/aliyun-sls-query）或旧目录执行无损迁名，绝不覆盖用户改过的既有垂直工具。
    migrateLegacyRenamedCommonSkillsSafely(target);
    // 若项目中安装了内置或外部第三方插件且未指定 --no-enhance，尝试重放（内置插件随包刷新，外部插件保持 lock-first）。
    if (enhance !== false && hasExternalPlugins(target)) {
      const replayChunks = [];
      try {
        const code = await plugin(
          { ...ctx, passthrough: ["replay", "--json"] },
          {
            refreshBuiltins: true,
            output: {
              log(msg) { replayChunks.push(String(msg)); },
              error() {},
            },
          },
        );
        let replayPayload = null;
        if (replayChunks.length > 0) {
          try {
            replayPayload = JSON.parse(replayChunks.join("\n"));
          } catch {
            replayPayload = null;
          }
        }
        const diagnostics = Array.isArray(replayPayload?.diagnostics) ? replayPayload.diagnostics : [];
        const repairDiag = diagnostics.find((d) => d?.code === "PLUGIN_TRANSACTION_REPAIR_REQUIRED");
        if (repairDiag) {
          // 事务回滚不完整时绝不能向外报告成功，保留错误码与修复证据路径并置非零退出码。
          fatalReplayError = `${repairDiag.code}: ${repairDiag.message}`;
          report.status = "failed";
          report.warnings.push(fatalReplayError);
          process.exitCode = 1;
          if (!isJson) console.error(`❌ Plugin 重放事务未完全恢复（${fatalReplayError}）`);
        } else if (code !== 0) {
          const detail = diagnostics.map((d) => (d?.code ? `${d.code}: ${d.message}` : d?.message)).filter(Boolean).join("; ");
          const msg = detail
            ? `Plugin 重放返回非零退出码 (${code}): ${detail}`
            : `Plugin 重放返回非零退出码 (${code})，可稍后手动执行 ft plugin replay`;
          report.warnings.push(msg);
          if (!isJson) console.warn(`· 警告: ${msg}`);
        } else if (replayPayload) {
          const replayChanged = Array.isArray(replayPayload.transaction?.changed)
            ? replayPayload.transaction.changed.length
            : 0;
          if (replayChanged > 0 && typeof report.changed === "number") {
            report.changed += replayChanged;
          }
          for (const diag of diagnostics) {
            if (diag?.severity === "warning" && diag.message) {
              report.warnings.push(diag.message);
              if (!isJson) console.warn(`· 警告: ${diag.message}`);
            }
          }
        }
      } catch (err) {
        const isRepair = err?.code === "PLUGIN_TRANSACTION_REPAIR_REQUIRED";
        const msg = isRepair
          ? `${err.code}: ${err.message}`
          : `Plugin 重放跳过 (${err.message})`;
        report.warnings.push(msg);
        if (isRepair) {
          fatalReplayError = msg;
          report.status = "failed";
          process.exitCode = 1;
          if (!isJson) console.error(`❌ Plugin 重放事务未完全恢复（${msg}）`);
        } else if (!isJson) {
          console.warn(`· 警告: ${msg}`);
        }
      }
    }

    if (!fatalReplayError) {
      await maybeInstallHcDuringInit({
        installExplicit: installHcExplicit,
        skipExplicit: noInstallHcExplicit,
        isJson,
      });

      completeTelemetryOperation(ctx, "update");
      await reportTelemetry(target, "update_completed", { force: true });
      if (!isJson) {
        // 升级完成后顺带输出一次只读健康感知（零写盘，无问题时完全静默），让老仓第一时间看到 Spec 腐烂与堆积任务。
        try {
          const specHealth = lintProjectSpecs(target);
          if (specHealth.errors > 0 || specHealth.warnings > 0) {
            console.log(`· Spec 体检提示: 发现 ${specHealth.errors} 处错误、${specHealth.warnings} 处警告，建议运行 \`ft spec lint\` 并按 \`ft-spec\` 瘦身清理`);
          }
        } catch {
          // 忽略只读体检异常，不干扰升级结果。
        }
        try {
          const unarchived = countCompletedUnarchivedTasks(target);
          if (unarchived.count > 0) {
            console.log(`· 任务清理提示: 发现 ${unarchived.count} 个已完成未归档任务，可运行 \`ft task archive --completed\``);
          }
        } catch {
          // 忽略只读统计异常。
        }
        await showCommandCompletion("update", target, { passthrough: effectivePassthrough });
      }
    }
  }

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
  }
}
