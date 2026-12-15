/**
 * `ft spec lint` 命令入口（确定性 Spec 健康体检，纯 Node.js 零外部依赖）。
 */
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  DEFAULT_SPEC_LINT_BUDGET,
  lintProjectSpecs,
} from "../core/runtime/spec-lint.js";

function printSpecHelp(output = console) {
  output.log(`flower-trellis spec — Spec 活规范确定性健康体检

用法:
  flower-trellis spec lint [--target <dir>] [--json] [--strict]
                           [--warn-lines <n>] [--error-lines <n>]
                           [--warn-bytes <n>] [--error-bytes <n>]

默认预算:
  提醒线 ${DEFAULT_SPEC_LINT_BUDGET.warnLines} 行 / ${DEFAULT_SPEC_LINT_BUDGET.warnBytes} B；红线 ${DEFAULT_SPEC_LINT_BUDGET.errorLines} 行 / ${DEFAULT_SPEC_LINT_BUDGET.errorBytes} B`);
}

function parsePositiveInt(raw, flag) {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${flag} 必须是正整数:${raw}`);
  }
  return num;
}

function parseSpecArgs(argv) {
  const sub = argv[0] && !argv[0].startsWith("-") ? argv[0] : null;
  let json = false;
  let strict = false;
  let warnLines;
  let errorLines;
  let warnBytes;
  let errorBytes;

  for (let i = sub ? 1 : 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") json = true;
    else if (token === "--strict") strict = true;
    else if (token === "--warn-lines") warnLines = parsePositiveInt(argv[++i], "--warn-lines");
    else if (token === "--error-lines") errorLines = parsePositiveInt(argv[++i], "--error-lines");
    else if (token === "--warn-bytes") warnBytes = parsePositiveInt(argv[++i], "--warn-bytes");
    else if (token === "--error-bytes") errorBytes = parsePositiveInt(argv[++i], "--error-bytes");
    else throw new Error(`未知 spec 参数:${token}`);
  }
  return { sub, json, strict, warnLines, errorLines, warnBytes, errorBytes };
}

/**
 * 执行 `ft spec` 子命令。
 *
 * @param {object} ctx `parseCliArgs()` 返回上下文
 * @param {{output?:{log:(msg:string)=>void,error:(msg:string)=>void}}} [options] 测试输出注入
 * @returns {Promise<number>} 进程退出码（0=通过，1=发现 error 或 strict 下发现 warn，2=参数错误）
 */
export async function spec(ctx, options = {}) {
  const output = options.output || console;
  const passthrough = ctx.passthrough || [];
  if (hasHelpFlag(passthrough) || passthrough.length === 0) {
    printSpecHelp(output);
    return 0;
  }

  let parsed;
  try {
    parsed = parseSpecArgs(passthrough);
  } catch (error) {
    output.error(`❌ ${error.message}`);
    return 2;
  }

  if (parsed.sub !== "lint") {
    output.error(`❌ 未知 spec 子命令:${parsed.sub || "(空)"}（当前支持: lint）`);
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
    for (const item of report.findings) {
      output.log(`  [${item.severity.toUpperCase()}] ${item.file}:${item.line} (${item.rule}) ${item.message}`);
    }
  }
  return report.ok ? 0 : 1;
}
