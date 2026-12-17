/**
 * 1.0 同步与迁移引擎的 CLI 输出格式化与命令桥接适配器。
 *
 * 为什么抽离独立适配器：
 * M1 期间通过 `FLOWER_V1_SYNC=1` 让 `init`/`update`/`uninstall`/`status`/`enable`/`disable`
 * 走通真实 CLI 端到端验收而不破坏 0.6.14 现有回归测试；M2a 去上游后直接切为默认入口即可。
 */
import { PLATFORM_FLAGS } from "../../constants.js";
import { getDeveloper } from "../../lib/banner.js";
import {
  disableV1Project,
  enableV1Project,
  inspectV1Control,
} from "./control.js";
import {
  initProject,
  uninstallProject,
  updateProject,
} from "./engine.js";

/**
 * 判断当前进程是否启用 1.0 同步引擎内部验收通道。
 *
 * @param {NodeJS.ProcessEnv} [env] 环境变量
 * @returns {boolean} 是否启用
 */
export function isV1SyncEnabled(env = process.env) {
  return env.FLOWER_V1_SYNC === "1";
}

function extractPlatformFlags(passthrough = []) {
  return passthrough.filter((arg) => PLATFORM_FLAGS.includes(arg));
}

function printSection(output, title, items) {
  output.log(`\n${title} (${items.length}):`);
  if (items.length === 0) {
    output.log("  (无)");
    return;
  }
  for (const item of items) {
    output.log(`  - ${item}`);
  }
}

/**
 * 打印 1.0 升级 / 迁移的三栏透明预览或执行报告。
 *
 * @param {object} report `updateProject` 返回结果
 * @param {{log:(msg:string)=>void}} [output] 输出对象
 * @returns {void}
 */
export function printV1UpdateReport(report, output = console) {
  const modeLabel = report.status === "dry-run" ? "预览（零写盘）" : "完成";
  const migrateNote = report.migratedFrom ? ` (${report.migratedFrom} → ${report.version})` : ` (${report.version})`;
  output.log(`Flower Trellis 1.0 升级${modeLabel}${migrateNote}`);
  output.log(`  · 启用平台: ${report.platforms.join(", ")}`);
  if (report.previousVersion && report.previousVersion !== report.version) {
    const relTag = report.versionRelation ? ` [${report.versionRelation}]` : "";
    output.log(`  · 版本变化: ${report.previousVersion} → ${report.version}${relTag}`);
  }
  if (report.backupDir) {
    output.log(`  · 完整备份: ${report.backupDir}`);
  }

  printSection(output, "【新增 / 更新】", report.addedOrUpdated);
  printSection(output, "【自动清理】", report.deleted);

  const preservedLines = [
    ...report.preservedOrArchived.kept.map((p) => `原样保留: ${p}`),
    ...report.preservedOrArchived.archived.map(({ from, to }) => {
      const label = (from.startsWith(".trellis/workspace/") || from.startsWith(".trellis/.backup-flower/"))
        ? "历史归档"
        : "魔改归档";
      return `${label}: ${from} → ${to}`;
    }),
  ];
  printSection(output, "【原样保留 / 移入 .legacy-preserved/ 映射】", preservedLines);

  if (report.retiredPlugins.length > 0) {
    output.log(`\n· 已退役旧插件锁: ${report.retiredPlugins.join(", ")}`);
  }
  if (report.keptExternalPlugins.length > 0) {
    output.log(`· 已保留外部插件: ${report.keptExternalPlugins.join(", ")}`);
  }
  if (report.transferredCommonSkills.length > 0) {
    output.log(`· 已无缝续管内置可选垂直工具: ${report.transferredCommonSkills.join(", ")}`);
  }
  if (report.pluginHints.length > 0) {
    output.log(`· 可选技术栈插件提示: ${report.pluginHints.map((id) => `ftl plugin add ${id}`).join(" | ")}`);
  }
  for (const warning of report.warnings || []) {
    output.log(`· 警告: ${warning}`);
  }
}

/**
 * 通过 1.0 同步引擎执行 `init` 命令。
 *
 * @param {object} ctx CLI 上下文
 * @param {{log:(msg:string)=>void}} [output] 输出对象
 * @returns {object} 初始化报告
 */
export function runV1InitCommand(ctx, output = console) {
  const passthrough = ctx.passthrough || [];
  const dryRun = passthrough.includes("--dry-run");
  const platforms = extractPlatformFlags(passthrough);
  const developer = getDeveloper(passthrough, ctx.target);
  const report = initProject(ctx.target, { platforms, dryRun, developer });
  if (passthrough.includes("--json")) {
    output.log(JSON.stringify(report, null, 2));
  } else {
    output.log(`Flower Trellis ${report.version} init ${dryRun ? "预览" : "完成"} (${report.platforms.join(", ")})`);
    if (report.detectedPackages?.length > 0) {
      const pkgSummary = report.detectedPackages
        .map((pkg) => `${pkg.name}(${pkg.type === "submodule" ? "submodule" : "git"})`)
        .join(", ");
      output.log(`  · 自动探测多仓包 (${report.detectedPackages.length}): ${pkgSummary}`);
    }
    printSection(output, "【新增 / 更新】", report.addedOrUpdated);
    if (!dryRun) {
      output.log("\n· 下一步: 打开 Claude Code / Codex 后可直接说「初始化项目规范」，由 `ftl-spec` 从真实代码反推生成 `.trellis/spec/`");
    }
  }
  return report;
}

/**
 * 通过 1.0 同步与迁移引擎执行 `update` 命令。
 *
 * @param {object} ctx CLI 上下文
 * @param {{log:(msg:string)=>void}} [output] 输出对象
 * @returns {object} 升级报告
 */
export function runV1UpdateCommand(ctx, output = console) {
  const passthrough = ctx.passthrough || [];
  const dryRun = passthrough.includes("--dry-run");
  const force = passthrough.includes("--force") || passthrough.includes("-f");
  const platforms = extractPlatformFlags(passthrough);
  const report = updateProject(ctx.target, {
    dryRun,
    force,
    platforms,
    backupRetention: ctx.backupRetention,
  });
  if (passthrough.includes("--json")) {
    output.log(JSON.stringify(report, null, 2));
  } else {
    printV1UpdateReport(report, output);
  }
  return report;
}

/**
 * 通过 1.0 同步引擎执行 `uninstall` 命令。
 *
 * @param {object} ctx CLI 上下文
 * @param {{log:(msg:string)=>void}} [output] 输出对象
 * @returns {object} 卸载报告
 */
export function runV1UninstallCommand(ctx, output = console) {
  const passthrough = ctx.passthrough || [];
  const dryRun = passthrough.includes("--dry-run");
  const report = uninstallProject(ctx.target, { dryRun });
  if (passthrough.includes("--json")) {
    output.log(JSON.stringify(report, null, 2));
  } else {
    output.log(`Flower Trellis 1.0 uninstall ${dryRun ? "预览" : "完成"}`);
    printSection(output, "【自动清理】", report.deleted);
    printSection(output, "【保留用户资产】", report.preserved);
  }
  return report;
}

/**
 * 通过 1.0 极简开关执行 `status` / `enable` / `disable` 命令。
 *
 * @param {object} ctx CLI 上下文
 * @param {{command:"status"|"enable"|"disable",dryRun:boolean,force:boolean,json:boolean}} parsed 已解析参数
 * @param {{log:(msg:string)=>void}} [output] 输出对象
 * @returns {0|1|3} 退出码
 */
export function runV1ControlCommand(ctx, parsed, output = console) {
  const result = parsed.command === "status"
    ? inspectV1Control(ctx.target)
    : parsed.command === "disable"
      ? disableV1Project(ctx.target, { dryRun: parsed.dryRun, force: parsed.force })
      : enableV1Project(ctx.target, { dryRun: parsed.dryRun, force: parsed.force });
  if (parsed.json) {
    output.log(JSON.stringify(result, null, 2));
  } else if (parsed.command === "status") {
    output.log(`Flower Trellis 状态: ${result.status} (平台: ${result.platforms.join(", ") || "无"})`);
  } else {
    output.log(`Flower Trellis ${parsed.command} ${result.status}，入口变化 ${result.changed.length} 项`);
  }
  return 0;
}
