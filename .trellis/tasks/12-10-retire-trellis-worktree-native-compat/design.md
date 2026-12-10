# Design — 下线 `trellis-worktree` 并补齐原生 Git Worktree 底层兼容

## 1. 总体架构与取舍

本次改造用“**删除重编排层 + 补齐 4 项薄底层兼容**”替代约 4,500 行的 `trellis-worktree` 子系统：

1. **Git worktree 生命周期所有权回归原生**：创建、切换、删除、分支管理全部交回 `git worktree` 以及 Claude (`EnterWorktree`/`ExitWorktree`) / Codex 宿主内置能力，不再维护 `<git-common-dir>/trellis/registry-v1.json`。
2. **退场平滑性**：
   - CLI 层保留 `flower-trellis worktree` 的只读废弃拦截（退出码 `1`，零写盘，清晰说明改用原生 worktree），防止透传给上游 `trellis` 导致误导报错。
   - 内容层通过 `vendor/skill-garden/.trellis/0.6/overrides/removals.json` 声明旧受管文件（全部 18 个平台 Skill 目录的 `trellis-worktree/SKILL.md` + `.trellis/scripts/worktree_setup.py`），使旧项目升级时自动清理，无需手工删残留。
3. **底层四项兼容最小侵入**：
   - 所有向上找 `.trellis` 的脚本统一在 `.git` 边界停止；
   - `paths.py:get_developer()` 在 linked worktree 缺本地 `.developer` 时只读回退主 worktree；
   - `flower_update_hook.py`、`flower_session_start.py`、`session-start.py` 在 `cwd` 切入不同 worktree 时优先跟随 `cwd` 对应的 worktree 根；
   - `ignore-rules.js` 根 `.gitignore` 受管块追加 `/.claude/worktrees/`。

---

## 2. 模块与变更设计

### 2.1 Skill-Garden 0.6 退场与清理 (`vendor/skill-garden/.trellis/0.6/`)

- **删除目录/文件**：
  - `.claude/skills/trellis-worktree/`
  - `.agents/skills/trellis-worktree/`
  - `scripts/worktree_setup.py`
- **更新 `overrides/removals.json`**：追加以下 19 条路径（对应 `src/constants.js` `ENHANCEMENT_SKILL_TARGETS` 全部 18 个 Skill 根目录 + `worktree_setup.py`）：
  - `.claude/skills/trellis-worktree/SKILL.md`
  - `.agents/skills/trellis-worktree/SKILL.md`
  - `.cursor/skills/trellis-worktree/SKILL.md`
  - `.opencode/skills/trellis-worktree/SKILL.md`
  - `.kilocode/skills/trellis-worktree/SKILL.md`
  - `.kiro/skills/trellis-worktree/SKILL.md`
  - `.agent/skills/trellis-worktree/SKILL.md`
  - `.devin/skills/trellis-worktree/SKILL.md`
  - `.qoder/skills/trellis-worktree/SKILL.md`
  - `.codebuddy/skills/trellis-worktree/SKILL.md`
  - `.github/skills/trellis-worktree/SKILL.md`
  - `.factory/skills/trellis-worktree/SKILL.md`
  - `.grok/skills/trellis-worktree/SKILL.md`
  - `.omp/skills/trellis-worktree/SKILL.md`
  - `.snow/skills/trellis-worktree/SKILL.md`
  - `.trae/skills/trellis-worktree/SKILL.md`
  - `.reasonix/skills/trellis-worktree/SKILL.md`
  - `.zcode/skills/trellis-worktree/SKILL.md`
  - `.trellis/scripts/worktree_setup.py`
- **更新文案**：
  - `.claude/skills/trellis-flower-update/SKILL.md` & `.agents/skills/trellis-flower-update/SKILL.md`（保持逐字节一致）：第 26 行 `project_unknown` 说明改为：“说明 CLI 未发现新版，但项目 Flower 版本无法确认。先核对当前目录的 `.flower/plugin-lock.json` 与 `.trellis/` 是否存在；若为缺少 `.trellis/` 的新分支 worktree，按需运行 `flower-trellis init` 或切回已安装分支，不推定需要升级来源或盲目重装。”
  - `overrides/patches/hooks/inject-workflow-state/shared-runtime/worktree-root-content.py`：`<worktree-local-trellis-missing>` 改为：
    ```text
    The current Git worktree has no local .trellis directory. Run `flower-trellis init` if this branch needs Trellis, or switch to a worktree that has `.trellis/`.
    ```
  - `vendor/skill-garden/README.md`：移除 `trellis-worktree` 表格行。

### 2.2 Skill-Garden 0.6 根目录边界与开发者只读回退

#### A. 自有脚本补齐 `.git` 边界停止
以下 4 个脚本在向上循环查找 `.trellis` 时，于检查完 `(current / ".trellis").is_dir()` 后立即判定：
```python
if (current / ".git").exists() or (current / ".git").is_symlink():
    return None
```
- `vendor/skill-garden/.trellis/0.6/scripts/decision_log.py` (`_repo_root`)
- `vendor/skill-garden/.trellis/0.6/scripts/task_progress.py` (`_find_repo_root`)
- `vendor/skill-garden/.trellis/0.6/scripts/spec_router.py` (`find_trellis_root`)
- `vendor/skill-garden/.trellis/0.6/scripts/pre_check_state.py` (`_find_repo_root`：遇到 `.git` 边界立即 `return None`，不再落入 `script_root = Path(__file__).resolve().parents[2]` 跨 worktree 写主仓)

#### B. 上游脚本 Patch（`vendor/skill-garden/.trellis/0.6/overrides/patches/`）

1. **在 `scripts/runtime-state-integrity/patch.json` 新增 2 个 operation**（已属于 `control-plane-integrity` full-only bundle）：
   - `active-task-repo-root-boundary`（目标 `.trellis/scripts/common/active_task.py`，`markerStyle: "hash"`）：
     - selector 匹配 `_find_repo_root_from_cwd()`；
     - content 在 `(current / DIR_WORKFLOW).is_dir()` 之后增加 `if (current / ".git").exists() or (current / ".git").is_symlink(): return None`。
   - `paths-worktree-root-and-developer`（目标 `.trellis/scripts/common/paths.py`，`markerStyle: "hash"`）：
     - selector 匹配 `get_repo_root()` + `get_developer()` 相邻片段（第 43–95 行）；
     - `get_repo_root(start_path)`: 向上循环中遇到 `(current / ".git").exists() or (current / ".git").is_symlink()` 且当前层无 `.trellis/` 时停止，返回 `(start_path or Path.cwd()).resolve()`（保持既有 `Path` 非空返回类型，且不穿透到父仓 `.trellis`）；
     - 新增私有辅助 `_linked_worktree_main_root(repo_root: Path) -> Path | None`：
       - 仅当 `dot_git = repo_root / ".git"` 不是软链且是普通文件时读取首行 `gitdir: <dir>`；
       - 解析 `gitdir`（相对路径以 `repo_root` 为基准）；
       - 检查 `commondir_file = gitdir / "commondir"`（非软链普通文件），解析 `common_dir`（相对路径以 `gitdir` 为基准）；
       - 若 `common_dir.name == ".git"` 且 `common_dir.is_dir()`，返回 `common_dir.parent`（否则 bare repo 返回 `None`）；所有 OSError/格式异常静默返回 `None`。
     - `get_developer(repo_root)`:
       - 提取 `_read_developer_file(dev_file)`（拒绝软链，仅读普通文件 `name=` 行，空值返回 `None`）；
       - 先读 `repo_root / DIR_WORKFLOW / FILE_DEVELOPER`，命中即返回；
       - 缺失时调用 `_linked_worktree_main_root(repo_root)`，若存在不同主 worktree 根则只读尝试读取 `main_root / DIR_WORKFLOW / FILE_DEVELOPER`。

2. **在 `hooks/session-start/update-boundary/patch.json` 或新 Patch `hooks/session-start/worktree-cwd/patch.json`（纳入 `control-plane-integrity` bundle）**：
   - 采用独立 Patch 目录 `hooks/session-start/worktree-cwd/patch.json`（职责清晰、不耦合 `update-boundary`），`id: "session-start-worktree-cwd"`，`purpose: "control_plane_integrity"`，operation `id: "session-start-worktree-cwd-resolution"`，目标覆盖 9 平台 `session-start.py`（`markerStyle: "hash"`，`missing: "skip"`），并纳入 `overrides/bundles/control-plane-integrity.json`。
   - 逻辑（纯路径解析，零子进程）：
     - 定义局部 helper `_nearest_git_root(path: Path) -> Path | None`（向上查找包含 `.git` 文件/目录/软链的最近目录）；
     - 先解析 `env_dir`（沿用原 `project_dir_env_vars` 顺序）和 `cwd_dir = Path(_normalize_windows_shell_path(hook_input.get("cwd", "."))).resolve()`；
     - 若 `hook_input.get("cwd")` 非空，且 `cwd_git_root = _nearest_git_root(cwd_dir)` 存在：
       - 若 `env_dir is None`，则 `project_dir = cwd_git_root`；
       - 若 `env_dir` 存在，但 `_nearest_git_root(env_dir) != cwd_git_root`（说明宿主已切入不同 Git worktree，而 `*_PROJECT_DIR` 仍停留在旧 worktree），则 `project_dir = cwd_git_root`！
     - 其余场景完全保留原行为（`project_dir = env_dir or cwd_dir`）。
   - 更新 `vendor/skill-garden/.trellis/0.6/overrides/conflicts.json`（如有必要为新增 Patch 补齐正向/冲突规则校验，不破坏现有单 catalog 规则）。

### 2.3 Flower Hook 运行时兼容 (`src/assets/`)

1. **`src/assets/flower_update_hook.py`**：
   - 新增 `_nearest_git_root(start: Path) -> Path | None`；
   - `_project_dir(hook_input)` 遵循与 `session-start.py` 完全对称的规则：当 `hook_input.get("cwd")` 非空且其所属 Git worktree 根与 `*_PROJECT_DIR` 所属 Git worktree 根不同时，优先返回 `cwd` 所在 worktree 根；否则保持既有 `*_PROJECT_DIR` 优先逻辑。
2. **`src/assets/flower_session_start.py`**：
   - 新增 `_nearest_git_root(start: Path) -> Path | None` 与 `_resolve_effective_root(script_root: Path, hook_input: dict) -> tuple[Path, bool]`：
     - `script_root = Path(__file__).resolve().parents[2]`；
     - 若 `hook_input.get("cwd")` 非空，解析 `cwd_git_root = _nearest_git_root(cwd_path)`；
     - 当 `cwd_git_root` 存在且与 `_nearest_git_root(script_root)` 不同时，说明已切换到另一个 worktree，将目标根设为 `cwd_git_root`；
     - 若目标根缺少 `.trellis/` 或缺少 `root / args.hook`，静默返回 `0`（不输出任何主仓上下文，不报错刷屏）。
   - `_run_native_hook` 与 `_run_workflow_state_refresh` 构造子进程 `environment` 时，同步把已存在于环境中的 `*_PROJECT_DIR`（`CLAUDE_PROJECT_DIR`、`CODEX_PROJECT_DIR`、`CURSOR_PROJECT_DIR`、`GEMINI_PROJECT_DIR`、`QODER_PROJECT_DIR`、`CODEBUDDY_PROJECT_DIR`、`TRAE_PROJECT_DIR`、`FACTORY_PROJECT_DIR`、`KIRO_PROJECT_DIR`、`COPILOT_PROJECT_DIR`、`ZCODE_PROJECT_DIR`）重写为 `str(root)`，确保下游原生 hook 不会再被旧环境变量拉回主仓。

### 2.4 Flower 忽略规则与 CLI 退场 (`src/`)

1. **`src/plugin/state/ignore-rules.js`**：
   - `mergeFlowerIgnoreRules(current, { root: true })` 生成的规则由：
     `["!/.flower/", "/.flower/*", "!/.flower/.gitignore", "!/.flower/plugins.json", "!/.flower/plugin-lock.json"]`
     扩展为末尾增加 `"/.claude/worktrees/"`。
   - `.flower/.gitignore`（`root: false`）保持不变。
   - 更新顶行注释，去掉 `兼容 worktree 准备入口`。
2. **`src/cli.js`**：
   - 移除 `printHelp()` 中的 `worktree` 命令行与 `Worktree:` 帮助段。
   - 对 `cmd === "worktree"` 保留薄废弃处理：不调用任何外部脚本或读写磁盘，向 `stderr` 打印简明中文提示（`flower-trellis worktree 已下线：请直接使用原生 git worktree 或 Claude/Codex 宿主内置 worktree。`），设置 `process.exitCode = 1`。
3. **删除废弃模块与更新目录/文案**：
   - 删除 `src/commands/worktree.js`、`src/lib/worktree-flower-state.js`；
   - `src/lib/skill-catalog.js` 移除 `"trellis-worktree"`；
   - `src/commands/self-update.js` 第 205 行改为 `"  · 项目 Flower 版本无法确认，未执行更新；请先确认当前目录的 .flower/plugin-lock.json 或按需执行 flower-trellis init"`；
   - `README.md` 移除 `worktree` 命令表格行与原 Worktree 章节，替换为简短的“原生 Git Worktree 协作说明”。

---

## 3. 兼容性、安全边界与回滚

- **兼容性**：
  - 旧项目升级：`flower-trellis update` 通过 `removals.json` 自动清理旧 `trellis-worktree/SKILL.md`（18 平台）和 `.trellis/scripts/worktree_setup.py`，并自动移除已变空的 `trellis-worktree` 目录。
  - 老用户脚本误调用 `flower-trellis worktree ...`：收到明确中文废弃提示和退出码 `1`，零写盘。
  - `test_python_compatibility.py` 原测试曾加载 `worktree_setup.py` 验证 CP936 UTF-8 JSON 往返，需迁移到现存 Skill-Garden 脚本或直接验证子进程 UTF-8 往返，不丢失 Python 3.8 / CP936 兼容覆盖。
- **安全边界**：
  - `paths.py` 的 linked worktree 开发者只读回退拒绝跟随软链、仅读普通文件、绝不向主 worktree 写入任何文件。
  - `.git` 边界停止防止嵌套 worktree 越权读取/修改父仓 `.trellis`。
  - `flower_session_start.py` 在目标 worktree 缺失 `.trellis` 时静默退出，不泄露主仓状态。
- **回滚**：所有变更均通过精确提交分别记录在 `vendor/skill-garden` 与 `flower-trellis`，可按提交完整回退。
