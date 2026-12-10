# 下线 `trellis-worktree` 重编排并补齐原生 Git Worktree 底层兼容

## Goal

彻底下线与原生 Git worktree 及宿主内置 worktree 存在职责重叠与冲突的 `trellis-worktree` Skill、`worktree_setup.py` 及 `flower-trellis worktree` 编排层，全面回归原生 `git worktree` 与 Claude/Codex 宿主自带 worktree，并补齐底层 `.git` 边界隔离、linked worktree 开发者只读回退、Hook `cwd` 跟随与 `.claude/worktrees/` 忽略规则，使原生 worktree 在 Trellis + Flower 项目中开箱即用。

## Background & Problem

1. `trellis-worktree` 最初是为早期 `.trellis`/平台目录未入库时的 symlink 投影而建，演进为分支本地化后已累积约 4,500 行代码与独立 `registry-v1.json` 编排层。
2. 当前与宿主原生 worktree（Claude `EnterWorktree`/`ExitWorktree`、`Agent(isolation: "worktree")`、Codex 内置 worktree）和原生 `git worktree` 存在四重冲突：
   - 触发与会话模型冲突（`trellis-worktree` 强制新建分支 + handoff 新会话，与 `EnterWorktree` 同会话切入打架）；
   - 注册表双轨失步（原生 `git worktree add/remove/move` 或 `ExitWorktree` 不感知 `registry-v1.json`，产生 `registry-drift` / `registry-worktree-collision` 阻塞）；
   - 嵌套 `.claude/worktrees/` 未被忽略，导致主仓直接变脏；且部分脚本向上查找 `.trellis` 时未在 `.git` 边界停止，在无 `.trellis` 分支下会穿透读写主仓状态；
   - `session-start.py`、`flower_session_start.py`、`flower_update_hook.py` 优先采用 `*_PROJECT_DIR` 或脚本所在固定根，同会话切换 worktree 时可能串读主仓上下文；同时新 linked worktree 缺少 gitignored `.trellis/.developer` 时，执行 `task.py create` / `add_session.py` 需要手工重新初始化身份。

## Requirements

### R1 — 下线 `trellis-worktree` Skill 与编排脚本（Skill-Garden 0.6）

1. 移除 `vendor/skill-garden/.trellis/0.6/.claude/skills/trellis-worktree/`、`.agents/skills/trellis-worktree/` 及 `scripts/worktree_setup.py`。
2. 在 `vendor/skill-garden/.trellis/0.6/overrides/removals.json` 中登记全部已受管平台的 `trellis-worktree/SKILL.md`（覆盖 `ENHANCEMENT_SKILL_TARGETS` 全部 18 个 Skill 根目录）及 `.trellis/scripts/worktree_setup.py`，确保旧项目执行 `flower-trellis update` 时在统一 Plugin 事务中自动清理残留文件与空目录。
3. 更新 `trellis-flower-update/SKILL.md`（双源）移除 `trellis-worktree` / `prepare --inherit-flower` 引导；更新 `vendor/skill-garden/README.md` 移除 `trellis-worktree` 目录条目。
4. 更新 `inject-workflow-state` 补丁 `worktree-root-content.py` 中的 `<worktree-local-trellis-missing>` 提示文案，不再指向已下线的 `flower-trellis worktree status`，改为提示当前 Git worktree 缺少本地 `.trellis`，可按需运行 `flower-trellis init`。

### R2 — 下线 `flower-trellis worktree` CLI 编排层（Flower 主仓）

1. 移除 `src/commands/worktree.js`、`src/lib/worktree-flower-state.js` 及对应的 4 个废弃测试文件（`test/python/test_worktree_setup.py`、`test/js/worktree-cli.test.js`、`test/js/worktree-flower-state.test.js`、`test/js/worktree-setup.test.js`）。
2. 从 `src/cli.js` 主帮助文本、`src/lib/skill-catalog.js` 与 `README.md` 中移除 `worktree` 命令与 `trellis-worktree` 目录项；`README.md` 改为简明说明原生 `git worktree` / 宿主内置 worktree 配合方式。
3. `src/cli.js` 对 `flower-trellis worktree ...` 保留极薄的只读废弃提示（零磁盘写入、退出码 `1`，明确告知该命令已下线并引导直接使用原生 `git worktree` 或宿主自带 worktree），避免透传给上游 `trellis` 产生模糊的 `unknown command` 报错。
4. 清理 `src/commands/self-update.js` 与 `src/plugin/state/ignore-rules.js` 中对 `worktree prepare --inherit-flower` 的过时提示和注释。

### R3 — 全量脚本 `.git` 边界防穿透

所有向上递归查找 `.trellis/` 的脚本统一在遇到当前目录存在 `.git`（文件、目录或软链）但无本地 `.trellis/` 时立即停止，绝不越过嵌套 worktree（如 `.claude/worktrees/<name>`）或嵌套仓库边界读取/写入父仓 `.trellis`：

1. 上游 `.trellis/scripts/common/paths.py` 的 `get_repo_root()`（通过 Skill-Garden 0.6 Patch 注入）。
2. 上游 `.trellis/scripts/common/active_task.py` 的 `_find_repo_root_from_cwd()`（纳入 `scripts/runtime-state-integrity` Patch）。
3. Skill-Garden 0.6 自有脚本：`decision_log.py`、`task_progress.py`、`pre_check_state.py`（遇到 `.git` 边界时立即返回 `None`，不回退到 `Path(__file__).parents[2]`）、`spec_router.py`。
4. 保留已具备 `.git` 边界保护的 `inject-workflow-state.py` 与 `untracked_flow.py`。

### R4 — Linked Git Worktree 开发者身份只读兜底

在 `.trellis/scripts/common/paths.py` 的 `get_developer(repo_root)`（通过 Skill-Garden 0.6 Patch 注入）中：

1. 优先读取当前 `repo_root / ".trellis/.developer"`，已有本地文件时行为完全不变。
2. 仅当当前文件缺失且 `repo_root / ".git"` 为普通文件（标准 Git linked worktree 指针）时，纯文件解析 `gitdir:` 与 `<gitdir>/commondir` 推导同仓主 worktree 根，以只读、不跟随软链的方式读取主 worktree 的 `.trellis/.developer`（若有效则返回 `name=` 值；绝不写入任何文件，解析失败或非普通文件时返回 `None`）。

### R5 — Hook 在原生 Worktree 切换时跟随实际 `cwd`

1. `src/assets/flower_update_hook.py`：当 `hook_input["cwd"]` 所在的 Git worktree 根与 `*_PROJECT_DIR` 环境变量指向的 worktree 根不同时，优先使用 `cwd` 所在 worktree 根；同一 worktree 内或未传 `cwd` 时维持原有 `*_PROJECT_DIR` 优先语义。
2. `src/assets/flower_session_start.py`：若 `hook_input["cwd"]` 位于与当前脚本所在仓库不同的 Git worktree，则目标根切到该 worktree 根；若新 worktree 无本地 `.trellis` 或缺失对应原生 hook，静默返回不串读主仓上下文；调用子进程原生 hook / `inject-workflow-state.py` 时同步将子进程环境中已存在的 `*_PROJECT_DIR` 覆盖为目标根，防止下游被旧环境变量拉回主仓。
3. 上游 9 平台 `session-start.py`（通过 Skill-Garden 0.6 Patch 注入）：在解析 `project_dir` 时，若 `hook_input["cwd"]` 位于与 `*_PROJECT_DIR` 不同的 Git worktree，优先采用 `cwd` 所在 worktree 根。

### R6 — 主仓自动忽略 `.claude/worktrees/`

1. 在 `src/plugin/state/ignore-rules.js` 的根 `.gitignore` 受管规则块（`mergeFlowerIgnoreRules(..., { root: true })`）中纳入 `/.claude/worktrees/`。
2. 保持“无根 `.gitignore` 时不新建、仅维护受管块、保留块外字节与行尾风格、重复运行幂等”的既有契约，并同步更新本仓库根目录 `.gitignore`。

### R7 — 同步快照、编译目标与项目 Dogfood 副本

1. 刷新 `vendor/skill-garden/compiled-targets/0.6.14/`（`npm run patch:targets`）并确保 `npm run patch:targets:check`、`scripts/check-patch-conflicts.mjs` 通过。
2. 同步 `enhancements/0.6/` 快照及 `enhancements/MANIFEST.json`（`npm run sync`），并更新本仓库 dogfood 副本（移除本地 `.claude/skills/trellis-worktree`、`.agents/skills/trellis-worktree`、`.trellis/scripts/worktree_setup.py`，更新受影响的 `.trellis/scripts/`、`.claude/hooks/`、`.codex/hooks/` 与 `.gitignore`）。

## Non-Goals

- 不新增或接管 Claude `WorktreeCreate` / `WorktreeRemove` 宿主 Hook（保持零侵入，由 Git 与宿主原生管理 worktree 生命周期）。
- 不修改 `flower_confirmation_hook.py` 及确认运行时（它已直接使用 `payload["cwd"]`，不依赖 `CLAUDE_PROJECT_DIR`）。
- 不自动把未提交的业务代码或规划草稿复制到隔离 worktree，也不修改上游 `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1`。
- 不自动删除用户仓库 `.git/trellis/registry-v1.json` 或历史 `.trellis-worktree.json` 文件（只读忽略，避免误触历史现场）。
- 不发布 npm 新版本（仅完成仓库变更、测试与 Spec 同步）。

## Acceptance Criteria

1. `vendor/skill-garden/.trellis/0.6/`、`enhancements/0.6/` 与本仓 dogfood 副本中不再包含 `trellis-worktree` Skill 与 `worktree_setup.py`；旧项目执行模拟升级时，`applyDeclaredRemovals` 能自动移除残留的 `trellis-worktree/SKILL.md` 与 `.trellis/scripts/worktree_setup.py` 并清理空目录。
2. `flower-trellis --help` 不再展示 `worktree` 命令；运行 `flower-trellis worktree ...` 在零磁盘写入下输出明确中文下线引导并以退出码 `1` 退出。
3. 在嵌套 `.claude/worktrees/<name>` 且无本地 `.trellis` 的真实 Git linked worktree 中：`paths.get_repo_root()`、`active_task._find_repo_root_from_cwd()`、`decision_log`、`task_progress`、`pre_check_state`、`spec_router`、`untracked_flow` 与 `inject-workflow-state` 均在 `.git` 边界停止，不穿透读写主仓 `.trellis`。
4. 在有本地 `.trellis` 但缺少 `.trellis/.developer` 的真实 Git linked worktree 中，`paths.get_developer()` 能只读回退读取主 worktree 的 `.trellis/.developer`（且在目标存在本地 `.developer` 或主 `.developer` 为软链/缺失时严格遵守优先与 fail-closed 边界）。
5. 模拟宿主带旧 `CLAUDE_PROJECT_DIR=<main>` 但 `hook_input["cwd"]=<linked-worktree>` 触发 `flower_update_hook.py`、`flower_session_start.py` 与 `session-start.py` 时，三者均以 `<linked-worktree>` 为项目根（当 `<linked-worktree>` 缺少 `.trellis` 时 `flower_session_start.py` 不注入主仓内容）。
6. `mergeFlowerIgnoreRules(..., { root: true })` 输出包含 `/.claude/worktrees/`，经真实 `git ls-files --others --exclude-standard` 验证主仓忽略 `.claude/worktrees/` 下文件且重复应用幂等。
7. 全量门禁通过：`node scripts/run-js-tests.mjs`、`node scripts/run-python-tests.mjs`、`node scripts/check-patch-conflicts.mjs`、`npm run patch:targets:check`、`node scripts/check-ai-context-budget.mjs`、`node scripts/check-output-templates.mjs`。
