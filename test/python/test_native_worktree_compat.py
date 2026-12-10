#!/usr/bin/env python3
"""验证下线 trellis-worktree 后的原生 Git worktree 底层兼容契约。"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = ROOT / ".trellis/scripts"
VENDOR_SCRIPTS = ROOT / "vendor/skill-garden/.trellis/0.6/scripts"
FLOWER_UPDATE_HOOK = ROOT / "src/assets/flower_update_hook.py"
FLOWER_SESSION_START = ROOT / "src/assets/flower_session_start.py"
CLAUDE_SESSION_START = ROOT / ".claude/hooks/session-start.py"


def _load_module(name: str, path: Path):
    """按精确路径加载 Python 模块，不污染全局包状态。"""
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _git(repo: Path, *args: str) -> None:
    """执行隔离的 Git 命令用于构造真实 worktree 夹具。"""
    subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def _init_git_repo(repo: Path, *, with_trellis: bool = True) -> None:
    """初始化带首次提交的真实 Git 仓库。"""
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init", "-q")
    _git(repo, "checkout", "-q", "-B", "main")
    _git(repo, "config", "user.name", "Test Dev")
    _git(repo, "config", "user.email", "test@example.com")
    (repo / "README.md").write_text("# test\n", encoding="utf-8")
    if with_trellis:
        (repo / ".trellis").mkdir(parents=True, exist_ok=True)
        (repo / ".trellis/.version").write_text("0.6.14\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "init")


class NativeWorktreeCompatTest(unittest.TestCase):
    """覆盖 .git 边界防穿透、linked worktree 开发者回退与 Hook 跟随 cwd。"""

    def setUp(self) -> None:
        self._orig_sys_path = list(sys.path)
        if str(SCRIPTS_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPTS_DIR))

    def tearDown(self) -> None:
        sys.path[:] = self._orig_sys_path

    def _create_nested_worktree_without_trellis(self, base: Path) -> tuple[Path, Path]:
        """在主仓 `.claude/worktrees/no-trellis` 内创建无 `.trellis/` 的真实 linked worktree。"""
        main = base / "main"
        _init_git_repo(main, with_trellis=True)
        # 创建一条不含 .trellis 的孤立分支，模拟切出未初始化 Trellis 的历史分支
        _git(main, "checkout", "--orphan", "plain-branch")
        _git(main, "rm", "-rf", "-q", ".")
        (main / "plain.txt").write_text("plain\n", encoding="utf-8")
        _git(main, "add", "plain.txt")
        _git(main, "commit", "-q", "-m", "plain branch")
        # 切回 main 分支（恢复含 .trellis 的工作区）
        _git(main, "checkout", "-q", "main")
        nested = main / ".claude/worktrees/no-trellis"
        nested.parent.mkdir(parents=True, exist_ok=True)
        _git(main, "worktree", "add", "-q", str(nested), "plain-branch")
        return main, nested

    def test_all_root_finders_stop_at_nested_worktree_git_boundary(self) -> None:
        """嵌套 .claude/worktrees/<name> 无本地 .trellis 时，全部根目录解析必须停在 .git 边界。"""
        paths_mod = _load_module("compat_paths", SCRIPTS_DIR / "common/paths.py")
        active_task_mod = _load_module("compat_active_task", SCRIPTS_DIR / "common/active_task.py")
        decision_log_mod = _load_module("compat_decision_log", VENDOR_SCRIPTS / "decision_log.py")
        task_progress_mod = _load_module("compat_task_progress", VENDOR_SCRIPTS / "task_progress.py")
        pre_check_mod = _load_module("compat_pre_check_state", VENDOR_SCRIPTS / "pre_check_state.py")
        spec_router_mod = _load_module("compat_spec_router", VENDOR_SCRIPTS / "spec_router.py")

        with tempfile.TemporaryDirectory(prefix="flower-native-wt-boundary-") as temp:
            main, nested = self._create_nested_worktree_without_trellis(Path(temp))
            nested_sub = nested / "src"
            nested_sub.mkdir()

            self.assertEqual(paths_mod.get_repo_root(nested), nested.resolve())
            self.assertEqual(paths_mod.get_repo_root(nested_sub), nested.resolve())
            self.assertNotEqual(paths_mod.get_repo_root(nested), main.resolve())

            old_cwd = Path.cwd()
            try:
                os.chdir(nested_sub)
                self.assertIsNone(active_task_mod._find_repo_root_from_cwd())
                self.assertIsNone(decision_log_mod._repo_root())
                self.assertIsNone(task_progress_mod._find_repo_root(nested_sub))
                self.assertIsNone(pre_check_mod._find_repo_root(nested_sub))
                self.assertIsNone(spec_router_mod.find_trellis_root(nested_sub))

                # spec_router.main 在无本地 .trellis 的嵌套 worktree 中也不得回退到脚本所在主仓
                result = subprocess.run(
                    [sys.executable, "-X", "utf8", str(VENDOR_SCRIPTS / "spec_router.py"), "worktree"],
                    cwd=nested_sub,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    check=True,
                )
                self.assertIn("No .trellis/ directory found", result.stdout)
            finally:
                os.chdir(old_cwd)

    def test_get_developer_reads_main_worktree_fallback_readonly(self) -> None:
        """linked worktree 缺本地 .developer 时只读回退主 worktree，不写盘且拒绝软链与子模块。"""
        paths_mod = _load_module("compat_paths_dev", SCRIPTS_DIR / "common/paths.py")

        with tempfile.TemporaryDirectory(prefix="flower-native-wt-dev-") as temp:
            base = Path(temp)
            main = base / "main"
            _init_git_repo(main, with_trellis=True)
            main_dev = main / ".trellis/.developer"
            main_dev.write_text("name=alice\ninitialized_at=2026-12-10T00:00:00Z\n", encoding="utf-8")

            linked = base / "linked"
            _git(main, "worktree", "add", "-q", "-b", "feat/dev-fallback", str(linked))
            linked_dev = linked / ".trellis/.developer"
            self.assertFalse(linked_dev.exists())

            # 缺本地 .developer 时只读回退主 worktree，且不生成本地文件
            self.assertEqual(paths_mod.get_developer(linked), "alice")
            self.assertFalse(linked_dev.exists())

            # 存在本地 .developer 时优先读取本地文件
            linked_dev.write_text("name=bob\n", encoding="utf-8")
            self.assertEqual(paths_mod.get_developer(linked), "bob")
            linked_dev.unlink()

            # 主 worktree .developer 为软链时拒绝跟随（fail closed）
            external = base / "external-dev"
            external.write_text("name=evil\n", encoding="utf-8")
            main_dev.unlink()
            try:
                os.symlink(external, main_dev)
            except OSError:
                pass
            else:
                self.assertIsNone(paths_mod.get_developer(linked))

            # 子模块风格 .git 文件（无 commondir）不误判为 linked worktree
            submod = base / "submod"
            submod_gitdir = main / ".git/modules/submod"
            submod_gitdir.mkdir(parents=True, exist_ok=True)
            (submod / ".trellis").mkdir(parents=True, exist_ok=True)
            (submod / ".git").write_text(f"gitdir: {submod_gitdir}\n", encoding="utf-8")
            self.assertIsNone(paths_mod.get_developer(submod))

    def test_flower_update_hook_follows_switched_worktree_cwd(self) -> None:
        """CLAUDE_PROJECT_DIR 停在主仓但 cwd 切入另一 worktree 时，flower_update_hook 跟随新 worktree。"""
        hook_mod = _load_module("compat_update_hook", FLOWER_UPDATE_HOOK)

        with tempfile.TemporaryDirectory(prefix="flower-native-wt-update-") as temp:
            base = Path(temp)
            main = base / "main"
            _init_git_repo(main, with_trellis=True)
            linked = base / "linked"
            _git(main, "worktree", "add", "-q", "-b", "feat/update-cwd", str(linked))
            (main / "sub").mkdir()
            (linked / "nested").mkdir()

            with patch.dict(os.environ, {"CLAUDE_PROJECT_DIR": str(main)}, clear=False):
                # 同 worktree 子目录继续返回主仓根
                self.assertEqual(hook_mod._project_dir({"cwd": str(main / "sub")}), main.resolve())
                # 切入其他 worktree（含子目录）时跟随目标 worktree 根
                self.assertEqual(hook_mod._project_dir({"cwd": str(linked)}), linked.resolve())
                self.assertEqual(hook_mod._project_dir({"cwd": str(linked / "nested")}), linked.resolve())

            # 切入未安装 Trellis/Flower 的其他 worktree 且本机无全局 CLI 时静默跳过，不误报 bootstrap
            _, no_trellis_wt = self._create_nested_worktree_without_trellis(base / "plain-case")
            plain_main = (base / "plain-case/main").resolve()
            import io
            from contextlib import redirect_stdout
            buf = io.StringIO()
            with patch.dict(os.environ, {"CLAUDE_PROJECT_DIR": str(plain_main), "TRELLIS_HOOKS": "1", "TRELLIS_DISABLE_HOOKS": "0"}, clear=False), \
                 patch.object(hook_mod, "_executable_status", return_value="missing"), \
                 patch("sys.stdin", io.StringIO(json.dumps({"cwd": str(no_trellis_wt)}))), \
                 redirect_stdout(buf):
                hook_mod.main([])
            self.assertEqual(buf.getvalue().strip(), "")

    def test_flower_session_start_follows_worktree_and_silences_missing_trellis(self) -> None:
        """flower_session_start 跨 worktree 时同步覆写 *_PROJECT_DIR；目标缺 .trellis 时静默退出。"""
        with tempfile.TemporaryDirectory(prefix="flower-native-wt-ss-") as temp:
            base = Path(temp)
            main, no_trellis_wt = self._create_nested_worktree_without_trellis(base)
            # 在主仓写入包装脚本和原生 stub hook
            wrapper = main / ".trellis/scripts/flower_session_start.py"
            wrapper.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(FLOWER_SESSION_START, wrapper)

            stub_hook_code = (
                "import json, os, sys\n"
                "data = json.loads(sys.stdin.read())\n"
                "marker = os.environ.get('CLAUDE_PROJECT_DIR', '')\n"
                "body = (\n"
                "    f'<current-state>ROOT={data[\"cwd\"]}|ENV={marker}</current-state>\\n\\n'\n"
                "    '<trellis-workflow>\\nSTUB\\n</trellis-workflow>'\n"
                ")\n"
                "print(json.dumps({'hookSpecificOutput': {'hookEventName': 'SessionStart', "
                "'additionalContext': body}}))\n"
            )
            (main / ".claude/hooks").mkdir(parents=True, exist_ok=True)
            (main / ".claude/hooks/session-start.py").write_text(stub_hook_code, encoding="utf-8")
            (main / ".claude/hooks/inject-workflow-state.py").write_text(
                "import json, sys\nprint(json.dumps({'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': 'WF_OK'}}))\n",
                encoding="utf-8",
            )
            _git(main, "add", ".trellis/scripts/flower_session_start.py", ".claude/hooks")
            _git(main, "commit", "-q", "-m", "add hooks")

            linked_with_trellis = base / "linked-with-trellis"
            _git(main, "worktree", "add", "-q", "-b", "feat/ss-cwd", str(linked_with_trellis))

            env = {**os.environ, "CLAUDE_PROJECT_DIR": str(main), "PYTHONDONTWRITEBYTECODE": "1"}

            # 1) cwd 指向无 .trellis 的嵌套 worktree -> 静默退出 0，不泄露主仓上下文
            silent = subprocess.run(
                [sys.executable, "-X", "utf8", str(wrapper), "--hook", ".claude/hooks/session-start.py", "--part", "state"],
                cwd=no_trellis_wt,
                env=env,
                input=json.dumps({"cwd": str(no_trellis_wt), "session_id": "s1"}),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
            )
            self.assertEqual(silent.stdout.strip(), "")

            # 2) cwd 指向含 .trellis 的另一 worktree -> 切到目标根且同步覆写子进程 CLAUDE_PROJECT_DIR
            switched = subprocess.run(
                [sys.executable, "-X", "utf8", str(wrapper), "--hook", ".claude/hooks/session-start.py", "--part", "state"],
                cwd=linked_with_trellis,
                env=env,
                input=json.dumps({"cwd": str(linked_with_trellis), "session_id": "s2"}),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
            )
            payload = json.loads(switched.stdout)
            ctx = payload["hookSpecificOutput"]["additionalContext"]
            self.assertIn(f"ROOT={linked_with_trellis.resolve()}", ctx)
            self.assertIn(f"ENV={linked_with_trellis.resolve()}", ctx)
            self.assertNotIn(str(main.resolve()), ctx)

    def test_patched_claude_session_start_follows_worktree_cwd(self) -> None:
        """上游 patched session-start.py 在旧 CLAUDE_PROJECT_DIR 下仍优先加载新 worktree 的 .trellis。"""
        with tempfile.TemporaryDirectory(prefix="flower-native-wt-native-ss-") as temp:
            base = Path(temp)
            main = base / "main"
            _init_git_repo(main, with_trellis=True)
            shutil.copytree(
                SCRIPTS_DIR / "common",
                main / ".trellis/scripts/common",
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
            )
            (main / ".trellis/workflow.md").write_text("# Workflow\n## Phase Index\nMAIN_WORKFLOW\n## Phase 1: Plan\n", encoding="utf-8")
            _git(main, "add", ".trellis/workflow.md", ".trellis/scripts/common")
            _git(main, "commit", "-q", "-m", "main workflow")

            linked = base / "linked"
            _git(main, "worktree", "add", "-q", "-b", "feat/native-ss", str(linked))
            (linked / ".trellis/workflow.md").write_text("# Workflow\n## Phase Index\nLINKED_WORKFLOW_ONLY\n## Phase 1: Plan\n", encoding="utf-8")

            env = {**os.environ, "CLAUDE_PROJECT_DIR": str(main), "PYTHONDONTWRITEBYTECODE": "1"}
            result = subprocess.run(
                [sys.executable, "-X", "utf8", str(CLAUDE_SESSION_START)],
                cwd=linked,
                env=env,
                input=json.dumps({"cwd": str(linked), "session_id": "s-native"}),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(result.returncode, 0, f"stderr={result.stderr!r} stdout={result.stdout!r}")
            output = json.loads(result.stdout)
            context = output["hookSpecificOutput"]["additionalContext"]
            self.assertIn("LINKED_WORKFLOW_ONLY", context)
            self.assertNotIn("MAIN_WORKFLOW", context)

            # 切入不含 .trellis/ 的 worktree 时直接静默退出 0，不因缺 common 模块崩溃
            _, no_trellis_wt = self._create_nested_worktree_without_trellis(base / "no-trellis-case")
            silent_env = {**os.environ, "CLAUDE_PROJECT_DIR": str(base / "no-trellis-case/main"), "PYTHONDONTWRITEBYTECODE": "1"}
            silent_res = subprocess.run(
                [sys.executable, "-X", "utf8", str(CLAUDE_SESSION_START)],
                cwd=no_trellis_wt,
                env=silent_env,
                input=json.dumps({"cwd": str(no_trellis_wt), "session_id": "s-plain"}),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(silent_res.returncode, 0, f"stderr={silent_res.stderr!r}")
            self.assertEqual(silent_res.stdout.strip(), "")


if __name__ == "__main__":
    unittest.main()
