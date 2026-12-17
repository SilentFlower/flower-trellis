---
applies_to: [src/core/runtime/**, src/core/loop/**, src/core/mem/**, src/lib/version-compare.js]
---

# 无 Python 运行时与自动循环引擎不变量

## `ft hook`（宿主生命周期钩子）

- **冷启动与依赖隔离**：`src/core/runtime/hook.js` 必须保持轻量零交互依赖，仅引入零依赖 `src/lib/version-compare.js` 做版本比较与通道推荐，绝不可静态导入含 `@inquirer/prompts` 的 `src/lib/update-check.js`。
- **只读与静默容错**：`ft hook session-start` 严格只读不写盘，且不输出倒挂降级提示（遵循 `getUpdateRecommendation` 规则，尊重 `FLOWER_NO_UPDATE_CHECK`、`skip`、`snooze` 与 24h 冷却）；向上查找 `.trellis/` 遇到 `.git` 文件/目录/软链边界必须立即停止，防止 worktree 越界穿透到外层仓库。
- **工作流直注、实时健康感知与内置 Plan Mode 禁令**：`ft hook session-start` 以项目 `.trellis/workflow.md` 为单一真相源直接注入 `<workflow>` 区块（严格拒读软链与仓外文件，单次注入上限 6,000 字符防撞穿宿主截断线；当文件缺失或未含 `EnterPlanMode` 禁令时自动兜底补回内置 Plan Mode 禁令）；并与 `ft update` 结尾共同只读运行 `lintProjectSpecs` 与未归档已完成任务计数——全健康时静默不刷屏，存在真实 error/warn 或堆积 `completed` 任务时主动点出病灶与清理入口。
- **任务完结自动归档**：`ft task complete` 默认按月将任务目录移入 `.trellis/tasks/archive/`（归档目标冲突时在写盘前 fail-closed 阻断，传 `--no-archive` 留原地），同时提供 `ft task archive` 清理历史堆积；`ft loop commit` 内部保持 `archive: false` 确保单任务精确回滚与 DAG 依赖查询。
- **管道防挂起**：`readHookStdinJson` 在 TTY 或短超时（默认 200ms）后必须立刻移除监听器并 `unref`，绝不阻塞 Claude Code / Codex 启动。
- **零插件项目缓存**：`src/lib/self-check.js` 与 `src/lib/update-check.js` 对默认零插件 1.0 项目须依托 `.trellis/.version` 正常持久化 `lastRemote` 缓存（仅非 `--dry-run` 时）。

## `ft spec`（活规范路由发现与确定性体检）

- **SOP / 规范路由发现（`ft spec find` / `route`）**：`src/core/runtime/spec-find.js` 以零依赖纯 Node.js 取代旧版 Python 路由脚本（业务仓框架脚本目录恒为 `0 B`），融合中英文分词 + 重叠 n-gram 归约、frontmatter `triggers`（ASCII 词边界保护）与 `applies_to` glob、`index.md` 描述采集、非路由正反例章节屏蔽与大文档（> 10 KB）章节行号加载计划；纯目录型 `index.md` 默认为子文档赋能而不抢占前排候选。
- **确定性健康体检（`ft spec lint`）**：`src/core/runtime/spec-lint.js` 只做 100% 确定性跨语言体检：死链（`dead-link`）、死路径（`dead-path`）、体积预算（提醒 200 行/10 KB，红线 400 行/20 KB）、静态 ASCII 目录树（`ascii-tree`）、硬编码行号（`hardcoded-line-ref`）与 frontmatter `applies_to` 失效（`applies-to-missing`）。
- **多仓 / Monorepo 包根感知**：`src/core/runtime/spec-lint.js` 与 `src/core/runtime/spec-find.js` 共用 `src/lib/config-preserver.js` 的 `readConfiguredPackages` 解析 `.trellis/config.yaml` 中声明的 `packages`（缺省时回退到项目根下同名普通子目录），使 `.trellis/spec/<pkg>/` 内的反引号路径与 `applies_to` 可同时匹配父仓根与对应包根目录，消除多仓 `dead-path` 误报。
- 路径解析顺序：先剥 `#anchor`，再提取尾部 `:行号`（兼容 `file::symbol:42`），再剥离 `::symbol`（避免 Rust/C++ 符号误报死路径），再补检 `:行号`（兼容 `file:42::symbol`），确保行号告警不被截断吞掉。
- 发现与体检均自动跳过 `.trellis/spec/` 下的可选 `archive/` 子目录、隐藏路径与符号链接。

## `ft loop`（极简原生 DAG 循环状态机）

- `src/core/loop/index.js` 状态仅存 `.trellis/.runtime/loop/state.json`，绝不向业务仓写入任何框架脚本目录。
- **脏基线隔离**：启动前快照工作区既有未提交/预暂存改动为受保护基线；单项提交强制使用 `--literal-pathspecs` + `git commit --only` 仅提交本任务文件，若基线漂移则 fail-closed 拒绝；失败任务改动自动晋升保护。
- **前置门禁与局部阻塞**：启动前校验所有任务 `prd.md` 的 `Open Questions` 段落（存在未决项返 `exit 2`）；显式 DAG 合并与检环，单项失败只阻塞传递下游，不拖累独立任务。
- **红队绑定与自动终态**：每次提交核对红队 `mode` 与工作区指纹绑定、遵循最多 2 轮硬停损；自动循环终态严格止步于本地 `commit-only`，严禁自动 `git push` 或发布。

## `ft mem`（轻量跨会话记忆）

- `src/core/mem/index.js` 零外部依赖直接扫描本地 `~/.claude/projects/` 与 `~/.codex/sessions/` JSONL，不依赖上游历史数据库或外部服务。
