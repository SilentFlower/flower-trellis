---
applies_to: [src/core/runtime/**, src/core/loop/**, src/core/mem/**, src/lib/version-compare.js]
---

# 无 Python 运行时与自动循环引擎不变量

## `ftl hook`（宿主生命周期钩子）

- **冷启动与五态版本统一判定**：`src/core/runtime/hook.js` 与后台刷新器 `src/lib/update-check-refresh.js` 必须保持轻量零交互依赖，仅引入零依赖 `src/lib/version-compare.js`；所有升级/检查入口（`hook`、`self-check`、`self-update`、`update-all`、`engine`）统一复用五态 `classifyVersionRelation`（`equal` / `behind` / `ahead` / `cross_channel` / `unknown`），项目领先本机 CLI 时 `self-update --project-only` 严禁降级，绝不可静态导入含 `@inquirer/prompts` 的 `src/lib/update-check.js`。
- **零阻塞、版本对齐与后台静默刷新**：`ftl hook session-start` 主进程零同步网络、不输出倒挂降级提示，并纯本地比对项目版本与本机 CLI 检测 `project_out_of_sync`（均尊重 `FLOWER_NO_UPDATE_CHECK`、`skip`、`snooze` 与 24h 冷却）；仅在 CLI 入口且缓存过期、存在项目版本证据并满足 30 分钟失败/并发冷却时 detached 异步唤起 `src/lib/update-check-refresh.js` 刷新 `.flower/update-check.tmp`（绝不写入 `lastPromptedAt`）；向上查找 `.trellis/` 遇到 `.git` 文件/目录/软链边界必须立即停止，防止 worktree 越界穿透到外层仓库。
- **工作流直注、压缩分流与健康感知**：`ftl hook session-start` 直注 `.trellis/workflow.md`（拒读软链/仓外文件，上限 6,000 字符，缺失或无 `EnterPlanMode` 兜底补禁令）；仅 `stdinData.source === "compact"` 按 `loopSummary` 分流注入压缩续跑提示（普通态对冲 `Do NOT re-execute`，活跃 `ftl loop` 引导 `ftl loop next --json` 与 `ftl loop commit`、禁转 `ftl-push`；非 `compact` 零增量）；与 `ftl update` 共跑只读 `lintProjectSpecs` 及未归档已完成任务计数，`SessionStart` 另对非当前指针指向的顶层 `in_progress` 任务（排除 `unknown`）输出 1 行提醒，健康/无滞留时静默。
- **任务完结归档与指针切换**：`ftl task complete` 默认按月移入 `.trellis/tasks/archive/`（目标冲突写盘前 fail-closed，`--no-archive` 留原地），并提供 `switch`/`use`（拒已完结/归档/软链）、`clear` 与 `archive`；`listTasks`、`src/lib/update-all-projects.js`、`src/lib/self-check.js` 均跳过 `.trellis/tasks/archive/`。
- **管道防挂起**：`readHookStdinJson` 在 TTY 或短超时（默认 200ms）后必须立刻移除监听器并 `unref`，绝不阻塞 Claude Code / Codex 启动。
- **零插件项目缓存**：`src/lib/self-check.js` 与 `src/lib/update-check.js` 对默认零插件 1.0 项目须依托 `.trellis/.version` 正常持久化 `lastRemote` 缓存（仅非 `--dry-run` 时）。

## `ftl spec`（活规范路由发现与确定性体检）

- **SOP / 规范路由发现（`ftl spec find` / `route`）**：`src/core/runtime/spec-find.js` 以零依赖纯 Node.js 取代旧版 Python 路由脚本（业务仓框架脚本目录恒为 `0 B`），融合中英文分词 + 重叠 n-gram 归约、frontmatter `triggers`（ASCII 词边界保护）与 `applies_to` glob、`index.md` 描述采集、非路由正反例章节屏蔽与大文档（> 10 KB）章节行号加载计划；纯目录型 `index.md` 默认为子文档赋能而不抢占前排候选。
- **确定性健康体检（`ftl spec lint`）**：`src/core/runtime/spec-lint.js` 只做 100% 确定性跨语言体检：死链（`dead-link`）、死路径（`dead-path`）、体积预算（提醒 200 行/10 KB，红线 400 行/20 KB）、静态 ASCII 目录树（`ascii-tree`）、硬编码行号（`hardcoded-line-ref`）与 frontmatter `applies_to` 失效（`applies-to-missing`）。
- **多仓 / Monorepo / 仓库清单模式感知**：`src/core/runtime/spec-lint.js`、`src/core/runtime/spec-find.js` 与 `src/core/runtime/hook.js` 共用 `src/lib/config-preserver.js` 与 `src/lib/workspace-packages.js` 解析 `.trellis/config.yaml` 的 `packages`（未声明时自动探测 `.gitmodules` 与 1~2 级独立 `.git/` 子仓），使 `.trellis/spec/<pkg>/` 同时匹配父仓根与包根目录；对已声明但本机尚未检出的包自动跳过包内源码 `dead-path` / `applies-to-missing` 报错（仍核验断链、越界与工作区元文件）并在 `SessionStart` / `ftl spec lint` 展示精简多仓拓扑（单仓静默零噪音）。
- 路径解析顺序：先剥 `#anchor`，再提取尾部 `:行号`（兼容 `file::symbol:42`），再剥离 `::symbol`（避免 Rust/C++ 符号误报死路径），再补检 `:行号`（兼容 `file:42::symbol`），确保行号告警不被截断吞掉。
- 发现与体检均自动跳过 `.trellis/spec/` 下的可选 `archive/` 子目录、隐藏路径与符号链接。

## `ftl loop`（极简原生 DAG 循环状态机）

- `src/core/loop/index.js` 状态仅存 `.trellis/.runtime/loop/state.json`，绝不向业务仓写入任何框架脚本目录。
- **脏基线隔离与 `--files` 审查子集约束**：启动前快照工作区既有未提交/预暂存改动为受保护基线；单项提交强制使用 `--literal-pathspecs` + `git commit --only` 仅提交本任务文件，传入 `--files` 必须落在本项目前缀与当前任务自有改动集合内（禁止夹带未审查文件或队列中其他任务目录），若基线漂移则 fail-closed 拒绝；失败任务改动自动晋升保护。
- **前置门禁、循环锁与崩溃自愈**：启动前校验未完成任务 `prd.md` 非空骨架（`isEmptyPrdSkeleton`，`--allow-empty-prd` 豁免）与 `Open Questions`（`--allow-open-questions` 豁免，均返 `exit 2` 并保留 `blockedTasks` + `emptyPrdTasks`）；显式 DAG 合并检环，单项失败只阻塞下游。循环运行期 `src/core/runtime/task.js` 锁定受管任务手动 `switch`/`clear`/`complete`；`archiveTask` 在 `archive.lock` 存活期拒并发并锁定未完结/当前/终态归档中任务，放行队列内已 `completed` 非当前项；`isQueuedTaskMetaPath` 同时排除队列任务顶层与归档目录防跨任务串味。`commitLoopTask` 与 `nextLoopTask` 自愈共用 `archive.lock`，提交前持久化 `pendingCommit`（含 `ownerPid`、`intentPaths`/`unbornAddedPaths`、`archiveFrom`/`archivedTo`、`prevTaskJson`），提交后立即写 `committedSha`；`nextLoopTask` 按 `committedSha` 或 `baseHead..HEAD` 校验已落盘提交并补清旧暂存，仅 `HEAD === baseHead` 时清临时索引并回滚半搬移，`HEAD` 前进无匹配时 fail-closed 禁误回滚。
- **单任务随提即归档与终态兜底**：`commitLoopTask` 默认在单任务 `git --literal-pathspecs commit --only` 中按月归档并入库（合并中前拒；冲突降级原地不阻断代码提交；原/新路径用 `git check-ignore --no-index -z --stdin` 覆含已暂存规则，命中仅磁盘归档不强提、不单边删除；失败原子回滚目录、`task.json` 与临时索引并保留 `A `/`AM` 与 `wip-staged`）；`nextLoopTask` 终态用 `archive.lock` + `state.pendingArchive` 幂等兜底归档预完成/历史未归档任务（失败/超时整树回收并无损回滚且正常收敛，索引清理失败保留 `committedSha`）。
- **红队异步观测、门禁二分与终态红线**：`ftl loop red-team` 提供 `start/list(ls)/wait/status/send/recover/stop/help`（兼容前置 `--target`/`--json`；委托 `src/core/channel/red-team-jobs.js`，同步直跑拦截未知子命令落穿），并将 `attention`/`recoveryHint` 改写为 `ftl loop red-team ...`；仅活跃或未出结论的故障作业放行 `send`/`recover`（禁对 `PASS`/`REVISE`/`stopped`/`superseded` 绕过 2 轮停损，`diff` 漂移拒 `send`），竞态/`fail`/`stop`（含 `--reset`）均回收后台作业；`status`/`stop` 恒返 `0`。`evaluateRedTeamStatus` 区分 `passed`/`stale`/`revise`/`revise_modified`/`failed`/`design_only`/`none`，持久化 `committedRedTeamStatus` 供终态透出风险（不改 commit 消息）。默认模式红队自主分诊；`--require-red-team` 硬阻断无有效 `diff PASS`（仅 `--force`/`--allow-no-red-team` 人工放行）；循环严格 `commit-only`，严禁自动 `git push` 或发布。

## `ftl mem`（轻量跨会话记忆）

- `src/core/mem/index.js` 零外部依赖直接扫描本地 `~/.claude/projects/` 与 `~/.codex/sessions/` JSONL，不依赖上游历史数据库或外部服务；路径匹配仅在大小写不敏感平台（`win32`/`darwin`）归一化小写（Linux 保持大小写敏感），且 Claude 会话列表与首条提示预览必须按记录 `cwd` 二次校验项目归属（消除 `app-one` / `app_one` 编码碰撞）；Codex 仅通过有界首行读取（上限 256 KB 覆盖 `base_instructions`）校验 `session_meta.cwd` 严格隔离当前项目，绝不可对全目录整文件 `readFileSync`。
- 会话检索（`search --include-sessions`）与会话阅览（`sessions` / `show`）统一采用 256 KB 分块流式按行读取并过滤 `tool_use` / `tool_result` / `thinking` / `developer` / `AGENTS.md` 注入样板；Claude 与 Codex 的 append-only 日志完整保留 `/compact` 压缩前的原始对话，默认跳过重复的 `isCompactSummary` 与 `compacted` 回放噪声（`show` 保留压缩边界标记，显式 `--include-summaries` 可展开摘要）。
- `ftl mem note` 解析开发者名依次回退显式 `--developer` → `.trellis/.developer` → `git config user.name` → `default`。
