/**
 * `ft mem` 跨会话记忆检索与决策记录命令入口。
 */
import { hasHelpFlag } from "../lib/cli-args.js";
import { appendMemoryNote, listRecentMemory, searchMemory } from "../core/mem/index.js";

function printMemHelp(output = console) {
  output.log(`flower-trellis mem — 轻量跨会话记忆检索（零外部依赖）

用法:
  ft mem search <query> [--scope all|workspace|tasks|spec] [--since YYYY-MM-DD]
                        [--limit <n>] [--include-git] [--include-sessions] [--target <dir>] [--json]
  ft mem recent [--limit <n>] [--target <dir>] [--json]
  ft mem note <text> [--title <title>] [--developer <name>] [--target <dir>] [--json]`);
}

function parseMemArgs(argv) {
  const opts = {
    subcommand: null,
    positionals: [],
    target: process.cwd(),
    scope: "all",
    since: null,
    limit: 20,
    includeGit: false,
    includeSessions: false,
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
    else if (arg === "--since") opts.since = argv[++i];
    else if (arg === "--limit") opts.limit = Number.parseInt(argv[++i], 10);
    else if (arg === "--include-git") opts.includeGit = true;
    else if (arg === "--include-sessions") opts.includeSessions = true;
    else if (arg === "--title") opts.title = argv[++i];
    else if (arg === "--developer") opts.developer = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("-")) throw new Error(`未知 mem 参数:${arg}`);
    else opts.positionals.push(arg);
  }
  return opts;
}

/**
 * 执行 `ft mem` 命令。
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
        limit: opts.limit,
        includeGit: opts.includeGit,
        includeSessions: opts.includeSessions,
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
      }
      return;
    }

    if (opts.subcommand === "recent") {
      const res = listRecentMemory(opts.target, { limit: opts.limit });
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

    throw new Error(`未知 mem 子命令:${opts.subcommand}（支持: search / recent / note）`);
  } catch (error) {
    console.error(`错误:${error.message}`);
    process.exitCode = 1;
  }
}
