# Aliyun Ops Common Skill

> `aliyun-ops` common Skill 的生产只读查询、ACK 受控 Deployment 变更、凭证边界、临时文件生命周期与分发契约。

---

## Scenario: ACK And Workbench Read-Only Operations

### 1. Scope / Trigger

- Trigger:common Skill 新增需要云凭证、临时连接凭据、私网跳板或生产只读查询的运维入口；当前
  实例为 `aliyun-ops` 的 ACK OpenAPI、Kubernetes APIServer 与 Workbench 查询链路。
- Scope:只覆盖可审计的读取能力、敏感临时文件生命周期、跨平台行为和 common Skill 分发；生产
  写入只允许下方「ACK Controlled Deployment Writes」场景的受控命令，任意远程 shell、用户凭证持久化
  与自动扩大 RAM/RBAC 权限均不属于该入口。

### 2. Signatures

```text
python3 scripts/ack.py clusters|detail|resources|nodes|kubeconfig|get [options]
load_product_env("ack", explicit_path=None) -> loaded path list
workbench_kubectl_session(args) -> context manager yielding WorkbenchSession
WorkbenchSession.run(kubectl_args, operation, timeout=None) -> Workbench JSON payload
get_via_workbench(args) -> Kubernetes response object
k8s_request(server, ca_data, cert_data, key_data, path, timeout=30) -> (status, body)
RESOURCE_API_GROUPS: resource name -> Kubernetes API group prefix
```

分发链固定为：

```text
vendor/skill-garden/.common/.codex|.claude/skills/aliyun-ops
  -> npm run sync
  -> enhancements/common/.common/.codex|.claude/skills/aliyun-ops
  -> 用户显式安装的全局 Codex/Claude Skill
```

### 3. Contracts

- ACK 配置按 `--env-file`、`ALIYUN_ACK_ENV_FILE`、`ALIYUN_OPS_ENV_FILE`、统一配置和兼容旧配置的
  既定优先级加载。显式配置源缺失必须失败；POSIX 下组或其它用户可读写的凭证文件必须拒绝。
  Skill 源、发布快照、全局安装副本和测试夹具均不得保存真实 AK/SK、KubeConfig 或客户端私钥。
- ACK OpenAPI 与 APIServer 查询入口只发起读取请求。集群内资源必须来自 `RESOURCE_API_GROUPS` 白名单，
  namespace、资源名、实例 ID 和 Workbench profile 必须先校验；Workbench 远端命令只可由
  `WorkbenchSession.run` 以 `chmod 600 -- <path> && env KUBECONFIG=<path> kubectl <已校验 argv>`
  形式经 `shlex.join` 生成，远端清理固定为幂等的 `rm -f -- <path>`；不接受自由格式 kubectl 参数或远程 shell。
- Workbench 上传失败最多尝试 `UPLOAD_ATTEMPTS=2` 次（`--force` 覆盖，天然幂等）；CLI 失败详情经
  `summarize_cli_output` 去除 ANSI 与盲文进度帧后保留尾部 500 字符。`scrub` 必须接受异常对象与任意对象，
  `main()` 对任何 `AckError` 输出 `[ack] <消息>` 并返回 1，不得被序列化 `TypeError` 掩盖。
- KubeConfig 默认不回显正文，临时有效期默认 30 分钟且限制在 15~4320 分钟。Secret 的 `data` 与
  `stringData` 值在输出或保存前统一替换为 `<REDACTED>`；操作流程先用摘要列出 ConfigMap 名称和键，
  用户明确指定对象后再读取正文。
- Workbench 未显式传实例时，只能从集群节点中稳定选择运行中、Ready 的阿里云 Worker。CLI 成功
  响应必须是 JSON 对象，`exit_code` 必须为非布尔整数，已有的 stdout/stderr/output 字段必须是字符串；
  结构异常与非零远端退出码均按查询失败处理，并继续执行清理。
- 本地 KubeConfig 使用目标同目录的 `mkstemp`、写完关闭和 `os.replace` 原子落盘；POSIX 可用时调用
  `fchmod(0600)`，Windows 缺少 `fchmod` 时仍须完成保存。直连证书路径必须在写入前登记，Workbench
  临时目录必须在 `try/finally` 清理域内创建，确保 setup、上传、查询、JSON 解析任一步失败都清理
  已创建的本地文件、证书文件与已尝试上传的远端文件。
- 清理不能掩盖原查询错误，也不能静默成功：有主错误时追加清理错误；查询成功但清理失败时命令
  整体失败。诊断必须列出精确残留路径且先脱敏 AK 痕迹，便于人工清除而不泄露凭证。
- 先修改 vendor 中 Codex/Claude 作者源，再运行 `npm run sync`；作者源、common 快照及对应全局安装
  副本除缓存外应逐字节一致。`__pycache__`、`.pyc` 和任何运行期敏感文件都不得进入发布树。

### 4. Validation & Error Matrix

| 条件 | 预期行为 |
| --- | --- |
| 本机可访问 APIServer | 使用短期 KubeConfig 客户端证书执行固定 GET，并清理全部证书临时文件 |
| APIServer 仅私网可达且启用 Workbench | 选择合法 Worker、上传随机 KubeConfig、执行固定 `kubectl get`、清理两端文件 |
| resource、namespace、实例 ID、profile 或有效期非法 | 在节点、KubeConfig、Workbench 和网络查询前失败 |
| Workbench 返回非 JSON、根节点/字段类型异常或非零退出码 | 返回可诊断错误，同时继续本地与远端清理 |
| setup、上传、查询或结果 JSON 解析失败 | 保留主错误；所有已创建或已上传的临时资源仍进入清理 |
| 任一清理步骤失败 | 继续尝试其余清理，最终失败并报告每个精确残留路径 |
| 上传首次失败、重试成功 | 查询继续；两次都失败时报告去噪后的真实原因，远端 `rm -f` 不误报清理失败 |
| 查询 Secret 列表或单个对象 | 只保留键名，`data` / `stringData` 的值始终为 `<REDACTED>` |
| Windows 没有 `os.fchmod` | 显式保存仍成功，临时文件原子替换契约不变 |
| 作者源、快照或全局副本不一致 | 分发校验失败；不得把任一副本单独视为已完成实现 |

### 5. Scenarios and Examples

- Normal:用户明确指定 namespace 与 ConfigMap 名称；直连可用时通过 APIServer GET 返回脱噪 JSON，
  私网环境则经 Workbench 使用随机短期 KubeConfig 返回相同资源语义，远端 `/tmp` 与本地临时目录为空。
- Base:用户先运行 `clusters`、`nodes` 和资源摘要，确认集群、Worker 与对象名；这些命令只展示控制面
  元信息或对象摘要，不回显 KubeConfig、Secret 值和 AccessKey。
- Incorrect use:把用户文本拼进 `workbench exec --command`，或开放 `apply/delete/patch/scale`。应只让
  argparse 白名单参数进入固定 `kubectl get` argv，再用安全 shell quoting 生成单条远端命令。
- Incorrect use:在上传完成后才进入 `try/finally`，或遇到远端清理响应异常就提前退出。应在创建第一项
  临时资源前进入清理域，并以嵌套清理保证远端失败后仍删除本地敏感文件。

### 6. Tests Required

- Python 单元测试覆盖 ACS3 签名与错误脱敏、资源白名单和路径校验、Secret 两种字段脱敏、直连 GET、
  Workbench Worker 选择、固定命令、合法响应与非 JSON/字段类型异常、`main()` 输出 `AckError` 不抛
  `TypeError`、进度帧去噪、上传重试与 `rm -f` 清理断言。
- 故障注入覆盖证书首个/后续临时文件写入失败、临时目录创建失败、上传失败、查询失败、结果解析失败、
  远端清理失败与本地清理失败；断言其余清理继续执行，错误包含准确残留路径。
- KubeConfig 显式保存测试覆盖原子替换、POSIX `0600` 和缺少 `os.fchmod` 的 Windows 分支；Python 3.8
  语法解析必须通过。
- JS 分发测试断言 Skill/reference/脚本清单、README 与 catalog 元数据、Codex/Claude 作者源及 common
  快照一致；发布前再校验已安装全局副本且确认无 `__pycache__` / `.pyc`。
- `.github/workflows/ci.yml` 的 `python-compatibility` 在 Ubuntu/Windows × Python 3.8/3.12 运行
  `test/python/test_aliyun_ops.py`；本地模拟不替代合入后的原生 Windows job。

---

## Scenario: ACK Controlled Deployment And Resource Writes

### 1. Scope / Trigger

- Trigger:用户明确要求变更 ACK 集群资源（切换/回退 Deployment 镜像、设置/删除容器环境变量、调整发布策略、滚动重启、扩缩容、受控单对象 patch 或等待发布结果）。Claude 与 Codex 必须遵循同一三级受控边界。
- Scope:
  1. 一级内置结构化命令：`set-image`、`set-env`、`set-strategy`、`rollout-restart`、`scale` 与只读 `rollout-status`。
  2. 二级受控通用单对象变更：`patch`（白名单资源类型，明确排除 `secrets`）。
  3. 三级显式单次授权逃生舱：仅当一/二级均无法覆盖时，先向用户完整展示目标、操作、影响与回滚方案，取得当次明确授权后方可执行单次操作并立即清理临时凭据；禁止未经授权的写入、删除或任意远程 shell。
  - 所有写命令与 `rollout-status` 默认经 Workbench 执行，本机可达 APIServer 时支持 `--direct`（配可选 `--internal`）直连执行与轮询等待。

### 2. Signatures

```text
ack.py set-image       --cluster C --namespace N --deployment D [--container X] --image IMG     [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py set-env         --cluster C --namespace N --deployment D [--container X]
                       [--set KEY=VALUE]... [--unset KEY]...                                    [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py set-strategy    --cluster C --namespace N --deployment D
                       [--type RollingUpdate|Recreate] [--max-surge V] [--max-unavailable V]    [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py rollout-restart --cluster C --namespace N --deployment D                                 [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py scale           --cluster C --namespace N --deployment D --replicas N                    [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py patch           --cluster C --namespace N --resource R --name NAME
                       (--patch JSON | --patch-file PATH) [--patch-type strategic|merge|json]   [--wait] [--timeout S] [--yes] [--direct] [--internal]
ack.py rollout-status  --cluster C --namespace N --deployment D [--timeout S]                   [--direct] [--internal]
共用 Workbench 参数：[--minutes] [--instance-id] [--workbench-profile] [--workbench-timeout]
k8s_request(server, ca_data, cert_data, key_data, path, timeout=30, method="GET", body=None, content_type=None) -> (status, body)
DirectK8sClient(args): get_object / patch_object / wait_rollout
apply_deployment_change(args, plan, verb_args, direct_patch=None) -> None
plan_image_change(container, image) / plan_env_changes(container, changes) / plan_strategy_change(...)
parse_patch_payload(patch_text, patch_file, patch_type) -> dict | list
```

### 3. Contracts

- 写命令默认使用 `workbench_kubectl_session`，同一会话内依次读取现网对象、可选执行变更命令（带 `--request-timeout 20s`）与可选 `rollout status`；传 `--direct` 时经 `DirectK8sClient` 直连 APIServer 执行 GET/PATCH 与 rollout 轮询，不调用 Workbench。
- 未带 `--yes` 只输出预览（集群、命名空间、目标资源、通道、白名单状态、变更内容）并返回 0；`set-image`/`set-env`/`set-strategy`/`scale` 无变化时即使带 `--yes` 也不执行写入。
- 可选 ENV 白名单：`ALIYUN_ACK_WRITE_NAMESPACES`、`ALIYUN_ACK_IMAGE_PREFIXES`，逗号分隔，经 `load_product_env("ack")` 从私有 ENV 补齐；非空时强制精确命中命名空间 / 前缀匹配镜像，空值不限制。脚本、文档和测试不得写死任何真实命名空间、镜像仓库或集群 ID。
- `--container` 省略时仅单容器 Deployment 可自动选择；容器名来自集群数据，仍须经 `validate_path_segment`。
- `set-env` 只提交有变化的键（`KEY=VALUE` / `KEY-`），Workbench 路径以 `--containers <name>` 固定目标容器，直连路径以 strategic merge patch（删除项使用 `{"name": k, "$patch": "delete"}`）更新目标容器。
- `set-strategy` 拒绝有效 `maxSurge` 与 `maxUnavailable` 同时为 0（含 `0` 与 `"0%"`）；`Recreate` 不允许同时传 `--max-surge`/`--max-unavailable`。
- `scale` 拒绝负副本数；缩容至 `0` 时在预览输出醒目风险提示。
- `patch` 明确拒绝 `secrets`，仅放行 `PATCHABLE_RESOURCES`；`strategic`/`merge` 要求非空 JSON 对象，`json` 要求非空 RFC 6902 操作对象数组；`--wait` 仅允许 `--resource deployments`。
- `rollout status` 不得附加 `--request-timeout`（会中断 watch）；Workbench exec 超时 = `timeout + 30`。直连 `--direct --wait` 轮询必须先校验 `observedGeneration >= generation`（并接受写入返回的新 `min_generation`），再判定 `ProgressDeadlineExceeded`，避免回退上一轮失败发布时误判超时；`--minutes 0` 必须触发有效期校验失败，不得因假值回退为 30 分钟。
- 写入执行后 `session.outcome` 改为 `写入已生效`，`k8s_request(..., method="PATCH")` 仅在 HTTP `200`/`201` 且清理证书失败时报告 `APIServer 写入已生效，但清理客户端证书失败`，非成功状态码必须保留 `APIServer HTTP <status>` 与残留证书路径且不得误报 `写入已生效`；此后等待失败或清理失败的错误都必须包含 `写入已生效`，防止用户误判未生效而重复执行。

### 4. Validation & Error Matrix

| 条件 | 预期行为 |
| --- | --- |
| 镜像不匹配 `SAFE_IMAGE` 或缺少 `:tag` / `@sha256:` | 任何节点、KubeConfig、Workbench 调用前失败 |
| env 键不匹配 `^[A-Za-z_][A-Za-z0-9_]*$`、值含 `\r`/`\n`/NUL、键重复或 set/unset 为空 | 同上，调用前失败 |
| `set-strategy` 传 `Recreate` 同时带 surge/unavailable、格式非法，或合并后有效值同时为 0 | 调用前或写入前失败，不执行写入 |
| `scale --replicas` 为负数 | 任何云调用前失败 |
| `patch` 目标为 `secrets`、JSON 结构非法、`--patch`/`--patch-file` 非二选一、非 `deployments` 传 `--wait` | 任何云调用前失败 |
| namespace / deployment / name / container 非法，或 `--timeout` 不在 10~570 | 任何云调用前失败 |
| 白名单已配置且命名空间或镜像未命中 | 同上，错误列出白名单内容 |
| 多容器 Deployment 未指定 `--container` 或目标键当前使用 `valueFrom` | 读取后失败，不写入，照常清理 |
| 写入成功但 `--wait` 或清理失败 | 整体失败，消息包含 `写入已生效` 并保留原因/残留路径 |

### 5. Scenarios and Examples

- Normal:单副本/资源紧缺发布时先 `set-strategy ... --max-surge 0 --max-unavailable 1` 预览，确认后加 `--yes`（可达 APIServer 时加 `--direct`），再切镜像并在发布后恢复原策略。
- Base:`patch --resource deployments --name web --patch-type json --patch-file p.json` 先读取现网版本并预览完整 patch 内容，确认后加 `--yes` 提交。
- Incorrect use:需求已被 `set-strategy`/`scale`/`rollout-restart`/`patch` 覆盖时仍手拼临时脚本或未经授权直接 `workbench exec` 写操作。应优先走一级结构化命令与二级 `patch`；确属脚本未覆盖场景须先向用户展示完整操作/影响/回滚并取得本轮明确单次授权，用完立即清理临时凭据。
- Incorrect use:在测试中依赖开发者 shell 未导出白名单变量。应在测试 `setUp` 用 `mock.patch.dict(os.environ)` 移除两个白名单键，需要白名单的用例显式注入。

### 6. Tests Required

- 既有 `set-image`/`set-env`/`rollout-status` 契约回归不退化。
- `set-strategy` 预览、执行、无变化跳过、拒绝有效 `0/0` 与 `Recreate` 参数校验。
- `rollout-restart` 与 `scale` 预览、执行、0 副本提示、负副本拒绝与清理失败 `写入已生效` 前缀。
- `patch` 拒绝 `secrets`、非法 JSON、非 `deployments` 传 `--wait`，支持 `--patch-file` 与 `strategic`/`merge`/`json`。
- `--direct` 写入与 rollout 轮询不调用 Workbench，`k8s_request(..., method="PATCH")` 证书清理失败报错包含 `APIServer 写入已生效，但清理客户端证书失败`。
- 导出 `ALIYUN_ACK_WRITE_NAMESPACES` 等变量时 `test_aliyun_ops.py` 仍全部通过。

---

## Scenario: DMS Control-Mode Pre-Check And Direct Execution

### 1. Scope / Trigger

- Trigger:需要通过 `dms.py` 确认目标库管控模式，或在自由操作模式（`NONE_CONTROL`）实例直接变更数据、在受控模式（`COMMON`/`STABLE`）实例提交工单时适用。
- Scope:前置只读元数据探测（`inspect`）、保持 `query` 纯只读、新增 `NONE_CONTROL` 直写通道 `exec`、以及 `order` 预览前的非阻塞模式提示。不引入强制本地 `DbId` 白名单或新强制 RAM 权限。

### 2. Signatures

```text
dms.py inspect --db <DbId> [--instance <InstanceId>] [--logic]
dms.py exec    --db <DbId> (--sql SQL | --file PATH) [--instance <InstanceId>] [--rows N] [--logic] [--timeout 60] [--yes]
dms.py order   --db <DbId> (--sql SQL | --file PATH) --rows N --comment TEXT [--instance <InstanceId>] [--rollback SQL] [--classify C] [--logic] [--no-inspect] [--yes]
resolve_db_context(tid, db_id, ak, sk, logic=False, instance_id=None) -> dict
```

### 3. Contracts

- `query` 始终保持纯只读，在发请求前拒绝一切非只读语句并返回退出码 `2`，提示同时指引 `inspect`/`exec`/`order`。
- `resolve_db_context` 优先尝试 `GetPhysicalDatabase`（逻辑库用 `GetLogicDatabase`），元数据探测统一使用短超时（`10s`）；网络错误（`status == -1`）或凭证错误（`InvalidAccessKey*`/`SignatureDoesNotMatch`）立即失败；仅在缺权/无结果时回退分页 `ListInstances` + `ListDatabases`（逻辑库回退 `ListLogicDatabases`），且逐实例回退循环隔离单个无关实例的非致命失败（致命错误仍立即中止），无需额外 RAM 权限。逻辑库关联多个物理实例时按最严格管控模式判定（`COMMON > STABLE > NONE_CONTROL`，任一未知即 `UNKNOWN`）。
- `exec` 强制前置探测成功且确认 `Mode == "NONE_CONTROL"` 后才允许预览与执行；`COMMON`、`STABLE` 或 `UNKNOWN`/探测失败一律在调用 `ExecuteScript` 前返回退出码 `2`。
- `exec` 不对自由操作实例施加硬性 SQL 防呆阻断（因为工单模式在自由操作实例可能不可用），对 DDL 或无 `WHERE` 删改仅在预览中输出醒目 `风险提示`；不带 `--yes` 返回 `0` 不执行，带 `--yes` 经 `ExecuteScript` 执行并保留 DMS 审计，服务端拒绝时原文透出错误并返回 `1`。
- `order` 保持大驼峰 `Param` 契约；预览前做非阻塞前置探测（可用 `--no-inspect` 跳过以支持离线预览与零网络测试），目标为 `NONE_CONTROL` 时醒目提示改用 `exec`，缺元数据权限时优雅降级不阻断既有工单提交。

### 4. Validation & Error Matrix

| 条件 | 预期行为 |
| --- | --- |
| `query` 传入 DML/DDL、CTE 写语句或 MySQL 可执行注释 | 发 RPC 前拒绝并返回退出码 `2`，提示指引 `inspect`/`exec`/`order` |
| `inspect` 目标库 `GetPhysicalDatabase` 缺权返回 403 | 自动回退分页 `ListInstances` + `ListDatabases`，跳过单实例非致命错误继续扫描 |
| `inspect` 遇到网络失败或 AK/签名错误 | 立即报错，不盲目回退扫描全部实例 |
| `inspect` 逻辑库关联多个物理实例（含 `COMMON` 与 `NONE_CONTROL`） | 按最严格模式判定为 `COMMON` / `order` |
| `exec` 目标实例为 `COMMON`/`STABLE`/`UNKNOWN` 或探测失败 | 在调用 `ExecuteScript` 前拒绝并返回退出码 `2` |
| `exec` 目标实例为 `NONE_CONTROL` 且含 DDL 或无 `WHERE` 删改 | 预览输出醒目 `风险提示` 但不硬性阻断；无 `--yes` 返回 `0` 不执行，带 `--yes` 调 `ExecuteScript` |
| `order` 预览目标实例为 `NONE_CONTROL` | 预览与 stderr 均醒目提示工单可能不可用、建议改用 `exec`；传 `--no-inspect` 可跳过探测 |
| `order` 预览缺少元数据查询权限 | 输出降级提示后继续预览/提交，不破坏既有工单契约 |

### 5. Scenarios and Examples

- Normal:先运行 `dms.py inspect --db <id>` 确认目标实例为 `NONE_CONTROL`，再运行 `dms.py exec --db <id> --sql "..."` 预览元信息与 SQL，用户确认后加 `--yes` 经 `ExecuteScript` 直接执行并留存 DMS 审计。
- Base:在无外网环境或离线测试运行 `dms.py order --no-inspect ...` 完成纯本地工单预览，零外网调用。
- Incorrect use:在 `NONE_CONTROL` 自由操作实例上通过 `dms.py query` 直接跑 `UPDATE`，或在 `COMMON` 受控实例上强行调 `dms.py exec`。应保持 `query` 纯只读、`NONE_CONTROL` 走 `exec`、`COMMON`/`STABLE` 走 `order`。

### 6. Tests Required

- `inspect` 覆盖 `GetPhysicalDatabase` 快速路径、403 分页回退路径、单实例 `ListDatabases` 403 跳过容错与逻辑库多实例最严格模式判定。
- `exec` 覆盖 `NONE_CONTROL` 预览（含 DDL / 无 `WHERE` 风险提示但不阻断）与 `--yes` 执行输出影响行数，以及 `COMMON`/`STABLE`/`UNKNOWN` 在 `ExecuteScript` 前拒绝并返回 `2`。
- `order` 覆盖 `NONE_CONTROL` 预警提示、元数据失败优雅降级、`--no-inspect` 零探测及既有大驼峰参数回归。
- `query` 保持拦截混合语句、CTE 写操作与可执行注释回归通过。
