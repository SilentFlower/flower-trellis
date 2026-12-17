/**
 * `ftl mem` 跨会话记忆检索与决策记录命令入口。
 */
import { hasHelpFlag } from "../lib/cli-args.js";
import {
  appendMemoryNote,
  listProjectSessions,
  listRecentMemory,
  readProjectSession,
  searchMemory,
} from "../core/mem/index.js";

function printMemHelp(output = console) {
  output.log(`flower-trellis mem — 轻量跨会话记忆检索（零外部依赖）

用法:
  ftl mem search <query> [--scope all|workspace|tasks|spec] [--since YYYY-MM-DD]
                        [--limit <n>] [--include-git] [--include-sessions]
                        [--max-sessions <n>] [--include-summaries] [--target <dir>] [--json]
  ftl mem sessions [--provider all|claude|codex] [--since YYYY-MM-DD] [--limit <n>] [--target <dir>] [--json]
  ftl mem show <session> [--around <line>] [--context <n>] [--tail <n>] [--limit <n>]
                        [--include-summaries] [--target <dir>] [--json]
  ftl mem recent [--limit <n>] [--target <dir>] [--json]
  ftl mem note <text> [--title <title>] [--developer <name>] [--target <dir>] [--json]`);
}

function parseIntArg(flag, raw) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) throw new Error(`${flag} 需要整数参数:${raw}`);
  return n;
}

function parseMemArgs(argv) {
  const opts = {
    subcommand: null,
    positionals: [],
    target: process.cwd(),
    scope: "all",
    provider: "all",
    since: null,
    limit: null,
    includeGit: false,
    includeSessions: false,
    includeSummaries: false,
    maxSessions: undefined,
    around: null,
    context: undefined,
    tail: null,
    title: null,
    developer: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!opts.subcommand && !arg.startsWith("-")) {
      opts.subcommand = arg;
      continue;
    }
    if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--scope") opts.scope = argv[++i];
    else if (arg === "--provider") opts.provider = argv[++i];
    else if (arg === "--since") opts.since = argv[++i];
    else if (arg === "--limit") opts.limit = parseIntArg("--limit", argv[++i]);
    else if (arg === "--include-git") opts.includeGit = true;
    else if (arg === "--include-sessions") opts.includeSessions = true;
    else if (arg === "--include-summaries") opts.includeSummaries = true;
    else if (arg === "--max-sessions") opts.maxSessions = parseIntArg("--max-sessions", argv[++i]);
    else if (arg === "--around") opts.around = parseIntArg("--around", argv[++i]);
    else if (arg === "--context") opts.context = parseIntArg("--context", argv[++i]);
    else if (arg === "--tail") opts.tail = parseIntArg("--tail", argv[++i]);
    else if (arg === "--title") opts.title = argv[++i];
    else if (arg === "--developer") opts.developer = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("-")) throw new Error(`未知 mem 参数:${arg}`);
    else opts.positionals.push(arg);
  }
  return opts;
}

/**
 * 执行 `ftl mem` 命令。
 *
 * @param {string[]} argv 原始子命令参数
 * @returns {Promise<void>}
 */
export async function mem(argv = []) {
  if (argv.length === 0 || hasHelpFlag(argv)) {
    printMemHelp();
    return;
  }

  let opts;
  try {
    opts = parseMemArgs(argv);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    if (opts.subcommand === "search") {
      const query = opts.positionals.join(" ").trim();
      const res = searchMemory(opts.target, query, {
        scope: opts.scope,
        since: opts.since,
        limit: opts.limit ?? 20,
        includeGit: opts.includeGit,
        includeSessions: opts.includeSessions,
        maxSessions: opts.maxSessions,
        includeSummaries: opts.includeSummaries,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.hits.length === 0) {
        console.log(`未找到与 "${res.query}" 相关的记忆记录`);
      } else {
        console.log(`记忆检索 "${res.query}"（命中 ${res.total} 条，显示前 ${res.hits.length} 条）：`);
        for (const h of res.hits) {
          console.log(`  [${h.source}] ${h.path}:${h.line} (${h.updatedAt}) ${h.snippet}`);
        }
        if (res.sessionsMeta && (res.sessionsMeta.claude.truncated || res.sessionsMeta.codex.truncated)) {
          console.log(
            `  提示: 本次仅扫描了近期会话（claude=${res.sessionsMeta.claude.scanned}, codex=${res.sessionsMeta.codex.scanned}），如需全量扫描请加 --max-sessions 0 或配合 --since 缩小范围。`,
          );
        }
      }
      return;
    }

    if (opts.subcommand === "sessions") {
      const res = listProjectSessions(opts.target, {
        provider: opts.provider,
        since: opts.since,
        limit: opts.limit ?? 20,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.sessions.length === 0) {
        console.log("当前项目未发现本地 Claude/Codex 会话记录");
      } else {
        console.log(`当前项目近期本地会话（共 ${res.sessions.length} 条，可用 \`ftl mem show <会话引用>\` 查看清洗后对话）：`);
        for (const s of res.sessions) {
          const kb = (s.sizeBytes / 1024).toFixed(0);
          const preview = s.firstUserPrompt ? `  ${s.firstUserPrompt}` : "";
          console.log(`  [${s.provider}] ${s.pathRef} (${s.updatedAt}, ${kb} KB)${preview}`);
        }
      }
      return;
    }

    if (opts.subcommand === "show") {
      const sessionRef = opts.positionals[0];
      if (!sessionRef) {
        throw new Error("缺少会话引用:用法 ftl mem show <session> [--around <line>] [--context <n>] [--tail <n>]");
      }
      const res = readProjectSession(opts.target, sessionRef, {
        around: opts.around,
        context: opts.context,
        tail: opts.tail,
        limit: opts.limit ?? undefined,
        includeSummaries: opts.includeSummaries,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const compactNote = res.compactedCount > 0 ? `，含 ${res.compactedCount} 次压缩边界` : "";
        console.log(`会话 ${res.pathRef}（${res.updatedAt}，共 ${res.totalEntries} 条有效对话${compactNote}，当前显示第 ${res.window.startIndex + 1}..${res.window.endIndex} 条）：`);
        for (const item of res.entries) {
          if (item.kind === "compact_boundary") {
            console.log(`\n  [L${item.line}] ${item.text}`);
            continue;
          }
          const ts = item.timestamp ? ` ${item.timestamp.slice(0, 19).replace("T", " ")}` : "";
          console.log(`\n[L${item.line} ${item.role}${ts}]`);
          console.log(item.text);
        }
        if (res.truncated) {
          console.log(`\n提示: 仅显示窗口片段（共 ${res.totalEntries} 条）；可用 --around <行号> --context <n> 或 --tail <n> / --limit <n> 查看更多。`);
        }
      }
      return;
    }

    if (opts.subcommand === "recent") {
      const res = listRecentMemory(opts.target, { limit: opts.limit ?? 10 });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log("近期文档:");
        for (const d of res.docs) console.log(`  [${d.source}] ${d.path} (${d.updatedAt})`);
        if (res.commits.length > 0) {
          console.log("\n近期提交:");
          for (const c of res.commits) console.log(`  ${c.hash} (${c.date}) ${c.subject}`);
        }
      }
      return;
    }

    if (opts.subcommand === "note") {
      const text = opts.positionals.join(" ").trim();
      const res = appendMemoryNote(opts.target, {
        text,
        title: opts.title,
        developer: opts.developer,
      });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`已记录至 ${res.path}（${res.date} — ${res.title}）`);
      return;
    }

    throw new Error(`未知 mem 子命令:${opts.subcommand}（支持: search / sessions / show / recent / note）`);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
  }
}
