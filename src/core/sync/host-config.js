/**
 * 1.0 宿主配置文件外科手术式清理与极简 `ftl hook` 写入器。
 *
 * 设计要点：
 * 1. 所有规划函数均为纯只读（零写盘），返回精确 `nextContent` 与变更清单，供 `--dry-run` 与事务快照使用；
 * 2. 清理旧 Hook / MCP / Marketplace / TOML 时校验实用归属特征，保留用户自配 Hook、MCP、环境变量与 AGENTS 块外正文；
 * 3. `.claude/settings.json` 与 `.codex/hooks.json` 仅挂 2 条极简 `ftl hook` 命令，零 Python 依赖，并避开 Windows PowerShell 内置 `ft` = `Format-Table` 别名冲突。
 */
import fs from "node:fs";
import { parse as parseToml } from "smol-toml";
import {
  applyTomlDefaultBoolean,
  keyPath,
  parseTomlSectionHeader,
  scanTomlStatements,
} from "../../lib/toml-default-adapter.js";
import { hashFileBuffer, resolveSafeProjectPath } from "./hash.js";
import { loadLegacyBaseline } from "./managed-scopes.js";

const V1_HOOK_MATCHER = "startup|resume|clear|compact";
const DEFAULT_CODEX_CONFIG_TOML = [
  "# Project-scoped Codex defaults for Flower Trellis.",
  "# Keep AGENTS.md as the primary project instruction file.",
  'project_doc_fallback_filenames = ["AGENTS.md"]',
  "",
  "[features]",
  "default_mode_request_user_input = true",
  "",
].join("\n");

/** 1.0 宿主 Hook 命令定义（统一使用 `ftl` 避开 Windows PowerShell 内置 `ft` = `Format-Table` 别名冲突）。 */
export const V1_HOST_HOOK_COMMANDS = Object.freeze({
  claude: Object.freeze([
    Object.freeze({ type: "command", command: "ftl hook session-start --platform claude", timeout: 10 }),
    Object.freeze({ type: "command", command: "ftl hook telemetry --platform claude", timeout: 5 }),
  ]),
  codex: Object.freeze([
    Object.freeze({ type: "command", command: "ftl hook session-start --platform codex", timeout: 10 }),
    Object.freeze({ type: "command", command: "ftl hook telemetry --platform codex", timeout: 5 }),
  ]),
});

/** 早期 1.0 预发布版曾写入的 `ft hook` 精确整命令（升级与卸载时自动兼容替换/摘除）。 */
const LEGACY_V1_FT_HOOK_COMMANDS = Object.freeze([
  "ft hook session-start --platform claude",
  "ft hook telemetry --platform claude",
  "ft hook session-start --platform codex",
  "ft hook telemetry --platform codex",
]);
const LEGACY_V1_FT_HOOK_SET = new Set(LEGACY_V1_FT_HOOK_COMMANDS);

/** 1.0 宿主 Hook 精确整命令白名单（避免误删用户拼接命令如 `ftl hook ... && custom` 或 `ft hook ... && custom`）。 */
const V1_EXACT_HOOK_COMMANDS = new Set([
  ...Object.values(V1_HOST_HOOK_COMMANDS).flatMap((list) => list.map((item) => item.command)),
  ...LEGACY_V1_FT_HOOK_COMMANDS,
]);

const EXTRA_LEGACY_HOST_FILES = [
  ".cursor/hooks.json",
  ".gemini/settings.json",
  ".qoder/settings.json",
  ".codebuddy/settings.json",
  ".factory/settings.json",
  ".trae/hooks.json",
  ".pi/settings.json",
  ".zcode/config.json",
  ".github/copilot-instructions.md",
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isManagedV1HookEntry(hook) {
  return (
    isPlainObject(hook)
    && hook.type === "command"
    && typeof hook.command === "string"
    && V1_EXACT_HOOK_COMMANDS.has(hook.command)
  );
}

/**
 * 校验一条 MCP Server 配置是否属于已退役的旧 Flower 确认服务。
 *
 * @param {string} name MCP 服务名
 * @param {unknown} entry MCP 服务配置对象
 * @param {{nameRegex:string,arg0Suffix:string,envKey:string}|undefined} rule 冻结基线中的 `legacyMcp` 规则
 * @returns {boolean} 是否匹配旧确认服务
 */
export function matchesLegacyMcp(name, entry, rule) {
  if (!rule || !isPlainObject(entry)) return false;
  if (!new RegExp(rule.nameRegex).test(name)) return false;
  const suffixRe = new RegExp(`(?:^|[/\\\\])${rule.arg0Suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  const hasConfirmScript = Array.isArray(entry.args)
    && entry.args.some((arg) => typeof arg === "string" && suffixRe.test(arg));
  const sessionVal = entry.env?.[rule.envKey];
  return hasConfirmScript && typeof sessionVal === "string" && sessionVal.length > 0;
}

/**
 * 清理 JSON `hooks` 对象中命中旧脚本子串、旧确认命令或 1.0 自有 Hook 的条目，自动剪除被清空的 group 与事件键。
 *
 * @param {object} config 可变 JSON 配置对象
 * @param {{legacyHookSubstrings?:string[],legacyConfirmHookCommand?:string,stripV1Hooks?:boolean}} options 清理选项
 * @param {string[]} removed 被移除项记录
 * @returns {void}
 */
function cleanJsonHooksObject(config, options, removed) {
  if (!isPlainObject(config.hooks)) return;
  // 兼容 ZCode 的 `hooks.events.<EventName>` 嵌套结构与常规平台的 `hooks.<EventName>` 结构。
  const hookMap = isPlainObject(config.hooks.events) ? config.hooks.events : config.hooks;
  const substrings = options.legacyHookSubstrings || [];
  const confirmCmd = options.legacyConfirmHookCommand || null;
  const stripV1 = options.stripV1Hooks === true;
  // 跳过带 shell 链式操作符（&& / || / ; / |）的组合命令，避免误删用户在旧 Hook 后拼接的自定义逻辑。
  const matchesLegacySub = (cmd) => !/[;&|]/.test(cmd) && substrings.some((needle) => cmd.includes(needle));

  for (const [eventName, groups] of Object.entries(hookMap)) {
    if (!Array.isArray(groups)) continue;
    const hadGroups = groups.length > 0;
    const nextGroups = [];

    for (const group of groups) {
      // 兼容 Cursor 等扁平事件数组结构（条目直接携带 command，无外层 hooks 数组）。
      if (isPlainObject(group) && !Array.isArray(group.hooks) && typeof group.command === "string") {
        if (matchesLegacySub(group.command)) {
          removed.push(`hooks.${eventName}: ${group.command}`);
          continue;
        }
        nextGroups.push(group);
        continue;
      }
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }

      let removedFromGroup = false;
      const nextHooks = [];
      for (const hook of group.hooks) {
        const isCmd = isPlainObject(hook) && hook.type === "command" && typeof hook.command === "string";
        const shouldRemove = isCmd && (
          matchesLegacySub(hook.command)
          || (confirmCmd && hook.command === confirmCmd)
          || (stripV1 && isManagedV1HookEntry(hook))
        );
        if (shouldRemove) {
          removedFromGroup = true;
          removed.push(`hooks.${eventName}: ${hook.command}`);
        } else {
          nextHooks.push(hook);
        }
      }

      if (nextHooks.length > 0 || !removedFromGroup) {
        nextGroups.push(removedFromGroup ? { ...group, hooks: nextHooks } : group);
      }
    }

    if (nextGroups.length === 0 && hadGroups) delete hookMap[eventName];
    else hookMap[eventName] = nextGroups;
  }
}

/**
 * 清理 Claude 历史 statusLine、关联 MCP 权限白名单与旧确认 Marketplace。
 *
 * @param {object} config 可变 Claude JSON 配置
 * @param {object} rule 冻结基线规则
 * @param {string[]} matchedMcpServers `.mcp.json` 中确认被移除的旧确认服务名列表
 * @param {string[]} removed 被移除项记录
 * @returns {void}
 */
function cleanClaudeLegacyExtras(config, rule, matchedMcpServers, removed) {
  if (
    rule.legacyStatusLineSubstrings
    && isPlainObject(config.statusLine)
    && config.statusLine.type === "command"
    && typeof config.statusLine.command === "string"
    && rule.legacyStatusLineSubstrings.some((needle) => config.statusLine.command.includes(needle))
  ) {
    removed.push(`statusLine: ${config.statusLine.command}`);
    delete config.statusLine;
  }

  if (Array.isArray(config.permissions?.allow) && matchedMcpServers.length > 0) {
    const obsolete = new Set(matchedMcpServers.map((name) => `mcp__${name}__wait`));
    config.permissions.allow = config.permissions.allow.filter((perm) => {
      if (!obsolete.has(perm)) return true;
      removed.push(`permissions.allow: ${perm}`);
      return false;
    });
  }

  const mkt = rule.legacyMarketplace;
  if (mkt && isPlainObject(config.extraKnownMarketplaces)) {
    const nameRe = new RegExp(mkt.nameRegex);
    const pathRe = new RegExp(mkt.sourcePathRegex);
    for (const [name, entry] of Object.entries(config.extraKnownMarketplaces)) {
      if (!nameRe.test(name) || typeof entry?.source?.path !== "string" || !pathRe.test(entry.source.path)) {
        continue;
      }
      delete config.extraKnownMarketplaces[name];
      removed.push(`extraKnownMarketplaces.${name}`);
      const pluginKey = `${mkt.pluginKeyPrefix}${name}`;
      if (isPlainObject(config.enabledPlugins) && pluginKey in config.enabledPlugins) {
        delete config.enabledPlugins[pluginKey];
        removed.push(`enabledPlugins.${pluginKey}`);
      }
    }
  }
}

/**
 * 向 Claude / Codex JSON 配置幂等写入 1.0 极简 `SessionStart` Hook。
 *
 * @param {object} config 可变宿主 JSON 配置
 * @param {"claude"|"codex"} platform 平台名
 * @param {string[]} added 新增记录
 * @param {string[]} [removed] 被替换的早期 `ft hook` 移除记录
 * @returns {void}
 */
function ensureV1HostHooks(config, platform, added, removed = []) {
  const desiredHooks = V1_HOST_HOOK_COMMANDS[platform];
  if (!desiredHooks) return;
  if (!isPlainObject(config.hooks)) config.hooks = {};
  if (!Array.isArray(config.hooks.SessionStart)) config.hooks.SessionStart = [];

  const cleanedGroups = [];
  for (const group of config.hooks.SessionStart) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      cleanedGroups.push(group);
      continue;
    }
    const filtered = [];
    for (const hook of group.hooks) {
      if (isManagedV1HookEntry(hook)) {
        // 仅将早期 1.0 预发布版被替换的 `ft hook` 记入 removed，保证 `--dry-run --json` 预览如实展示替换明细。
        if (LEGACY_V1_FT_HOOK_SET.has(hook.command)) {
          removed.push(`hooks.SessionStart: ${hook.command}`);
        }
        continue;
      }
      filtered.push(hook);
    }
    if (filtered.length > 0 || filtered.length === group.hooks.length) {
      cleanedGroups.push({ ...group, hooks: filtered });
    }
  }

  let targetGroup = cleanedGroups.find((g) => isPlainObject(g) && g.matcher === V1_HOOK_MATCHER && Array.isArray(g.hooks));
  if (!targetGroup) {
    targetGroup = { matcher: V1_HOOK_MATCHER, hooks: [] };
    cleanedGroups.push(targetGroup);
  }
  for (const hook of desiredHooks) {
    targetGroup.hooks.push({ ...hook });
    added.push(`hooks.SessionStart: ${hook.command}`);
  }
  config.hooks.SessionStart = cleanedGroups;
}

/**
 * 清理 `.codex/config.toml` 中的旧确认 MCP 表与未被引用的会话环境变量，保留其余所有用户配置与注释。
 *
 * @param {string} rawToml 原始 TOML 文本
 * @param {object} rule 冻结基线规则
 * @returns {{nextContent:string|null,removed:string[],warning:string|null}} 清理规划
 */
function planCodexTomlCleanup(rawToml, rule) {
  let parsed;
  try {
    parsed = parseToml(rawToml);
  } catch {
    return { nextContent: null, removed: [], warning: ".codex/config.toml 无法解析，跳过旧确认清理" };
  }
  const servers = parsed.mcp_servers;
  if (!isPlainObject(servers)) return { nextContent: null, removed: [], warning: null };

  const matchedNames = Object.entries(servers)
    .filter(([name, entry]) => matchesLegacyMcp(name, entry, rule.legacyMcp))
    .map(([name]) => name);
  if (matchedNames.length === 0) return { nextContent: null, removed: [], warning: null };

  const envPath = rule.legacyEnvPath || ["shell_environment_policy", "set", "FLOWER_CONFIRMATION_SESSION"];
  const envKey = envPath[envPath.length - 1];
  const sessionVal = parsed.shell_environment_policy?.set?.[envKey];
  const removedMatchesSession = matchedNames.some((name) => servers[name]?.env?.[envKey] === sessionVal);
  const retainedReferencesSession = Object.entries(servers).some(
    ([name, entry]) => !matchedNames.includes(name) && entry?.env?.[envKey] === sessionVal,
  );

  const targets = matchedNames.map((name) => ["mcp_servers", name]);
  if (sessionVal && removedMatchesSession && !retainedReferencesSession) {
    targets.push(envPath);
  }

  let section = [];
  const ranges = [];
  for (const stmt of scanTomlStatements(rawToml)) {
    const code = stmt.code.trim();
    let candidate = null;
    if (code.startsWith("[")) {
      const isArray = code.startsWith("[[");
      section = keyPath(code.slice(isArray ? 2 : 1, isArray ? -2 : -1));
      candidate = section;
    } else if (stmt.equals >= 0) {
      candidate = [...section, ...keyPath(rawToml.slice(stmt.start, stmt.start + stmt.equals))];
    }
    if (candidate && targets.some((parts) => parts.every((key, idx) => candidate[idx] === key))) {
      ranges.push([stmt.start, Math.min(stmt.end + 1, rawToml.length)]);
    }
  }

  let next = rawToml;
  for (const [start, end] of ranges.reverse()) {
    next = next.slice(0, start) + next.slice(end);
  }
  if (next === rawToml) return { nextContent: null, removed: [], warning: null };

  try {
    parseToml(next);
  } catch {
    return { nextContent: null, removed: [], warning: ".codex/config.toml 语句删除后解析失败，已原样保留" };
  }
  return { nextContent: next, removed: targets.map((parts) => parts.join(".")), warning: null };
}

/**
 * 为已存在的 `.codex/config.toml` 无损补齐 Codex 协作默认值（仅补缺失项，绝不覆盖用户显式配置）。
 *
 * 为什么补齐这两项：
 * 1. `project_doc_fallback_filenames = ["AGENTS.md"]` 确保 Codex 始终读取项目根 `AGENTS.md`；
 * 2. `features.default_mode_request_user_input = true` 使 Codex 默认模式可向用户同步提问，与 0.6.14 体验对齐。
 *
 * @param {string} rawToml 原始 TOML 文本
 * @returns {{nextContent:string|null,added:string[],warnings:string[]}} 默认值补齐规划
 */
function ensureCodexTomlDefaults(rawToml) {
  let parsed;
  try {
    parsed = parseToml(rawToml, { integersAsBigInt: true });
  } catch {
    return { nextContent: null, added: [], warnings: [".codex/config.toml 无法解析，跳过默认配置补齐"] };
  }

  let updated = rawToml;
  const added = [];
  const warnings = [];
  const newline = updated.includes("\r\n") ? "\r\n" : "\n";

  // 1. 仅当未显式配置 `project_doc_fallback_filenames` 时，在顶层（首个 section 之前）补入默认值。
  if (parsed.project_doc_fallback_filenames === undefined) {
    try {
      const statements = scanTomlStatements(updated);
      let firstHeader = updated.length;
      for (const stmt of statements) {
        if (stmt.code.trimStart().startsWith("[")) {
          firstHeader = Math.min(firstHeader, stmt.start);
          break;
        }
      }
      const assignment = 'project_doc_fallback_filenames = ["AGENTS.md"]';
      let insertPos = firstHeader;
      // 若首个 section 前紧贴注释行，向上退到注释块顶部，避免把 section 说明注释与表头拆开。
      while (insertPos > 0) {
        const lineEnd = updated[insertPos - 1] === "\n" ? insertPos - 1 : insertPos;
        const prevNl = updated.lastIndexOf("\n", Math.max(0, lineEnd - 1));
        const lineStart = prevNl >= 0 ? prevNl + 1 : 0;
        const line = updated.slice(lineStart, lineEnd).trim();
        if (line.startsWith("#")) {
          insertPos = lineStart;
        } else {
          break;
        }
      }
      const before = updated.slice(0, insertPos);
      const after = updated.slice(insertPos);
      const prefixSep = before && !before.endsWith("\n") ? newline : "";
      const suffixSep = after ? (after.startsWith("\n") || after.startsWith("\r\n") ? newline : `${newline}${newline}`) : newline;
      const candidate = `${before}${prefixSep}${assignment}${suffixSep}${after}`;
      parseToml(candidate, { integersAsBigInt: true });
      updated = candidate;
      added.push("project_doc_fallback_filenames");
    } catch {
      warnings.push(".codex/config.toml 补齐 project_doc_fallback_filenames 失败，已保留原状");
    }
  }

  // 2. 仅当未显式配置 `features.default_mode_request_user_input` 时补入布尔默认值 true。
  const featuresTable = parsed.features;
  const hasExplicitRequestUserInput = Boolean(
    featuresTable && typeof featuresTable === "object" && !Array.isArray(featuresTable)
    && Object.hasOwn(featuresTable, "default_mode_request_user_input"),
  );
  if (!hasExplicitRequestUserInput) {
    const res = applyTomlDefaultBoolean({
      value: updated,
      operation: {
        operation: "replace",
        selector: { path: "features.default_mode_request_user_input" },
        content: { value: true },
      },
      parseSectionHeader: parseTomlSectionHeader,
    });
    if (res.error) {
      warnings.push(`.codex/config.toml ${res.error}`);
    } else if (typeof res.value === "string" && res.value !== updated) {
      updated = res.value;
      added.push("features.default_mode_request_user_input");
    }
  }

  if (added.length === 0 || updated === rawToml) {
    return { nextContent: null, added: [], warnings };
  }
  return { nextContent: updated, added, warnings };
}

/**
 * 替换、追加或移除 Markdown 文件中的受管标记块，完整保留块外全部用户文本。
 *
 * @param {string|null} currentText 原文件内容（文件不存在时为 null）
 * @param {string} blockStart 开始标记
 * @param {string} blockEnd 结束标记
 * @param {string|null} replacementBlock 新受管块正文（含起止标记）；null 表示移除该受管块
 * @returns {{nextContent:string|null,changed:boolean,warning:string|null}} 变更结果
 */
export function updateManagedMarkdownBlock(currentText, blockStart, blockEnd, replacementBlock) {
  if (currentText === null) {
    return replacementBlock === null
      ? { nextContent: null, changed: false, warning: null }
      : { nextContent: `${replacementBlock.trimEnd()}\n`, changed: true, warning: null };
  }
  const normalized = currentText.replace(/\r\n/g, "\n");
  const start = normalized.indexOf(blockStart);
  const endMarker = normalized.indexOf(blockEnd);

  if (start < 0 && endMarker < 0) {
    if (replacementBlock === null) return { nextContent: null, changed: false, warning: null };
    const trimmed = normalized.trimStart();
    const next = trimmed ? `${replacementBlock.trimEnd()}\n\n${trimmed}` : `${replacementBlock.trimEnd()}\n`;
    return { nextContent: next, changed: next !== normalized, warning: null };
  }

  if (
    start < 0
    || endMarker < start
    || normalized.indexOf(blockStart, start + blockStart.length) >= 0
    || normalized.indexOf(blockEnd, endMarker + blockEnd.length) >= 0
  ) {
    return { nextContent: null, changed: false, warning: `受管块标记不完整或重复（${blockStart}），已原样保留` };
  }

  const prefix = normalized.slice(0, start);
  const suffix = normalized.slice(endMarker + blockEnd.length);
  const next = replacementBlock === null
    ? `${prefix.replace(/\n+$/, "")}${prefix.trim() && suffix.trim() ? "\n\n" : ""}${suffix.replace(/^\n+/, "")}`
    : `${prefix}${replacementBlock.trimEnd()}${suffix}`;
  const finalText = next && !next.endsWith("\n") ? `${next}\n` : next;
  return { nextContent: finalText, changed: finalText !== normalized, warning: null };
}

/**
 * 为 `init` / `update` / `0.6→1.0` 迁移规划全部宿主配置文件的只读变更计划。
 *
 * @param {string} realRoot 项目根规范路径
 * @param {{platforms:string[],agentsBlock:string,cleanLegacy?:boolean}} options 规划选项
 * @returns {{writes:Array<{path:string,content:string,removed:string[],added:string[]}>,warnings:string[]}} 只读变更计划
 */
export function planHostConfigSync(realRoot, options) {
  const { platforms, agentsBlock, cleanLegacy = false } = options;
  const baseline = options.baseline || loadLegacyBaseline();
  const rules = baseline.hostConfigCleanupRules;
  const legacyCodexTomlHashes = new Set(baseline?.files?.[".codex/config.toml"]?.hashes || []);
  const writes = [];
  const warnings = [];
  const matchedMcpServers = [];

  const readText = (rel) => {
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  };

  // 1. `.mcp.json`（先收集被移除的旧确认服务名，供后续联动清理 Claude permissions）
  if (cleanLegacy) {
    const mcpRaw = readText(".mcp.json");
    if (mcpRaw !== null) {
      const parsed = parseJsonObject(mcpRaw);
      if (!parsed) {
        warnings.push(".mcp.json JSON 损坏，已原样保留");
      } else if (isPlainObject(parsed.mcpServers)) {
        const removed = [];
        for (const [name, entry] of Object.entries(parsed.mcpServers)) {
          if (!matchesLegacyMcp(name, entry, rules[".mcp.json"].legacyMcp)) continue;
          delete parsed.mcpServers[name];
          matchedMcpServers.push(name);
          removed.push(`mcpServers.${name}`);
        }
        if (removed.length > 0) {
          writes.push({ path: ".mcp.json", content: `${JSON.stringify(parsed, null, 2)}\n`, removed, added: [] });
        }
      }
    }
  }

  // 2. `.claude/settings.json` 与 `.codex/hooks.json`（清理旧项 + 写入 1.0 极简 ftl hook）
  for (const [platform, rel] of [["claude", ".claude/settings.json"], ["codex", ".codex/hooks.json"]]) {
    const raw = readText(rel);
    if (!platforms.includes(platform) && !(cleanLegacy && raw !== null)) continue;
    const parsed = parseJsonObject(raw ?? "{}\n");
    if (!parsed) {
      warnings.push(`${rel} JSON 损坏，跳过改写`);
      continue;
    }
    const removed = [];
    const added = [];
    if (cleanLegacy) {
      cleanJsonHooksObject(parsed, rules[rel], removed);
      if (platform === "claude") cleanClaudeLegacyExtras(parsed, rules[rel], matchedMcpServers, removed);
    }
    if (platforms.includes(platform)) ensureV1HostHooks(parsed, platform, added, removed);
    const nextText = `${JSON.stringify(parsed, null, 2)}\n`;
    if (raw === null || nextText !== raw.replace(/\r\n/g, "\n")) {
      writes.push({ path: rel, content: nextText, removed, added });
    }
  }

  // 3. `.claude/settings.local.json`（仅迁移清理）与 `.codex/config.toml`（迁移清理 + Codex 默认值无损补齐）
  if (cleanLegacy) {
    const localRaw = readText(".claude/settings.local.json");
    if (localRaw !== null) {
      const parsed = parseJsonObject(localRaw);
      if (!parsed) {
        warnings.push(".claude/settings.local.json JSON 损坏，已原样保留");
      } else {
        const removed = [];
        cleanJsonHooksObject(parsed, rules[".claude/settings.local.json"], removed);
        cleanClaudeLegacyExtras(parsed, rules[".claude/settings.local.json"], matchedMcpServers, removed);
        if (removed.length > 0) {
          writes.push({ path: ".claude/settings.local.json", content: `${JSON.stringify(parsed, null, 2)}\n`, removed, added: [] });
        }
      }
    }
  }

  const codexEnabled = platforms.includes("codex");
  const tomlRaw = readText(".codex/config.toml");
  if (tomlRaw === null) {
    if (codexEnabled) {
      writes.push({
        path: ".codex/config.toml",
        content: DEFAULT_CODEX_CONFIG_TOML,
        removed: [],
        added: ["project_doc_fallback_filenames", "features.default_mode_request_user_input"],
      });
    }
  } else if (cleanLegacy || codexEnabled) {
    let workingToml = tomlRaw;
    let cleanupFailed = false;
    const removed = [];
    const added = [];
    if (cleanLegacy) {
      const res = planCodexTomlCleanup(workingToml, rules[".codex/config.toml"]);
      if (res.warning) {
        warnings.push(res.warning);
        cleanupFailed = true;
      }
      if (res.nextContent !== null && res.removed.length > 0) {
        workingToml = res.nextContent;
        removed.push(...res.removed);
      }
    }
    if (codexEnabled && !cleanupFailed) {
      // 若 `.codex/config.toml`（含剥离旧确认 MCP 后规整末尾空行）逐字命中历代纯默认 0.6 模板哈希，
      // 说明用户未做任何自定义，直接焕新为极简 1.0 默认配置，消除旧注释与已失效的 `[agents] max_depth = 1`。
      const trimmedToml = `${workingToml.replace(/\r\n/g, "\n").trimEnd()}\n`;
      const matchesLegacyCodexTemplate = legacyCodexTomlHashes.has(hashFileBuffer(workingToml).prefixed)
        || legacyCodexTomlHashes.has(hashFileBuffer(trimmedToml).prefixed);
      if (matchesLegacyCodexTemplate) {
        workingToml = DEFAULT_CODEX_CONFIG_TOML;
        removed.push("legacy-0.6-codex-config-template");
        added.push("project_doc_fallback_filenames", "features.default_mode_request_user_input");
      } else {
        const defaultsRes = ensureCodexTomlDefaults(workingToml);
        if (defaultsRes.warnings.length > 0) warnings.push(...defaultsRes.warnings);
        if (defaultsRes.nextContent !== null && defaultsRes.added.length > 0) {
          workingToml = defaultsRes.nextContent;
          added.push(...defaultsRes.added);
        }
      }
    }
    if ((removed.length > 0 || added.length > 0) && workingToml !== tomlRaw) {
      writes.push({ path: ".codex/config.toml", content: workingToml, removed, added });
    }
  }

  // 4. `AGENTS.md` 受管块更新
  const agentsRule = rules["AGENTS.md"];
  const agentsPlan = updateManagedMarkdownBlock(readText("AGENTS.md"), agentsRule.blockStart, agentsRule.blockEnd, agentsBlock);
  if (agentsPlan.warning) warnings.push(`AGENTS.md: ${agentsPlan.warning}`);
  if (agentsPlan.changed && agentsPlan.nextContent !== null) {
    writes.push({ path: "AGENTS.md", content: agentsPlan.nextContent, removed: [], added: ["AGENTS.md managed block"] });
  }

  // 5. 其余扩展平台宿主配置清理（仅迁移且文件存在时）
  if (cleanLegacy) {
    for (const rel of EXTRA_LEGACY_HOST_FILES) {
      const raw = readText(rel);
      const rule = rules[rel];
      if (raw === null || !rule) continue;
      if (rule.mode === "managed-block-only") {
        const blockPlan = updateManagedMarkdownBlock(raw, rule.blockStart, rule.blockEnd, null);
        if (blockPlan.warning) warnings.push(`${rel}: ${blockPlan.warning}`);
        if (blockPlan.changed && blockPlan.nextContent !== null) {
          writes.push({ path: rel, content: blockPlan.nextContent, removed: [`${rel} managed block`], added: [] });
        }
        continue;
      }
      const parsed = parseJsonObject(raw);
      if (!parsed) {
        warnings.push(`${rel} JSON 损坏，已原样保留`);
        continue;
      }
      const removed = [];
      if (rule.mode === "surgical-json-hooks") {
        cleanJsonHooksObject(parsed, rule, removed);
      } else if (rule.mode === "surgical-json-extensions" && Array.isArray(parsed.extensions)) {
        const legacySet = new Set(rule.legacyExtensionEntries || []);
        parsed.extensions = parsed.extensions.filter((item) => {
          if (!legacySet.has(item)) return true;
          removed.push(`extensions: ${item}`);
          return false;
        });
      }
      if (removed.length > 0) {
        writes.push({ path: rel, content: `${JSON.stringify(parsed, null, 2)}\n`, removed, added: [] });
      }
    }
  }

  return { writes, warnings };
}

/**
 * 为 `uninstall` 与 1.0 `disable` 规划摘除 1.0 自有 `ftl hook`（含早期 `ft hook`）与 `AGENTS.md` 受管块的只读计划。
 *
 * @param {string} realRoot 项目根规范路径
 * @returns {{writes:Array<{path:string,content:string,removed:string[]}>,warnings:string[]}} 摘除计划
 */
export function planHostConfigStrip(realRoot) {
  const writes = [];
  const warnings = [];
  const readText = (rel) => {
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  };

  for (const rel of [".claude/settings.json", ".codex/hooks.json"]) {
    const raw = readText(rel);
    if (raw === null) continue;
    const parsed = parseJsonObject(raw);
    if (!parsed) {
      warnings.push(`${rel} JSON 损坏，跳过摘除 ftl hook`);
      continue;
    }
    const removed = [];
    cleanJsonHooksObject(parsed, { stripV1Hooks: true }, removed);
    if (removed.length > 0) {
      if (isPlainObject(parsed.hooks) && Object.keys(parsed.hooks).length === 0) delete parsed.hooks;
      writes.push({ path: rel, content: `${JSON.stringify(parsed, null, 2)}\n`, removed });
    }
  }

  const agentsRaw = readText("AGENTS.md");
  if (agentsRaw !== null) {
    const stripped = updateManagedMarkdownBlock(agentsRaw, "<!-- TRELLIS:START -->", "<!-- TRELLIS:END -->", null);
    if (stripped.warning) warnings.push(`AGENTS.md: ${stripped.warning}`);
    if (stripped.changed && stripped.nextContent !== null) {
      writes.push({ path: "AGENTS.md", content: stripped.nextContent, removed: ["AGENTS.md managed block"] });
    }
  }

  return { writes, warnings };
}
