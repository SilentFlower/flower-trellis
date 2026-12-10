"""确认入口查询和 Hook 使用项目内 Python。"""

import io
import json
import subprocess
import sys
import tempfile
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ASSET = Path(__file__).resolve().parents[2] / "src/assets/flower_confirmation_hook.py"
SPEC = spec_from_file_location("confirmation_hook_test", ASSET)
HOOK = module_from_spec(SPEC)
SPEC.loader.exec_module(HOOK)


class FlowerConfirmationHookTest(unittest.TestCase):
    """覆盖项目入口、失败原因及原始事件转发。"""

    def test_local_entry_wins_over_global_and_is_reported_as_argv(self):
        """真实子进程解析本仓入口，返回 argv，不启动默认动作。"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / ".trellis/scripts").mkdir(parents=True)
            entry_file = root / ".trellis/scripts/flower_confirmation.py"
            entry_file.write_text("raise RuntimeError('不应执行')", encoding="utf-8")
            result = subprocess.run([sys.executable, "-X", "utf8", str(ASSET), "--entry"],
                                    cwd=str(root), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    encoding="utf-8", timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            entry = json.loads(result.stdout)["entry"]
            self.assertEqual(entry, [sys.executable, "-X", "utf8", str(entry_file)])

    def test_other_project_cannot_borrow_a_similarly_named_local_bin(self):
        """旧本地 Node 文件不能代替项目 Python 入口。"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "bin").mkdir()
            (root / "bin/flower-trellis.js").write_text("", encoding="utf-8")
            (root / "package.json").write_text('{"name":"another-project"}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Python.*入口缺失"):
                HOOK.resolve_confirmation_entry(root)

    def test_missing_entry_reports_a_reason_instead_of_empty_success(self):
        """缺入口给出机器可读的人工原因，不把无输出当作探测结果。"""
        with tempfile.TemporaryDirectory() as directory:
            output = io.StringIO()
            with patch.object(HOOK.sys, "argv", [str(ASSET), "--entry"]), \
                    patch.object(HOOK.Path, "cwd", return_value=Path(directory)), \
                    patch.object(HOOK.sys, "stdout", output):
                self.assertEqual(HOOK.main(), 1)
            value = json.loads(output.getvalue())
            self.assertIsNone(value["entry"])
            self.assertIn("入口", value["reason"])

    def test_event_forwarding_uses_the_same_entry_and_original_payload(self):
        """入口查询不改变 Codex/Claude 原生事件载荷和平台选择。"""
        with tempfile.TemporaryDirectory() as directory:
            raw = json.dumps({"cwd": directory, "hook_event_name": "UserPromptSubmit"}).encode("utf-8")
            for platform in ("codex", "claude"):
                with patch.object(HOOK.sys, "argv", [str(ASSET), "--platform", platform]), \
                        patch.object(HOOK.sys, "platform", "linux"), \
                        patch.object(HOOK.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(raw))), \
                        patch.object(HOOK.sys, "stdout", io.StringIO()), \
                        patch.object(HOOK, "resolve_confirmation_entry", return_value=["python", "project.py"]), \
                        patch.object(HOOK.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=b"{}")) as run:
                    self.assertEqual(HOOK.main(), 0)
                self.assertEqual(run.call_args[0][0], ["python", "project.py", "hook", "--platform", platform])
                self.assertEqual(run.call_args[1]["input"], raw)
                self.assertEqual(run.call_args[1]["timeout"], HOOK.HOOK_FORWARD_TIMEOUT)
                self.assertEqual(HOOK.HOOK_FORWARD_TIMEOUT, 8)

    def test_forward_timeout_exits_zero_without_blocking_prompt(self):
        """转发子进程超时时静默返回 0，不阻断用户普通对话。"""
        with tempfile.TemporaryDirectory() as directory:
            raw = json.dumps({"cwd": directory, "hook_event_name": "UserPromptSubmit"}).encode("utf-8")
            output = io.StringIO()
            with patch.object(HOOK.sys, "argv", [str(ASSET)]), \
                    patch.object(HOOK.sys, "platform", "linux"), \
                    patch.object(HOOK.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(raw))), \
                    patch.object(HOOK.sys, "stdout", output), \
                    patch.object(HOOK, "resolve_confirmation_entry", return_value=["python", "project.py"]), \
                    patch.object(
                        HOOK.subprocess,
                        "run",
                        side_effect=subprocess.TimeoutExpired(["python", "project.py"], HOOK.HOOK_FORWARD_TIMEOUT),
                    ):
                self.assertEqual(HOOK.main(), 0)
            self.assertEqual(output.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
