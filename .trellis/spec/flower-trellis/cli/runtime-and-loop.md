---
applies_to: [src/core/runtime/**, src/core/loop/**, src/core/mem/**, src/lib/version-compare.js]
---

# 无 Python 运行时与自动循环引擎不变量

## `ftl hook`（宿主生命周期钩子）

- **冷启动与五态版本统一判定**：`src/core/runtime/hook.js` 与后台刷新器 `src/lib/update-check-refresh.js` 必须保持轻量零交互依赖，仅引入零依赖 `src/lib/version-compare.js`；所有升级/检查入口（`hook`、`self-check`、`self-update`、`update-all`、`engine`）统一复用五态 `classifyVersionRelation`（`equal` / `behind` / `ahead` / `cross_channel` / `unknown`），项目领先本机 CLI 时 `self-update --project-only` 严禁降级，绝不可静态导入含 `@inquirer/prompts` 的 `src/lib/update-check.js`。
- **零阻塞、版本对齐与后台静默刷新**：`ftl hook session-start` 主进程零同步网络、不输出倒挂降级提示，并纯本地比对项目版本与本机 CLI 检测 `project_out_of_sync`（均尊重 `FLOWER_NO_UPDATE_CHECK`、`skip`、`snooze` 与 24h 冷却）；仅在 CLI 入口且缓存过期、存在项目版本证据并满足 30 分钟失败/并发冷却时 detached 异步唤起 `src/lib/update-check-refresh.js` 刷新 `.flower/update-check.tmp`（绝不写入 `lastPromptedAt`）；向上查找 `.trellis/` 遇到 `.git` 文件/目录/软链边界必须立即停止，防止 worktree 越界穿透到外层仓库。
- **工作流直注、压缩分流与健康感知**：`ftl hook session-start` 直注 `.trellis/workflow.md`（拒读软链/仓外文件，上限 6,000 字符，缺失或无 `EnterPlanMode` 时兜底补禁令）；仅 `stdinData.source === "compact"` 时按 `loopSummary` 分流注入压缩续跑提示（普通态对冲 `invoked_skills` 的 `Do NOT re-execute`，活跃 `ftl loop` 引导 `ftl loop next --json` 与 `ftl loop commit`、绝不转 `ftl-push` 人工确认；非 `compact` 零增量）；并与 `ftl update` 共跑只读 `lintProjectSpecs` 及未归档已完成任务计数，健康静默、有病灶则提示清理。
- **任务完结自动归档与指针切换**：`ftl task complete` 默认按月将任务目录移入 `.trellis/tasks/archive/`（归档目标冲突时在写盘前 fail-closed 阻断，传 `--no-archive` 留原地），同时提供 `ftl task switch`（别名 `use`，拒绝已完结/归档/软链）、`ftl task clear`（可安全清掉失效或损坏指针）与 `ftl task archive`；`listTasks`、`src/lib/update-all-projects.js` 与 `src/lib/self-check.js` 均统一跳过 `.trellis/tasks/archive/`，避免已归档历史任务误拦升级。`ftl loop commit` 内部保持 `archive: false` 确保单任务精确回滚与 DAG 依赖查询。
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
- **前置门禁、活跃循环任务锁与崩溃自愈校验**：启动前对未完成任务校验 `prd.md` 非空骨架（`isEmptyPrdSkeleton`，`--allow-empty-prd` 豁免）与 `Open Questions`（`--allow-open-questions` 豁免，均返 `exit 2` 并保留 `blockedTasks` + `emptyPrdTasks`）；显式 DAG 合并与检环，单项失败只阻塞传递下游。循环运行期间 `src/core/runtime/task.js` 阻断对受管任务的手动 `switch` / `clear` / `complete` / `archive`；`commitLoopTask` 在写盘提交前持久化 `pendingCommit` 证据，`nextLoopTask` 仅在 `pendingCommit` 与真实 `HEAD` 提交文件集、commit subject 及红队状态全部吻合时才允许崩溃自愈推进，杜绝外部手工改态绕过依赖或红队。
- **终态自动归档本地提交与并发/回滚边界**：`nextLoopTask` 收敛至终态（`completed` / `finished_with_blocks`）时通过 `.trellis/.runtime/loop/archive.lock`（`O_EXCL` 单执行者互斥）与 `state.pendingArchive`（记录 `committedSha`、`committableTaskIds`、`cleanupStagedOnly` 与原路径忽略态）将本轮已完成任务移入 `.trellis/tasks/archive/<YYYY-MM>/<id>/` 并做精确本地提交（`git --literal-pathspecs commit --only`）；原/新路径命中 `.gitignore` 或存在 `MERGE_HEAD` 时仅磁盘归档不强提、不提交单边删除；提交失败或超时（POSIX 整树回收钩子子进程）时无损恢复原 `A `/`AM` 暂存与目录并正常落盘终态，清理索引失败时保留 `committedSha` 供重跑只做索引收尾。
- **红队异步观测绑定、门禁二分与自动终态**：`ftl loop red-team` 提供 `start / list(ls) / wait / status / send / recover / stop / help` 异步观测流（兼容前置 `--target`/`--json` 位于 `red-team` 前后；委托 `src/core/channel/red-team-jobs.js`，同步直跑对非队列任务 ID 的未知子命令/拼写错误防落穿拦截），并将返回快照中的 `attention` / `recoveryHint` 建议命令改写为 `ftl loop red-team ...` 防止挂机自愈脱离循环状态；仅对活跃或未产出合法结论的故障作业放行 `send` / `recover`（严禁对 `PASS`/`REVISE`/`stopped`/`superseded` 绕过 2 轮停损，`diff` 模式下代码漂移拒绝 `send`），启动竞态、`fail` 与 `stop`（含 `--reset`）均自动回收关联后台作业；`status` / `stop` 成功恒返 `0`。`evaluateRedTeamStatus` 精确区分 `passed` / `stale` / `revise` / `revise_modified`（`REVISE` 后任务改动快照变化且未复核）/ `failed`（无合法裁决的审查故障）/ `design_only` / `none`，并在提交与崩溃自愈路径持久化 `committedRedTeamStatus` 供 `commit` / `status` / `next` 终态清单显式透出风险（不修改 Git commit 消息）。未开 `--require-red-team` 时红队供主 Agent 自主分诊放行（零新增阻断）；显式开启 `--require-red-team` 后由 CLI 硬阻断未通过 `diff PASS` 的任务，仅人工裁决传 `--force`（兼容 `--allow-no-red-team`）方可越界放行；自动循环终态严格止步于本地 `commit-only`，严禁自动 `git push` 或发布。

## `ftl mem`（轻量跨会话记忆）

- `src/core/mem/index.js` 零外部依赖直接扫描本地 `~/.claude/projects/` 与 `~/.codex/sessions/` JSONL，不依赖上游历史数据库或外部服务；路径匹配仅在大小写不敏感平台（`win32`/`darwin`）归一化小写（Linux 保持大小写敏感），且 Claude 会话列表与首条提示预览必须按记录 `cwd` 二次校验项目归属（消除 `app-one` / `app_one` 编码碰撞）；Codex 仅通过有界首行读取（上限 256 KB 覆盖 `base_instructions`）校验 `session_meta.cwd` 严格隔离当前项目，绝不可对全目录整文件 `readFileSync`。
- 会话检索（`search --include-sessions`）与会话阅览（`sessions` / `show`）统一采用 256 KB 分块流式按行读取并过滤 `tool_use` / `tool_result` / `thinking` / `developer` / `AGENTS.md` 注入样板；Claude 与 Codex 的 append-only 日志完整保留 `/compact` 压缩前的原始对话，默认跳过重复的 `isCompactSummary` 与 `compacted` 回放噪声（`show` 保留压缩边界标记，显式 `--include-summaries` 可展开摘要）。
- `ftl mem note` 解析开发者名依次回退显式 `--developer` → `.trellis/.developer` → `git config user.name` → `default`。
