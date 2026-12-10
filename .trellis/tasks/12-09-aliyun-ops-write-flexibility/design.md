# Design: 改造 aliyun-ops 的 ACK 受控写入口、DMS 变更路由及确认 Hook 超时修复

## 1. 模块边界与分发链

1. **`aliyun-ops` Common Skill**：
   - 作者源（两份逐字节一致，位于 `vendor/skill-garden` 子模块）：
     - `vendor/skill-garden/.common/.claude/skills/aliyun-ops/`
     - `vendor/skill-garden/.common/.codex/skills/aliyun-ops/`
   - 同步链：修改作者源 → `npm run sync` → 刷新 `enhancements/common/.common/.claude|.codex/skills/aliyun-ops/` 与 `enhancements/MANIFEST.json`。
   - 保持既定 14 文件清单（`test/js/aliyun-ops-skill.test.js:19-34` 的 `EXPECTED_FILES` 不变），禁止引入 `__pycache__`、`.pyc` 或任何真实环境名称、集群 ID、库名、DbId、AK/SK。
2. **确认 Hook 超时修复**：
   - 作者源：`src/assets/flower_confirmation_hook.py`、`src/patches/platforms/claude/confirmation-hooks/patch.json`、`src/patches/platforms/codex/confirmation-hooks/patch.json`。
   - 本仓 dogfood 副本：`.trellis/scripts/flower_confirmation_hook.py`、`.claude/settings.json`、`.codex/hooks.json`。
   - 不改动 `flower_confirmation_runtime/store.py` 的状态文件 `os.fsync` 持久性保障与目录锁状态机。
3. **Spec 更新**：
   - `.trellis/spec/flower-trellis/cli/aliyun-ops.md`
   - `.trellis/spec/flower-trellis/cli/confirmation-runtime.md`

---

## 2. ACK 技术设计

### 2.1 `scripts/ack_roa_v3.py`：扩展 `k8s_request` 支持直连 PATCH

```python
def k8s_request(
    server,
    ca_data,
    cert_data,
    key_data,
    path,
    timeout=30,
    method="GET",
    body=None,
    content_type=None,
):
    """用 KubeConfig 客户端证书直连 Kubernetes APIServer 执行 GET/PATCH 请求。"""
```

- 保持位置参数完全向后兼容（默认 `method="GET"`、`body=None`、`content_type=None`）。
- 仅放行显式 HTTP 方法（`GET` / `PATCH`），`body` 非 `None` 时若是 `bytes` 直接发送，否则以 UTF-8 `json.dumps(..., ensure_ascii=False)` 序列化，并附加 `Content-Type`（默认 `application/json`）。
- 证书临时文件登记与 `finally` 清理逻辑不变；当 `method != "GET"` 且请求已成功返回但证书清理失败时，异常消息以 `APIServer 写入已生效，但清理客户端证书失败:` 开头（`GET` 仍保留 `APIServer 查询成功，但清理客户端证书失败:`）。

### 2.2 `scripts/ack.py`：CLI 契约与传输双路径

```text
# 既有写命令与等待（新增可选 --direct [--internal]）
ack.py set-image       --cluster C --namespace N --deployment D [--container X] --image IMG [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py set-env         --cluster C --namespace N --deployment D [--container X] (--set K=V)... (--unset K)... [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py rollout-status  --cluster C --namespace N --deployment D [--timeout S] [--direct] [--internal]

# 新增高频结构化受控写命令
ack.py set-strategy    --cluster C --namespace N --deployment D
                       [--type RollingUpdate|Recreate]
                       [--max-surge V] [--max-unavailable V]
                       [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py rollout-restart --cluster C --namespace N --deployment D
                       [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py scale           --cluster C --namespace N --deployment D
                       --replicas N
                       [--wait] [--timeout S] [--yes] [--direct] [--internal]

# 新增通用受控单对象 patch
ack.py patch           --cluster C --namespace N --resource R --name NAME
                       (--patch JSON | --patch-file PATH)
                       [--patch-type strategic|merge|json]
                       [--wait] [--timeout S] [--yes] [--direct] [--internal]

共用 Workbench 参数：[--minutes] [--instance-id] [--workbench-profile] [--workbench-timeout]
```

#### 传输路径抽象
- **默认路径（无 `--direct`）**：沿用 `workbench_kubectl_session(args)`，100% 兼容既有调用与单测。
- **直连路径（`--direct`）**：新增 `DirectK8sClient`（不调用 `select_workbench_instance` 与 `workbench` CLI）：
  - 签发临时 KubeConfig（`minutes = args.minutes or DEFAULT_TEMPORARY_MINUTES`，`internal = bool(args.internal)`），解析 `server / ca_pem / cert_pem / key_pem`。
  - `get_object(resource, namespace, name)` → `k8s_request(..., method="GET")`。
  - `patch_object(resource, namespace, name, patch_body, patch_type)` → `k8s_request(..., method="PATCH", body=patch_body, content_type=PATCH_CONTENT_TYPES[patch_type])`。
  - `wait_rollout(namespace, deployment, timeout)` → 轮询 `GET /apis/apps/v1/namespaces/{ns}/deployments/{d}`（间隔 2s，时间源可单测注入），满足：
    - `status.observedGeneration >= metadata.generation`
    - 检测到 `Progressing` condition 且 `reason == "ProgressDeadlineExceeded"` 时立即失败并透出原因
    - 期望副本 `desired = spec.replicas`（缺省为 `1`）时，`updatedReplicas == desired`、`replicas == desired`、`availableReplicas == desired`（`desired == 0` 时只需 `replicas == 0` 且 `availableReplicas == 0`）即返回成功；超时抛出 `AckError`。
  - 写入成功后若 `--wait` 失败或清理失败，均保留 `写入已生效` 前缀。

#### 各新增命令校验与执行细则

| 子命令 | 前置校验（零云调用前） | 读取现网与预览 | Workbench 执行命令 | `--direct` 执行载荷 |
| --- | --- | --- | --- | --- |
| `set-strategy` | `validate_write_namespace`、`deployment`、`timeout`；`Recreate` 禁传 `max-surge`/`max-unavailable`；`RollingUpdate` 至少传其一；值须为非负整数或百分数（`maxUnavailable` 限 `0%..100%`） | 读取现网 Deployment；合并未指定项（缺失或从 `Recreate` 切换时按 K8s 默认 `"25%"` 补齐）后，**拒绝有效 `maxSurge` 与 `maxUnavailable` 同时为 0**；新旧一致不写入 | `kubectl patch deployment/<d> --type merge --patch <json> --namespace <n> --request-timeout 20s` | `PATCH` `application/merge-patch+json`：`{"spec":{"strategy":{"type":"RollingUpdate","rollingUpdate":{...}}}}` 或 `{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}` |
| `rollout-restart` | `validate_write_namespace`、`deployment`、`timeout` | 读取现网 Deployment，展示当前 `replicas`、`readyReplicas` 与上次 `kubectl.kubernetes.io/restartedAt` | `kubectl rollout restart deployment/<d> --namespace <n> --request-timeout 20s` | `PATCH` `application/strategic-merge-patch+json`：`{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"<UTC ISO8601>"}}}}}` |
| `scale` | `validate_write_namespace`、`deployment`、`timeout`、`--replicas >= 0` | 读取现网 `spec.replicas`（缺省 1），对比当前 → 目标；`--replicas 0` 输出醒目提示；无变化不写入 | `kubectl scale deployment/<d> --replicas=<N> --namespace <n> --request-timeout 20s` | `PATCH` `application/merge-patch+json`：`{"spec":{"replicas":N}}` |
| `patch` | `validate_write_namespace`、`name`、`resource` 须在 `PATCHABLE_RESOURCES`（`RESOURCE_API_GROUPS` 排除 `secrets`）；`--patch` 与 `--patch-file` 二选一；`strategic`/`merge` 须为非空 JSON 对象，`json` 须为非空 RFC 6902 操作对象数组；`--wait` 仅限 `deployments` | 读取现网单对象（经 `strip_noise`），输出资源类型/名称/UID/resourceVersion、patch 类型、格式化 JSON 载荷与白名单状态 | `kubectl patch <resource>/<name> --type <type> --patch <compact-json> --namespace <n> --request-timeout 20s` | `PATCH` 对应 `Content-Type`（`strategic-merge-patch+json` / `merge-patch+json` / `json-patch+json`） |

`set-image --direct` 与 `set-env --direct`：
- `set-image --direct`：`strategic` patch `{"spec":{"template":{"spec":{"containers":[{"name":c,"image":img}]}}}}`。
- `set-env --direct`：`strategic` patch `{"spec":{"template":{"spec":{"containers":[{"name":c,"env":[...]}]}}}}`，设置项为 `{"name":k,"value":v}`，删除项为 `{"name":k,"$patch":"delete"}`，复用现有 `plan_env_changes`（继续拒绝 `valueFrom`）。

### 2.3 ACK 规则文档（`SKILL.md` & `references/ack.md`）

建立三级授权规则：
1. **一级（首选）**：使用 `ack.py` 结构化子命令（`set-image` / `set-env` / `set-strategy` / `rollout-restart` / `scale`），先预览，确认后 `--yes` 执行。
2. **二级（受控扩展）**：结构化命令未覆盖的单对象变更，使用 `ack.py patch`（受命名空间白名单、排除 `secrets`、现网预览、`--yes` 与凭据清理保护）。
3. **三级（显式单次授权逃生舱）**：仅当 `ack.py` 仍覆盖不到的特殊运维操作时，先向用户明确说明集群、命名空间、目标对象、具体操作、预期影响和回滚方案，**获得用户当次明确授权**后方可执行单次操作，并在完成后立即清理临时 KubeConfig/凭据；严禁未经授权执行任何写入、删除或任意远程 shell。

---

## 3. DMS 技术设计

### 3.1 元数据分页与前置小查询（`resolve_db_context` & `dms.py inspect`）

```text
dms.py inspect --db <DbId> [--instance <InstanceId>] [--logic]
dms.py exec    --db <DbId> (--sql SQL | --file PATH) [--instance <InstanceId>] [--rows N] [--logic] [--timeout 60] [--yes]
dms.py order   --db <DbId> (--sql SQL | --file PATH) --rows N --comment TEXT [--instance <InstanceId>] [--rollback SQL] [--classify C] [--logic] [--yes]
```

#### `resolve_db_context(tid, db_id, ak, sk, logic=False, instance_id=None)` 流程
1. **分页辅助函数**：
   - `list_all_instances(tid, ak, sk, search=None)`：调用 `ListInstances`（`PageSize=100`），按 `TotalCount` 自动翻页（最大保护上限 50 页）。
   - `list_instance_databases(tid, instance_id, ak, sk)`：调用 `ListDatabases`（`PageSize=100`），按 `TotalCount` 自动翻页。
   - `list_all_logic_databases(tid, ak, sk)`：逻辑库回退调用 `ListLogicDatabases`（`PageSize=100`），按 `TotalCount` 自动翻页。
2. **目标库定位**：
   - 情况 A（传入 `--instance`）：通过 `list_all_instances` 找到对应实例，再通过 `list_instance_databases` 定位 `DatabaseId == str(db_id)`（物理库）。
   - 情况 B（未传 `--instance`，物理库）：
     1. 优先尝试 `GetPhysicalDatabase({"Tid": tid, "DbId": db_id})`（1 次 RPC，返回 `Database` 含 `InstanceId`、`SchemaName`、`EnvType`、`Host`、`Port`、`State`）。
     2. 若 `GetPhysicalDatabase` 失败（如无该 Action 权限返回 403）或未含 `InstanceId`，自动回退：拉取 `list_all_instances` 后逐实例调用 `list_instance_databases` 直到命中 `DatabaseId == str(db_id)`。
     3. 用命中的 `InstanceId` 匹配实例列表，读取 `InstanceAlias`、`InstanceType`、`EnvType`、`StandardGroup.GroupMode`、`StandardGroup.GroupName`。
   - 情况 C（`--logic` 逻辑库）：
     1. 优先尝试 `GetLogicDatabase({"Tid": tid, "DbId": db_id})`，权限不足时回退 `list_all_logic_databases`。
     2. 读取关联物理库列表（`DatabaseIds`）或实例信息；若关联多个物理实例，任一非 `NONE_CONTROL` 均按最严格管控模式判定（防止绕过受控实例）。
3. **通道判定规则**：
   - `Mode == "NONE_CONTROL"` → `WriteChannel = "direct"`（允许 `exec` 直接执行，工单模式可能不可用）
   - `Mode in {"COMMON", "STABLE"}` → `WriteChannel = "order"`（受控实例，必须走 `order`）
   - 其它/缺失 → `WriteChannel = "unknown"`（拒绝 `exec`，提示核对实例管控模式）

### 3.2 `query`、`exec` 与 `order` 行为契约

1. **`query`**：
   - 保持 `_find_non_readonly_head(script)` 纯只读拦截（退出码 `2`），错误提示继续包含 `拒绝执行: 检测到非只读语句 ({head})`，并同步引导先 `dms.py inspect --db <DbId>` 确认模式后改走 `dms.py exec`（自由操作实例）或 `dms.py order`（受控实例）。
2. **`exec`（自由操作实例直写）**：
   - 校验 SQL 非空（退出码 `2`）。
   - **强制前置小查询**：必须解析成功且 `Mode == "NONE_CONTROL"`；否则在调用 `ExecuteScript` 前拒绝（退出码 `2`），展示 `InstanceId / Alias / Env / Mode / SafeRule` 并指引改用 `dms.py order`（或核对实例管控模式）。
   - **非阻断高危提示（不做硬性防呆拦截）**：基于 `_scan_sql_statements` 提取每条语句的词元，若检测到 DDL 关键词（`DROP` / `TRUNCATE` / `ALTER` / `CREATE` / `RENAME` / `GRANT` / `REVOKE`）或 `UPDATE`/`DELETE` 不含 `WHERE`，在预览区输出 `[风险提示]`，**不阻断预览也不阻断 `--yes` 执行**。
   - **预览输出**：展示 `Tid`、`InstanceId`、`Alias`、`Env`、`Mode`、`SafeRule`、`DbId`、`Schema`、可选 `预估行数`、`风险提示`（若有）、完整 SQL。无 `--yes` 返回 `0` 且不调用 `ExecuteScript`。
   - **`--yes` 执行**：调用 `rpc("ExecuteScript", {"Tid": tid, "DbId": args.db, "Logic": ..., "Script": script}, ak, sk, timeout=args.timeout)`；遍历 `Results`：
     - 失败项透出服务端原始 `Message` 到 stderr 并置返回码 `1`；
     - 有 `ColumnNames` 的结果集按 `render_rows` 渲染；
     - 无 `ColumnNames` 的写结果集输出影响行数（优先 `RowCount` / `AffectRows`）与状态说明，清晰反映执行结果。
3. **`order`（工单提交增强）**：
   - 保留大驼峰 `Param`（`DbItemList`、`SqlType`、`ExecSQL`、`EstimateAffectRows`、可选 `Classify` / `RollbackSQL`）全部契约。
   - 预览前以**非阻塞**方式执行 `resolve_db_context`：
     - 成功时在预览区展示 `InstanceId`、`Alias`、`Env`、`Mode`、`SafeRule`、`Schema`；
     - 若 `Mode == "NONE_CONTROL"`，在预览与 stderr 中输出醒目警告：该实例为自由操作模式，工单模式可能不可用或无需走工单，建议改用 `dms.py exec`；
     - 若元数据查询失败（如账号仅授予 `dms:CreateDataCorrectOrder`），打印降级提示并继续预览/提交，不破坏既有最小权限工单流程。

---

## 4. 确认 Hook 超时修复设计

### 4.1 问题与对齐策略

当前超时配置：
- Claude 4 个 Hook：`5s`；Codex `UserPromptSubmit`：`5s`；Codex `Interrupt`：`3s`。
- `src/assets/flower_confirmation_hook.py:47` 内层子进程 `subprocess.run(..., timeout=4)`。
- 风险：外层 `5s` 与内层 `4s` 仅余 `1s`（`Interrupt` 更是倒挂 `4s > 3s`）；在双 Python 进程启动 + 锁竞争重试（最多 3 次 × 最长 1s）+ 状态文件 `os.fsync` 偶发抖动时，总耗时超过 `5s` 触发宿主强杀并丢失输出。

修复方案：
1. **外层宿主 Hook 超时**：
   - `src/patches/platforms/claude/confirmation-hooks/patch.json`：4 个事件 `timeout` 统一调整为 `15`（与 `inject-workflow-state.py` 一致）。
   - `src/patches/platforms/codex/confirmation-hooks/patch.json`：`UserPromptSubmit` 调整为 `15`，`Interrupt` 调整为 `10`。
2. **内层转发超时**：
   - `src/assets/flower_confirmation_hook.py`：新增常量 `HOOK_FORWARD_TIMEOUT = 8`（严格小于两平台最小外层超时 `10s` 与 `15s`），将 `subprocess.run(..., timeout=HOOK_FORWARD_TIMEOUT)` 调整为 `8` 秒。
   - 保持 `resolve_confirmation_entry` + `subprocess.run` 转发原载荷、`TimeoutExpired` 静默返回 `0`（不阻塞用户普通对话）的既有契约不变。
3. **本仓 dogfood 同步**：
   - 同步更新 `.trellis/scripts/flower_confirmation_hook.py`、`.claude/settings.json` 与 `.codex/hooks.json`。
4. **规范与测试**：
   - 在 `.trellis/spec/flower-trellis/cli/confirmation-runtime.md` 补充 Hook 超时预算契约（外层 `15s`/`10s` > 内层 `8s`）。
   - 在 `test/python/test_flower_confirmation_hook.py` 断言转发子进程 `timeout == 8` 且超时异常返回 `0` 不崩溃。
   - 在 `test/js/confirmation-install.test.js` 断言安装后的 Claude 确认 Hook 超时为 `15`、Codex `UserPromptSubmit` 为 `15`、`Interrupt` 为 `10`。

---

## 5. 兼容与回滚

- **向后兼容**：
  - `ack.py` 既有只读命令、`set-image`、`set-env`、`rollout-status` 默认行为（Workbench）完全兼容；`k8s_request` 新增参数均有默认值。
  - `dms.py` 既有 `instances`、`databases`、`query`、`order`、`orders` CLI 与只读拦截契约完全兼容。
  - `flower_confirmation_hook.py` 的 `--entry` 与事件转发协议不变，仅调整内外超时预算并消除倒挂。
- **回滚点**：
  - `vendor/skill-garden` 子模块与主仓快照可独立回滚；确认 Hook Patch 与资产文件可按文件粒度单独回退并重新同步。
