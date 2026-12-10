# Implementation Plan — 下线 `trellis-worktree` 并补齐原生 Git Worktree 底层兼容

## Execution Checklist

### Step 1 — Skill-Garden 0.6 退场、脚本边界与 Patch（`vendor/skill-garden`）

1. 删除废弃文件与目录：
   - `vendor/skill-garden/.trellis/0.6/.claude/skills/trellis-worktree/`
   - `vendor/skill-garden/.trellis/0.6/.agents/skills/trellis-worktree/`
   - `vendor/skill-garden/.trellis/0.6/scripts/worktree_setup.py`
2. 更新 `vendor/skill-garden/.trellis/0.6/overrides/removals.json`，加入 18 个平台根目录下的 `trellis-worktree/SKILL.md` 及 `.trellis/scripts/worktree_setup.py`。
3. 更新文档与提示文案：
   - `vendor/skill-garden/.trellis/0.6/.claude/skills/trellis-flower-update/SKILL.md`
   - `vendor/skill-garden/.trellis/0.6/.agents/skills/trellis-flower-update/SKILL.md`
   - `vendor/skill-garden/.trellis/0.6/overrides/patches/hooks/inject-workflow-state/shared-runtime/worktree-root-content.py`
   - `vendor/skill-garden/README.md`
4. 为 4 个自有脚本的根目录查找补充 `.git` 边界停止：
   - `vendor/skill-garden/.trellis/0.6/scripts/decision_log.py`
   - `vendor/skill-garden/.trellis/0.6/scripts/task_progress.py`
   - `vendor/skill-garden/.trellis/0.6/scripts/pre_check_state.py`
   - `vendor/skill-garden/.trellis/0.6/scripts/spec_router.py`
5. 新增/扩展上游补丁与 Bundle：
   - 在 `vendor/skill-garden/.trellis/0.6/overrides/patches/scripts/runtime-state-integrity/` 新增 `active-task-repo-root-boundary`（`active_task.py`）与 `paths-worktree-root-and-developer`（`paths.py`），并同步更新 `patch.json`。
   - 新增 `vendor/skill-garden/.trellis/0.6/overrides/patches/hooks/session-start/worktree-cwd/`（`patch.json` + selector + content），并在 `vendor/skill-garden/.trellis/0.6/overrides/bundles/control-plane-integrity.json` 中登记 `hooks/session-start/worktree-cwd`。
   - 核对并更新 `vendor/skill-garden/.trellis/0.6/overrides/conflicts.json`。

### Step 2 — Flower 主仓退场、Hook 跟随与忽略规则（`flower-trellis`）

1. 删除废弃源码：
   - `src/commands/worktree.js`
   - `src/lib/worktree-flower-state.js`
2. 更新 CLI、目录与文案：
   - `src/cli.js`（移除帮助项，保留 `worktree` 薄废弃报错退出码 `1`）
   - `src/lib/skill-catalog.js`（移除 `trellis-worktree`）
   - `src/commands/self-update.js`（更新 `project_unknown` 提示）
   - `README.md`（移除 `worktree` 命令与旧教程，补充原生 worktree 说明）
3. 更新 Hook 与忽略规则：
   - `src/assets/flower_update_hook.py`（`_project_dir` 跨 worktree 优先跟随 `cwd`）
   - `src/assets/flower_session_start.py`（跨 worktree 跟随 `cwd`、缺失 `.trellis` 时静默退出、子进程同步覆写 `*_PROJECT_DIR`）
   - `src/plugin/state/ignore-rules.js`（根规则块增加 `/.claude/worktrees/`）

### Step 3 — 刷新编译目标、快照与项目 Dogfood 副本

1. 运行 `npm run patch:targets` 刷新 `vendor/skill-garden/compiled-targets/0.6.14/`。
2. 运行 `npm run sync` 刷新 `enhancements/0.6/` 与 `enhancements/MANIFEST.json`。
3. 更新本仓 dogfood 副本：
   - 删除 `.claude/skills/trellis-worktree/`、`.agents/skills/trellis-worktree/`、`.trellis/scripts/worktree_setup.py`；
   - 同步更新 `.trellis/scripts/`（`flower_update_hook.py`、`flower_session_start.py`、`decision_log.py`、`task_progress.py`、`pre_check_state.py`、`spec_router.py`、`common/paths.py`、`common/active_task.py`）、`.claude/hooks/session-start.py`、`.claude/hooks/inject-workflow-state.py`、`.codex/hooks/inject-workflow-state.py`、`.claude/skills/trellis-flower-update/SKILL.md`、`.agents/skills/trellis-flower-update/SKILL.md` 以及根目录 `.gitignore` 受管块。

### Step 4 — 清理旧测试并补充原生 Worktree 兼容测试

1. 删除废弃测试：
   - `test/python/test_worktree_setup.py`
   - `test/js/worktree-cli.test.js`
   - `test/js/worktree-flower-state.test.js`
   - `test/js/worktree-setup.test.js`
2. 更新既有受影响测试：
   - `test/js/cli-help.test.js`（移除 `worktree` 帮助用例，增加 `flower-trellis worktree` 废弃提示零写盘退出码 `1` 断言）
   - `test/js/aliyun-ops-skill.test.js`（移除 `trellis-worktree` 目录断言）
   - `test/js/ci-impact.test.js`（替换示例路径中的 `worktree_setup.py`）
   - `test/python/test_python_compatibility.py`（迁移 CP936 UTF-8 JSON 往返测试，不再依赖 `worktree_setup.py`）
   - `test/python/test_workflow_state_hook.py`（更新 `<worktree-local-trellis-missing>` 提示断言）
3. 新增/扩展原生 worktree 兼容回归测试：
   - `test/js/flower-project-metadata.test.js`：验证根 `.gitignore` 忽略 `.claude/worktrees/` 及升级清理旧 `trellis-worktree` 与 `worktree_setup.py`（`removals.json`）。
   - `test/python/test_native_worktree_compat.py`（或融入现有 Hook/脚本测试）：覆盖 6 处 `.git` 边界防穿透、`paths.get_developer()` linked worktree 只读回退与软链拒绝、`flower_update_hook` / `flower_session_start` / `session-start.py` 在旧 `CLAUDE_PROJECT_DIR` + 新 worktree `cwd` 下的正确切换与无 `.trellis` 静默隔离。

### Step 5 — 全量验证与 Check-All 门禁

```bash
node scripts/check-patch-conflicts.mjs
npm run patch:targets:check
node scripts/check-ai-context-budget.mjs
node scripts/check-output-templates.mjs
node scripts/run-js-tests.mjs
node scripts/run-python-tests.mjs
git -C vendor/skill-garden diff --check
git diff --check
```

## Rollback Points

- Skill-Garden 与主仓按清晰边界分别修改，如任一步预检或 Patch 冲突门禁失败，可立即定位单补丁或回退单仓改动。
- 历史无关脏文件（`.trellis/tasks/11-11-confirmation-*`）全程保持不触碰。
