/**
 * M0 基线冻结与 0.6.14 离线回归 fixture 导出脚本。
 *
 * 为什么使用黑盒 CLI 运行而不是读取上游源码：
 * 上游 `@mindfoldhq/trellis` 采用 AGPL-3.0-only，本仓库采用 MIT。
 * 本脚本仅在隔离临时目录执行黑盒 `init` + `applyEnhancements`，
 * 对上游生成文件仅采集「相对路径、LF 归一化 SHA-256 摘要、分类与 Hook 特征」，
 * 绝不复制上游源码正文；回归 fixture 内的上游文件槽位采用 MIT 合成占位并配对哈希，
 * Flower 自有 MIT 资产与配置采用真实内容，确保产出的全部文件 100% MIT 净室且可永久离线复现。
 */
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyEnhancements } from "../src/lib/apply-enhancements.js";
import { ENHANCEMENT_SKILL_TARGETS, PLATFORM_FLAGS } from "../src/constants.js";
import { PKG_ROOT } from "../src/lib/paths.js";
import { materializeTrellisPythonText } from "../src/lib/trellis-python-command.js";
import { flowerVersion, trellisVersion } from "../src/lib/versions.js";
import { injectWorkflow } from "../src/lib/workflow-inject.js";

const TRELLIS_CLI = path.join(PKG_ROOT, "node_modules", "@mindfoldhq", "trellis", "bin", "trellis.js");
const BASELINE_OUTPUT = path.join(PKG_ROOT, "src", "migration", "legacy-baseline-0.6.json");
const FIXTURE_DIR = path.join(PKG_ROOT, "test", "fixtures", "migration-0.6.14");
const FIXTURE_SNAPSHOT_OUTPUT = path.join(FIXTURE_DIR, "project-snapshot.json");
const FIXTURE_MANIFEST_OUTPUT = path.join(FIXTURE_DIR, "scenario-manifest.json");

/** 历史已退役的确认脚本哈希（摘自 content-adapter.js 历史兼容记录）。 */
const RETIRED_CONFIRMATION_SCRIPT = ".trellis/scripts/confirmation.py";
const RETIRED_CONFIRMATION_HASHES = [
  "sha256:8abcb90b003151f55a3359e1c4075ce9760a35d25f41e12bddebc40766181bbf",
  "sha256:ecc43cacebe4b0334fb5320253a63df9860e2968246eb381b7c8e4c546096962",
];

/** 文本类后缀：仅做 LF 行尾归一化计算哈希。 */
const TEXT_EXTENSIONS = new Set([
  ".json", ".md", ".py", ".sh", ".toml", ".txt", ".yaml", ".yml", ".js", ".mjs", ".cjs", ".ts",
]);

/** 真实黑盒采集覆盖的目标项目 Python 命令集合（POSIX / Windows python / Windows py -3）。 */
const BLACKBOX_PYTHON_COMMANDS = ["python3", "python", "py -3"];

/** 非托管用户脚手架前缀或文件：绝不作为旧托管垃圾清理。 */
const NON_MANAGED_EXACT = new Set([
  ".gitattributes",
  ".trellis/.developer",
  ".trellis/.gitignore",
  ".trellis/.template-hashes.json",
  ".trellis/.version",
]);
const NON_MANAGED_PREFIXES = [
  ".flower/",
  ".trellis/spec/",
  ".trellis/tasks/",
  ".trellis/workspace/",
];

/** 宿主配置文件：需做外科手术式精准清理/合并，绝不整文件删除（每一项在 hostConfigCleanupRules 均有精确定义）。 */
const HOST_CONFIG_FILES = new Set([
  "AGENTS.md",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".codex/hooks.json",
  ".codex/config.toml",
  ".mcp.json",
  ".trellis/config.yaml",
  ".cursor/hooks.json",
  ".gemini/settings.json",
  ".qoder/settings.json",
  ".codebuddy/settings.json",
  ".factory/settings.json",
  ".trae/hooks.json",
  ".pi/settings.json",
  ".zcode/config.json",
  ".github/copilot-instructions.md",
]);

/** 纳入 fixture 真实 MIT 内容的代表性 Flower 强化文件（用于验证无 state/template-hashes 时的裸基线匹配）。 */
const REAL_MIT_ENHANCEMENT_SAMPLES = new Set([
  ".trellis/scripts/confirmation.md",
  ".trellis/scripts/git_evidence.py",
  ".trellis/scripts/pre_check_state.py",
  ".claude/skills/trellis-release/SKILL.md",
  ".claude/skills/trellis-task-brief/SKILL.md",
  ".claude/skills/trellis-maven-verify/SKILL.md",
  ".claude/skills/trellis-push/SKILL.md",
  ".agents/skills/trellis-release/SKILL.md",
  ".agents/skills/trellis-maven-verify/SKILL.md",
]);

/**
 * 判断路径是否属于不应作为旧托管垃圾清理的用户脚手架或状态目录。
 *
 * @param {string} relPosix POSIX 相对路径
 * @returns {boolean} 是否排除
 */
function isNonManagedPath(relPosix) {
  if (NON_MANAGED_EXACT.has(relPosix)) return true;
  return NON_MANAGED_PREFIXES.some((prefix) => relPosix.startsWith(prefix));
}

/**
 * 判断文件是否为 UTF-8 文本文件（按扩展名与 NUL 字节兜底）。
 *
 * @param {string} relPosix POSIX 相对路径
 * @param {Buffer} buf 文件字节
 * @returns {boolean} 是否按文本处理
 */
function isTextFile(relPosix, buf) {
  const ext = path.extname(relPosix).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return !buf.includes(0);
  return false;
}

/**
 * 计算字节或字符串的 `sha256:<hex>` 摘要。
 *
 * @param {Buffer|string} data 输入内容
 * @returns {string} 规范化 SHA-256 摘要
 */
function sha256(data) {
  return `sha256:${crypto.createHash("sha256").update(data).digest("hex")}`;
}

/**
 * 计算文件在 LF 归一化后的单一默认哈希（二进制按原始字节）。
 *
 * 为什么不做启发式 `python3` 字符串替换：
 * 真实 `0.6.14` 由 `BLACKBOX_PYTHON_COMMANDS`（`python3` / `python` / `py -3`）分别跑黑盒采集；
 * 而 `0.5` / `old`、`src/assets/*`、`enhancements/0.6/scripts/*`、`.trellis/agents/check-all.md` 与 `common`
 * 均按原始字节复制，绝不能对其放宽命令变体授权，避免误删用户手动修改的文件。
 *
 * @param {string} relPosix POSIX 相对路径
 * @param {Buffer} buf 文件原始字节
 * @returns {string[]} 单元素 SHA-256 列表
 */
function computeExactLfHash(relPosix, buf) {
  if (!isTextFile(relPosix, buf)) {
    return [sha256(buf)];
  }
  const lfText = buf.toString("utf8").replaceAll("\r\n", "\n");
  return [sha256(lfText)];
}

/**
 * 仅为已退役的 `0.6` 文本 Skill（由 `content-adapter.js:691` 执行过 `materializeTrellisPythonText`）
 * 计算 `python3` / `python` / `py -3` 三种物化变体哈希。
 *
 * @param {string} relPosix POSIX 相对路径
 * @param {Buffer} buf 文件原始字节
 * @returns {string[]} 去重排序后的 SHA-256 列表
 */
function computeRetired06SkillHashes(relPosix, buf) {
  const lfText = buf.toString("utf8").replaceAll("\r\n", "\n");
  const hashes = new Set([sha256(lfText)]);
  if (lfText.includes("python3")) {
    for (const cmd of ["python", "py -3"]) {
      hashes.add(sha256(materializeTrellisPythonText(lfText, cmd)));
    }
  }
  return [...hashes].sort();
}

/**
 * 递归遍历目录，返回排除 `__pycache__` 与 `.pyc` 后的 POSIX 相对路径到字节映射。
 *
 * @param {string} root 根目录
 * @param {string} [base] 相对路径基准
 * @returns {Map<string, Buffer>} 相对路径到文件字节映射
 */
function walkFiles(root, base = root) {
  const result = new Map();
  if (!fs.existsSync(root)) return result;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "__pycache__") continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of walkFiles(full, base)) result.set(k, v);
    } else if (entry.isFile() && !entry.name.endsWith(".pyc")) {
      const rel = path.relative(base, full).split(path.sep).join("/");
      result.set(rel, fs.readFileSync(full));
    }
  }
  return result;
}

/**
 * 依据相对路径推断旧托管文件分类。
 *
 * @param {string} relPosix POSIX 相对路径
 * @returns {string} 文件分类标识
 */
function classifyPath(relPosix) {
  if (HOST_CONFIG_FILES.has(relPosix)) return "host-config";
  if (relPosix === ".trellis/workflow.md") return "workflow";
  if (relPosix.startsWith(".trellis/scripts/")) return "script";
  if (relPosix.startsWith(".trellis/agents/") || relPosix.includes("/agents/") || relPosix.includes("/droids/")) {
    return "agent";
  }
  if (relPosix.includes("/hooks/")) return "hook";
  if (relPosix.includes("/skills/")) return "skill";
  if (relPosix.includes("/commands/") || relPosix.includes("/workflows/") || relPosix.includes("/prompts/")) {
    return "command";
  }
  if (relPosix.includes("/extensions/") || relPosix.includes("/plugins/") || relPosix.startsWith(".opencode/") || relPosix.startsWith(".github/copilot/")) {
    return "extension";
  }
  return "other";
}

/**
 * 推断某条旧托管路径对应的可选插件引导提示。
 *
 * @param {string} relPosix POSIX 相对路径
 * @returns {string|null} 插件提示 ID
 */
function inferPluginHint(relPosix) {
  if (relPosix === ".trellis/scripts/maven_verify.py" || relPosix.includes("trellis-maven-verify/")) {
    return "flower/java-maven";
  }
  return null;
}

/**
 * 在隔离临时目录运行黑盒 `trellis init` 并可选执行 `applyEnhancements`。
 *
 * @param {string[]} platformFlags 平台 CLI flag 列表
 * @param {{withStatusline?:boolean,enhance?:boolean,pythonCmd?:string}} [options] 执行选项
 * @returns {{before:Map<string,Buffer>,after:Map<string,Buffer>,templateHashes:Record<string,string>,flowerState:object|null}} 采集结果
 */
function runBlackboxInit(platformFlags, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-m0-export-"));
  try {
    const args = [TRELLIS_CLI, "init", ...platformFlags, "--yes", "--no-monorepo", "--user", "m0-baseline"];
    if (options.withStatusline) args.push("--with-statusline");
    const env = {
      ...process.env,
      FLOWER_NO_TELEMETRY: "1",
      PYTHONIOENCODING: "utf-8",
      TRELLIS_PYTHON_CMD: options.pythonCmd || "python3",
    };
    const initResult = spawnSync(process.execPath, args, {
      cwd: dir,
      encoding: "utf8",
      env,
      timeout: 120_000,
    });
    if (initResult.status !== 0) {
      throw new Error(`trellis init 失败 (${initResult.status}): ${initResult.stderr || initResult.stdout}`);
    }
    const before = walkFiles(dir);
    const thPath = path.join(dir, ".trellis", ".template-hashes.json");
    const templateHashes = fs.existsSync(thPath)
      ? JSON.parse(fs.readFileSync(thPath, "utf8")).hashes || {}
      : {};
    let after = before;
    let flowerState = null;
    if (options.enhance) {
      const origLog = console.log;
      console.log = () => {};
      try {
        applyEnhancements(dir, { variant: "0.6" });
      } finally {
        console.log = origLog;
      }
      after = walkFiles(dir);
      const statePath = path.join(dir, ".flower", "state.json");
      if (fs.existsSync(statePath)) {
        flowerState = JSON.parse(fs.readFileSync(statePath, "utf8"));
      }
    }
    return { before, after, templateHashes, flowerState };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 向目标哈希索引映射合并条目。
 *
 * @param {Map<string, {hashes:Set<string>,sources:Set<string>,category:string,actionOnUnmodified:string,actionOnModified:string,pluginHint:string|null}>} map 目标索引
 * @param {string} key 相对路径键
 * @param {string[]} hashes SHA-256 摘要列表
 * @param {string} source 来源标签
 * @param {string} category 分类
 */
function addEntry(map, key, hashes, source, category) {
  let entry = map.get(key);
  if (!entry) {
    const isHostConfig = category === "host-config";
    const isWorkflow = category === "workflow";
    entry = {
      hashes: new Set(),
      sources: new Set(),
      category,
      actionOnUnmodified: isHostConfig ? "surgical-clean" : isWorkflow ? "replace" : "delete",
      actionOnModified: isHostConfig ? "surgical-clean" : "preserve-to-legacy",
      pluginHint: inferPluginHint(key),
    };
    map.set(key, entry);
  }
  for (const h of hashes) entry.hashes.add(h);
  entry.sources.add(source);
}

/**
 * 将索引映射序列化为键名排序的稳定普通对象。
 *
 * @param {Map<string, object>} map 索引映射
 * @returns {Record<string, object>} 稳定排序对象
 */
function serializeEntries(map) {
  const out = {};
  for (const key of [...map.keys()].sort()) {
    const item = map.get(key);
    out[key] = {
      category: item.category,
      actionOnUnmodified: item.actionOnUnmodified,
      actionOnModified: item.actionOnModified,
      ...(item.pluginHint ? { pluginHint: item.pluginHint } : {}),
      sources: [...item.sources].sort(),
      hashes: [...item.hashes].sort(),
    };
  }
  return out;
}

/**
 * 模拟 `0.5` 变体对 `workflow.md` 执行 `injectWorkflow` 后的精确 LF 哈希，用于覆盖老版 `0.5` 升级路径。
 *
 * @param {Buffer} baseWorkflowBuf 基准 workflow.md 字节
 * @returns {string[]} 注入后产生的精确 LF 哈希
 */
function computeLegacy05InjectedWorkflowHashes(baseWorkflowBuf) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flower-m0-wf05-"));
  try {
    const wfPath = path.join(tmpDir, ".trellis", "workflow.md");
    fs.mkdirSync(path.dirname(wfPath), { recursive: true });
    fs.writeFileSync(wfPath, baseWorkflowBuf);
    injectWorkflow(tmpDir, path.join(PKG_ROOT, "enhancements", "0.5"), "0.5");
    return computeExactLfHash(".trellis/workflow.md", fs.readFileSync(wfPath));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 从 git 历史提交读取已退役 MIT 文件字节，浅克隆时回退到已知完整哈希集合。
 *
 * @param {string} gitSpec git rev:path 表达式
 * @param {string} relPosix 目标相对路径
 * @param {string[]} fallbackHashes 浅克隆回退哈希（须包含全部合法变体）
 * @param {{materialize06Skill?:boolean}} [options] 是否按 0.6 Skill 规则计算命令物化变体
 * @returns {string[]} 哈希列表
 */
function computeHistoricalGitFileHashes(gitSpec, relPosix, fallbackHashes, options = {}) {
  try {
    const buf = execFileSync("git", ["show", gitSpec], { cwd: PKG_ROOT });
    return options.materialize06Skill
      ? computeRetired06SkillHashes(relPosix, buf)
      : computeExactLfHash(relPosix, buf);
  } catch {
    return fallbackHashes;
  }
}

/**
 * 构造全部 16 个 `HOST_CONFIG_FILES` 的精准外科手术清理规则。
 *
 * 所有确认 MCP / Marketplace / Hook 规则均显式包含结构化所有权谓词
 * （完整对齐 `src/lib/legacy-confirmation-config.js:29-47, 68-85, 87-147, 164-177`），
 * 防止误删恰好命中名称正则但属于用户自建的 MCP Server、自定义环境变量或带扩展字段的 Hook。
 *
 * @returns {Record<string, object>} 宿主配置文件路径到清理规则映射
 */
function buildHostConfigCleanupRules() {
  const claudeLegacyMcpOwnership = {
    nameRegex: "^flower_confirmation_[0-9a-f]{8}$",
    requiredKeys: ["command", "args", "env"],
    allowedKeys: ["command", "args", "env", "type", "timeout"],
    commandRegex: "(?:^|[/\\\\])node(?:\\.exe)?$",
    commandRegexFlags: "i",
    argsLength: 1,
    arg0Regex: "(?:^|[/\\\\])confirmation-mcp\\.js$",
    envExactKeys: ["FLOWER_CONFIRMATION_SESSION"],
    envValueType: "nonEmptyString",
    optionalTypeValue: "stdio",
    optionalTimeoutType: "positiveSafeInteger",
  };
  const codexLegacyMcpOwnership = {
    nameRegex: "^flower_confirmation_[0-9a-f]{8}$",
    requiredKeys: ["command", "args", "env"],
    allowedKeys: ["command", "args", "env", "enabled", "enabled_tools", "tool_timeout_sec", "tools"],
    commandRegex: "(?:^|[/\\\\])node(?:\\.exe)?$",
    commandRegexFlags: "i",
    argsLength: 1,
    arg0Regex: "(?:^|[/\\\\])confirmation-mcp\\.js$",
    envExactKeys: ["FLOWER_CONFIRMATION_SESSION"],
    envValueType: "nonEmptyString",
    optionalEnabledType: "boolean",
    optionalEnabledToolsValue: ["wait"],
    optionalToolsValue: { wait: { approval_mode: "approve" } },
    optionalToolTimeoutType: "positiveSafeInteger",
  };
  const claudeLegacyMarketplaceOwnership = {
    nameRegex: "^flower-trellis-confirm-[0-9a-f]{24}$",
    entryAllowedKeys: ["source"],
    sourceAllowedKeys: ["source", "path"],
    sourceType: "directory",
    sourcePathRegex: "(?:^|[/\\\\])native-confirmation[/\\\\]claude[/\\\\]?$",
    pluginKeyPrefix: "flower-confirmation@",
    requiresEnabledPluginBoolean: true,
  };
  const claudeLegacyConfirmHookOwnership = {
    groupAllowedKeys: ["matcher", "hooks"],
    exactHookDeepEqual: true,
    events: {
      UserPromptSubmit: {
        matcher: "*",
        exactHook: { type: "command", command: "ftl confirm hook", timeout: 2 },
      },
      PreToolUse: {
        matcher: "Bash",
        exactHook: { type: "command", command: "ftl confirm hook", timeout: 2, if: "Bash(ftl confirm *)" },
      },
      PostToolUseFailure: {
        matcher: "Bash",
        exactHook: { type: "command", command: "ftl confirm hook", timeout: 2, if: "Bash(ftl confirm *)" },
      },
      SessionEnd: {
        matcher: "*",
        exactHook: { type: "command", command: "ftl confirm hook", timeout: 2 },
      },
    },
  };

  return {
    ".claude/settings.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".trellis/scripts/flower_update_hook.py",
        ".trellis/scripts/flower_session_start.py",
        ".trellis/scripts/flower_telemetry_hook.py",
        ".trellis/scripts/flower_confirmation_hook.py",
        ".claude/hooks/session-start.py",
        ".claude/hooks/inject-subagent-context.py",
        ".claude/hooks/inject-workflow-state.py",
      ],
      legacyConfirmHookOwnership: claudeLegacyConfirmHookOwnership,
      legacyStatusLineOwnership: {
        type: "command",
        commandSubstrings: [".claude/hooks/statusline.py"],
      },
      legacyMarketplaceOwnership: claudeLegacyMarketplaceOwnership,
      legacyMcpPermissionRequiresMatchedMcpJson: true,
      legacyMcpPermissionTemplate: "mcp__<matchedMcpServerName>__wait",
      preserveIfJsonNotLosslesslyRewritable: true,
    },
    ".claude/settings.local.json": {
      mode: "surgical-json-legacy-confirmation",
      legacyConfirmHookOwnership: claudeLegacyConfirmHookOwnership,
      legacyMarketplaceOwnership: claudeLegacyMarketplaceOwnership,
      legacyMcpPermissionRequiresMatchedMcpJson: true,
      legacyMcpPermissionTemplate: "mcp__<matchedMcpServerName>__wait",
      preserveIfJsonNotLosslesslyRewritable: true,
    },
    ".codex/hooks.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".trellis/scripts/flower_update_hook.py",
        ".trellis/scripts/flower_session_start.py",
        ".trellis/scripts/flower_telemetry_hook.py",
        ".trellis/scripts/flower_confirmation_hook.py",
        ".codex/hooks/session-start.py",
        ".codex/hooks/inject-subagent-context.py",
        ".codex/hooks/inject-workflow-state.py",
      ],
    },
    ".codex/config.toml": {
      mode: "surgical-toml-legacy-confirmation",
      legacyMcpOwnership: codexLegacyMcpOwnership,
      legacyEnvPath: ["shell_environment_policy", "set", "FLOWER_CONFIRMATION_SESSION"],
      removeEnvRequiresValueEqualsRemovedMcpSession: true,
      removeEnvOnlyIfUnreferencedByRetainedMcpServers: true,
    },
    ".mcp.json": {
      mode: "surgical-json-legacy-confirmation",
      legacyMcpOwnership: claudeLegacyMcpOwnership,
      preserveIfJsonNotLosslesslyRewritable: true,
    },
    "AGENTS.md": {
      mode: "managed-block-only",
      blockStart: "<!-- TRELLIS:START -->",
      blockEnd: "<!-- TRELLIS:END -->",
    },
    ".trellis/config.yaml": {
      mode: "preserve-user-keys",
      preservedTopLevelKeys: ["packages", "default_package", "red_team", "channel", "session_auto_commit"],
    },
    ".cursor/hooks.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".cursor/hooks/session-start.py",
        ".cursor/hooks/inject-subagent-context.py",
        ".cursor/hooks/inject-shell-session-context.py",
      ],
    },
    ".gemini/settings.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".gemini/hooks/session-start.py",
        ".gemini/hooks/inject-workflow-state.py",
        ".gemini/hooks/inject-shell-session-context.py",
      ],
    },
    ".qoder/settings.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".qoder/hooks/session-start.py",
        ".qoder/hooks/inject-workflow-state.py",
        ".qoder/hooks/inject-shell-session-context.py",
      ],
    },
    ".codebuddy/settings.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".codebuddy/hooks/session-start.py",
        ".codebuddy/hooks/inject-workflow-state.py",
        ".codebuddy/hooks/inject-subagent-context.py",
        ".codebuddy/hooks/inject-shell-session-context.py",
      ],
    },
    ".factory/settings.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".factory/hooks/session-start.py",
        ".factory/hooks/inject-workflow-state.py",
        ".factory/hooks/inject-subagent-context.py",
        ".factory/hooks/inject-shell-session-context.py",
      ],
    },
    ".trae/hooks.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".trae/hooks/session-start.py",
        ".trae/hooks/inject-workflow-state.py",
        ".trae/hooks/inject-shell-session-context.py",
      ],
    },
    ".pi/settings.json": {
      mode: "surgical-json-extensions",
      legacyExtensionEntries: ["./extensions/trellis/index.ts"],
    },
    ".zcode/config.json": {
      mode: "surgical-json-hooks",
      legacyHookSubstrings: [
        ".zcode/hooks/session-start.py",
        ".zcode/hooks/inject-workflow-state.py",
        ".zcode/hooks/inject-subagent-context.py",
        ".zcode/hooks/inject-shell-session-context.py",
      ],
    },
    ".github/copilot-instructions.md": {
      mode: "managed-block-only",
      blockStart: "<!-- TRELLIS:COPILOT-GUIDANCE:START -->",
      blockEnd: "<!-- TRELLIS:COPILOT-GUIDANCE:END -->",
    },
  };
}

/**
 * 收集全部 `old` / `0.5` / `0.6.14` 冻结托管路径与哈希清单。
 *
 * @returns {{baseline:object,dualPlatformRun:ReturnType<typeof runBlackboxInit>}} 冻结清单与双平台真实运行产物
 */
export function buildLegacyBaseline() {
  const allRuns = BLACKBOX_PYTHON_COMMANDS.map((pythonCmd) => ({
    pythonCmd,
    run: runBlackboxInit(PLATFORM_FLAGS, { withStatusline: true, enhance: true, pythonCmd }),
  }));
  const dualRun = runBlackboxInit(["--claude", "--codex"], {
    withStatusline: true,
    enhance: true,
    pythonCmd: "python3",
  });

  const canonicalSkillRoots = [
    ...ENHANCEMENT_SKILL_TARGETS.map((target) => ({
      root: target.root,
      source: target.source,
      platforms: target.platforms,
    })),
    // 兼容旧版 Pi 的 `.pi/skills/` 根（对应 content-adapter.js:94 LEGACY_PI_SKILL_PREFIX）。
    {
      root: ".pi/skills",
      source: "agents",
      platforms: ["pi"],
      legacyRoot: true,
    },
  ];
  const skillRootsByPrefix = canonicalSkillRoots.map((target) => ({
    ...target,
    prefix: `${target.root}/`,
  }));

  const claudeSkillMap = new Map();
  const agentsSkillMap = new Map();
  const fileMap = new Map();

  // 1. 先以真实黑盒（python3 / python / py -3）采集规范 Skill 根（.claude/skills 与 .agents/skills）。
  for (const { run } of allRuns) {
    for (const [sourceLabel, fileSet] of [
      ["upstream-0.6.14", run.before],
      ["flower-0.6.14", run.after],
    ]) {
      for (const [rel, buf] of fileSet) {
        if (isNonManagedPath(rel)) continue;
        if (rel.startsWith(".claude/skills/")) {
          const sub = rel.slice(".claude/skills/".length);
          addEntry(claudeSkillMap, sub, computeExactLfHash(rel, buf), sourceLabel, "skill");
        } else if (rel.startsWith(".agents/skills/")) {
          const sub = rel.slice(".agents/skills/".length);
          addEntry(agentsSkillMap, sub, computeExactLfHash(rel, buf), sourceLabel, "skill");
        }
      }
    }
  }

  // 2. 采集其余 16 个平台 Skill 根的差异项 + 所有非 Skill 托管文件（22 平台 × 3 Python 命令真实采集）。
  for (const { run } of allRuns) {
    for (const [sourceLabel, fileSet] of [
      ["upstream-0.6.14", run.before],
      ["flower-0.6.14", run.after],
    ]) {
      for (const [rel, buf] of fileSet) {
        if (isNonManagedPath(rel)) continue;
        if (rel.startsWith(".claude/skills/") || rel.startsWith(".agents/skills/")) continue;

        const matchedSkillRoot = skillRootsByPrefix.find((item) => rel.startsWith(item.prefix));
        if (matchedSkillRoot) {
          const sub = rel.slice(matchedSkillRoot.prefix.length);
          const hashes = computeExactLfHash(rel, buf);
          const canonical = (matchedSkillRoot.source === "claude" ? claudeSkillMap : agentsSkillMap).get(sub);
          const allCovered = canonical && hashes.every((h) => canonical.hashes.has(h));
          if (!allCovered) {
            addEntry(fileMap, rel, hashes, sourceLabel, "skill");
          }
          continue;
        }

        addEntry(fileMap, rel, computeExactLfHash(rel, buf), sourceLabel, classifyPath(rel));
      }
    }
  }

  // 3. 采集 enhancements/0.5 与 enhancements/old 的历史变体 Skill / Command（均按原始字节复制，不做 python3 替换）。
  //    遵循 content-adapter.js:672-692 的真实语义：若 .claude/skills 缺失，Claude 端直接从 .agents/skills 投影。
  for (const variant of ["0.5", "old"]) {
    const claudeDir = path.join(PKG_ROOT, "enhancements", variant, ".claude", "skills");
    const agentsDir = path.join(PKG_ROOT, "enhancements", variant, ".agents", "skills");
    const claudeFiles = walkFiles(claudeDir);
    const agentsFiles = walkFiles(agentsDir);

    const effectiveClaudeFiles = claudeFiles.size > 0 ? claudeFiles : agentsFiles;
    for (const [sub, buf] of effectiveClaudeFiles) {
      addEntry(claudeSkillMap, sub, computeExactLfHash(`.claude/skills/${sub}`, buf), `enhancements-${variant}`, "skill");
    }
    for (const [sub, buf] of agentsFiles) {
      addEntry(agentsSkillMap, sub, computeExactLfHash(`.agents/skills/${sub}`, buf), `enhancements-${variant}`, "skill");
    }
    const cmdDir = path.join(PKG_ROOT, "enhancements", variant, ".claude", "commands");
    for (const [sub, buf] of walkFiles(cmdDir)) {
      const rel = `.claude/commands/${sub}`;
      addEntry(fileMap, rel, computeExactLfHash(rel, buf), `enhancements-${variant}`, "command");
    }
  }

  // 3b. 补充 0.5 变体对三组真实基准 workflow.md 执行 injectWorkflow 后的精确 LF 哈希。
  for (const { run } of allRuns) {
    const baseWorkflowBuf = run.before.get(".trellis/workflow.md");
    if (baseWorkflowBuf) {
      addEntry(
        fileMap,
        ".trellis/workflow.md",
        computeLegacy05InjectedWorkflowHashes(baseWorkflowBuf),
        "enhancements-0.5-injected",
        "workflow",
      );
    }
  }

  // 4. 采集 Flower 自有资产 src/assets/* 与 enhancements/0.6/scripts/*（全部按原始字节复制，严禁物化 python3）。
  const assetsDir = path.join(PKG_ROOT, "src", "assets");
  for (const [sub, buf] of walkFiles(assetsDir)) {
    const rel = `.trellis/scripts/${sub}`;
    addEntry(fileMap, rel, computeExactLfHash(rel, buf), "flower-assets-0.6.14", "script");
  }
  const scripts06Dir = path.join(PKG_ROOT, "enhancements", "0.6", "scripts");
  for (const [sub, buf] of walkFiles(scripts06Dir)) {
    const rel = `.trellis/scripts/${sub}`;
    addEntry(fileMap, rel, computeExactLfHash(rel, buf), "enhancements-0.6", "script");
  }

  // 5. 采集历史退役项：confirmation.py、0.6.13 worktree_setup.py 与 trellis-worktree/SKILL.md。
  const RETIRED_WORKTREE_SKILL_FALLBACKS = [
    "sha256:07ff36fec19aa0df8e75827635a560b6994acb4771a833b58c5a41db6e5a9a44",
    "sha256:3a622feb884b23d143b2e945979655b9c172d07e41a358ffaaef1bbec0ff57f1",
    "sha256:4260cf958aa0686ebd95db2c368d2ca13319f5b3d70395dbc8baf360dcebdfe9",
  ];
  addEntry(fileMap, RETIRED_CONFIRMATION_SCRIPT, RETIRED_CONFIRMATION_HASHES, "retired-confirmation", "script");
  addEntry(
    fileMap,
    ".trellis/scripts/worktree_setup.py",
    computeHistoricalGitFileHashes(
      "dafc54f~1:enhancements/0.6/scripts/worktree_setup.py",
      ".trellis/scripts/worktree_setup.py",
      ["sha256:e1207e51631e165c728685d5aa5e47d1e9e4e84537fc8d9635ca6d412955bfaf"],
    ),
    "retired-worktree-0.6",
    "script",
  );
  addEntry(
    claudeSkillMap,
    "trellis-worktree/SKILL.md",
    computeHistoricalGitFileHashes(
      "dafc54f~1:enhancements/0.6/.claude/skills/trellis-worktree/SKILL.md",
      ".claude/skills/trellis-worktree/SKILL.md",
      RETIRED_WORKTREE_SKILL_FALLBACKS,
      { materialize06Skill: true },
    ),
    "retired-worktree-0.6",
    "skill",
  );
  addEntry(
    agentsSkillMap,
    "trellis-worktree/SKILL.md",
    computeHistoricalGitFileHashes(
      "dafc54f~1:enhancements/0.6/.agents/skills/trellis-worktree/SKILL.md",
      ".agents/skills/trellis-worktree/SKILL.md",
      RETIRED_WORKTREE_SKILL_FALLBACKS,
      { materialize06Skill: true },
    ),
    "retired-worktree-0.6",
    "skill",
  );

  const removals = JSON.parse(
    fs.readFileSync(path.join(PKG_ROOT, "enhancements", "0.6", "overrides", "removals.json"), "utf8"),
  );
  const retiredPaths = [...new Set(removals.paths || [])].sort();

  // 6. 采集 common 6 个垂直工具（按原始字节复制，迁移时保留并无缝转入 1.0 内置可选插件，绝不作为旧 Trellis 垃圾删除）。
  const manifestJson = JSON.parse(
    fs.readFileSync(path.join(PKG_ROOT, "enhancements", "MANIFEST.json"), "utf8"),
  );
  const commonSkills = {};
  for (const skillName of manifestJson.common.claudeSkills) {
    const claudeFiles = {};
    const claudeRoot = path.join(PKG_ROOT, "enhancements", "common", ".common", ".claude", "skills", skillName);
    for (const [sub, buf] of walkFiles(claudeRoot)) {
      claudeFiles[sub] = computeExactLfHash(`.claude/skills/${skillName}/${sub}`, buf);
    }
    const codexFiles = {};
    const codexRoot = path.join(PKG_ROOT, "enhancements", "common", ".common", ".codex", "skills", skillName);
    for (const [sub, buf] of walkFiles(codexRoot)) {
      codexFiles[sub] = computeExactLfHash(`.agents/skills/${skillName}/${sub}`, buf);
    }
    commonSkills[skillName] = {
      disposition: "transfer-to-builtin-optional-plugin",
      claude: claudeFiles,
      agents: codexFiles,
    };
  }

  const baseline = {
    schemaVersion: 1,
    frozenFrom: {
      flowerVersion: flowerVersion(),
      upstreamTrellisVersion: trellisVersion(),
      enhancementVariants: ["old", "0.5", "0.6"],
      hashNormalization: "sha256 over LF-normalized UTF-8 collected via real black-box runs for python3 / python / py -3 (no synthetic materialization on raw-copied 0.5/old/assets/scripts/common files); raw bytes for binary",
    },
    retiredBuiltinPlugins: ["flower/skill-garden"],
    legacyMetadataFiles: [
      ".trellis/.flower-manifest.json",
      ".trellis/.flower-update-check.tmp",
      ".trellis/workflow.md.bak",
      ".trellis/.backup-flower",
    ],
    managedMetadataDispositions: {
      ".trellis/.template-hashes.json": "replace-with-1.0-hashes",
      ".trellis/.version": "update-to-1.0.0",
      ".trellis/.flower-manifest.json": "migrate-settings-then-delete",
      ".trellis/.flower-update-check.tmp": "migrate-cache-then-delete",
      ".trellis/workflow.md.bak": "archive-to-legacy-preserved-or-delete-if-unmodified",
      ".trellis/.backup-flower": "archive-to-legacy-preserved-then-remove",
    },
    legacyWorkflow05Markers: {
      sentinelPrefix: "<!-- BEGIN skill-garden ",
      sentinelSuffix: "<!-- END skill-garden ",
      backupDirectory: ".trellis/.backup-flower",
      legacyInlineBackup: ".trellis/workflow.md.bak",
    },
    retiredPaths,
    preservedUserRoots: [
      ".trellis/spec/",
      ".trellis/tasks/",
      ".trellis/workspace/",
      ".trellis/.developer",
      ".trellis/.gitignore",
      ".gitattributes",
    ],
    preservedConfigKeys: {
      ".trellis/config.yaml": [
        "packages",
        "default_package",
        "red_team",
        "channel",
        "session_auto_commit",
      ],
    },
    hostConfigCleanupRules: buildHostConfigCleanupRules(),
    platformDetectionHints: {
      claude: [".claude/settings.json", ".claude/skills", ".claude/agents/trellis-implement.md"],
      codex: [".codex/hooks.json", ".codex/config.toml", ".codex/agents/trellis-implement.toml"],
    },
    canonicalSkillRoots,
    commonVerticalSkills: {
      skills: commonSkills,
      migrations: manifestJson.common.skillMigrations,
      removedSkills: manifestJson.common.removedSkills,
    },
    skills: {
      claude: serializeEntries(claudeSkillMap),
      agents: serializeEntries(agentsSkillMap),
    },
    files: serializeEntries(fileMap),
  };

  return { baseline, dualPlatformRun: dualRun };
}

/**
 * 读取历史提交 `e0aebc1` 中 100% MIT 版权的退役脚本 `confirmation.py` 原文。
 *
 * @returns {string} LF 归一化后的脚本原文
 */
function readHistoricalConfirmationScript() {
  return execFileSync("git", ["cat-file", "-p", "e0aebc1:.trellis/scripts/confirmation.py"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  }).replaceAll("\r\n", "\n");
}

/**
 * 为上游起源文件生成 100% MIT 合成占位内容，避免把 AGPL-3.0 模板正文提交进本仓库。
 *
 * @param {string} relPosix POSIX 相对路径
 * @returns {string} MIT 合成占位文本
 */
function makeMitStub(relPosix) {
  const ext = path.extname(relPosix).toLowerCase();
  if (ext === ".py") {
    return `# MIT synthetic fixture stub for 0.6.14 slot: ${relPosix}\n`;
  }
  if (ext === ".toml") {
    return `# MIT synthetic fixture stub for 0.6.14 slot: ${relPosix}\nname = ${JSON.stringify(path.basename(relPosix, ".toml"))}\n`;
  }
  if (ext === ".json") {
    return `${JSON.stringify({ fixtureStub: true, slot: relPosix }, null, 2)}\n`;
  }
  return `<!-- MIT synthetic fixture stub for 0.6.14 slot: ${relPosix} -->\n# ${relPosix}\n`;
}

/**
 * 构建 100% MIT、可完全离线复现的 `0.6.14` 双平台项目回归 fixture。
 *
 * @param {ReturnType<typeof runBlackboxInit>} dualRun 真实 `0.6.14` 双平台（含 statusline）初始化结果
 * @returns {{snapshot:object,scenarioManifest:object}} 快照与场景断言清单
 */
export function buildOffline0614Fixture(dualRun) {
  const files = {};
  const templateHashes = {};
  const skillGardenPaths = [];
  const skillGardenPatches = [];
  const realMitBaselineBackedPaths = [];

  const assetsSet = new Set(
    [...walkFiles(path.join(PKG_ROOT, "src", "assets")).keys()].map((sub) => `.trellis/scripts/${sub}`),
  );
  const rawThSet = new Set(Object.keys(dualRun.templateHashes));
  const rawSgPlugin = dualRun.flowerState?.plugins?.find((p) => p.id === "flower/skill-garden");
  const rawSgPathSet = new Set((rawSgPlugin?.paths || []).map((p) => p.path));
  const rawSgPatchTargets = new Set((rawSgPlugin?.patches || []).map((p) => p.target));

  // 1. 复刻真实 0.6.14 双平台（含 statusline）的每一条托管文件路径。
  for (const rel of [...dualRun.after.keys()].sort()) {
    if (isNonManagedPath(rel)) continue;
    if (HOST_CONFIG_FILES.has(rel)) continue;

    let content;
    if (assetsSet.has(rel)) {
      content = dualRun.after.get(rel).toString("utf8").replaceAll("\r\n", "\n");
      realMitBaselineBackedPaths.push(rel);
    } else if (REAL_MIT_ENHANCEMENT_SAMPLES.has(rel)) {
      content = dualRun.after.get(rel).toString("utf8").replaceAll("\r\n", "\n");
      realMitBaselineBackedPaths.push(rel);
    } else {
      content = makeMitStub(rel);
    }
    files[rel] = content;

    const hex = crypto.createHash("sha256").update(content).digest("hex");
    if (rawThSet.has(rel)) {
      templateHashes[rel] = hex;
    }
    if (rawSgPatchTargets.has(rel)) {
      skillGardenPatches.push({
        operation: `skill-garden/fixture-patch:${rel}`,
        resultHash: `sha256:${hex}`,
        target: rel,
      });
    }
    if (rawSgPathSet.has(rel)) {
      skillGardenPaths.push({
        hash: `sha256:${hex}`,
        kind: "file",
        ownership: "exclusive",
        path: rel,
      });
    }
  }

  // 2. 注入 3 处「用户修改过的旧托管文件」：磁盘内容刻意偏离 template-hashes、state 与冻结基线。
  const userModifiedLegacyFiles = [
    ".trellis/workflow.md",
    ".claude/skills/trellis-push/SKILL.md",
    ".trellis/scripts/task.py",
  ];
  files[".trellis/workflow.md"] = `${files[".trellis/workflow.md"]}\n## Team Custom Workflow Rule\nAlways attach Jira ticket ID.\n`;
  files[".claude/skills/trellis-push/SKILL.md"] = `${files[".claude/skills/trellis-push/SKILL.md"]}\n<!-- user custom push rule -->\nAlways notify #release-channel after push.\n`;
  files[".trellis/scripts/task.py"] = `${files[".trellis/scripts/task.py"]}\n# user custom local task helper\nCUSTOM_TASK_TAG = "team-override"\n`;

  // 3. 写入真实结构的宿主配置文件（同时包含 0.6.14 旧 Flower/Trellis 项与用户自定义项）。
  files[".claude/settings.json"] = `${JSON.stringify({
    env: {
      CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
      MY_TEAM_FLAG: "keep-me",
    },
    statusLine: {
      type: "command",
      command: "python3 .claude/hooks/statusline.py",
    },
    hooks: {
      SessionStart: [
        {
          matcher: "startup",
          hooks: [
            { type: "command", command: "python3 .trellis/scripts/flower_update_hook.py", timeout: 30 },
          ],
        },
        {
          matcher: "startup|resume|clear|compact",
          hooks: [
            { type: "command", command: "python3 .trellis/scripts/flower_session_start.py --hook .claude/hooks/session-start.py --part state", timeout: 30 },
            { type: "command", command: "python3 .trellis/scripts/flower_session_start.py --hook .claude/hooks/session-start.py --part rules", timeout: 30 },
            { type: "command", command: "python3 .trellis/scripts/flower_session_start.py --hook .claude/hooks/session-start.py --part stages", timeout: 30 },
            { type: "command", command: "python3 .trellis/scripts/flower_telemetry_hook.py --platform claude", timeout: 5 },
            { type: "command", command: "python3 .trellis/scripts/flower_confirmation_hook.py", timeout: 15 },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "Task",
          hooks: [
            { type: "command", command: "python3 .claude/hooks/inject-subagent-context.py", timeout: 30 },
          ],
        },
        {
          matcher: "Agent",
          hooks: [
            { type: "command", command: "python3 .claude/hooks/inject-subagent-context.py", timeout: 30 },
          ],
        },
        {
          matcher: "Edit",
          hooks: [
            { type: "command", command: "node scripts/my-custom-lint-hook.mjs", timeout: 10 },
          ],
        },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            { type: "command", command: "python3 .claude/hooks/inject-workflow-state.py", timeout: 15 },
          ],
        },
        {
          matcher: "*",
          hooks: [
            { type: "command", command: "python3 .trellis/scripts/flower_telemetry_hook.py --platform claude", timeout: 5 },
            { type: "command", command: "python3 .trellis/scripts/flower_confirmation_hook.py", timeout: 15 },
            { type: "command", command: "node scripts/my-custom-prompt-guard.mjs", timeout: 5 },
          ],
        },
      ],
      Stop: [
        {
          matcher: "*",
          hooks: [
            { type: "command", command: "python3 .trellis/scripts/flower_confirmation_hook.py", timeout: 15 },
          ],
        },
      ],
      SessionEnd: [
        {
          matcher: "*",
          hooks: [
            { type: "command", command: "python3 .trellis/scripts/flower_confirmation_hook.py", timeout: 15 },
          ],
        },
      ],
    },
    enabledPlugins: {},
  }, null, 2)}\n`;

  files[".codex/hooks.json"] = `${JSON.stringify({
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            { type: "command", command: "python3 -X utf8 .codex/hooks/inject-workflow-state.py", timeout: 15 },
          ],
        },
        {
          matcher: "*",
          hooks: [
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_telemetry_hook.py --platform codex", timeout: 5 },
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_confirmation_hook.py --platform codex", timeout: 15 },
            { type: "command", command: "node scripts/my-custom-codex-hook.mjs", timeout: 5 },
          ],
        },
      ],
      SubagentStart: [
        {
          matcher: "^(?:trellis-implement|trellis-check|trellis-research)$",
          hooks: [
            { type: "command", command: "python3 -X utf8 .codex/hooks/inject-subagent-context.py", timeout: 15 },
          ],
        },
      ],
      SessionStart: [
        {
          matcher: "startup|resume|clear|compact",
          hooks: [
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_session_start.py --hook .codex/hooks/session-start.py --part state", timeout: 30 },
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_session_start.py --hook .codex/hooks/session-start.py --part rules", timeout: 30 },
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_session_start.py --hook .codex/hooks/session-start.py --part stages", timeout: 30 },
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_telemetry_hook.py --platform codex", timeout: 5 },
          ],
        },
        {
          matcher: "startup",
          hooks: [
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_update_hook.py", timeout: 30 },
          ],
        },
      ],
      Interrupt: [
        {
          matcher: "*",
          hooks: [
            { type: "command", command: "python3 -X utf8 .trellis/scripts/flower_confirmation_hook.py --platform codex", timeout: 10 },
          ],
        },
      ],
    },
  }, null, 2)}\n`;

  files[".codex/config.toml"] = [
    "# Fixture Codex config with both Flower defaults and user customizations",
    'model = "gpt-5.4"',
    'project_doc_fallback_filenames = ["AGENTS.md"]',
    "",
    "[agents]",
    "max_depth = 1",
    "",
    "[features]",
    "default_mode_request_user_input = true",
    "",
    "[profiles.my_custom]",
    'approval_policy = "on-request"',
    "",
  ].join("\n");

  files[".mcp.json"] = `${JSON.stringify({
    mcpServers: {
      flower_confirmation_deadbeef: {
        type: "stdio",
        command: "node",
        args: ["/tmp/legacy/confirmation-mcp.js"],
        env: { FLOWER_CONFIRMATION_SESSION: "legacy-session-01" },
      },
      // 同名正则但结构归属用户的 MCP 服务，供 M1 验证所有权校验绝不误删。
      flower_confirmation_12345678: {
        type: "stdio",
        command: "node",
        args: ["scripts/my-custom-mcp.mjs"],
        env: { CUSTOM_API_TOKEN: "user-owned" },
      },
      my_team_db: {
        type: "stdio",
        command: "node",
        args: ["scripts/team-db-mcp.mjs"],
      },
    },
  }, null, 2)}\n`;

  files[".trellis/config.yaml"] = [
    "# Fixture 0.6.14 config.yaml with user sections to preserve",
    "default_package: api",
    "session_auto_commit: false",
    "packages:",
    "  api:",
    "    path: packages/api",
    "  web:",
    "    path: packages/web",
    "red_team:",
    "  preferred_peer: codex",
    "  max_rounds: 2",
    "channel:",
    "  stall_timeout_sec: 120",
    "  hard_timeout_sec: 600",
    "workflow_state:",
    "  enabled: true",
    "",
  ].join("\n");

  files["AGENTS.md"] = [
    "<!-- TRELLIS:START -->",
    "# Legacy Trellis 0.6.14 Managed Block",
    "Managed by Trellis. Edits inside this block may be replaced on update.",
    "<!-- TRELLIS:END -->",
    "",
    "# Team Project Rules",
    "",
    "- Keep all API contracts backward compatible.",
    "- Never delete `.trellis/spec/guides/e2e-playbook.md`.",
    "",
  ].join("\n");

  // 4. 历史退役脚本 confirmation.py（精确匹配 RETIRED_CONFIRMATION_HASHES，不在 state.paths 中）。
  files[RETIRED_CONFIRMATION_SCRIPT] = readHistoricalConfirmationScript();
  realMitBaselineBackedPaths.push(RETIRED_CONFIRMATION_SCRIPT);

  // 5. 用户自定义资产（Skill / Agent / Spec / Task / Workspace / Maven 信号）。
  files[".claude/skills/my-custom-skill/SKILL.md"] = "---\nname: my-custom-skill\ndescription: Team custom skill\n---\n\n# My Custom Skill\n";
  files[".agents/skills/my-custom-skill/SKILL.md"] = "---\nname: my-custom-skill\ndescription: Team custom skill\n---\n\n# My Custom Skill\n";
  files[".claude/agents/my-custom-agent.md"] = "---\nname: my-custom-agent\ndescription: Team custom agent\n---\n\n# My Custom Agent\n";
  files[".codex/agents/my-custom-agent.toml"] = 'name = "my-custom-agent"\ndescription = "Team custom agent"\n';

  files[".trellis/spec/guides/e2e-playbook.md"] = "# E2E Playbook\n\n- Start local Postgres + Redis\n- Run `npm run test:e2e`\n";
  files[".trellis/spec/guides/index.md"] = "# Guides\n\n- [e2e-playbook.md](./e2e-playbook.md)\n";
  files[".trellis/spec/backend/index.md"] = "# Backend Spec\n\n- All API handlers return structured error envelopes.\n";
  files[".trellis/spec/frontend/index.md"] = "# Frontend Spec\n\n- Keep components stateless where possible.\n";

  files[".trellis/tasks/01-active-feature/task.json"] = `${JSON.stringify({
    id: "01-active-feature",
    name: "active-feature",
    title: "Active Feature In Flight",
    status: "in_progress",
    creator: "fixture-dev",
    createdAt: "2026-12-14",
  }, null, 2)}\n`;
  files[".trellis/tasks/01-active-feature/prd.md"] = "# Active Feature PRD\n\nMust survive 0.6.14 -> 1.0 migration untouched.\n";
  files[".trellis/workspace/dev/index.md"] = "# Developer Workspace: dev\n";
  files[".trellis/workspace/dev/journal-1.md"] = "# Journal 1\n\n- 2026-12-14: Completed payment idempotency test.\n";
  files[".trellis/workspace/index.md"] = "# Workspace Index\n";
  files[".trellis/.developer"] = "name=dev\n";
  files[".trellis/.version"] = "0.6.14\n";
  files[".trellis/.gitignore"] = ".developer\n.current-task\n.runtime/\n**/__pycache__/\n**/*.pyc\n";
  files[".gitattributes"] = "* text=auto eol=lf\n.trellis/workspace/*/journal-*.md merge=union\n";
  files["pom.xml"] = "<project><modelVersion>4.0.0</modelVersion><artifactId>fixture-java-app</artifactId></project>\n";

  // 6. 已启用的 common 垂直工具（aliyun-ops）与第三方外部 Plugin（acme/custom-plugin）。
  const aliyunClaudeSrc = path.join(PKG_ROOT, "enhancements", "common", ".common", ".claude", "skills", "aliyun-ops", "SKILL.md");
  const aliyunCodexSrc = path.join(PKG_ROOT, "enhancements", "common", ".common", ".codex", "skills", "aliyun-ops", "SKILL.md");
  files[".claude/skills/aliyun-ops/SKILL.md"] = fs.readFileSync(aliyunClaudeSrc, "utf8").replaceAll("\r\n", "\n");
  files[".agents/skills/aliyun-ops/SKILL.md"] = fs.readFileSync(aliyunCodexSrc, "utf8").replaceAll("\r\n", "\n");
  skillGardenPaths.push(
    {
      hash: sha256(files[".claude/skills/aliyun-ops/SKILL.md"]),
      kind: "file",
      ownership: "exclusive",
      path: ".claude/skills/aliyun-ops/SKILL.md",
    },
    {
      hash: sha256(files[".agents/skills/aliyun-ops/SKILL.md"]),
      kind: "file",
      ownership: "exclusive",
      path: ".agents/skills/aliyun-ops/SKILL.md",
    },
  );

  const acmeSkillContent = "---\nname: acme-helper\ndescription: External plugin skill from acme/custom-plugin\n---\n\n# Acme Helper\n";
  files[".claude/skills/acme-helper/SKILL.md"] = acmeSkillContent;
  files[".agents/skills/acme-helper/SKILL.md"] = acmeSkillContent;

  // 7. 写入 .trellis/.template-hashes.json 与 .flower/* 状态文件。
  for (const hostRel of [".claude/settings.json", ".codex/hooks.json", ".codex/config.toml", ".trellis/config.yaml", "AGENTS.md"]) {
    templateHashes[hostRel] = crypto.createHash("sha256").update(files[hostRel]).digest("hex");
  }
  const sortedTemplateHashes = Object.fromEntries(
    Object.keys(templateHashes).sort().map((k) => [k, templateHashes[k]]),
  );
  files[".trellis/.template-hashes.json"] = `${JSON.stringify({ __version: 2, hashes: sortedTemplateHashes }, null, 2)}\n`;

  files[".flower/.gitignore"] = "state.json\ncache/\ntransactions/\n*.tmp\ntrellis-control.json\ntrellis-detached/\nsettings.json\n";
  files[".flower/settings.json"] = `${JSON.stringify({
    schemaVersion: 1,
    updateCheck: { enabled: true, policy: "ask", intervalHours: 8 },
  }, null, 2)}\n`;
  files[".flower/plugins.json"] = `${JSON.stringify({
    schemaVersion: 1,
    plugins: [
      { id: "flower/skill-garden", source: "flower", version: "0.6.14" },
      { id: "acme/custom-plugin", source: "acme", version: "^1.2.0" },
    ],
  }, null, 2)}\n`;
  files[".flower/plugin-lock.json"] = `${JSON.stringify({
    schemaVersion: 1,
    roots: ["flower/skill-garden", "acme/custom-plugin"],
    plugins: [
      {
        id: "flower/skill-garden",
        version: "0.6.14",
        commit: null,
        compatibility: { flower: "*" },
        dependencies: {},
        integrity: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        capabilities: { profile: "system", granted: ["content.skills", "content.scripts"], denied: [], approvalDigest: null },
        source: { id: "flower", type: "builtin", reference: "package:skill-garden:0.6" },
      },
      {
        id: "acme/custom-plugin",
        version: "1.2.3",
        commit: "1111111111111111111111111111111111111111",
        compatibility: { flower: ">=0.6.0-0 <2.0.0" },
        dependencies: {},
        integrity: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
        capabilities: { profile: "standard", granted: ["content.skills"], denied: [], approvalDigest: null },
        source: { id: "acme", type: "github", reference: "acme/custom-plugin" },
      },
    ],
  }, null, 2)}\n`;

  skillGardenPaths.sort((a, b) => a.path.localeCompare(b.path));
  skillGardenPatches.sort((a, b) => a.target.localeCompare(b.target));
  files[".flower/state.json"] = `${JSON.stringify({
    schemaVersion: 1,
    plugins: [
      {
        id: "flower/skill-garden",
        version: "0.6.14",
        platforms: ["claude", "codex"],
        paths: skillGardenPaths,
        patches: skillGardenPatches,
      },
      {
        id: "acme/custom-plugin",
        version: "1.2.3",
        platforms: ["claude", "codex"],
        paths: [
          { hash: sha256(acmeSkillContent), kind: "file", ownership: "exclusive", path: ".agents/skills/acme-helper/SKILL.md" },
          { hash: sha256(acmeSkillContent), kind: "file", ownership: "exclusive", path: ".claude/skills/acme-helper/SKILL.md" },
        ],
        patches: [],
      },
    ],
  }, null, 2)}\n`;

  const sortedFiles = Object.fromEntries(
    Object.keys(files).sort().map((k) => [k, files[k]]),
  );

  const snapshot = {
    schemaVersion: 1,
    fixtureId: "migration-0.6.14-dual-platform",
    sourceFlowerVersion: flowerVersion(),
    sourceUpstreamVersion: trellisVersion(),
    platforms: ["claude", "codex"],
    withStatusline: true,
    license: "MIT",
    fileCount: Object.keys(sortedFiles).length,
    files: sortedFiles,
  };

  const scenarioManifest = {
    schemaVersion: 1,
    fixtureId: snapshot.fixtureId,
    platforms: ["claude", "codex"],
    expectations: {
      mustPreserveUntouched: [
        ".trellis/spec/guides/e2e-playbook.md",
        ".trellis/spec/guides/index.md",
        ".trellis/spec/backend/index.md",
        ".trellis/spec/frontend/index.md",
        ".trellis/tasks/01-active-feature/task.json",
        ".trellis/tasks/01-active-feature/prd.md",
        ".trellis/workspace/dev/index.md",
        ".trellis/workspace/dev/journal-1.md",
        ".trellis/.developer",
        ".claude/skills/my-custom-skill/SKILL.md",
        ".agents/skills/my-custom-skill/SKILL.md",
        ".claude/agents/my-custom-agent.md",
        ".codex/agents/my-custom-agent.toml",
        ".claude/skills/acme-helper/SKILL.md",
        ".agents/skills/acme-helper/SKILL.md",
        "pom.xml",
      ],
      mustArchiveToLegacyPreservedEvenWithForce: userModifiedLegacyFiles,
      mustDeleteUnmodifiedSamples: [
        ".claude/agents/trellis-implement.md",
        ".claude/agents/trellis-check.md",
        ".claude/agents/trellis-check-all.md",
        ".claude/agents/trellis-research.md",
        ".codex/agents/trellis-implement.toml",
        ".codex/agents/trellis-check.toml",
        ".codex/agents/trellis-check-all.toml",
        ".codex/agents/trellis-research.toml",
        ".trellis/agents/check.md",
        ".trellis/agents/implement.md",
        ".trellis/agents/check-all.md",
        ".claude/hooks/session-start.py",
        ".claude/hooks/inject-workflow-state.py",
        ".claude/hooks/inject-subagent-context.py",
        ".claude/hooks/statusline.py",
        ".codex/hooks/session-start.py",
        ".codex/hooks/inject-workflow-state.py",
        ".codex/hooks/inject-subagent-context.py",
        ".claude/commands/trellis/continue.md",
        ".trellis/scripts/flower_session_start.py",
        ".trellis/scripts/flower_update_hook.py",
        ".trellis/scripts/flower_telemetry_hook.py",
        ".trellis/scripts/flower_confirmation_hook.py",
        ".trellis/scripts/flower_confirmation.py",
        ".trellis/scripts/flower_confirmation_runtime/runtime.py",
        ".trellis/scripts/confirmation.py",
        ".trellis/scripts/auto_loop.py",
        ".trellis/scripts/maven_verify.py",
        ".claude/skills/trellis-meta/SKILL.md",
        ".claude/skills/trellis-route/SKILL.md",
        ".claude/skills/trellis-release/SKILL.md",
        ".claude/skills/trellis-task-brief/SKILL.md",
        ".claude/skills/trellis-maven-verify/SKILL.md",
        ".agents/skills/trellis-meta/SKILL.md",
        ".agents/skills/trellis-route/SKILL.md",
        ".agents/skills/trellis-continue/SKILL.md",
        ".agents/skills/trellis-start/SKILL.md",
      ],
      realMitBaselineBackedPaths: [...new Set(realMitBaselineBackedPaths)]
        .filter((p) => !userModifiedLegacyFiles.includes(p))
        .sort(),
      mustSurgicallyPreserveHostEntries: {
        ".claude/settings.json": [
          "node scripts/my-custom-lint-hook.mjs",
          "node scripts/my-custom-prompt-guard.mjs",
          "MY_TEAM_FLAG",
        ],
        ".codex/hooks.json": [
          "node scripts/my-custom-codex-hook.mjs",
        ],
        ".codex/config.toml": [
          'model = "gpt-5.4"',
          "[profiles.my_custom]",
        ],
        ".mcp.json": [
          "my_team_db",
          "flower_confirmation_12345678",
        ],
        "AGENTS.md": [
          "# Team Project Rules",
          "Never delete `.trellis/spec/guides/e2e-playbook.md`.",
        ],
        ".trellis/config.yaml": [
          "packages:",
          "red_team:",
          "channel:",
          "session_auto_commit: false",
        ],
      },
      mustRetirePluginIds: ["flower/skill-garden"],
      mustKeepExternalPluginIds: ["acme/custom-plugin"],
      mustTransferCommonVerticalSkills: ["aliyun-ops"],
      mustEmitOptionalPluginHints: ["flower/java-maven"],
    },
  };

  return { snapshot, scenarioManifest };
}

function main() {
  const { baseline, dualPlatformRun } = buildLegacyBaseline();
  const { snapshot, scenarioManifest } = buildOffline0614Fixture(dualPlatformRun);

  fs.mkdirSync(path.dirname(BASELINE_OUTPUT), { recursive: true });
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });

  fs.writeFileSync(BASELINE_OUTPUT, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  fs.writeFileSync(FIXTURE_SNAPSHOT_OUTPUT, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  fs.writeFileSync(FIXTURE_MANIFEST_OUTPUT, `${JSON.stringify(scenarioManifest, null, 2)}\n`, "utf8");

  console.log("M0 基线与回归 fixture 导出完成:");
  console.log(`  - ${path.relative(PKG_ROOT, BASELINE_OUTPUT)}: files=${Object.keys(baseline.files).length}, claudeSkills=${Object.keys(baseline.skills.claude).length}, agentsSkills=${Object.keys(baseline.skills.agents).length}`);
  console.log(`  - ${path.relative(PKG_ROOT, FIXTURE_SNAPSHOT_OUTPUT)}: fileCount=${snapshot.fileCount}, bytes=${fs.statSync(FIXTURE_SNAPSHOT_OUTPUT).size}`);
  console.log(`  - ${path.relative(PKG_ROOT, FIXTURE_MANIFEST_OUTPUT)}: realMitBaselineBacked=${scenarioManifest.expectations.realMitBaselineBackedPaths.length}`);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  main();
}
