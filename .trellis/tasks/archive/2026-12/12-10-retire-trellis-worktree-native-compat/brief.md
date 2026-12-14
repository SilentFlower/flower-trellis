# Brief — 下线 `trellis-worktree` 重编排并补齐原生 Git Worktree 底层兼容

## Goal

- 彻底下线 `trellis-worktree` Skill、`worktree_setup.py` 与 `flower-trellis worktree` 编排层，回归原生 `git worktree` 与 Claude/Codex 宿主内置 worktree，并补齐底层边界隔离、开发者只读回退、Hook `cwd` 跟随与 `.claude/worktrees/` 忽略兼容。

## Scope

- **Skill-Garden 0.6 退场与清理**：移除 `.claude|.agents/skills/trellis-worktree/`、`scripts/worktree_setup.py`；在 `overrides/removals.json` 登记 18 个平台的 `trellis-worktree/SKILL.md` 与 `.trellis/scripts/worktree_setup.py` 以支持老项目升级自动清理；更新 `trellis-flower-update/SKILL.md`、`worktree-root-content.py` 缺失提示与 `vendor/skill-garden/README.md`。
- **Flower 主仓 CLI 退场**：移除 `src/commands/worktree.js`、`src/lib/worktree-flower-state.js`、`src/lib/skill-catalog.js` 条目及 4 个旧 worktree 测试文件；清理 `src/cli.js` 帮助、`src/commands/self-update.js` 提示与 `README.md`，并在 `src/cli.js` 保留只读废弃提示。
- **脚本 `.git` 边界防穿透**：为 `paths.py`、`active_task.py`（Patch）及 `decision_log.py`、`task_progress.py`、`pre_check_state.py`、`spec_router.py` 补齐遇到 `.git` 立即停止查找 `.trellis/` 的边界保护。
- **Linked worktree 开发者只读兜底**：通过 `paths.py` Patch 让 `get_developer()` 在当前 worktree 缺本地 `.trellis/.developer` 时，只读解析 `.git` + `commondir` 回退读取主 worktree 的 `.trellis/.developer`。
- **Hook 跟随实际 `cwd`**：更新 `flower_update_hook.py`、`flower_session_start.py` 及 9 平台 `session-start.py`（新增 `hooks/session-start/worktree-cwd` Patch），在 `cwd` 切入不同 worktree 时以 `cwd` 所在 worktree 为根并同步子进程 `*_PROJECT_DIR`；目标 worktree 缺 `.trellis` 时静默退出。
- **忽略规则与快照同步**：在 `src/plugin/state/ignore-rules.js` 根 `.gitignore` 受管块追加 `/.claude/worktrees/`；刷新 `compiled-targets/0.6.14/`、`enhancements/0.6/` 快照与本仓 dogfood 副本，并补齐回归测试。

## Non-Goals

- 不接管 Claude `WorktreeCreate` / `WorktreeRemove` Hook，继续由原生 Git 与宿主管理 worktree 生命周期。
- 不修改 `flower_confirmation_hook.py` 及确认运行时（已直接按 `payload["cwd"]` 解析，不依赖 `CLAUDE_PROJECT_DIR`）。
- 不自动复制未提交改动/草稿到隔离 worktree，不修改上游 `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1`。
- 不自动删除用户历史遗留的 `.git/trellis/registry-v1.json` 或 `.trellis-worktree.json` 文件（只读忽略）。
- 不执行 npm 发版。

## Technical Overview

- **升级自动退场**：在 Skill-Garden `overrides/removals.json` 登记旧受管路径后，旧项目执行 `flower-trellis update` 时由 Plugin `applyDeclaredRemovals` 在同一事务中移除旧 `trellis-worktree/SKILL.md`、`worktree_setup.py` 及清空的 `trellis-worktree/` 目录。
- **边界与身份解析**：`paths.py` 与 `active_task.py` 经 `runtime-state-integrity` Patch 注入（与 4 个 Skill-Garden 自有脚本一致），向上查 `.trellis/` 时遇到 `.git` 即止；`get_developer()` 缺本地文件时纯文件读取 linked worktree 的 `.git` (`gitdir:`) 与 `commondir` 推导主 worktree 根并只读其 `.trellis/.developer`（拒绝软链、零写入）。
- **Hook 根目录切换**：`flower_update_hook.py`、`flower_session_start.py` 与 9 平台 `session-start.py` 新增最近 `.git` 根比对；当 `hook_input["cwd"]` 与 `*_PROJECT_DIR` 属于不同 Git worktree 时优先采用 `cwd` 所在 worktree 根，`flower_session_start.py` 同时覆写子进程 `*_PROJECT_DIR` 并在目标缺 `.trellis` 时静默退出。
- **主仓防脏**：`mergeFlowerIgnoreRules(..., { root: true })` 在 `# BEGIN Flower shared records` 受管块中追加 `/.claude/worktrees/`，保留无根 `.gitignore` 不新建及行尾/幂等契约。

## Context & Decisions

- **【关键决定】`flower-trellis worktree` 改为极薄只读废弃提示（退出码 `1`，零写盘），不再透传给上游 `trellis`。** 原因：上游 `@mindfoldhq/trellis` 0.6.14 无 `worktree` 命令，直接删分支会报模糊的 `unknown command`；保留提示可让旧脚本/旧习惯明确转向原生 `git worktree` 或宿主自带 worktree，且零维护成本。
- **【关键决定】通过 `overrides/removals.json` 统一清理全平台旧 `trellis-worktree` 与 `worktree_setup.py`。** 原因：复用 `trellis-finish-work` 同款声明式删除机制，即使旧项目缺少本机 `.flower/state.json`，升级时仍可一次性清净残留，避免旧 Skill 继续抢占 `EnterWorktree` 路由。
- **【重要限制】原生 worktree 若切自未安装 Trellis 的历史分支，Hook 会静默跳过或提示按需执行 `flower-trellis init`，不再自动跨 worktree 借用主仓 `.trellis`。** 影响：彻底杜绝跨分支串写状态，未初始化分支需按需独立初始化或切回已安装分支。
- **【重要限制】历史仓库中残留的 `.git/trellis/registry-v1.json` 与 `.trellis-worktree.json` 不自动删除。** 影响：不影响任何原生 Git 与 Trellis/Flower 流程，如需清理可由用户随时手动删除。

## Risks

- **【交付风险】新增 3 处上游补丁（`paths.py`、`active_task.py`、`session-start.py`）须与 Trellis 0.6.14 模板及 `compiled-targets` / `conflicts.json` 精确匹配**，若任一 selector 或冲突规则漂移会阻断 `patch:targets:check` 与 `check-patch-conflicts.mjs`；实现后需立刻刷新 `compiled-targets` 并全量运行门禁验证。
- 根 `.gitignore` 受管块新增 `/.claude/worktrees/` 会改变既有项目更新时的 `.gitignore` 区块内容；需确保 `flower-project-metadata.test.js` 等测试与真实 Git 幂等性验证全通过。

## Acceptance

- Skill-Garden 0.6、快照及本仓 dogfood 副本不再包含 `trellis-worktree` 与 `worktree_setup.py`，升级预演可自动清理 18 平台旧 Skill 与 `worktree_setup.py`。
- `flower-trellis --help` 不含 `worktree`；执行 `flower-trellis worktree ...` 零写盘输出中文废弃引导并退出 `1`。
- 嵌套 `.claude/worktrees/<name>` 无本地 `.trellis` 时，全部 8 处根目录查找均在 `.git` 边界停止，不穿透主仓；有本地 `.trellis` 但缺 `.developer` 的 linked worktree 可只读回退主 worktree 开发者身份。
- 旧 `CLAUDE_PROJECT_DIR` + 新 worktree `cwd` 场景下，`flower_update_hook.py`、`flower_session_start.py` 与 `session-start.py` 均切至新 worktree 根（无 `.trellis` 时静默隔离）。
- 根 `.gitignore` 受管块经真实 Git 验证可忽略 `.claude/worktrees/` 且重复应用幂等；全量 JS/Python 测试及 4 项静态门禁全部通过。

## Next Step

- 确认 Brief 后执行 `python3 ./.trellis/scripts/task.py start .trellis/tasks/12-10-retire-trellis-worktree-native-compat` 并按 `implement.md` 进入实现。
