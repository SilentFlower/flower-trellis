import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import { DEFAULT_UPDATE_BACKUP_RETENTION, LEGACY_SKILL_GARDEN_PLUGIN_ID } from "./constants.js";
import { parseCliArgs } from "./lib/cli-args.js";
import { readManifest } from "./lib/manifest.js";
import { flowerVersion } from "./lib/versions.js";
import { ProjectStore } from "./plugin/state/project-store.js";

/**
 * flower-trellis 1.0 CLI 主入口（100% MIT 净室、零上游依赖、零 node-pty）。
 */

const CONTROL_COMMANDS = new Set(["status", "enable", "disable"]);

function versionLine(label, version, options = {}) {
  const prefix = options.indent ? "  " : "";
  const labelWidth = options.indent ? 14 : 16;
  const paddedLabel = label.padEnd(labelWidth);
  const styledLabel = options.muted ? chalk.gray(paddedLabel) : chalk.hex("#ff6fb5").bold(paddedLabel);
  return `${prefix}${styledLabel}${version}`;
}

/**
 * 打印 CLI 与当前工作目录的项目版本信息。
 *
 * @param {string} cwd 当前工作目录
 */
function printVersion(cwd) {
  console.log(versionLine("flower-trellis", flowerVersion()));

  const projectRows = [];
  try {
    const versionFile = path.join(cwd, ".trellis", ".version");
    const projectTrellis = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, "utf8").trim() : null;
    const lockedSkillGarden = new ProjectStore(cwd).readLock()?.plugins
      .find(({ id }) => id === LEGACY_SKILL_GARDEN_PLUGIN_ID);
    const mf = readManifest(cwd);
    const legacyFlower = (typeof lockedSkillGarden?.version === "string" ? lockedSkillGarden.version.trim() : "")
      || (typeof mf?.flowerVersion === "string" ? mf.flowerVersion.trim() : "")
      || null;
    const isV1Project = Boolean(projectTrellis && Number.parseInt(projectTrellis.split(".")[0], 10) >= 1);

    // 1.0 项目已收口为单一版本号；仅待迁移的 0.5/0.6 项目或存在版本差异时才同时展示 flower 与 .trellis。
    if (legacyFlower && (!isV1Project || legacyFlower !== projectTrellis)) {
      projectRows.push(["flower", legacyFlower]);
    }
    if (projectTrellis) {
      projectRows.push([".trellis", projectTrellis]);
    }
  } catch {
    // 版本读取失败不影响 -v 输出。
  }

  if (projectRows.length) {
    console.log("");
    console.log(chalk.gray("project"));
    for (const [label, version] of projectRows) {
      console.log(versionLine(label, version, { indent: true, muted: true }));
    }
  }
}

function printHelp() {
  console.log(`flower-trellis (ftl) — 轻量高杠杆、100% MIT 净室 AI 工程协作框架

用法:
  ftl [init] [--claude] [--codex] [--target <dir>]       初始化 1.0 精简工程框架
  ftl update [--dry-run] [--force] [--target <dir>]      升级项目（自动执行 0.6→1.0 事务迁移）
  ftl uninstall [--dry-run] [--target <dir>]             干净卸载受管资产
  ftl status | enable | disable [--target <dir>]         项目级极简开关
  ftl hook <session-start|telemetry>                     无 Python 宿主 Hook 运行时
  ftl task <new|list|current|switch|clear|complete|archive> 极简任务目录与自动归档管理
  ftl spec <find|lint> [args]                            Spec 活规范发现（SOP 路由）与确定性体检
  ftl channel <setup|doctor|run|ls|attach|read|send|open> herdr-core (hc) 持久终端与协作通道
  ftl red-team <start|list|status|wait|send|recover|stop> 物理只读跨端技术红队审查
  ftl loop <start|next|status|red-team|commit|fail|stop> 极简显式 DAG 任务循环与本地提交
  ftl mem <search|sessions|show|recent|note>             跨会话记忆检索与决策记录
  ftl plugin [add|update|remove|list|verify|...]         可选内置与外部 Plugin 管理
  ftl skill [--target <dir>]                             交互管理内置可选垂直工具技能
  ftl self-check --json [--manual] [--target <dir>]      输出启动更新检查 JSON
  ftl self-update --target <dir> --yes                   自更新 CLI + 同步项目
  ftl update-all --root <dir> --target <dir>             批量发现并更新多个项目
  ftl update-check <get|set|disable|enable|...>          管理启动更新策略
  ftl telemetry <status|enable|disable>                  管理匿名安装遥测

通用选项:
  --target <dir>              指定目标项目目录（默认当前目录）
  --backup-retention <n>      保留最近 n 份升级备份(默认 ${DEFAULT_UPDATE_BACKUP_RETENTION},0=不清理)
  --no-update-check           跳过版本检查
  -v, --version               显示版本号
  -h, --help                  显示帮助`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "-v" || argv[0] === "--version") {
    printVersion(process.cwd());
    return;
  }
  if (argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    printHelp();
    return;
  }

  // 1.0 原生子命令直接消费原始 argv.slice(1)，避免 --force/--target 等被旧 parseCliArgs 干扰。
  if (argv[0] === "channel") {
    const { channel } = await import("./commands/channel.js");
    await channel(argv.slice(1));
    return;
  }
  if (argv[0] === "red-team") {
    const { redTeam } = await import("./commands/red-team.js");
    await redTeam(argv.slice(1));
    return;
  }
  if (argv[0] === "loop") {
    const { loop } = await import("./commands/loop.js");
    await loop(argv.slice(1));
    return;
  }
  if (argv[0] === "mem") {
    const { mem } = await import("./commands/mem.js");
    await mem(argv.slice(1));
    return;
  }

  const { command, ctx } = parseCliArgs(argv);
  const cmd = command || "init";
  process.on("SIGINT", () => process.exit(130));

  if (ctx.enhanceOnly && !ctx.enhance) {
    console.error("❌ --enhance-only 与 --no-enhance 互斥");
    process.exit(2);
  }

  try {
    if (cmd === "init") {
      const { init } = await import("./commands/init.js");
      await init(ctx);
    } else if (cmd === "update") {
      const { update } = await import("./commands/update.js");
      await update(ctx);
    } else if (cmd === "uninstall") {
      const { uninstall } = await import("./commands/uninstall.js");
      await uninstall(ctx);
    } else if (cmd === "trellis" || CONTROL_COMMANDS.has(cmd)) {
      const { trellis } = await import("./commands/trellis.js");
      const controlCtx = cmd === "trellis"
        ? ctx
        : { ...ctx, passthrough: [cmd, ...ctx.passthrough] };
      const code = await trellis(controlCtx);
      if (code !== 0) process.exitCode = code;
    } else if (cmd === "hook") {
      const { hook } = await import("./commands/hook.js");
      const code = await hook(ctx);
      if (code !== 0) process.exitCode = code;
    } else if (cmd === "task") {
      const { task } = await import("./commands/task.js");
      const code = await task(ctx);
      if (code !== 0) process.exitCode = code;
    } else if (cmd === "spec") {
      const { spec } = await import("./commands/spec.js");
      const code = await spec(ctx);
      if (code !== 0) process.exitCode = code;
    } else if (cmd === "self-check") {
      const { selfCheck } = await import("./commands/self-check.js");
      await selfCheck(ctx);
    } else if (cmd === "self-update") {
      const { selfUpdate } = await import("./commands/self-update.js");
      await selfUpdate(ctx);
    } else if (cmd === "update-all") {
      const { updateAll } = await import("./commands/update-all.js");
      const code = await updateAll(ctx);
      if (code !== 0) process.exitCode = code;
    } else if (cmd === "update-check") {
      const { updateCheck } = await import("./commands/update-check.js");
      await updateCheck(ctx);
    } else if (cmd === "telemetry") {
      const { telemetry } = await import("./commands/telemetry.js");
      await telemetry(ctx);
    } else if (cmd === "skill") {
      const { skill } = await import("./commands/skill.js");
      await skill(ctx);
    } else if (cmd === "plugin") {
      const { plugin } = await import("./commands/plugin.js");
      const code = await plugin(ctx);
      if (code !== 0) process.exitCode = code;
    } else if (cmd === "worktree") {
      console.error("flower-trellis worktree 已下线：请直接使用原生 git worktree 或 Claude/Codex 宿主内置 worktree。");
      process.exitCode = 1;
    } else {
      console.error(`❌ 未知命令:${cmd}（运行 ftl --help 查看可用命令）`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`❌ ${err.message}`);
    if (process.env.DEBUG || process.env.FLOWER_DEBUG) console.error(err.stack);
    process.exit(1);
  }
}

main();
