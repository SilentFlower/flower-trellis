"""统一阿里云运维 Skill 的配置、签名与 MSE 安全边界测试。"""

from __future__ import annotations

import contextlib
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.parse


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = (
    ROOT
    / "vendor/skill-garden/.common/.codex/skills/aliyun-ops/scripts"
)
sys.dont_write_bytecode = True
sys.path.insert(0, str(SCRIPTS))

import aliyun_common  # noqa: E402
import aliyun_rpc_v1  # noqa: E402
import ack  # noqa: E402
import ack_roa_v3  # noqa: E402
import dms  # noqa: E402
import mse  # noqa: E402


class AliyunCommonEnvTest(unittest.TestCase):
    """验证统一配置与旧配置的只读优先级。"""

    def setUp(self) -> None:
        """创建隔离 HOME。"""
        self.temp = tempfile.TemporaryDirectory(prefix="flower-aliyun-ops-")
        self.home = Path(self.temp.name)

    def tearDown(self) -> None:
        """清理隔离 HOME。"""
        self.temp.cleanup()

    def write_env(self, relative: str, content: str) -> Path:
        """写入权限为 600 的测试 ENV 文件。

        Args:
            relative: 相对隔离 HOME 的路径。
            content: ENV 文件内容。

        Returns:
            已创建文件路径。
        """
        path = self.home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        path.chmod(0o600)
        return path

    def test_default_files_only_fill_missing_values(self) -> None:
        """进程变量和统一文件优先，旧文件只补空值。"""
        self.write_env(
            ".config/aliyun-ops/env",
            "ALIYUN_ACCESS_KEY_ID=unified-ak\nSHARED=unified\n",
        )
        self.write_env(
            ".config/aliyun-dms-query/env",
            "ALIYUN_ACCESS_KEY_ID=legacy-ak\nALIYUN_ACCESS_KEY_SECRET=dms-sk\n"
            "DMS_ONLY=1\n",
        )
        self.write_env(
            ".config/aliyun-sls-query/env",
            "ALIYUN_ACCESS_KEY_SECRET=sls-sk\nSLS_ONLY=1\n",
        )

        with mock.patch.dict(
            os.environ,
            {"HOME": str(self.home), "USERPROFILE": str(self.home), "SHARED": "process"},
            clear=True,
        ):
            loaded = aliyun_common.load_product_env("dms")
            self.assertEqual(os.environ["SHARED"], "process")
            self.assertEqual(os.environ["ALIYUN_ACCESS_KEY_ID"], "unified-ak")
            self.assertEqual(os.environ["ALIYUN_ACCESS_KEY_SECRET"], "dms-sk")
            self.assertEqual(os.environ["DMS_ONLY"], "1")
            self.assertEqual(os.environ["SLS_ONLY"], "1")
            self.assertEqual(len(loaded), 3)

    def test_explicit_missing_file_fails_without_fallback(self) -> None:
        """显式文件缺失时不读取已存在的默认文件。"""
        self.write_env(
            ".config/aliyun-ops/env",
            "ALIYUN_ACCESS_KEY_ID=should-not-load\n",
        )
        missing = self.home / "missing.env"
        with mock.patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            with self.assertRaises(FileNotFoundError):
                aliyun_common.load_product_env("sls", str(missing))
            self.assertNotIn("ALIYUN_ACCESS_KEY_ID", os.environ)

    def test_product_env_file_beats_unified_env_file_variable(self) -> None:
        """产品级显式文件优先于统一显式文件。"""
        product = self.write_env("product.env", "SOURCE=product\n")
        unified = self.write_env("unified.env", "SOURCE=unified\n")
        with mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "ALIYUN_MSE_ENV_FILE": str(product),
                "ALIYUN_OPS_ENV_FILE": str(unified),
            },
            clear=True,
        ):
            aliyun_common.load_product_env("mse")
            self.assertEqual(os.environ["SOURCE"], "product")

    def test_ack_uses_its_product_env_file(self) -> None:
        """ACK 可使用独立 ENV 文件且不会读取统一文件。"""
        product = self.write_env("ack.env", "SOURCE=ack\n")
        unified = self.write_env("unified.env", "SOURCE=unified\n")
        with mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "ALIYUN_ACK_ENV_FILE": str(product),
                "ALIYUN_OPS_ENV_FILE": str(unified),
            },
            clear=True,
        ):
            loaded = aliyun_common.load_product_env("ack")

        self.assertEqual(loaded, [str(product)])

    def test_env_file_is_not_modified(self) -> None:
        """加载配置不会改写内容、权限或修改时间。"""
        path = self.write_env("explicit.env", "ALIYUN_ACCESS_KEY_ID=test-ak\n")
        before = (path.read_bytes(), stat.S_IMODE(path.stat().st_mode), path.stat().st_mtime_ns)
        with mock.patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            aliyun_common.load_product_env("dms", str(path))
        after = (path.read_bytes(), stat.S_IMODE(path.stat().st_mode), path.stat().st_mtime_ns)
        self.assertEqual(after, before)

    def test_insecure_env_file_is_rejected(self) -> None:
        """非 Windows 平台拒绝组或其它用户可读的凭证文件。"""
        if os.name == "nt":
            self.skipTest("Windows 不提供一致的 POSIX 权限语义")
        path = self.write_env("insecure.env", "ALIYUN_ACCESS_KEY_ID=test-ak\n")
        path.chmod(0o644)
        with mock.patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            with self.assertRaises(PermissionError):
                aliyun_common.load_product_env("dms", str(path))


class AliyunRpcV1Test(unittest.TestCase):
    """验证共享 RPC v1 请求契约。"""

    def test_get_request_contains_business_and_common_parameters(self) -> None:
        """GET 请求携带 Action、Version、RegionId 与签名。"""
        response = mock.MagicMock()
        response.status = 200
        response.read.return_value = b'{"Success":true}'
        context = mock.MagicMock()
        context.__enter__.return_value = response
        context.__exit__.return_value = False

        with mock.patch.object(
            aliyun_rpc_v1.urllib.request,
            "urlopen",
            return_value=context,
        ) as urlopen:
            status, body = aliyun_rpc_v1.rpc_request(
                "mse.cn-shanghai.aliyuncs.com",
                "2019-05-31",
                "ListClusters",
                {"RegionId": "cn-shanghai", "Ignored": None},
                "test-ak",
                "test-sk",
                method="GET",
            )

        request = urlopen.call_args.args[0]
        query = urllib.parse.parse_qs(urllib.parse.urlparse(request.full_url).query)
        self.assertEqual(status, 200)
        self.assertTrue(body["Success"])
        self.assertEqual(query["Action"], ["ListClusters"])
        self.assertEqual(query["Version"], ["2019-05-31"])
        self.assertEqual(query["RegionId"], ["cn-shanghai"])
        self.assertIn("Signature", query)
        self.assertNotIn("Ignored", query)


class DmsReadonlyGuardTest(unittest.TestCase):
    """验证 DMS 只读通道不会接收混合语句或 CTE 写操作。"""

    def query_args(self, sql: str) -> SimpleNamespace:
        """构造 DMS query 命令参数。

        Args:
            sql: 待检查的 SQL 脚本。

        Returns:
            可供 ``cmd_query`` 使用的参数对象。
        """
        return SimpleNamespace(
            sql=sql,
            file=None,
            tid="1",
            db="2",
            logic=False,
            timeout=30,
            format="json",
        )

    def test_readonly_statements_still_execute(self) -> None:
        """多条只读语句、注释和只读 CTE 仍可执行。"""
        sql = "SELECT 'a;UPDATE'; -- UPDATE in comment\nWITH cte AS (SELECT 1) SELECT * FROM cte"
        output = io.StringIO()
        with mock.patch.object(
            dms,
            "rpc",
            return_value=(200, {"Success": True, "Results": []}),
        ) as request:
            with contextlib.redirect_stdout(output):
                result = dms.cmd_query(self.query_args(sql), "ak", "sk")

        self.assertEqual(result, 0)
        request.assert_called_once()
        self.assertEqual(request.call_args.args[0], "ExecuteScript")

    def test_mutating_statements_are_rejected_before_rpc(self) -> None:
        """混合语句、CTE 写操作和 MySQL 可执行注释都在 RPC 前拒绝。"""
        cases = (
            ("SELECT 1; UPDATE t_xxx SET c_a=1", "UPDATE"),
            ("WITH cte AS (SELECT 1) UPDATE t_xxx SET c_a=1", "UPDATE"),
            ("SELECT 1 /*!; DELETE FROM t_xxx */", "MYSQL_EXEC_COMMENT"),
        )
        for sql, keyword in cases:
            with self.subTest(sql=sql):
                error = io.StringIO()
                with mock.patch.object(dms, "rpc") as request:
                    with contextlib.redirect_stderr(error):
                        result = dms.cmd_query(self.query_args(sql), "ak", "sk")

                self.assertEqual(result, 2)
                request.assert_not_called()
                self.assertIn(f"({keyword})", error.getvalue())


class DmsOrderTest(unittest.TestCase):
    """验证 DMS 数据变更工单使用服务端要求的大驼峰参数。"""

    def test_order_param_uses_pascal_case_fields(self) -> None:
        """Param 使用大驼峰字段，RPC 顶层不再重复传影响行数。"""
        args = SimpleNamespace(
            sql="UPDATE t_xxx SET c_a = 1 WHERE id = 1",
            file=None,
            tid="1",
            db="2",
            logic=False,
            rows=1,
            classify=None,
            rollback="UPDATE t_xxx SET c_a = 0 WHERE id = 1",
            comment="测试",
            yes=True,
        )
        with mock.patch.object(
            dms,
            "rpc",
            return_value=(200, {"Success": True, "CreateOrderResult": [1]}),
        ) as request, contextlib.redirect_stdout(io.StringIO()):
            result = dms.cmd_order(args, "ak", "sk")

        self.assertEqual(result, 0)
        action, params = request.call_args.args[:2]
        self.assertEqual(action, "CreateDataCorrectOrder")
        self.assertNotIn("EstimateAffectRows", params)
        param = json.loads(params["Param"])
        self.assertEqual(param["DbItemList"], [{"DbId": 2, "Logic": False}])
        self.assertEqual(param["ExecSQL"], args.sql)
        self.assertEqual(param["EstimateAffectRows"], 1)
        self.assertEqual(param["RollbackSQL"], args.rollback)
        self.assertNotIn("Classify", param)
        self.assertFalse(any(key[0].islower() for key in param))


class MseCliTest(unittest.TestCase):
    """验证 MSE 区域参数、分页与配置内容保护。"""

    def mse_args(self, **overrides) -> SimpleNamespace:
        """构造 MSE 命令测试参数。

        Args:
            overrides: 覆盖的命令参数。

        Returns:
            可供命令函数使用的参数对象。
        """
        values = {
            "region": "cn-shanghai",
            "endpoint": "mse.cn-shanghai.aliyuncs.com",
            "timeout": 30,
            "format": "json",
            "page_size": 2,
            "max_pages": 10,
            "instance": "mse-cn-test",
            "namespace": "public",
            "data_id": "application.yml",
            "group": "DEFAULT_GROUP",
            "grep": None,
            "nid": "42",
        }
        values.update(overrides)
        return SimpleNamespace(**values)

    def test_call_mse_always_adds_region_id(self) -> None:
        """所有 MSE 请求统一补入 RegionId。"""
        with mock.patch.object(
            mse,
            "rpc_request",
            return_value=(200, {"Success": True}),
        ) as request:
            mse.call_mse("ListClusters", {"PageNum": 1}, self.mse_args(), "ak", "sk")

        args = request.call_args.args
        self.assertEqual(args[0], "mse.cn-shanghai.aliyuncs.com")
        self.assertEqual(args[2], "ListClusters")
        self.assertEqual(args[3]["RegionId"], "cn-shanghai")

    def test_call_mse_reports_official_error_code(self) -> None:
        """业务失败时优先显示 MSE 官方 ``ErrorCode``。"""
        with mock.patch.object(
            mse,
            "rpc_request",
            return_value=(
                200,
                {"Success": False, "ErrorCode": "NoPermission", "Message": "denied"},
            ),
        ):
            with self.assertRaisesRegex(RuntimeError, r"NoPermission denied"):
                mse.call_mse("GetNacosConfig", {}, self.mse_args(), "ak", "sk")

    def test_config_without_grep_only_outputs_summary(self) -> None:
        """当前配置默认输出摘要，不泄露配置正文。"""
        body = {
            "Success": True,
            "Configuration": {
                "Content": "password=top-secret\nservice.name=srm\n",
                "Group": "DEFAULT_GROUP",
                "Type": "yaml",
            },
        }
        output = io.StringIO()
        with mock.patch.object(mse, "call_mse", return_value=body):
            with contextlib.redirect_stdout(output):
                result = mse.cmd_config(self.mse_args(), "ak", "sk")

        self.assertEqual(result, 0)
        self.assertIn('"Lines": 2', output.getvalue())
        self.assertNotIn("top-secret", output.getvalue())
        self.assertNotIn("password=", output.getvalue())

    def test_config_with_grep_only_outputs_matching_lines(self) -> None:
        """关键字过滤只输出命中行。"""
        body = {
            "Success": True,
            "Configuration": {
                "Content": "password=top-secret\nservice.name=srm\n",
            },
        }
        output = io.StringIO()
        with mock.patch.object(mse, "call_mse", return_value=body):
            with contextlib.redirect_stdout(output):
                result = mse.cmd_config(self.mse_args(grep="service"), "ak", "sk")

        self.assertEqual(result, 0)
        self.assertIn("service.name=srm", output.getvalue())
        self.assertNotIn("top-secret", output.getvalue())

    def test_configs_stops_after_last_page(self) -> None:
        """配置列表按总数翻页且不会继续发空请求。"""
        pages = [
            {
                "Success": True,
                "TotalCount": 3,
                "Configurations": [
                    {"DataId": "a", "Group": "g", "Type": "yaml"},
                    {"DataId": "b", "Group": "g", "Type": "yaml"},
                ],
            },
            {
                "Success": True,
                "TotalCount": 3,
                "Configurations": [
                    {"DataId": "c", "Group": "g", "Type": "yaml"},
                ],
            },
        ]
        output = io.StringIO()
        with mock.patch.object(mse, "call_mse", side_effect=pages) as call:
            with contextlib.redirect_stdout(output):
                result = mse.cmd_configs(self.mse_args(), "ak", "sk")

        self.assertEqual(result, 0)
        self.assertEqual(call.call_count, 2)
        self.assertEqual([row["DataId"] for row in json.loads(output.getvalue())], ["a", "b", "c"])

    def test_history_config_summary_hides_content(self) -> None:
        """历史配置默认同样不输出正文。"""
        body = {
            "Success": True,
            "Configuration": {
                "Content": "token=history-secret\n",
                "OpType": "U",
                "SrcUser": "operator",
            },
        }
        output = io.StringIO()
        with mock.patch.object(mse, "call_mse", return_value=body):
            with contextlib.redirect_stdout(output):
                result = mse.cmd_history_config(self.mse_args(), "ak", "sk")

        self.assertEqual(result, 0)
        self.assertIn('"Nid": "42"', output.getvalue())
        self.assertNotIn("history-secret", output.getvalue())


class AckRoaV3Test(unittest.TestCase):
    """验证 ACK ROA V3 查询编码与签名边界。"""

    def test_canonical_query_uses_sorted_acs_values(self) -> None:
        """Query 参数排序、布尔值和特殊字符编码符合 ACS3 契约。"""
        query = ack_roa_v3.build_canonical_query(
            {"z": None, "PrivateIpAddress": True, "name": "a b"}
        )

        self.assertEqual(query, "PrivateIpAddress=true&name=a%20b")

    def test_signature_never_contains_access_secret(self) -> None:
        """签名结果只返回摘要与头名单，不回传 Secret。"""
        signature, signed_headers = ack_roa_v3.sign_request(
            "GET",
            "/api/v1/clusters",
            "",
            {
                "host": "cs.cn-hangzhou.aliyuncs.com",
                "x-acs-date": "2026-09-20T00:00:00Z",
                "x-acs-content-sha256": "abc",
            },
            b"",
            "test-secret",
        )

        self.assertRegex(signature, r"^[0-9a-f]{64}$")
        self.assertNotIn("test-secret", signature)
        self.assertEqual(
            signed_headers,
            "host;x-acs-content-sha256;x-acs-date",
        )


class AckCliTest(unittest.TestCase):
    """验证 ACK 只读查询、受控写命令和 Workbench 临时凭证生命周期。"""

    def setUp(self) -> None:
        """移除开发者环境中的写入白名单，避免外部配置改变用例结果。"""
        environ = mock.patch.dict(os.environ)
        environ.start()
        self.addCleanup(environ.stop)
        for name in (ack.WRITE_NAMESPACES_ENV, ack.IMAGE_PREFIXES_ENV):
            os.environ.pop(name, None)

    def ack_args(self, **overrides) -> SimpleNamespace:
        """构造 ACK 命令参数。

        Args:
            overrides: 需要覆盖的参数。

        Returns:
            可供 ACK 命令函数使用的参数对象。
        """
        values = {
            "region": "cn-hangzhou",
            "cluster": "c-test-cluster",
            "internal": False,
            "minutes": None,
            "namespace": "xhgj-ai",
            "resource": "configmaps",
            "name": None,
            "format": "summary",
            "keep_status": False,
            "save": None,
            "via_workbench": False,
            "instance_id": None,
            "workbench_profile": "aliyun-ops",
            "workbench_timeout": 60,
            "_access_key": "test-ak",
            "_access_secret": "test-sk",
        }
        values.update(overrides)
        return SimpleNamespace(**values)

    def completed(self, argv, returncode=0, stdout="", stderr=""):
        """构造 subprocess 完成结果。

        Args:
            argv: 原始参数数组。
            returncode: 进程退出码。
            stdout: 标准输出。
            stderr: 标准错误。

        Returns:
            ``subprocess.CompletedProcess`` 等价对象。
        """
        return SimpleNamespace(
            args=argv,
            returncode=returncode,
            stdout=stdout,
            stderr=stderr,
        )

    def test_nodes_use_official_pagination_parameters(self) -> None:
        """节点列表使用 pageSize/pageNumber 并按总数翻页。"""
        pages = [
            {
                "nodes": [{"instance_id": "i-a"}],
                "page": {"total_count": 2},
            },
            {
                "nodes": [{"instance_id": "i-b"}],
                "page": {"total_count": 2},
            },
        ]
        with mock.patch.object(ack, "call_cs", side_effect=pages) as request:
            nodes = ack.list_cluster_nodes(self.ack_args(), state="running")

        self.assertEqual([node["instance_id"] for node in nodes], ["i-a", "i-b"])
        self.assertEqual(request.call_args_list[0].kwargs["query"], {
            "pageSize": 100,
            "pageNumber": 1,
            "state": "running",
        })
        self.assertEqual(request.call_args_list[1].kwargs["query"]["pageNumber"], 2)

    def test_auto_select_only_uses_ready_running_aliyun_worker(self) -> None:
        """自动选择过滤非阿里云、非 Worker 和非 Ready 节点。"""
        nodes = [
            {
                "instance_id": "i-z",
                "is_aliyun_node": True,
                "instance_role": "Worker",
                "instance_status": "Running",
                "node_status": "Ready",
            },
            {
                "instance_id": "i-a",
                "is_aliyun_node": True,
                "instance_role": "Worker",
                "state": "running",
                "node_status": "Ready",
            },
            {
                "instance_id": "i-bad",
                "is_aliyun_node": False,
                "instance_role": "Worker",
                "instance_status": "Running",
                "node_status": "Ready",
            },
        ]
        with mock.patch.object(ack, "list_cluster_nodes", return_value=nodes):
            selected = ack.select_workbench_instance(self.ack_args())

        self.assertEqual(selected, "i-a")

    def test_secret_data_and_string_data_are_redacted(self) -> None:
        """Secret 的两种值字段都只保留键名。"""
        cleaned = ack.strip_noise({
            "kind": "Secret",
            "metadata": {"name": "credentials", "managedFields": ["noise"]},
            "data": {"password": "c2VjcmV0"},
            "stringData": {"token": "plain-secret"},
            "status": {"phase": "unused"},
        })

        self.assertEqual(cleaned["data"], {"password": "<REDACTED>"})
        self.assertEqual(cleaned["stringData"], {"token": "<REDACTED>"})
        self.assertNotIn("managedFields", cleaned["metadata"])
        self.assertNotIn("status", cleaned)

    def test_direct_get_uses_fixed_readonly_api_path(self) -> None:
        """直连路径只向白名单资源发送 Kubernetes GET。"""
        args = self.ack_args(name="app-config")
        with mock.patch.object(
                ack,
                "fetch_kubeconfig",
                return_value=("kubeconfig", "expiration"),
            ), mock.patch.object(
                ack,
                "parse_kubeconfig",
                return_value=("https://api:6443", "ca", "cert", "key"),
            ), mock.patch.object(
                ack,
                "k8s_request",
                return_value=(200, {"kind": "ConfigMap"}),
            ) as request:
            body = ack.get_direct(args)

        self.assertEqual(body["kind"], "ConfigMap")
        self.assertEqual(
            request.call_args.args[-1],
            "/api/v1/namespaces/xhgj-ai/configmaps/app-config",
        )

    def test_kubeconfig_save_does_not_require_fchmod(self) -> None:
        """Windows 缺少 fchmod 时仍能保存 KubeConfig。"""
        with tempfile.TemporaryDirectory(prefix="flower-ack-save-") as root:
            target = Path(root) / "config.yaml"
            args = self.ack_args(save=str(target))
            with mock.patch.object(
                    ack,
                    "fetch_kubeconfig",
                    return_value=("apiVersion: v1\n", "2026-09-20T01:00:00Z"),
                ), mock.patch.object(
                    ack,
                    "parse_kubeconfig",
                    return_value=("https://api:6443", "ca", "cert", "key"),
                ), mock.patch.object(ack.os, "fchmod", new=None, create=True):
                ack.cmd_kubeconfig(args)

            self.assertEqual(target.read_text(encoding="utf-8"), "apiVersion: v1\n")

    def test_direct_temp_setup_failure_removes_partial_certificate(self) -> None:
        """直连证书初始化失败时删除已经创建的敏感临时文件。"""
        real_mkstemp = tempfile.mkstemp
        with tempfile.TemporaryDirectory(prefix="flower-ack-cert-") as root:
            def create_in_test_dir(prefix):
                """在测试目录创建临时证书文件。"""
                return real_mkstemp(prefix=prefix, dir=root)

            with mock.patch.object(
                    ack_roa_v3.tempfile,
                    "mkstemp",
                    side_effect=create_in_test_dir,
                ), mock.patch.object(
                    ack_roa_v3.os,
                    "chmod",
                    side_effect=OSError("chmod failed"),
                ):
                with self.assertRaisesRegex(OSError, "chmod failed"):
                    ack_roa_v3.k8s_request(
                        "https://api.invalid",
                        "CA",
                        "CERT",
                        "KEY",
                        "/api/v1/pods",
                    )

            self.assertEqual(list(Path(root).iterdir()), [])

    def test_direct_temp_cleanup_failure_reports_residual_path(self) -> None:
        """直连证书删除失败时返回残留路径而非静默成功。"""
        response = mock.MagicMock()
        response.status = 200
        response.read.return_value = b'{"items":[]}'
        response_context = mock.MagicMock()
        response_context.__enter__.return_value = response
        response_context.__exit__.return_value = False
        ssl_context = mock.MagicMock()
        residual_paths = []
        real_mkstemp = tempfile.mkstemp

        def fail_unlink(path):
            """记录待人工清理路径并模拟删除失败。"""
            residual_paths.append(Path(path))
            raise OSError("unlink failed")

        with tempfile.TemporaryDirectory(prefix="flower-ack-cleanup-") as root:
            def create_in_test_dir(prefix):
                """在测试目录创建待清理证书文件。"""
                return real_mkstemp(prefix=prefix, dir=root)

            try:
                with mock.patch.object(
                        ack_roa_v3.tempfile,
                        "mkstemp",
                        side_effect=create_in_test_dir,
                    ), mock.patch.object(
                        ack_roa_v3.ssl,
                        "create_default_context",
                        return_value=ssl_context,
                    ), mock.patch.object(
                        ack_roa_v3.urllib.request,
                        "urlopen",
                        return_value=response_context,
                    ), mock.patch.object(
                        ack_roa_v3.os,
                        "unlink",
                        side_effect=fail_unlink,
                    ):
                    with self.assertRaisesRegex(
                        OSError,
                        r"查询成功.*清理客户端证书失败.*aliyun-ops-ack-cert-",
                    ):
                        ack_roa_v3.k8s_request(
                            "https://api.invalid",
                            "CA",
                            "CERT",
                            "KEY",
                            "/api/v1/pods",
                        )
            finally:
                for path in residual_paths:
                    if path.exists():
                        path.unlink()

    def test_workbench_rejects_valid_json_with_invalid_schema(self) -> None:
        """Workbench 合法 JSON 的结构异常会转换为可诊断错误。"""
        cases = (
            ("[]", "根节点必须是对象"),
            ('{"exit_code":0,"stdout":null}', "stdout 必须是字符串"),
        )
        args = self.ack_args()
        for stdout, message in cases:
            with self.subTest(stdout=stdout), mock.patch.object(
                ack,
                "run_process",
                return_value=self.completed([], stdout=stdout),
            ):
                with self.assertRaisesRegex(ack.AckError, message):
                    ack.run_workbench_exec(args, "i-test", "true", "测试")

    def test_workbench_get_uploads_executes_and_cleans_both_sides(self) -> None:
        """Workbench 成功链路上传、查询并清理远端和本地临时文件。"""
        calls = []
        local_paths = []

        def which(command):
            return f"/usr/bin/{command}"

        def run(argv):
            calls.append(argv)
            if argv[0].endswith("shred"):
                local_paths.append(Path(argv[-1]))
                Path(argv[-1]).unlink()
                return self.completed(argv)
            if argv[1] == "upload":
                local_paths.append(Path(argv[2]))
                return self.completed(argv, stdout='{"uploaded":true}')
            command = argv[argv.index("--command") + 1]
            if "kubectl get" in command:
                stdout = json.dumps({
                    "items": [
                        {
                            "kind": "ConfigMap",
                            "metadata": {"name": "app-config"},
                            "data": {"application.yml": "content"},
                        }
                    ]
                })
                return self.completed(
                    argv,
                    stdout=json.dumps({
                        "exit_code": 0,
                        "stdout": stdout,
                        "stderr": "",
                    }),
                )
            return self.completed(
                argv,
                stdout='{"exit_code":0,"stdout":"","stderr":""}',
            )

        with mock.patch.object(ack.shutil, "which", side_effect=which), \
                mock.patch.object(
                    ack,
                    "select_workbench_instance",
                    return_value="i-test",
                ), \
                mock.patch.object(
                    ack,
                    "fetch_kubeconfig",
                    return_value=("apiVersion: v1\n", "2026-09-20T01:00:00Z"),
                ), \
                mock.patch.object(ack, "run_process", side_effect=run):
            body = ack.get_via_workbench(self.ack_args())

        self.assertEqual(body["items"][0]["metadata"]["name"], "app-config")
        self.assertTrue(any(argv[1] == "upload" for argv in calls if len(argv) > 1))
        remote_commands = [
            argv[argv.index("--command") + 1]
            for argv in calls
            if "--command" in argv
        ]
        self.assertTrue(any("kubectl get configmaps" in command for command in remote_commands))
        self.assertTrue(any("chmod 600 --" in command for command in remote_commands))
        self.assertTrue(any("rm -f --" in command for command in remote_commands))
        self.assertTrue(local_paths)
        self.assertTrue(all(not path.exists() for path in local_paths))

    def test_workbench_query_failure_still_cleans_remote_file(self) -> None:
        """kubectl 失败时仍执行远端和本地清理。"""
        commands = []

        def run(argv):
            if argv[0].endswith("shred"):
                Path(argv[-1]).unlink()
                return self.completed(argv)
            if argv[1] == "upload":
                return self.completed(argv, stdout="{}")
            command = argv[argv.index("--command") + 1]
            commands.append(command)
            if "kubectl get" in command:
                return self.completed(
                    argv,
                    stdout='{"exit_code":1,"stdout":"","stderr":"Forbidden"}',
                )
            return self.completed(
                argv,
                stdout='{"exit_code":0,"stdout":"","stderr":""}',
            )

        with mock.patch.object(
                ack.shutil,
                "which",
                side_effect=lambda name: f"/usr/bin/{name}",
            ), \
                mock.patch.object(
                    ack,
                    "select_workbench_instance",
                    return_value="i-test",
                ), \
                mock.patch.object(
                    ack,
                    "fetch_kubeconfig",
                    return_value=("secret", "expiration"),
                ), \
                mock.patch.object(ack, "run_process", side_effect=run):
            with self.assertRaisesRegex(ack.AckError, "Forbidden"):
                ack.get_via_workbench(self.ack_args())

        self.assertTrue(any("rm -f --" in command for command in commands))

    def test_workbench_cleanup_failure_overrides_success(self) -> None:
        """查询成功但远端凭证清理失败时命令整体失败。"""
        def run(argv):
            if argv[0].endswith("shred"):
                Path(argv[-1]).unlink()
                return self.completed(argv)
            if argv[1] == "upload":
                return self.completed(argv, stdout="{}")
            command = argv[argv.index("--command") + 1]
            if "kubectl get" in command:
                return self.completed(
                    argv,
                    stdout=json.dumps({
                        "exit_code": 0,
                        "stdout": '{"items":[]}',
                        "stderr": "",
                    }),
                )
            return self.completed(
                argv,
                stdout='{"exit_code":1,"stdout":"","stderr":"denied"}',
            )

        with mock.patch.object(
                ack.shutil,
                "which",
                side_effect=lambda name: f"/usr/bin/{name}",
            ), mock.patch.object(
                ack,
                "select_workbench_instance",
                return_value="i-test",
            ), mock.patch.object(
                ack,
                "fetch_kubeconfig",
                return_value=("secret", "expiration"),
            ), mock.patch.object(ack, "run_process", side_effect=run):
            with self.assertRaisesRegex(ack.AckError, "查询成功.*清理失败"):
                ack.get_via_workbench(self.ack_args())

    def test_invalid_cleanup_response_still_removes_local_secret(self) -> None:
        """远端清理响应结构异常时仍继续删除本地 KubeConfig。"""
        local_paths = []

        def run(argv):
            if argv[0].endswith("shred"):
                local_paths.append(Path(argv[-1]))
                Path(argv[-1]).unlink()
                return self.completed(argv)
            if argv[1] == "upload":
                local_paths.append(Path(argv[2]))
                return self.completed(argv, stdout="{}")
            command = argv[argv.index("--command") + 1]
            if "kubectl get" in command:
                return self.completed(
                    argv,
                    stdout='{"exit_code":0,"stdout":"{\\"items\\":[]}","stderr":""}',
                )
            return self.completed(argv, stdout="[]")

        with mock.patch.object(
                ack.shutil,
                "which",
                side_effect=lambda name: f"/usr/bin/{name}",
            ), mock.patch.object(
                ack,
                "select_workbench_instance",
                return_value="i-test",
            ), mock.patch.object(
                ack,
                "fetch_kubeconfig",
                return_value=("secret", "expiration"),
            ), mock.patch.object(ack, "run_process", side_effect=run):
            with self.assertRaisesRegex(ack.AckError, "根节点必须是对象"):
                ack.get_via_workbench(self.ack_args())

        self.assertTrue(local_paths)
        self.assertTrue(all(not path.exists() for path in local_paths))

    def test_invalid_minutes_fail_before_node_or_kubeconfig_queries(self) -> None:
        """非法临时有效期在节点和凭证请求前失败。"""
        args = self.ack_args(minutes=5)
        with mock.patch.object(
                ack.shutil,
                "which",
                return_value="/usr/bin/workbench",
            ), mock.patch.object(
                ack,
                "select_workbench_instance",
            ) as select, mock.patch.object(
                ack,
                "fetch_kubeconfig",
            ) as kubeconfig:
            with self.assertRaisesRegex(ack.AckError, "15~4320"):
                ack.get_via_workbench(args)

        select.assert_not_called()
        kubeconfig.assert_not_called()

    def test_invalid_namespace_fails_before_workbench_or_kubeconfig(self) -> None:
        """可能扩展远端命令的标识符在任何云调用前拒绝。"""
        args = self.ack_args(namespace="default;whoami")
        with mock.patch.object(
                ack,
                "select_workbench_instance",
            ) as select, mock.patch.object(
                ack,
                "fetch_kubeconfig",
            ) as kubeconfig:
            with self.assertRaisesRegex(ack.AckError, r"命名空间.*格式不合法"):
                ack.get_via_workbench(args)

        select.assert_not_called()
        kubeconfig.assert_not_called()

    def write_args(self, **overrides) -> SimpleNamespace:
        """构造 ACK 写命令参数。

        Args:
            overrides: 需要覆盖的参数。

        Returns:
            可供写命令函数使用的参数对象。
        """
        values = {
            "region": "cn-hangzhou",
            "cluster": "c-test-cluster",
            "namespace": "prod",
            "deployment": "web",
            "container": None,
            "image": "registry.example.com/team/web:v2",
            "set": None,
            "unset": None,
            "wait": False,
            "yes": False,
            "timeout": 300,
            "minutes": None,
            "instance_id": None,
            "workbench_profile": "aliyun-ops",
            "workbench_timeout": 60,
            "_access_key": "test-ak",
            "_access_secret": "test-sk",
        }
        values.update(overrides)
        return SimpleNamespace(**values)

    def deployment_json(self, containers=None) -> str:
        """构造 kubectl get deployment 的 JSON 输出。

        Args:
            containers: 容器列表；默认单个 web 容器。

        Returns:
            Deployment JSON 字符串。
        """
        if containers is None:
            containers = [
                {
                    "name": "web",
                    "image": "registry.example.com/team/web:v1",
                    "env": [
                        {"name": "MODE", "value": "old"},
                        {"name": "TOKEN", "valueFrom": {"secretKeyRef": {"name": "s", "key": "k"}}},
                    ],
                }
            ]
        return json.dumps({"spec": {"template": {"spec": {"containers": containers}}}})

    @contextlib.contextmanager
    def fake_workbench(self, deployment=None, cleanup_ok=True, upload_failures=0):
        """模拟 Workbench CLI，并记录远端命令与 exec 超时。

        Args:
            deployment: ``kubectl get deployment`` 返回的 JSON 字符串。
            cleanup_ok: 远端清理是否成功。
            upload_failures: 前几次上传返回失败。

        Yields:
            记录 ``commands``、``timeouts``、``uploads`` 的字典。
        """
        record = {"commands": [], "timeouts": [], "uploads": 0}

        def run(argv):
            if argv[0].endswith("shred"):
                Path(argv[-1]).unlink()
                return self.completed(argv)
            if argv[1] == "upload":
                record["uploads"] += 1
                if record["uploads"] <= upload_failures:
                    return self.completed(
                        argv,
                        returncode=1,
                        stdout="Uploading kubeconfig.yaml\n\u280b Preparing...\n\u2819 Preparing...\n",
                        stderr="Error: websocket: bad handshake\n",
                    )
                return self.completed(argv, stdout="{}")
            command = argv[argv.index("--command") + 1]
            record["commands"].append(command)
            record["timeouts"].append(argv[argv.index("--timeout") + 1])
            if "rm -f --" in command and not cleanup_ok:
                return self.completed(argv, stdout='{"exit_code":1,"stdout":"","stderr":"denied"}')
            stdout = deployment if "get deployment" in command else "ok"
            return self.completed(
                argv,
                stdout=json.dumps({"exit_code": 0, "stdout": stdout or "", "stderr": ""}),
            )

        with mock.patch.object(
                ack.shutil,
                "which",
                side_effect=lambda name: f"/usr/bin/{name}",
            ), mock.patch.object(
                ack,
                "select_workbench_instance",
                return_value="i-test",
            ), mock.patch.object(
                ack,
                "fetch_kubeconfig",
                return_value=("secret", "expiration"),
            ), mock.patch.object(ack, "run_process", side_effect=run), \
                contextlib.redirect_stdout(io.StringIO()) as output, \
                contextlib.redirect_stderr(io.StringIO()):
            record["output"] = output
            yield record

    def test_main_prints_ack_error_instead_of_type_error(self) -> None:
        """AckError 以可读消息输出，不再因脱敏序列化抛出 TypeError。"""
        argv = [
            "ack.py",
            "set-image",
            "--cluster",
            "c",
            "--namespace",
            "prod",
            "--deployment",
            "web",
            "--image",
            "registry.example.com/web",
        ]
        error = io.StringIO()
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.object(ack, "load_product_env"), \
                mock.patch.object(ack, "get_credentials", return_value=("ak", "sk")), \
                contextlib.redirect_stderr(error):
            result = ack.main()

        self.assertEqual(result, 1)
        self.assertIn("[ack] 镜像必须包含 :tag", error.getvalue())
        self.assertEqual(ack.scrub(ack.AckError("LTAIabc 失败")), "<AK> 失败")

    def test_summarize_cli_output_drops_progress_frames(self) -> None:
        """CLI 诊断去掉进度动画与 ANSI 转义，保留末尾真实原因。"""
        text = "Uploading a.yaml\n" + "\u280b Preparing...\r" * 50 + "\x1b[31mError: denied\x1b[0m\n"
        summary = ack.summarize_cli_output(text)

        self.assertNotIn("Preparing", summary)
        self.assertTrue(summary.endswith("Error: denied"))

    def test_upload_retries_once_before_failing(self) -> None:
        """上传偶发失败会重试一次，重试成功则查询正常完成。"""
        with self.fake_workbench(deployment=self.deployment_json(), upload_failures=1) as record:
            ack.cmd_set_image(self.write_args())

        self.assertEqual(record["uploads"], 2)

    def test_upload_failure_reports_reason_and_cleans_idempotently(self) -> None:
        """上传两次失败时报告真实原因，远端清理使用幂等删除且不误报。"""
        with self.fake_workbench(upload_failures=2) as record:
            with self.assertRaises(ack.AckError) as raised:
                ack.cmd_set_image(self.write_args())

        message = str(raised.exception)
        self.assertIn("bad handshake", message)
        self.assertNotIn("Preparing", message)
        self.assertNotIn("清理失败", message)
        self.assertTrue(any(command.startswith("rm -f -- /tmp/") for command in record["commands"]))

    def test_set_image_preview_does_not_write(self) -> None:
        """未带 --yes 时只读取 Deployment 并输出预览。"""
        with self.fake_workbench(deployment=self.deployment_json()) as record:
            ack.cmd_set_image(self.write_args())

        self.assertTrue(any("kubectl get deployment web" in command for command in record["commands"]))
        self.assertFalse(any("kubectl set" in command for command in record["commands"]))
        preview = record["output"].getvalue()
        self.assertIn("web:v1' → 'registry.example.com/team/web:v2'", preview)
        self.assertIn("未配置（不限制）", preview)

    def test_set_image_with_yes_runs_fixed_command_and_waits(self) -> None:
        """--yes 执行固定 set image 命令，--wait 在同一会话等待发布。"""
        args = self.write_args(yes=True, wait=True, timeout=120)
        with self.fake_workbench(deployment=self.deployment_json()) as record:
            ack.cmd_set_image(args)

        set_commands = [command for command in record["commands"] if "kubectl set" in command]
        self.assertEqual(len(set_commands), 1)
        self.assertTrue(set_commands[0].endswith(
            "kubectl set image deployment/web web=registry.example.com/team/web:v2 "
            "--namespace prod --request-timeout 20s"
        ))
        rollout_index = next(
            index
            for index, command in enumerate(record["commands"])
            if "kubectl rollout status" in command
        )
        rollout = record["commands"][rollout_index]
        self.assertIn("--timeout=120s", rollout)
        self.assertNotIn("--request-timeout", rollout)
        self.assertEqual(record["timeouts"][rollout_index], "150")

    def test_unchanged_image_skips_write_even_with_yes(self) -> None:
        """当前镜像与目标一致时即使带 --yes 也不写入。"""
        args = self.write_args(yes=True, image="registry.example.com/team/web:v1")
        with self.fake_workbench(deployment=self.deployment_json()) as record:
            ack.cmd_set_image(args)

        self.assertFalse(any("kubectl set" in command for command in record["commands"]))

    def test_multi_container_requires_explicit_container(self) -> None:
        """多容器 Deployment 未指定 --container 时拒绝，且仍清理临时文件。"""
        containers = [{"name": "web", "image": "a:1"}, {"name": "sidecar", "image": "b:1"}]
        with self.fake_workbench(deployment=self.deployment_json(containers)) as record:
            with self.assertRaisesRegex(ack.AckError, "web, sidecar"):
                ack.cmd_set_image(self.write_args(yes=True))

        self.assertFalse(any("kubectl set" in command for command in record["commands"]))
        self.assertTrue(any("rm -f --" in command for command in record["commands"]))

    def test_set_env_sets_and_unsets_changed_keys_only(self) -> None:
        """set-env 只提交有变化的键，并固定指定目标容器。"""
        args = self.write_args(yes=True, set=["MODE=new", "NEW_KEY=a b"], unset=["MISSING"])
        with self.fake_workbench(deployment=self.deployment_json()) as record:
            ack.cmd_set_env(args)

        set_commands = [command for command in record["commands"] if "kubectl set" in command]
        self.assertEqual(len(set_commands), 1)
        self.assertIn(
            "kubectl set env deployment/web --containers web MODE=new 'NEW_KEY=a b' --namespace prod",
            set_commands[0],
        )
        self.assertNotIn("MISSING", set_commands[0])

    def test_set_env_rejects_value_from_keys(self) -> None:
        """引用 Secret/ConfigMap 的环境变量不允许被覆盖。"""
        with self.fake_workbench(deployment=self.deployment_json()) as record:
            with self.assertRaisesRegex(ack.AckError, "valueFrom"):
                ack.cmd_set_env(self.write_args(yes=True, set=["TOKEN=plain"]))

        self.assertFalse(any("kubectl set" in command for command in record["commands"]))

    def test_invalid_write_input_fails_before_any_cloud_call(self) -> None:
        """非法输入与白名单不命中都在节点、KubeConfig 和 Workbench 调用前失败。"""
        cases = (
            (ack.cmd_set_image, {"image": "registry.example.com/web"}, {}, "tag"),
            (ack.cmd_set_image, {"image": "web:v1;whoami"}, {}, "镜像格式不合法"),
            (ack.cmd_set_env, {"set": ["BAD-KEY=1"]}, {}, "环境变量名不合法"),
            (ack.cmd_set_env, {"set": ["A=1\nB=2"]}, {}, "换行"),
            (ack.cmd_set_env, {"set": ["A=1"], "unset": ["A"]}, {}, "重复指定"),
            (ack.cmd_set_env, {}, {}, "至少需要"),
            (ack.cmd_set_image, {"deployment": "web;id"}, {}, "Deployment 名"),
            (
                ack.cmd_set_image,
                {},
                {"ALIYUN_ACK_WRITE_NAMESPACES": "staging, test"},
                "白名单",
            ),
            (
                ack.cmd_set_image,
                {},
                {"ALIYUN_ACK_IMAGE_PREFIXES": "registry.example.com/other/"},
                "白名单前缀",
            ),
            (ack.cmd_set_image, {"wait": True, "timeout": 900}, {}, "10~570"),
        )
        for command, overrides, env, message in cases:
            with self.subTest(overrides=overrides, env=env), \
                    mock.patch.dict(os.environ, env), \
                    mock.patch.object(ack, "select_workbench_instance") as select, \
                    mock.patch.object(ack, "fetch_kubeconfig") as kubeconfig, \
                    mock.patch.object(ack, "run_process") as process:
                with self.assertRaisesRegex(ack.AckError, message):
                    command(self.write_args(**overrides))
                select.assert_not_called()
                kubeconfig.assert_not_called()
                process.assert_not_called()

    def test_allowlist_hit_is_shown_in_preview(self) -> None:
        """白名单命中时预览显示生效中的白名单。"""
        env = {
            "ALIYUN_ACK_WRITE_NAMESPACES": "prod",
            "ALIYUN_ACK_IMAGE_PREFIXES": "registry.example.com/team/",
        }
        with mock.patch.dict(os.environ, env), \
                self.fake_workbench(deployment=self.deployment_json()) as record:
            ack.cmd_set_image(self.write_args())

        preview = record["output"].getvalue()
        self.assertIn("命名空间白名单 : prod", preview)
        self.assertIn("镜像前缀白名单 : registry.example.com/team/", preview)

    def test_cleanup_failure_after_write_reports_write_applied(self) -> None:
        """写入成功但远端清理失败时，错误明确说明写入已生效。"""
        with self.fake_workbench(deployment=self.deployment_json(), cleanup_ok=False):
            with self.assertRaisesRegex(ack.AckError, "写入已生效，但临时 KubeConfig 清理失败"):
                ack.cmd_set_image(self.write_args(yes=True))

    def test_rollout_status_is_readonly(self) -> None:
        """rollout-status 只执行 rollout status，不读取或修改 Deployment。"""
        args = self.write_args(timeout=60)
        with self.fake_workbench() as record:
            ack.cmd_rollout_status(args)

        kubectl_commands = [command for command in record["commands"] if "kubectl" in command]
        self.assertEqual(len(kubectl_commands), 1)
        self.assertIn("kubectl rollout status deployment/web --namespace prod --timeout=60s", kubectl_commands[0])

    def test_cmd_get_redacts_secret_before_json_output(self) -> None:
        """Secret 直连响应在输出前完成脱敏。"""
        args = self.ack_args(resource="secrets", name="credentials", format="json")
        output = io.StringIO()
        with mock.patch.object(
            ack,
            "get_direct",
            return_value={
                "kind": "Secret",
                "metadata": {"name": "credentials"},
                "data": {"password": "real-secret"},
            },
        ):
            with contextlib.redirect_stdout(output):
                ack.cmd_get(args)

        self.assertIn("<REDACTED>", output.getvalue())
        self.assertNotIn("real-secret", output.getvalue())


class DmsModeAndExecTest(unittest.TestCase):
    """验证 DMS 前置管控模式探测、自由操作直写与工单提醒。"""

    def _inst(self, inst_id: str, alias: str, mode: str, env: str = "product", rule: str = "") -> dict:
        """构造 DMS 实例响应对象。"""
        return {
            "InstanceId": inst_id,
            "InstanceAlias": alias,
            "InstanceType": "PostgreSQL",
            "EnvType": env,
            "StandardGroup": {"GroupMode": mode, "GroupName": rule},
            "Host": "db.internal",
        }

    def test_inspect_uses_get_physical_database_fast_path(self) -> None:
        """GetPhysicalDatabase 可用时一次定位物理库并识别 NONE_CONTROL。"""
        calls = []

        def fake_rpc(action, params, ak, sk, timeout=60):
            calls.append((action, params))
            if action == "GetPhysicalDatabase":
                return 200, {
                    "Success": True,
                    "Database": {
                        "DatabaseId": "7001",
                        "InstanceId": "101",
                        "SchemaName": "app_ai",
                        "EnvType": "product",
                        "State": "NORMAL",
                    },
                }
            if action == "ListInstances":
                return 200, {
                    "Success": True,
                    "TotalCount": 1,
                    "InstanceList": {
                        "Instance": [self._inst("101", "AI-Prod", "NONE_CONTROL", rule="自由操作")],
                    },
                }
            raise AssertionError(f"unexpected action: {action}")

        output = io.StringIO()
        args = SimpleNamespace(tid="1", db="7001", logic=False, instance=None, format="json")
        with mock.patch.object(dms, "rpc", side_effect=fake_rpc), contextlib.redirect_stdout(output):
            rc = dms.cmd_inspect(args, "ak", "sk")

        self.assertEqual(rc, 0)
        rows = json.loads(output.getvalue())
        self.assertEqual(rows[0]["Mode"], "NONE_CONTROL")
        self.assertEqual(rows[0]["WriteChannel"], "direct")
        self.assertEqual(rows[0]["Schema"], "app_ai")
        self.assertEqual([action for action, _ in calls], ["GetPhysicalDatabase", "ListInstances"])

    def test_inspect_falls_back_to_paginated_list_when_get_physical_db_forbidden(self) -> None:
        """缺少 GetPhysicalDatabase 权限时自动回退 ListInstances + ListDatabases 分页扫描。"""
        def fake_rpc(action, params, ak, sk, timeout=60):
            if action == "GetPhysicalDatabase":
                return 403, {"Code": "NoPermission", "Message": "denied"}
            if action == "ListInstances":
                if params["PageNumber"] == 1:
                    return 200, {
                        "Success": True,
                        "TotalCount": 2,
                        "InstanceList": {"Instance": [self._inst("101", "AI-Prod", "NONE_CONTROL")]},
                    }
                return 200, {
                    "Success": True,
                    "TotalCount": 2,
                    "InstanceList": {"Instance": [self._inst("102", "Core-Prod", "COMMON", rule="安全规则")]},
                }
            if action == "ListDatabases":
                if params["InstanceId"] == "101":
                    return 200, {
                        "Success": True,
                        "TotalCount": 1,
                        "DatabaseList": {"Database": [{"DatabaseId": "7001", "SchemaName": "ai_db"}]},
                    }
                if params["InstanceId"] == "102":
                    if params["PageNumber"] == 1:
                        return 200, {
                            "Success": True,
                            "TotalCount": 2,
                            "DatabaseList": {"Database": [{"DatabaseId": "8001", "SchemaName": "other"}]},
                        }
                    return 200, {
                        "Success": True,
                        "TotalCount": 2,
                        "DatabaseList": {
                            "Database": [{"DatabaseId": "8002", "SchemaName": "core_db", "EnvType": "product"}],
                        },
                    }
            raise AssertionError(f"unexpected action: {action} {params}")

        output = io.StringIO()
        args = SimpleNamespace(tid="1", db="8002", logic=False, instance=None, format="json")
        with mock.patch.object(dms, "rpc", side_effect=fake_rpc), contextlib.redirect_stdout(output):
            rc = dms.cmd_inspect(args, "ak", "sk")

        self.assertEqual(rc, 0)
        rows = json.loads(output.getvalue())
        self.assertEqual(rows[0]["InstanceId"], "102")
        self.assertEqual(rows[0]["Mode"], "COMMON")
        self.assertEqual(rows[0]["WriteChannel"], "order")

    def test_inspect_logic_db_picks_strictest_mode(self) -> None:
        """逻辑库跨越自由操作与受控实例时按最严格管控模式判定。"""
        def fake_rpc(action, params, ak, sk, timeout=60):
            if action == "GetLogicDatabase":
                return 200, {
                    "Success": True,
                    "LogicDatabase": {
                        "DatabaseId": "9001",
                        "SchemaName": "logic_db",
                        "EnvType": "product",
                        "DatabaseIds": {"DatabaseIds": ["7001", "8001"]},
                    },
                }
            if action == "ListInstances":
                return 200, {
                    "Success": True,
                    "TotalCount": 2,
                    "InstanceList": {
                        "Instance": [
                            self._inst("101", "Free", "NONE_CONTROL"),
                            self._inst("102", "Strict", "COMMON", rule="安全协同"),
                        ],
                    },
                }
            if action == "GetPhysicalDatabase":
                inst_id = "101" if params["DbId"] == "7001" else "102"
                return 200, {"Success": True, "Database": {"DatabaseId": params["DbId"], "InstanceId": inst_id}}
            raise AssertionError(f"unexpected action: {action}")

        ctx = None
        with mock.patch.object(dms, "rpc", side_effect=fake_rpc):
            ctx = dms.resolve_db_context(1, "9001", "ak", "sk", logic=True)
        self.assertEqual(ctx["Mode"], "COMMON")
        self.assertEqual(ctx["WriteChannel"], "order")

    def test_exec_none_control_preview_and_execute_without_blocking_ddl_or_no_where(self) -> None:
        """自由操作实例 exec 不硬拦 DDL 或无 WHERE 删改，仅高亮提示风险并经 --yes 执行。"""
        ctx = {
            "DbId": "7001",
            "Logic": False,
            "Schema": "app_ai",
            "Env": "product",
            "State": "NORMAL",
            "InstanceId": "101",
            "Alias": "AI-Prod",
            "Type": "PostgreSQL",
            "SafeRule": "自由操作",
            "Mode": "NONE_CONTROL",
            "WriteChannel": "direct",
            "ChannelHint": "",
        }
        sql = "ALTER TABLE t_demo ADD COLUMN c1 INT; UPDATE t_demo SET c1 = 1"

        # 1) 不带 --yes 仅预览，展示风险提示但不调用 ExecuteScript
        out_preview = io.StringIO()
        err_preview = io.StringIO()
        preview_args = SimpleNamespace(
            tid="1", db="7001", sql=sql, file=None, instance=None,
            rows="10", logic=False, timeout=60, format="table", yes=False,
        )
        with mock.patch.object(dms, "resolve_db_context", return_value=ctx), \
                mock.patch.object(dms, "rpc") as mock_rpc, \
                contextlib.redirect_stdout(out_preview), contextlib.redirect_stderr(err_preview):
            rc = dms.cmd_exec(preview_args, "ak", "sk")

        self.assertEqual(rc, 0)
        mock_rpc.assert_not_called()
        self.assertIn("风险提示", out_preview.getvalue())
        self.assertIn("ALTER", out_preview.getvalue())
        self.assertIn("无 WHERE", out_preview.getvalue())
        self.assertIn("未执行", err_preview.getvalue())

        # 2) 带 --yes 经 ExecuteScript 执行并打印影响行数
        out_exec = io.StringIO()
        exec_args = SimpleNamespace(**{**vars(preview_args), "yes": True})
        with mock.patch.object(dms, "resolve_db_context", return_value=ctx), \
                mock.patch.object(
                    dms,
                    "rpc",
                    return_value=(
                        200,
                        {"Success": True, "Results": [{"Success": True, "RowCount": 3}]},
                    ),
                ) as mock_rpc, \
                contextlib.redirect_stdout(out_exec):
            rc = dms.cmd_exec(exec_args, "ak", "sk")

        self.assertEqual(rc, 0)
        mock_rpc.assert_called_once()
        self.assertEqual(mock_rpc.call_args.args[0], "ExecuteScript")
        self.assertIn("影响行数: 3", out_exec.getvalue())

    def test_exec_rejects_controlled_and_unknown_modes_before_execute_script(self) -> None:
        """COMMON、STABLE 和 UNKNOWN 模式在发起 ExecuteScript 前拒绝并返回 2。"""
        for mode in ("COMMON", "STABLE", "UNKNOWN"):
            with self.subTest(mode=mode):
                ctx = {
                    "DbId": "8002",
                    "Logic": False,
                    "Schema": "core_db",
                    "Env": "product",
                    "State": "NORMAL",
                    "InstanceId": "102",
                    "Alias": "Core-Prod",
                    "Type": "MySQL",
                    "SafeRule": "安全规则",
                    "Mode": mode,
                    "WriteChannel": "order",
                    "ChannelHint": "",
                }
                err = io.StringIO()
                args = SimpleNamespace(
                    tid="1", db="8002", sql="UPDATE t SET a=1 WHERE id=1", file=None,
                    instance=None, rows=None, logic=False, timeout=60, format="table", yes=True,
                )
                with mock.patch.object(dms, "resolve_db_context", return_value=ctx), \
                        mock.patch.object(dms, "rpc") as mock_rpc, \
                        contextlib.redirect_stderr(err):
                    rc = dms.cmd_exec(args, "ak", "sk")

                self.assertEqual(rc, 2)
                mock_rpc.assert_not_called()
                self.assertIn(mode, err.getvalue())
                self.assertIn("dms.py order", err.getvalue())

    def test_order_warns_on_none_control_and_degrades_on_metadata_error(self) -> None:
        """order 预览对 NONE_CONTROL 醒目提示改用 exec；元数据失败时降级不阻断。"""
        none_ctx = {
            "DbId": "7001",
            "Logic": False,
            "Schema": "app_ai",
            "Env": "product",
            "State": "NORMAL",
            "InstanceId": "101",
            "Alias": "AI-Prod",
            "Type": "PostgreSQL",
            "SafeRule": "自由操作",
            "Mode": "NONE_CONTROL",
            "WriteChannel": "direct",
            "ChannelHint": "",
        }
        args = SimpleNamespace(
            sql="UPDATE t SET a=1 WHERE id=1", file=None, tid="1", db="7001",
            instance=None, logic=False, rows=1, classify=None, rollback=None,
            comment="测试", yes=False,
        )
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(dms, "resolve_db_context", return_value=none_ctx), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = dms.cmd_order(args, "ak", "sk")
        self.assertEqual(rc, 0)
        self.assertIn("NONE_CONTROL", out.getvalue())
        self.assertIn("dms.py exec --db 7001", out.getvalue())
        self.assertIn("dms.py exec --db 7001", err.getvalue())

        out2 = io.StringIO()
        with mock.patch.object(dms, "resolve_db_context", side_effect=dms.DmsError("NoPermission")), \
                contextlib.redirect_stdout(out2), contextlib.redirect_stderr(io.StringIO()):
            rc2 = dms.cmd_order(args, "ak", "sk")
        self.assertEqual(rc2, 0)
        self.assertIn("跳过前置模式提示", out2.getvalue())

        # --no-inspect 显式跳过前置探测，完全不发起元信息查询
        args_skip = SimpleNamespace(**{**vars(args), "no_inspect": True})
        out3 = io.StringIO()
        with mock.patch.object(dms, "resolve_db_context") as probe, \
                contextlib.redirect_stdout(out3), contextlib.redirect_stderr(io.StringIO()):
            rc3 = dms.cmd_order(args_skip, "ak", "sk")
        self.assertEqual(rc3, 0)
        probe.assert_not_called()

    def test_fallback_scan_skips_single_forbidden_instance(self) -> None:
        """回退扫描物理库时单个无关实例 ListDatabases 403 不中止其余实例扫描。"""
        def fake_rpc(action, params, ak, sk, timeout=60):
            if action == "GetPhysicalDatabase":
                return 403, {"Code": "NoPermission", "Message": "denied"}
            if action == "ListInstances":
                return 200, {
                    "Success": True,
                    "TotalCount": 2,
                    "InstanceList": {
                        "Instance": [
                            self._inst("101", "Restricted-Inst", "COMMON"),
                            self._inst("102", "Target-AI", "NONE_CONTROL"),
                        ],
                    },
                }
            if action == "ListDatabases":
                if params["InstanceId"] == "101":
                    return 403, {"Code": "Forbidden.RAM", "Message": "no access"}
                return 200, {
                    "Success": True,
                    "TotalCount": 1,
                    "DatabaseList": {"Database": [{"DatabaseId": "7009", "SchemaName": "ai_target"}]},
                }
            raise AssertionError(f"unexpected action: {action}")

        with mock.patch.object(dms, "rpc", side_effect=fake_rpc):
            ctx = dms.resolve_db_context(1, "7009", "ak", "sk")
        self.assertEqual(ctx["InstanceId"], "102")
        self.assertEqual(ctx["Mode"], "NONE_CONTROL")
        self.assertEqual(ctx["WriteChannel"], "direct")


class AckExpandedWriteTest(unittest.TestCase):
    """验证 ACK 新增受控写命令（set-strategy/rollout-restart/scale/patch）与 --direct 直连路径。"""

    def setUp(self) -> None:
        """隔离可能来自开发环境的 ACK 写入白名单。"""
        self.env_patcher = mock.patch.dict(os.environ, {}, clear=False)
        self.env_patcher.start()
        os.environ.pop("ALIYUN_ACK_WRITE_NAMESPACES", None)
        os.environ.pop("ALIYUN_ACK_IMAGE_PREFIXES", None)

    def tearDown(self) -> None:
        """恢复进程环境变量。"""
        self.env_patcher.stop()

    def base_args(self, **overrides) -> SimpleNamespace:
        """构造扩展写命令基础参数。"""
        values = {
            "region": "cn-hangzhou",
            "cluster": "c-test",
            "namespace": "prod",
            "deployment": "web",
            "container": None,
            "image": "registry.example.com/team/web:v2",
            "set": None,
            "unset": None,
            "type": "RollingUpdate",
            "max_surge": None,
            "max_unavailable": None,
            "replicas": 2,
            "resource": "deployments",
            "name": "web",
            "patch": None,
            "patch_file": None,
            "patch_type": "strategic",
            "wait": False,
            "timeout": 120,
            "yes": False,
            "direct": False,
            "internal": False,
            "minutes": None,
            "instance_id": None,
            "workbench_profile": "aliyun-ops",
            "workbench_timeout": 60,
            "_access_key": "ak",
            "_access_secret": "sk",
        }
        values.update(overrides)
        return SimpleNamespace(**values)

    def deployment_obj(
        self,
        *,
        replicas: int = 1,
        strategy: dict | None = None,
        generation: int = 2,
        observed: int = 2,
        updated: int = 1,
        available: int = 1,
        conditions: list | None = None,
    ) -> dict:
        """构造现网 Deployment 对象。"""
        return {
            "kind": "Deployment",
            "metadata": {"name": "web", "resourceVersion": "42", "generation": generation},
            "spec": {
                "replicas": replicas,
                "strategy": strategy or {
                    "type": "RollingUpdate",
                    "rollingUpdate": {"maxSurge": "25%", "maxUnavailable": "25%"},
                },
                "template": {
                    "metadata": {"annotations": {}},
                    "spec": {
                        "containers": [
                            {
                                "name": "app",
                                "image": "registry.example.com/team/web:v1",
                                "env": [{"name": "OLD", "value": "1"}],
                            }
                        ],
                    },
                },
            },
            "status": {
                "observedGeneration": observed,
                "replicas": replicas,
                "updatedReplicas": updated,
                "readyReplicas": available,
                "availableReplicas": available,
                "conditions": conditions or [],
            },
        }

    @contextlib.contextmanager
    def mock_workbench(self, obj: dict, *, cleanup_ok: bool = True):
        """拦截 Workbench 执行并记录发出的 kubectl 命令。"""
        commands = []
        serialized = json.dumps(obj)

        def run(argv):
            if argv[0].endswith("shred"):
                Path(argv[-1]).unlink()
                return subprocess.CompletedProcess(argv, 0, "", "")
            if argv[1] == "upload":
                return subprocess.CompletedProcess(argv, 0, "{}", "")
            cmd = argv[argv.index("--command") + 1]
            commands.append(cmd)
            if "rm -f --" in cmd and not cleanup_ok:
                return subprocess.CompletedProcess(argv, 0, '{"exit_code":1,"stdout":"","stderr":"denied"}', "")
            stdout = serialized if " get " in cmd else "ok"
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"exit_code": 0, "stdout": stdout, "stderr": ""}), ""
            )

        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(ack.shutil, "which", side_effect=lambda name: f"/usr/bin/{name}"), \
                mock.patch.object(ack, "select_workbench_instance", return_value="i-test"), \
                mock.patch.object(ack, "fetch_kubeconfig", return_value=("secret", "exp")), \
                mock.patch.object(ack, "run_process", side_effect=run), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            yield {"commands": commands, "out": out, "err": err}

    def test_set_strategy_preview_execute_noop_and_zero_zero_rejection(self) -> None:
        """set-strategy 支持预览、执行、无变化跳过、Recreate 切换与拒绝 0/0。"""
        # 1) 预览不写入
        args = self.base_args(max_surge="0", max_unavailable="1", yes=False)
        with self.mock_workbench(self.deployment_obj()) as rec:
            ack.cmd_set_strategy(args)
        self.assertIn("maxSurge=0, maxUnavailable=1", rec["out"].getvalue())
        self.assertFalse(any("kubectl patch" in c for c in rec["commands"]))

        # 2) --yes 执行 merge patch
        with self.mock_workbench(self.deployment_obj()) as rec:
            ack.cmd_set_strategy(self.base_args(max_surge="0", max_unavailable="1", yes=True))
        patch_cmds = [c for c in rec["commands"] if "kubectl patch" in c]
        self.assertEqual(len(patch_cmds), 1)
        self.assertIn("--type merge", patch_cmds[0])
        self.assertIn('"maxSurge":0', patch_cmds[0])
        self.assertIn('"maxUnavailable":1', patch_cmds[0])

        # 3) 有效值同时为 0 被拒绝且不写入
        with self.mock_workbench(self.deployment_obj()) as rec:
            with self.assertRaisesRegex(ack.AckError, "不能同时为 0"):
                ack.cmd_set_strategy(self.base_args(max_surge="0", max_unavailable="0%", yes=True))
        self.assertFalse(any("kubectl patch" in c for c in rec["commands"]))

        # 4) 策略一致时跳过写入
        already = self.deployment_obj(
            strategy={"type": "RollingUpdate", "rollingUpdate": {"maxSurge": 0, "maxUnavailable": 1}}
        )
        with self.mock_workbench(already) as rec:
            ack.cmd_set_strategy(self.base_args(max_surge="0", max_unavailable="1", yes=True))
        self.assertFalse(any("kubectl patch" in c for c in rec["commands"]))

        # 5) Recreate 传 max-surge 在任何云调用前失败
        with mock.patch.object(ack, "select_workbench_instance") as select:
            with self.assertRaisesRegex(ack.AckError, "Recreate"):
                ack.cmd_set_strategy(self.base_args(type="Recreate", max_surge="1"))
        select.assert_not_called()

    def test_rollout_restart_and_scale_workbench_flows(self) -> None:
        """rollout-restart 与 scale 支持预览、执行、零副本提醒、负值拦截与清理失败前缀。"""
        with self.mock_workbench(self.deployment_obj()) as rec:
            ack.cmd_rollout_restart(self.base_args(yes=True, wait=True, timeout=60))
        self.assertTrue(any("kubectl rollout restart deployment/web --namespace prod" in c for c in rec["commands"]))
        self.assertTrue(any("kubectl rollout status deployment/web --namespace prod --timeout=60s" in c for c in rec["commands"]))

        # scale 0 副本风险提示 + 预览不写
        with self.mock_workbench(self.deployment_obj(replicas=2)) as rec:
            ack.cmd_scale(self.base_args(replicas=0, yes=False))
        self.assertIn("目标副本数为 0", rec["out"].getvalue())
        self.assertFalse(any("kubectl scale" in c for c in rec["commands"]))

        # scale 负副本在云调用前拒绝
        with mock.patch.object(ack, "select_workbench_instance") as select:
            with self.assertRaisesRegex(ack.AckError, "非负整数"):
                ack.cmd_scale(self.base_args(replicas=-1, yes=True))
        select.assert_not_called()

        # scale 执行并在清理失败时带 写入已生效 前缀
        with self.mock_workbench(self.deployment_obj(replicas=1), cleanup_ok=False):
            with self.assertRaisesRegex(ack.AckError, "写入已生效，但临时 KubeConfig 清理失败"):
                ack.cmd_scale(self.base_args(replicas=3, yes=True))

    def test_patch_validation_preview_and_execute(self) -> None:
        """受控 patch 排除 secrets、校验 JSON 与 --wait，支持 --patch-file 预览和执行。"""
        with mock.patch.object(ack, "select_workbench_instance") as select:
            with self.assertRaisesRegex(ack.AckError, "禁止操作 secrets"):
                ack.cmd_patch(self.base_args(resource="secrets", name="s1", patch='{"data":{}}'))
            with self.assertRaisesRegex(ack.AckError, "非空 JSON 数组"):
                ack.cmd_patch(self.base_args(resource="configmaps", name="cm1", patch_type="json", patch='{"a":1}'))
            with self.assertRaisesRegex(ack.AckError, "--wait 仅支持"):
                ack.cmd_patch(self.base_args(resource="configmaps", name="cm1", patch='{"data":{"k":"v"}}', wait=True))
        select.assert_not_called()

        with tempfile.TemporaryDirectory() as tmp:
            patch_path = Path(tmp) / "p.json"
            patch_path.write_text('[{"op":"replace","path":"/spec/replicas","value":3}]', encoding="utf-8")
            with self.mock_workbench(self.deployment_obj()) as rec:
                ack.cmd_patch(self.base_args(
                    resource="deployments", name="web", patch_type="json",
                    patch_file=str(patch_path), yes=True,
                ))
        patch_cmds = [c for c in rec["commands"] if "kubectl patch" in c]
        self.assertEqual(len(patch_cmds), 1)
        self.assertIn("kubectl patch deployments/web --type json", patch_cmds[0])

    def test_direct_transport_executes_without_workbench_and_polls_rollout(self) -> None:
        """--direct 直连路径不调用 Workbench，发起 APIServer GET/PATCH 并轮询 rollout。"""
        requests = []
        poll_objects = [
            self.deployment_obj(replicas=2, generation=3, observed=2, updated=1, available=1),
            self.deployment_obj(replicas=2, generation=3, observed=3, updated=2, available=2),
        ]

        def fake_k8s(server, ca, cert, key, path, timeout=30, method="GET", body=None, content_type=None):
            requests.append((method, path, body, content_type))
            if method == "GET":
                return 200, poll_objects.pop(0) if len(poll_objects) > 1 else poll_objects[0]
            return 200, {"status": "ok"}

        with mock.patch.object(ack, "select_workbench_instance") as select, \
                mock.patch.object(ack, "run_process") as proc, \
                mock.patch.object(ack, "fetch_kubeconfig", return_value=("cfg", "exp")), \
                mock.patch.object(ack, "parse_kubeconfig", return_value=("https://api:6443", "ca", "cert", "key")), \
                mock.patch.object(ack, "k8s_request", side_effect=fake_k8s), \
                mock.patch.object(ack.time, "sleep"), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            ack.cmd_set_env(self.base_args(
                direct=True, set=["MODE=prod"], unset=["OLD"], yes=True, wait=True, timeout=30,
            ))

        select.assert_not_called()
        proc.assert_not_called()
        patch_reqs = [item for item in requests if item[0] == "PATCH"]
        self.assertEqual(len(patch_reqs), 1)
        self.assertEqual(patch_reqs[0][1], "/apis/apps/v1/namespaces/prod/deployments/web")
        self.assertEqual(patch_reqs[0][3], "application/strategic-merge-patch+json")
        env_patch = patch_reqs[0][2]["spec"]["template"]["spec"]["containers"][0]["env"]
        self.assertIn({"name": "MODE", "value": "prod"}, env_patch)
        self.assertIn({"name": "OLD", "$patch": "delete"}, env_patch)
        self.assertIn("successfully rolled out", out.getvalue())

    def test_k8s_request_patch_and_cleanup_failure_reports_write_applied(self) -> None:
        """k8s_request 支持 PATCH 与 Content-Type，写入后证书清理失败报写入已生效。"""
        with self.assertRaisesRegex(ValueError, "不支持的 APIServer HTTP 方法"):
            ack_roa_v3.k8s_request("https://api:6443", "ca", "cert", "key", "/x", method="DELETE")

        response = mock.MagicMock()
        response.status = 200
        response.read.return_value = b'{"ok":true}'
        ctx = mock.MagicMock()
        ctx.__enter__.return_value = response
        ctx.__exit__.return_value = False
        real_unlink = os.unlink

        def fail_first_unlink(path):
            if "aliyun-ops-ack-cert-" in path:
                real_unlink(path)
                raise OSError("busy")
            real_unlink(path)

        fake_ssl = mock.MagicMock()
        with mock.patch.object(ack_roa_v3.ssl, "create_default_context", return_value=fake_ssl), \
                mock.patch.object(ack_roa_v3.urllib.request, "urlopen", return_value=ctx) as urlopen, \
                mock.patch.object(ack_roa_v3.os, "unlink", side_effect=fail_first_unlink):
            with self.assertRaisesRegex(OSError, r"APIServer 写入已生效，但清理客户端证书失败"):
                ack_roa_v3.k8s_request(
                    "https://api:6443",
                    "ca",
                    "cert",
                    "key",
                    "/apis/apps/v1/namespaces/prod/deployments/web",
                    method="PATCH",
                    body={"spec": {"replicas": 2}},
                    content_type="application/merge-patch+json",
                )
        req = urlopen.call_args.args[0]
        self.assertEqual(req.get_method(), "PATCH")
        self.assertEqual(req.get_header("Content-type"), "application/merge-patch+json")

    def test_k8s_request_patch_http_error_with_cleanup_failure_does_not_claim_applied(self) -> None:
        """直连 PATCH 返回 HTTP 403 且清理证书失败时，保留 HTTP 403 且不得误报写入已生效。"""
        http_err = urllib.error.HTTPError(
            "https://api:6443/apis/apps/v1/namespaces/prod/deployments/web",
            403,
            "Forbidden",
            hdrs={},
            fp=io.BytesIO(b'{"message":"forbidden"}'),
        )
        real_unlink = os.unlink

        def fail_first_unlink(path):
            if "aliyun-ops-ack-cert-" in path:
                real_unlink(path)
                raise OSError("busy")
            real_unlink(path)

        fake_ssl = mock.MagicMock()
        with mock.patch.object(ack_roa_v3.ssl, "create_default_context", return_value=fake_ssl), \
                mock.patch.object(ack_roa_v3.urllib.request, "urlopen", side_effect=http_err), \
                mock.patch.object(ack_roa_v3.os, "unlink", side_effect=fail_first_unlink):
            with self.assertRaises(OSError) as raised:
                ack_roa_v3.k8s_request(
                    "https://api:6443",
                    "ca",
                    "cert",
                    "key",
                    "/apis/apps/v1/namespaces/prod/deployments/web",
                    method="PATCH",
                    body={"spec": {"replicas": 2}},
                    content_type="application/merge-patch+json",
                )
        msg = str(raised.exception)
        self.assertIn("APIServer HTTP 403", msg)
        self.assertIn("同时清理客户端证书失败", msg)
        self.assertNotIn("写入已生效", msg)

    def test_direct_rollout_waits_for_observed_generation_before_deadline_condition(self) -> None:
        """回退上一轮超时发布时，observedGeneration 未追平前不得因旧 ProgressDeadlineExceeded 误报失败。"""
        stale_failed_condition = [{
            "type": "Progressing",
            "status": "False",
            "reason": "ProgressDeadlineExceeded",
            "message": "ReplicaSet timed out",
        }]
        poll_objects = [
            self.deployment_obj(
                replicas=1, generation=3, observed=2, updated=1, available=0,
                conditions=stale_failed_condition,
            ),
            self.deployment_obj(
                replicas=1, generation=3, observed=3, updated=1, available=1,
                conditions=[{"type": "Progressing", "status": "True", "reason": "NewReplicaSetAvailable"}],
            ),
        ]

        def fake_k8s(server, ca, cert, key, path, timeout=30, method="GET", body=None, content_type=None):
            if method == "PATCH":
                return 200, {"metadata": {"generation": 3}}
            return 200, poll_objects.pop(0) if len(poll_objects) > 1 else poll_objects[0]

        with mock.patch.object(ack, "fetch_kubeconfig", return_value=("cfg", "exp")), \
                mock.patch.object(ack, "parse_kubeconfig", return_value=("https://api:6443", "ca", "cert", "key")), \
                mock.patch.object(ack, "k8s_request", side_effect=fake_k8s), \
                mock.patch.object(ack.time, "sleep"), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            ack.cmd_set_image(self.base_args(direct=True, yes=True, wait=True, timeout=30))
        self.assertIn("successfully rolled out", out.getvalue())

    def test_minutes_zero_is_rejected_before_cloud_calls(self) -> None:
        """显式传入 --minutes 0 在直连与 Workbench 路径下均于云调用前拒绝。"""
        with mock.patch.object(ack, "fetch_kubeconfig") as fetch_kc, \
                mock.patch.object(ack, "select_workbench_instance") as select_inst, \
                mock.patch.object(ack.shutil, "which", return_value="/usr/bin/workbench"):
            with self.assertRaisesRegex(ack.AckError, "15~4320"):
                ack.cmd_rollout_status(self.base_args(direct=True, minutes=0))
            with self.assertRaisesRegex(ack.AckError, "15~4320"):
                ack.cmd_rollout_status(self.base_args(direct=False, minutes=0))
        fetch_kc.assert_not_called()
        select_inst.assert_not_called()


if __name__ == "__main__":
    unittest.main()
