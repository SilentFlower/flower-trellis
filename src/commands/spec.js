/**
 * `ftl spec` 命令入口（`lint` 健康体检 + `find`/`route` 活规范与 SOP 发现，纯 Node.js 零外部依赖）。
 */
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  DEFAULT_SPEC_FIND_LIMIT,
  MAX_SPEC_FIND_LIMIT,
  findProjectSpecs,
  formatSpecFindMarkdown,
} from "../core/runtime/spec-find.js";
import {
  DEFAULT_SPEC_LINT_BUDGET,
  lintProjectSpecs,
} from "../core/runtime/spec-lint.js";

function printSpecHelp(output = console) {
  output.log(`flower-trellis spec — Spec 活规范发现与确定性健康体检

用法:
  flower-trellis spec find "<关键词>" [--files <p1,p2>] [--limit <n>] [--target <dir>] [--json]
  flower-trellis spec route "<关键词>" [--files <p1,p2>] [--limit <n>] [--target <dir>] [--json]
  flower-trellis spec lint [--target <dir>] [--json] [--strict]
                           [--warn-lines <n>] [--error-lines <n>]
                           [--warn-bytes <n>] [--error-bytes <n>]

说明:
  find / route  按动作关键词（中英文）或文件路径命中相关 SOP/规范，并给出全文或章节加载计划（默认 limit=${DEFAULT_SPEC_FIND_LIMIT}）
  lint          确定性巡检死链、死路径、体积预算、静态目录树与 applies_to 漂移
                （默认提醒线 ${DEFAULT_SPEC_LINT_BUDGET.warnLines} 行 / ${DEFAULT_SPEC_LINT_BUDGET.warnBytes} B；红线 ${DEFAULT_SPEC_LINT_BUDGET.errorLines} 行 / ${DEFAULT_SPEC_LINT_BUDGET.errorBytes} B）`);
}

function parsePositiveInt(raw, flag, max = Number.MAX_SAFE_INTEGER) {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0 || num > max) {
    throw new Error(`${flag} 必须是 1..${max} 之间的正整数:${raw}`);
  }
  return num;
}

function parseLintArgs(argv) {
  let json = false;
  let strict = false;
  let warnLines;
  let errorLines;
  let warnBytes;
  let errorBytes;

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") json = true;
    else if (token === "--strict") strict = true;
    else if (token === "--warn-lines") warnLines = parsePositiveInt(argv[++i], "--warn-lines");
    else if (token === "--error-lines") errorLines = parsePositiveInt(argv[++i], "--error-lines");
    else if (token === "--warn-bytes") warnBytes = parsePositiveInt(argv[++i], "--warn-bytes");
    else if (token === "--error-bytes") errorBytes = parsePositiveInt(argv[++i], "--error-bytes");
    else throw new Error(`未知 spec lint 参数:${token}`);
  }
  return { json, strict, warnLines, errorLines, warnBytes, errorBytes };
}

function parseFindArgs(argv) {
  let json = false;
  let limit = DEFAULT_SPEC_FIND_LIMIT;
  const files = [];
  const queryParts = [];

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") {
      json = true;
    } else if (token === "--limit") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) throw new Error("--limit 需要提供正整数");
      limit = parsePositiveInt(value, "--limit", MAX_SPEC_FIND_LIMIT);
    } else if (token === "--files" || token === "--file") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) throw new Error(`${token} 需要提供文件路径`);
      files.push(...value.split(",").map((item) => item.trim()).filter(Boolean));
    } else if (token.startsWith("-")) {
      throw new Error(`未知 spec find 参数:${token}`);
    } else {
      queryParts.push(token);
    }
  }

  const query = queryParts.join(" ").trim();
  if (!query && files.length === 0) {
    throw new Error("spec find 需要提供查询关键词或 --files <路径>");
  }
  return { json, limit, files, query };
}

/**
 * 执行 `ftl spec` 子命令。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @param {{output?:{log:(msg:string)=>void,error:(msg:string)=>void}}} [options] 测试输出注入
 * @returns {Promise<number>} 进程退出码（0=通过，1=lint 发现违规，2=参数错误）
 */
export async function spec(ctx, options = {}) {
  const output = options.output || console;
  const passthrough = ctx.passthrough || [];
  if (hasHelpFlag(passthrough) || passthrough.length === 0) {
    printSpecHelp(output);
    return 0;
  }

  const sub = passthrough[0] && !passthrough[0].startsWith("-") ? passthrough[0] : null;
  if (sub === "find" || sub === "route") {
    let parsed;
    try {
      parsed = parseFindArgs(passthrough);
    } catch (error) {
      output.error(`❌ ${error.message}`);
      return 2;
    }
    const result = findProjectSpecs(ctx.target, {
      query: parsed.query,
      files: parsed.files,
      limit: parsed.limit,
    });
    if (parsed.json) {
      output.log(JSON.stringify(result, null, 2));
    } else {
      output.log(formatSpecFindMarkdown(result));
    }
    return 0;
  }

  if (sub !== "lint") {
    output.error(`❌ 未知 spec 子命令:${sub || "(空)"}（当前支持: find, route, lint）`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseLintArgs(passthrough);
  } catch (error) {
    output.error(`❌ ${error.message}`);
    return 2;
  }

  const report = lintProjectSpecs(ctx.target, {
    warnLines: parsed.warnLines,
    errorLines: parsed.errorLines,
    warnBytes: parsed.warnBytes,
    errorBytes: parsed.errorBytes,
    strict: parsed.strict,
  });

  if (parsed.json) {
    output.log(JSON.stringify(report, null, 2));
  } else if (!report.specRootExists) {
    output.log("未找到 .trellis/spec/ 目录，无需体检。");
  } else {
    output.log(
      `Spec 健康体检: 扫描 ${report.scannedFiles} 份文档（${(report.totalBytes / 1024).toFixed(1)} KB），`
      + `error=${report.errors}，warn=${report.warnings}`,
    );
    if (report.skippedPackages?.length > 0) {
      const skippedText = report.skippedPackages
        .map((pkg) => (pkg.name === pkg.path ? pkg.name : `${pkg.name}(${pkg.path})`))
        .join(", ");
      output.log(`  [INFO] 以下声明包尚未检出，已跳过对应包内源码路径核验: ${skippedText}`);
    }
    for (const item of report.findings) {
      output.log(`  [${item.severity.toUpperCase()}] ${item.file}:${item.line} (${item.rule}) ${item.message}`);
    }
  }
  return report.ok ? 0 : 1;
}
