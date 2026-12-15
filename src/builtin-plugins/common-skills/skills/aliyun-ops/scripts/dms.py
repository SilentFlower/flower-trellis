#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""阿里云 DMS(数据管理) OpenAPI 客户端 —— 纯 Python 标准库，零第三方依赖。

用途：在没有 aliyun CLI / DMS SDK 的环境下，直接用 AK/SK 查询或受控变更 DMS 纳管的数据库。

协议要点：
  DMS 用阿里云 **RPC v1.0 签名**(HMAC-SHA1)，与 SLS 的自有 V1 签名(LOG <AK>:<sig>)
  是两套完全不同的协议，签名器不能互相复用。

安全模型(按实例管控模式动态分流)：
  - query：始终纯只读，仅允许 SELECT/SHOW/DESC/EXPLAIN/WITH，在发请求前拦截一切写语句。
  - inspect：只读前置小查询，自动探测目标库所属实例的环境、管控模式与可用变更通道。
  - exec：仅在确认目标实例为 NONE_CONTROL(自由操作模式) 时放行，先预览后经 --yes 调
    ExecuteScript 直接执行并留存 DMS 审计；受控实例或未知模式在发请求前拒绝。
  - order：提交 CreateDataCorrectOrder 数据变更工单，适用于 COMMON(安全协同) / STABLE
    (稳定变更) 实例，并在预览前附带实例管控模式提示。

配置：先读进程环境变量，再从 ENV 文件补齐缺失项。
凭证：AK/SK 只从环境变量/私有 ENV 文件读取，绝不接受命令行传入、绝不打印。
"""
import argparse
import json
import os
import sys
from pathlib import Path

from aliyun_common import UNIFIED_ENV_FILE, get_credentials, load_product_env, render_rows
from aliyun_rpc_v1 import rpc_request

ENDPOINT = "dms-enterprise.aliyuncs.com"
API_VERSION = "2018-11-01"

# 只读语句白名单：这些直接走 ExecuteScript
READONLY_HEADS = {"SELECT", "SHOW", "DESC", "DESCRIBE", "EXPLAIN", "WITH"}
MUTATING_SQL_KEYWORDS = {
    "ALTER",
    "CALL",
    "CREATE",
    "DELETE",
    "DO",
    "DROP",
    "GRANT",
    "INSERT",
    "LOAD",
    "LOCK",
    "MERGE",
    "OPTIMIZE",
    "RENAME",
    "REPAIR",
    "REPLACE",
    "REVOKE",
    "SET",
    "TRUNCATE",
    "UNLOCK",
    "UPDATE",
    "USE",
}
HIGH_RISK_DDL_KEYWORDS = {
    "ALTER",
    "CREATE",
    "DROP",
    "GRANT",
    "RENAME",
    "REVOKE",
    "TRUNCATE",
}
DIRECT_WRITE_MODES = {"NONE_CONTROL"}
ORDER_REQUIRED_MODES = {"COMMON", "STABLE"}
MODE_STRICTNESS = {"COMMON": 3, "STABLE": 2, "NONE_CONTROL": 1}
META_PAGE_SIZE = 100
MAX_META_PAGES = 50
META_PROBE_TIMEOUT = 10


class DmsError(RuntimeError):
    """表示可直接向用户展示的 DMS 元数据或执行错误。"""


class FatalDmsError(DmsError):
    """表示网络或凭证级致命错误，元数据探测不得继续回退。"""


# --------------------------------------------------------------------------
# 配置加载
# --------------------------------------------------------------------------
def load_env(explicit_path=None):
    """按统一入口和 DMS 旧路径加载配置。

    @param explicit_path: ``--env-file`` 显式路径。
    @return: 实际读取过的配置文件路径。
    """
    return load_product_env("dms", explicit_path)


def _scan_sql_statements(script):
    """将 SQL 拆成不含注释和字符串内容的词元列表。"""
    statements = []
    tokens = []
    token = []
    quote = None
    block_comment = False
    index = 0

    def flush_token():
        if token:
            tokens.append("".join(token).upper())
            token.clear()

    def flush_statement():
        flush_token()
        if tokens:
            statements.append(tokens.copy())
            tokens.clear()

    while index < len(script):
        char = script[index]
        next_char = script[index + 1] if index + 1 < len(script) else ""

        if quote is not None:
            if char == "\\" and next_char:
                index += 2
                continue
            if char == quote:
                if next_char == quote:
                    index += 2
                    continue
                quote = None
            index += 1
            continue

        if block_comment:
            if char == "*" and next_char == "/":
                block_comment = False
                index += 2
                continue
            index += 1
            continue

        if char in {"'", '"', "`"}:
            flush_token()
            quote = char
            index += 1
            continue
        if char == "/" and next_char == "*":
            flush_token()
            if index + 2 < len(script) and script[index + 2] == "!":
                return [], "MYSQL_EXEC_COMMENT"
            block_comment = True
            index += 2
            continue
        if char == "#":
            flush_token()
            index = script.find("\n", index)
            if index == -1:
                break
            continue
        if char == "-" and next_char == "-":
            after = script[index + 2] if index + 2 < len(script) else ""
            if not after or after.isspace():
                flush_token()
                index = script.find("\n", index)
                if index == -1:
                    break
                continue
        if char == ";":
            flush_statement()
            index += 1
            continue
        if char.isalnum() or char in {"_", "$"}:
            token.append(char)
        else:
            flush_token()
        index += 1

    if quote is not None or block_comment:
        return [], "INVALID_SQL"
    flush_statement()
    return statements, None


def _find_non_readonly_head(script):
    """返回首个非只读语句关键词，全部只读时返回 ``None``。"""
    statements, scan_error = _scan_sql_statements(script)
    if scan_error:
        return scan_error
    if not statements:
        return "EMPTY"
    for tokens in statements:
        head = tokens[0]
        if head not in READONLY_HEADS:
            return head
        if head == "WITH":
            # WITH 本身不代表只读，必须继续检查 CTE 与主语句中的写关键词。
            for keyword in tokens[1:]:
                if keyword in MUTATING_SQL_KEYWORDS:
                    return keyword
    return None


def _detect_high_risk_warnings(script):
    """识别 SQL 中的高危特征并返回非阻断风险提示列表。

    自由操作模式实例可能无法走工单，因此仅做醒目提醒而不阻断执行。

    @param script: 待执行 SQL 文本。
    @return: 去重后的风险提示字符串列表。
    """
    statements, scan_error = _scan_sql_statements(script)
    if scan_error:
        return [f"SQL 词法结构非常规 ({scan_error})，请仔细复核原文"]
    warnings = []

    def add_warning(message):
        if message not in warnings:
            warnings.append(message)

    for tokens in statements:
        head = tokens[0]
        if head in HIGH_RISK_DDL_KEYWORDS:
            add_warning(f"包含 DDL/权限语句 ({head})")
        elif head in {"UPDATE", "DELETE"} and "WHERE" not in tokens[1:]:
            add_warning(f"包含无 WHERE 条件的 {head} 语句")
        elif head == "WITH":
            for keyword in tokens[1:]:
                if keyword in HIGH_RISK_DDL_KEYWORDS:
                    add_warning(f"CTE 语句包含 DDL/权限关键词 ({keyword})")
            if any(k in tokens[1:] for k in ("UPDATE", "DELETE")) and "WHERE" not in tokens[1:]:
                add_warning("CTE 写语句未检测到 WHERE 条件")
    return warnings


# --------------------------------------------------------------------------
# RPC v1.0 签名与调用
# --------------------------------------------------------------------------
def rpc(action, params, ak, sk, timeout=60):
    """调用 DMS RPC 接口。

    @param action: DMS OpenAPI Action。
    @param params: DMS 业务参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @param timeout: 网络超时秒数。
    @return: ``(http_status, body_dict)`` 元组。
    """
    return rpc_request(
        ENDPOINT,
        API_VERSION,
        action,
        params,
        ak,
        sk,
        method="POST",
        timeout=timeout,
    )


def _fail(status, body, what):
    """统一的错误输出。"""
    code = body.get("Code", "")
    msg = body.get("Message", "")
    print(f"[dms] {what} 失败: HTTP {status} {code} {msg}", file=sys.stderr)
    return 1


def resolve_tid(ak, sk, tid=None):
    """未显式指定 Tid 时自动取当前激活租户。

    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @param tid: 可选的 DMS 租户 ID。
    @return: 整数形式的租户 ID。
    """
    if tid:
        return int(tid)
    st, b = rpc("GetUserActiveTenant", {}, ak, sk)
    if st != 200 or not b.get("Tenant"):
        raise SystemExit(f"[dms] 无法获取租户 Tid: HTTP {st} {b.get('Message','')}")
    return int(b["Tenant"]["Tid"])


# --------------------------------------------------------------------------
# 结果渲染
# --------------------------------------------------------------------------
# --------------------------------------------------------------------------
# 子命令
# --------------------------------------------------------------------------
def cmd_instances(args, ak, sk):
    """列出 DMS 纳管的实例。

    @param args: instances 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    tid = resolve_tid(ak, sk, args.tid)
    st, b = rpc("ListInstances", {
        "Tid": tid, "PageNumber": 1, "PageSize": args.limit,
        "SearchKey": args.search or None,
    }, ak, sk)
    if st != 200:
        return _fail(st, b, "ListInstances")
    items = (b.get("InstanceList") or {}).get("Instance", []) or []
    rows = [{
        "InstanceId": i.get("InstanceId"),
        "Alias": i.get("InstanceAlias"),
        "Type": i.get("InstanceType"),
        "Env": i.get("EnvType"),
        "SafeRule": (i.get("StandardGroup") or {}).get("GroupName"),
        "Mode": (i.get("StandardGroup") or {}).get("GroupMode"),
        "Host": i.get("Host"),
    } for i in items]
    render_rows(list(rows[0].keys()) if rows else [], rows, args.format)
    return 0


def cmd_databases(args, ak, sk):
    """列出某实例下的数据库。

    @param args: databases 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    tid = resolve_tid(ak, sk, args.tid)
    st, b = rpc("ListDatabases", {"Tid": tid, "InstanceId": args.instance}, ak, sk)
    if st != 200:
        return _fail(st, b, "ListDatabases")
    items = (b.get("DatabaseList") or {}).get("Database", []) or []
    rows = [{
        "DbId": d.get("DatabaseId"),
        "Schema": d.get("SchemaName"),
        "Env": d.get("EnvType"),
        "State": d.get("State"),
        "Host": d.get("Host"),
    } for d in items]
    render_rows(list(rows[0].keys()) if rows else [], rows, args.format)
    return 0


def _raise_meta_error(action, status, body):
    """按错误类别抛出致命或可回退的元数据探测异常。"""
    message = f"{action} 失败: HTTP {status} {body.get('Code', '')} {body.get('Message', '')}".strip()
    if _is_fatal_meta_error(status, body):
        raise FatalDmsError(message)
    raise DmsError(message)


def _list_all_instances(tid, ak, sk, search=None):
    """分页拉取 DMS 租户下可见的全部实例列表。

    @param tid: DMS 租户 ID。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @param search: 可选实例别名过滤词。
    @return: 实例字典列表。
    """
    items = []
    for page in range(1, MAX_META_PAGES + 1):
        st, b = rpc("ListInstances", {
            "Tid": tid,
            "PageNumber": page,
            "PageSize": META_PAGE_SIZE,
            "SearchKey": search or None,
        }, ak, sk, timeout=META_PROBE_TIMEOUT)
        if st != 200 or b.get("Success") is False:
            _raise_meta_error("ListInstances", st, b)
        page_items = (b.get("InstanceList") or {}).get("Instance", []) or []
        items.extend(page_items)
        total = int(b.get("TotalCount") or len(items))
        if not page_items or len(items) >= total:
            break
    return items


def _list_instance_databases(tid, instance_id, ak, sk):
    """分页拉取指定实例下的全部物理数据库。

    @param tid: DMS 租户 ID。
    @param instance_id: DMS 实例 ID。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 数据库字典列表。
    """
    items = []
    for page in range(1, MAX_META_PAGES + 1):
        st, b = rpc("ListDatabases", {
            "Tid": tid,
            "InstanceId": instance_id,
            "PageNumber": page,
            "PageSize": META_PAGE_SIZE,
        }, ak, sk, timeout=META_PROBE_TIMEOUT)
        if st != 200 or b.get("Success") is False:
            _raise_meta_error(f"ListDatabases({instance_id})", st, b)
        page_items = (b.get("DatabaseList") or {}).get("Database", []) or []
        items.extend(page_items)
        total = int(b.get("TotalCount") or len(items))
        if not page_items or len(items) >= total:
            break
    return items


def _list_all_logic_databases(tid, ak, sk):
    """分页拉取 DMS 租户下的全部逻辑库。

    @param tid: DMS 租户 ID。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 逻辑库字典列表。
    """
    items = []
    for page in range(1, MAX_META_PAGES + 1):
        st, b = rpc("ListLogicDatabases", {
            "Tid": tid,
            "PageNumber": page,
            "PageSize": META_PAGE_SIZE,
        }, ak, sk, timeout=META_PROBE_TIMEOUT)
        if st != 200 or b.get("Success") is False:
            _raise_meta_error("ListLogicDatabases", st, b)
        page_items = (b.get("LogicDatabaseList") or {}).get("LogicDatabase", []) or []
        items.extend(page_items)
        total = int(b.get("TotalCount") or len(items))
        if not page_items or len(items) >= total:
            break
    return items


def _extract_mode_and_channel(mode):
    """按实例管控模式归一化模式名与可用写入通道。

    @param mode: 实例 ``StandardGroup.GroupMode`` 原始值。
    @return: ``(归一化模式, WriteChannel, 通道提示文本)``。
    """
    normalized = str(mode or "").strip().upper()
    if normalized in DIRECT_WRITE_MODES:
        return (
            normalized,
            "direct",
            "自由操作模式，支持 dms.py exec 直接执行并保留审计（工单模式可能不可用）",
        )
    if normalized in ORDER_REQUIRED_MODES:
        return (
            normalized,
            "order",
            f"受控模式 ({normalized})，SQL 控制台禁止直写，请使用 dms.py order 提交工单",
        )
    return (
        normalized or "UNKNOWN",
        "unknown",
        "未能确认实例管控模式，拒绝直接执行；请先核对实例模式或走工单",
    )


def _extract_logic_physical_db_ids(logic_db):
    """从逻辑库元信息中提取关联的物理 DbId 列表。"""
    raw = logic_db.get("DatabaseIds")
    if isinstance(raw, dict):
        values = raw.get("DatabaseIds") or raw.get("DatabaseId") or []
    elif isinstance(raw, list):
        values = raw
    else:
        values = []
    return [str(item) for item in values if item is not None and str(item).strip()]


def _build_db_context(db_id, logic, db_item, instance_item, mode_override=None):
    """将数据库与实例元信息组装为统一的探测结果字典。"""
    standard_group = (instance_item or {}).get("StandardGroup") or {}
    raw_mode = mode_override if mode_override is not None else standard_group.get("GroupMode")
    mode, channel, hint = _extract_mode_and_channel(raw_mode)
    return {
        "DbId": str(db_id),
        "Logic": bool(logic),
        "Schema": (db_item or {}).get("SchemaName") or (db_item or {}).get("SearchName") or "",
        "Env": (db_item or {}).get("EnvType") or (instance_item or {}).get("EnvType") or "",
        "State": (db_item or {}).get("State") or "",
        "InstanceId": str((instance_item or {}).get("InstanceId") or (db_item or {}).get("InstanceId") or ""),
        "Alias": (instance_item or {}).get("InstanceAlias") or "",
        "Type": (instance_item or {}).get("InstanceType") or "",
        "SafeRule": standard_group.get("GroupName") or "",
        "Mode": mode,
        "WriteChannel": channel,
        "ChannelHint": hint,
    }


def _is_fatal_meta_error(status, body):
    """判断元数据接口错误是否属于网络/凭证级致命失败（无需继续回退）。"""
    if status == -1:
        return True
    code = str((body or {}).get("Code") or "")
    return code.startswith("InvalidAccessKey") or code == "SignatureDoesNotMatch"


def _locate_physical_db(tid, db_key, ak, sk, instances, instance_id=None):
    """定位物理库及其所属实例对象。

    优先使用单次 ``GetPhysicalDatabase``；若显式传入 ``instance_id`` 或接口无权限，
    自动回退到已有最小 RAM 权限范围内的 ``ListInstances`` + ``ListDatabases``。
    """
    instance_map = {str(item.get("InstanceId")): item for item in instances if item.get("InstanceId") is not None}

    if instance_id is not None:
        inst_key = str(instance_id)
        inst = instance_map.get(inst_key)
        if not inst:
            raise DmsError(f"未找到实例 InstanceId={inst_key}")
        for db_item in _list_instance_databases(tid, inst_key, ak, sk):
            if str(db_item.get("DatabaseId")) == db_key:
                return db_item, inst
        raise DmsError(f"在实例 {inst_key} 下未找到 DbId={db_key}")

    st, b = rpc("GetPhysicalDatabase", {"Tid": tid, "DbId": db_key}, ak, sk, timeout=META_PROBE_TIMEOUT)
    if _is_fatal_meta_error(st, b):
        _raise_meta_error("GetPhysicalDatabase", st, b)
    fetched_instances = None
    if st == 200 and b.get("Success", True) and isinstance(b.get("Database"), dict):
        db_item = b["Database"]
        inst_key = str(db_item.get("InstanceId") or "")
        if inst_key and inst_key in instance_map:
            return db_item, instance_map[inst_key]
        if inst_key:
            # 补充刷新实例列表，覆盖调用前未拉取实例的快速路径。
            fetched_instances = _list_all_instances(tid, ak, sk)
            for item in fetched_instances:
                if str(item.get("InstanceId")) == inst_key:
                    return db_item, item

    # GetPhysicalDatabase 无权限或未返回实例时，回退逐实例扫描 ListDatabases。
    scan_instances = instances or fetched_instances or _list_all_instances(tid, ak, sk)
    first_error = None
    for inst in scan_instances:
        inst_key = str(inst.get("InstanceId") or "")
        if not inst_key:
            continue
        try:
            dbs = _list_instance_databases(tid, inst_key, ak, sk)
        except FatalDmsError:
            raise
        except DmsError as error:
            # 多业务共享租户下，单个无关/停用/无权限实例的 ListDatabases 失败不应中断其余实例扫描。
            if first_error is None:
                first_error = error
            continue
        for db_item in dbs:
            if str(db_item.get("DatabaseId")) == db_key:
                return db_item, inst
    if first_error is not None:
        raise DmsError(
            f"未能定位 DbId={db_key} 所属实例（部分实例查询受限: {first_error}），请核对 DbId 或显式传入 --instance"
        )
    raise DmsError(f"未能定位 DbId={db_key} 所属实例，请核对 DbId 或显式传入 --instance")


def resolve_db_context(tid, db_id, ak, sk, logic=False, instance_id=None):
    """通过 DMS 只读元信息探测目标库的实例、环境与管控模式。

    @param tid: DMS 租户 ID。
    @param db_id: 目标库 ``DbId``。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @param logic: 是否为逻辑库。
    @param instance_id: 可选实例 ID（可减少物理库扫描范围）。
    @return: 含 ``InstanceId``、``Alias``、``Env``、``Schema``、``Mode``、``SafeRule``、``WriteChannel`` 的字典。
    """
    db_key = str(db_id)
    if not logic:
        instances = _list_all_instances(tid, ak, sk) if instance_id is not None else []
        db_item, inst = _locate_physical_db(tid, db_key, ak, sk, instances, instance_id=instance_id)
        return _build_db_context(db_key, False, db_item, inst)

    logic_db = None
    st, b = rpc("GetLogicDatabase", {"Tid": tid, "DbId": db_key}, ak, sk, timeout=META_PROBE_TIMEOUT)
    if _is_fatal_meta_error(st, b):
        _raise_meta_error("GetLogicDatabase", st, b)
    if st == 200 and b.get("Success", True) and isinstance(b.get("LogicDatabase"), dict):
        logic_db = b["LogicDatabase"]
    else:
        for item in _list_all_logic_databases(tid, ak, sk):
            if str(item.get("DatabaseId")) == db_key:
                logic_db = item
                break
    if not logic_db:
        raise DmsError(f"未能定位逻辑库 DbId={db_key}")

    physical_ids = _extract_logic_physical_db_ids(logic_db)
    if not physical_ids:
        return _build_db_context(db_key, True, logic_db, None, mode_override="UNKNOWN")

    instances = _list_all_instances(tid, ak, sk)
    resolved_instances = []
    for physical_id in physical_ids:
        _, inst = _locate_physical_db(tid, physical_id, ak, sk, instances)
        resolved_instances.append(inst)

    # 逻辑库跨多个物理实例时，必须按最严格的管控模式判定，避免绕过受控实例。
    strictest_inst = None
    strictest_rank = -1
    strictest_mode = "UNKNOWN"
    for inst in resolved_instances:
        raw_mode = str(((inst.get("StandardGroup") or {}).get("GroupMode")) or "").strip().upper()
        if raw_mode not in MODE_STRICTNESS:
            return _build_db_context(db_key, True, logic_db, inst, mode_override="UNKNOWN")
        rank = MODE_STRICTNESS[raw_mode]
        if rank > strictest_rank:
            strictest_rank = rank
            strictest_mode = raw_mode
            strictest_inst = inst
    return _build_db_context(db_key, True, logic_db, strictest_inst, mode_override=strictest_mode)


def _read_sql_input(args):
    """从 ``--sql`` 或 ``--file`` 读取并去除首尾空白的 SQL 脚本。"""
    script = args.sql
    if args.file:
        script = Path(args.file).expanduser().read_text(encoding="utf-8")
    return (script or "").strip()


def cmd_inspect(args, ak, sk):
    """探测目标库的实例信息、管控模式与可用变更通道。

    @param args: inspect 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    tid = resolve_tid(ak, sk, args.tid)
    try:
        ctx = resolve_db_context(
            tid,
            args.db,
            ak,
            sk,
            logic=args.logic,
            instance_id=getattr(args, "instance", None),
        )
    except DmsError as error:
        print(f"[dms] 探测失败: {error}", file=sys.stderr)
        return 1
    columns = [
        "DbId",
        "Schema",
        "Env",
        "InstanceId",
        "Alias",
        "Mode",
        "SafeRule",
        "WriteChannel",
        "ChannelHint",
    ]
    render_rows(columns, [ctx], args.format)
    return 0


def cmd_query(args, ak, sk):
    """执行只读 SQL，拒绝通过本通道执行 DML/DDL。

    @param args: query 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    script = _read_sql_input(args).rstrip(";")
    head = _find_non_readonly_head(script)
    if head is not None:
        print(
            f"[dms] 拒绝执行: 检测到非只读语句 ({head})。\n"
            f"      query 入口仅允许只读查询。请先运行 dms.py inspect --db {args.db} 确认管控模式：\n"
            f"      - 自由操作实例 (NONE_CONTROL) 使用: dms.py exec --db {args.db} --sql '<SQL>'\n"
            f"      - 受控实例 (COMMON/STABLE) 使用: dms.py order --db {args.db} --sql '<SQL>' "
            f"--rows <预估影响行数> --comment '<变更事由>'",
            file=sys.stderr,
        )
        return 2
    tid = resolve_tid(ak, sk, args.tid)
    st, b = rpc("ExecuteScript", {
        "Tid": tid, "DbId": args.db, "Logic": "true" if args.logic else "false",
        "Script": script,
    }, ak, sk, timeout=args.timeout)
    if st != 200 or not b.get("Success"):
        return _fail(st, b, "ExecuteScript")
    results = b.get("Results") or []
    if not results:
        print("  (无结果集)")
        return 0
    rc = 0
    for idx, r in enumerate(results):
        if len(results) > 1:
            print(f"--- 结果集 {idx + 1} ---")
        if not r.get("Success"):
            # 安全规则拦截等场景会走到这里，原文透出便于定位规则 ID
            print(f"[dms] 执行被拒: {r.get('Message', '')}", file=sys.stderr)
            rc = 1
            continue
        render_rows(r.get("ColumnNames") or [], r.get("Rows") or [], args.format)
    return rc


def cmd_exec(args, ak, sk):
    """在自由操作模式(NONE_CONTROL)实例上经预览与 --yes 直接执行 SQL 变更。

    执行前强制通过前置小查询校验目标实例的管控模式：仅 NONE_CONTROL 放行，
    COMMON/STABLE 或未知模式在发起写请求前拒绝。不做硬性 SQL 防呆阻断，
    仅对高危语句在预览中给出醒目提示。

    @param args: exec 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    script = _read_sql_input(args)
    if not script:
        print("[dms] 拒绝执行: SQL 不能为空，请通过 --sql 或 --file 提供变更语句。", file=sys.stderr)
        return 2

    tid = resolve_tid(ak, sk, args.tid)
    try:
        ctx = resolve_db_context(
            tid,
            args.db,
            ak,
            sk,
            logic=args.logic,
            instance_id=getattr(args, "instance", None),
        )
    except DmsError as error:
        print(
            f"[dms] 拒绝直接执行: 前置小查询未能确认目标库管控模式 ({error})。\n"
            f"      请核对 --db / --instance，或改用 dms.py order 提交工单。",
            file=sys.stderr,
        )
        return 2

    if ctx["Mode"] != "NONE_CONTROL":
        print(
            f"[dms] 拒绝直接执行: 目标实例 {ctx['InstanceId']} ({ctx['Alias']}) "
            f"处于管控模式 {ctx['Mode']}（安全规则: {ctx['SafeRule'] or '未返回'}），"
            f"不允许在 SQL 控制台直接变更。\n"
            f"      请改用: dms.py order --db {args.db} --sql '<SQL>' "
            f"--rows <预估影响行数> --comment '<变更事由>'",
            file=sys.stderr,
        )
        return 2

    warnings = _detect_high_risk_warnings(script)
    print("=== 待直接执行的 DMS 变更 ===")
    print(f"  Tid      : {tid}")
    print(f"  实例     : {ctx['InstanceId']} ({ctx['Alias']})")
    print(f"  环境     : {ctx['Env']}")
    print(f"  管控模式 : {ctx['Mode']}（安全规则: {ctx['SafeRule'] or '无'}）")
    print(f"  目标库   : {ctx['Schema']} (DbId={args.db}, Logic={bool(args.logic)})")
    if getattr(args, "rows", None) is not None:
        print(f"  预估行数 : {args.rows}")
    if warnings:
        print(f"  风险提示 : {'；'.join(warnings)}")
    print(f"  SQL      :\n{script}\n")

    if not args.yes:
        print("[dms] 未执行。确认无误后重跑并加 --yes 才会经 DMS ExecuteScript 直接执行。", file=sys.stderr)
        return 0

    st, b = rpc("ExecuteScript", {
        "Tid": tid,
        "DbId": args.db,
        "Logic": "true" if args.logic else "false",
        "Script": script,
    }, ak, sk, timeout=args.timeout)
    if st != 200 or not b.get("Success"):
        return _fail(st, b, "ExecuteScript")

    results = b.get("Results") or []
    if not results:
        print("[dms] 已提交执行（服务端未返回结果集明细）。")
        return 0
    rc = 0
    for idx, r in enumerate(results):
        if len(results) > 1:
            print(f"--- 结果集 {idx + 1} ---")
        if not r.get("Success"):
            print(f"[dms] 执行被拒: {r.get('Message', '')}", file=sys.stderr)
            rc = 1
            continue
        columns = r.get("ColumnNames") or []
        if columns:
            render_rows(columns, r.get("Rows") or [], args.format)
        else:
            row_count = r.get("RowCount")
            if row_count is None:
                row_count = r.get("AffectRows", 0)
            message = str(r.get("Message") or "").strip()
            suffix = f" - {message}" if message else ""
            print(f"[dms] 执行成功（影响行数: {row_count}）{suffix}")
    return rc


def cmd_order(args, ak, sk):
    """提交数据变更工单(DML 走审批流)。

    注意：这是有副作用的操作，会在 DMS 中真实创建一张待审批工单。
    必须显式带 --yes 才会提交。预览前执行非阻塞前置小查询以展示实例管控模式，
    若目标实例为 NONE_CONTROL 则醒目提醒可改用 exec。

    @param args: order 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    script = _read_sql_input(args)
    tid = resolve_tid(ak, sk, args.tid)

    ctx = None
    probe_note = None
    if not getattr(args, "no_inspect", False):
        try:
            ctx = resolve_db_context(
                tid,
                args.db,
                ak,
                sk,
                logic=args.logic,
                instance_id=getattr(args, "instance", None),
            )
        except DmsError as error:
            probe_note = f"未能自动识别实例管控模式（{error}），跳过前置模式提示"

    # CreateDataCorrectOrder 在 2024-07-11 调整了 Param 对象字段名；
    # 服务端按大小写解析，继续发送旧的小驼峰字段会被判定为缺少影响行数。
    param = {
        "DbItemList": [{"DbId": int(args.db), "Logic": bool(args.logic)}],
        "SqlType": "TEXT",
        "ExecSQL": script,
        "EstimateAffectRows": int(args.rows),
    }
    if args.classify:
        param["Classify"] = args.classify
    if args.rollback:
        param["RollbackSqlType"] = "TEXT"
        param["RollbackSQL"] = args.rollback

    print("=== 待提交的数据变更工单 ===")
    print(f"  Tid      : {tid}")
    if ctx:
        print(f"  实例     : {ctx['InstanceId']} ({ctx['Alias']})")
        print(f"  环境     : {ctx['Env']}")
        print(f"  管控模式 : {ctx['Mode']}（安全规则: {ctx['SafeRule'] or '无'}）")
        print(f"  目标库   : {ctx['Schema']} (DbId={args.db})")
    else:
        print(f"  DbId     : {args.db}")
        if probe_note:
            print(f"  模式探测 : {probe_note}")
    print(f"  预估行数 : {args.rows}")
    print(f"  事由     : {args.comment}")
    if ctx and ctx["Mode"] == "NONE_CONTROL":
        warning = (
            f"该实例为自由操作模式 (NONE_CONTROL)，工单模式可能不可用或无需走工单，"
            f"建议改用 dms.py exec --db {args.db}"
        )
        print(f"  通道提醒 : {warning}")
        print(f"[dms] 提示: {warning}", file=sys.stderr)
    print(f"  SQL      :\n{script}\n")
    if not args.yes:
        print("[dms] 未提交。确认无误后重跑并加 --yes 才会真正创建工单。", file=sys.stderr)
        return 0

    st, b = rpc("CreateDataCorrectOrder", {
        "Tid": tid,
        "Comment": args.comment,
        "Param": json.dumps(param, ensure_ascii=False),
    }, ak, sk)
    if st != 200 or not b.get("Success", True):
        return _fail(st, b, "CreateDataCorrectOrder")
    print(f"[dms] 工单已创建: {json.dumps(b, ensure_ascii=False)[:400]}")
    print("[dms] 请到 DMS 控制台跟进审批与执行。")
    return 0


def cmd_orders(args, ak, sk):
    """查询工单列表。

    注意：OrderResultType(按提交人/审批人筛选)需要额外的 RAM 权限，
    权限不足时接口返回 403 InvalidParameterValid。因此默认不传该参数，
    仅在用户显式指定 --result-type 时才带上。

    @param args: orders 命令参数。
    @param ak: AccessKey ID。
    @param sk: AccessKey Secret。
    @return: 进程退出码。
    """
    tid = resolve_tid(ak, sk, args.tid)
    st, b = rpc("ListOrders", {
        "Tid": tid, "PageNumber": 1, "PageSize": args.limit,
        "OrderResultType": args.result_type,
        "PluginType": args.plugin_type,
    }, ak, sk)
    if st != 200:
        if args.result_type:
            print("[dms] 提示: --result-type 需要额外权限，可去掉该参数重试。", file=sys.stderr)
        return _fail(st, b, "ListOrders")
    items = (b.get("Orders") or {}).get("Order", []) or []
    rows = [{
        "OrderId": o.get("OrderId"),
        "Status": o.get("StatusDesc"),
        "Type": o.get("PluginType"),
        "Comment": str(o.get("Comment", ""))[:40],
        "CreateTime": o.get("CreateTime"),
    } for o in items]
    render_rows(list(rows[0].keys()) if rows else [], rows, args.format)
    return 0


def main():
    """执行 DMS CLI。

    @return: 进程退出码。
    """
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    ap = argparse.ArgumentParser(
        description="阿里云 DMS OpenAPI 客户端(stdlib-only)。支持只读查询、管控模式探测、自由操作直写与工单提交。")
    ap.add_argument("--env-file", help=f"私有 ENV 文件，默认 {UNIFIED_ENV_FILE}")
    ap.add_argument("--ak-env", default="ALIYUN_ACCESS_KEY_ID", help="AK 所在环境变量名")
    ap.add_argument("--sk-env", default="ALIYUN_ACCESS_KEY_SECRET", help="SK 所在环境变量名")
    ap.add_argument("--tid", help="DMS 租户 Tid，默认自动取当前激活租户")
    ap.add_argument("--format", choices=["table", "json", "csv"], default="table")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("instances", help="列出实例")
    p.add_argument("--search", help="按别名搜索")
    p.add_argument("--limit", type=int, default=100)
    p.set_defaults(func=cmd_instances)

    p = sub.add_parser("databases", help="列出某实例下的库(拿 DbId)")
    p.add_argument("--instance", required=True, help="InstanceId")
    p.set_defaults(func=cmd_databases)

    p = sub.add_parser("inspect", help="探测目标库所属实例的管控模式与可用变更通道")
    p.add_argument("--db", required=True, help="DbId")
    p.add_argument("--instance", help="可选 InstanceId，指定后可避免全实例扫描")
    p.add_argument("--logic", action="store_true", help="逻辑库")
    p.set_defaults(func=cmd_inspect)

    p = sub.add_parser("query", help="执行只读 SQL(SELECT/SHOW/DESC/EXPLAIN/WITH)")
    p.add_argument("--db", required=True, help="DbId")
    p.add_argument("--sql", default="", help="SQL 语句")
    p.add_argument("--file", help="从文件读 SQL")
    p.add_argument("--logic", action="store_true", help="逻辑库")
    p.add_argument("--timeout", type=int, default=60)
    p.set_defaults(func=cmd_query)

    p = sub.add_parser("exec", help="在自由操作模式(NONE_CONTROL)实例上直接执行 SQL 变更(默认预览，--yes 执行)")
    p.add_argument("--db", required=True, help="DbId")
    p.add_argument("--sql", default="", help="变更 SQL")
    p.add_argument("--file", help="从文件读 SQL")
    p.add_argument("--instance", help="可选 InstanceId，指定后可加速前置探测")
    p.add_argument("--rows", help="可选预估影响行数（仅用于预览核对）")
    p.add_argument("--logic", action="store_true", help="逻辑库")
    p.add_argument("--timeout", type=int, default=60)
    p.add_argument("--yes", action="store_true", help="确认执行(不加则只预览)")
    p.set_defaults(func=cmd_exec)

    p = sub.add_parser("order", help="提交数据变更工单(适用于 COMMON/STABLE 受控实例)")
    p.add_argument("--db", required=True, help="DbId")
    p.add_argument("--sql", default="", help="变更 SQL")
    p.add_argument("--file", help="从文件读 SQL")
    p.add_argument("--instance", help="可选 InstanceId，指定后可加速前置探测")
    p.add_argument("--rows", required=True, help="预估影响行数(必填，DMS 要求)")
    p.add_argument("--comment", required=True, help="变更事由(必填，会展示给审批人)")
    p.add_argument("--rollback", help="回滚 SQL")
    p.add_argument("--classify", help="工单分类")
    p.add_argument("--logic", action="store_true")
    p.add_argument("--no-inspect", action="store_true", help="跳过工单预览前的实例管控模式探测")
    p.add_argument("--yes", action="store_true", help="确认提交(不加则只预览)")
    p.set_defaults(func=cmd_order)

    p = sub.add_parser("orders", help="查看工单列表")
    p.add_argument("--limit", type=int, default=20)
    p.add_argument("--result-type", choices=["AS_SUBMITTER", "AS_APPROVER", "AS_EXECUTOR"],
                   help="按角色筛选(需额外权限，权限不足会 403)")
    p.add_argument("--plugin-type", help="工单类型，如 DATA_CORRECT")
    p.set_defaults(func=cmd_orders)

    args = ap.parse_args()
    try:
        load_env(args.env_file)
    except (OSError, ValueError) as exc:
        print(f"[dms] ENV 配置读取失败: {exc}", file=sys.stderr)
        return 2
    if not args.tid:
        args.tid = os.environ.get("ALIYUN_DMS_TID")
    try:
        ak, sk = get_credentials("dms", args.ak_env, args.sk_env)
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 2
    return args.func(args, ak, sk)


if __name__ == "__main__":
    sys.exit(main())
