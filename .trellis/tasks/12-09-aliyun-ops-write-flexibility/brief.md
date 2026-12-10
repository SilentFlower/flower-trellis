# Brief — 改造 aliyun-ops 的 ACK 受控写入口、DMS 变更路由及确认 Hook 超时修复

## Goal

- 在保留预览确认、凭据清理与审计可追溯的前提下，将 `aliyun-ops` 的 ACK 写入升级为三级受控授权（含直连 APIServer）、为 DMS 增加前置小查询与自由操作实例直写通道，并同步修复 `flower_confirmation_hook.py` 5 秒超时问题。

## Scope

- **ACK 工具与规则**：`scripts/ack_roa_v3.py`、`scripts/ack.py`、`SKILL.md`、`references/ack.md` 新增 `set-strategy`、`rollout-restart`、`scale`、受控 `patch`，为写命令与 `rollout-status` 增加 `--direct`（及 `--internal`）直连支持，并建立三级写入授权规则。
- **DMS 工具与规则**：`scripts/dms.py`、`SKILL.md`、`references/dms.md` 新增前置元数据探测与只读 `inspect`、自由操作实例直写 `exec`，并在 `order` 预览前附带实例管控模式提醒。
- **确认 Hook 超时修复**：调整 `src/patches/platforms/claude/confirmation-hooks/patch.json`、`src/patches/platforms/codex/confirmation-hooks/patch.json` 与 `src/assets/flower_confirmation_hook.py` 的内外超时预算，并同步本仓 `.claude/settings.json`、`.codex/hooks.json` 与 `.trellis/scripts/flower_confirmation_hook.py`。
- **同步、规范与测试**：保持 `vendor/skill-garden` 双平台作者源逐字节一致并 `npm run sync` 刷新 `enhancements` 快照，更新 `aliyun-ops.md` 与 `confirmation-runtime.md` 规范，补齐 Python/JS 单元测试并跑通 `npm test`。

## Non-Goals

- 不开放 `dms.py query` 执行任何非只读 SQL，查询入口与写入口继续隔离。
- 不为 DMS 引入强制本地 `DbId` 白名单或要求新增 RAM 权限才能执行前置探测。
- 不移除 `flower_confirmation_runtime/store.py` 对状态文件的 `os.fsync` 持久性保障，也不改动确认状态机与锁语义。
- 不新增 MSE 写命令或修改 SLS 签名逻辑。

## Technical Overview

- **ACK 双路径受控写**：`k8s_request` 扩展支持 `PATCH` 与自定义 `Content-Type`；写命令默认沿用 `workbench_kubectl_session`，传 `--direct` 时经 `DirectK8sClient` 直连 APIServer 执行 GET/PATCH 与 rollout 轮询；所有写命令统一先做参数与 `ALIYUN_ACK_WRITE_NAMESPACES` 白名单校验、读取现网预览，`--yes` 才提交并维持 `写入已生效` 错误前缀与临时凭据自动清理。
- **DMS 前置探测与分流**：`resolve_db_context` 优先调 `GetPhysicalDatabase`/`GetLogicDatabase`，缺权时自动分页回退 `ListInstances`+`ListDatabases`（逻辑库回退 `ListLogicDatabases`）解析实例 `Mode`（`NONE_CONTROL`/`STABLE`/`COMMON`）；`exec` 强制校验 `NONE_CONTROL` 后经预览与 `--yes` 调 `ExecuteScript` 直接执行，`order` 做非阻塞前置探测并在目标为 `NONE_CONTROL` 时醒目提示改用 `exec`。
- **确认 Hook 预算对齐**：Claude 4 个确认 Hook 外层超时由 `5s` 调至 `15s`，Codex `UserPromptSubmit` 由 `5s` 调至 `15s`、`Interrupt` 由 `3s` 调至 `10s`，`flower_confirmation_hook.py` 内层子进程转发超时由 `4s` 调至 `8s`（始终严格小于外层最小超时），保持原有转发协议与超时安全退出 `0` 语义。

## Context & Decisions

- `aliyun-ops` 必须先改 `vendor/skill-garden/.common/.claude|.codex/skills/aliyun-ops`（两份逐字节一致），再 `npm run sync` 更新 `enhancements/common/.common/...`，且全仓不得硬编码任何真实集群、命名空间、库名、DbId 或凭证。
- **【关键决定】ACK 采用“结构化子命令优先 → 受控 `patch` → 显式单次授权逃生舱”三级边界，并默认保持 Workbench 兼容、通过 `--direct` 开启直连写入。** 这样高频运维与临时策略调整都能留在预览/白名单/凭据清理闭环内，极端排障在获得当次明确授权后也不再被一刀切拒死，统一不同 AI 窗口的行为。
- **【关键决定】DMS 放弃人工静态白名单，改为前置只读小查询按实例真实管控模式自动判定通道；自由操作实例 `exec` 直写不做硬性 SQL 防呆阻断，仅在预览中对 DDL 或无 `WHERE` 删改输出风险提示。** 原因是自由操作实例当前工单模式走不通，硬性拦截并引导提工单会卡死正常变更，同时保留了 `query` 纯只读与预览 `--yes` 确认两道底线。
- **【重要限制】`ack.py patch` 明确排除 `secrets` 资源，且 `dms.py exec` 仅在成功确认实例为 `NONE_CONTROL` 时放行（受控或未知模式直接拦截）。** 这保证了不会经通用 `patch` 意外泄露/覆盖密钥明文，也不会对 SRM 等受控库或模式不明的库盲目发起直写。
- **【关键决定】确认 Hook 修复采用“上调外层宿主超时（15s/10s）+ 对齐内层转发超时（8s）”而不关闭状态文件 `os.fsync`。** 既消除原先 5s/4s 裕量不足与 Codex `Interrupt` 3s/4s 倒挂导致的宿主强杀丢输出，又完整保留确认状态落盘的抗崩溃持久性。

## Risks

- **【交付风险】`vendor/skill-garden` 是子模块，提交或测试时需确保子模块内双平台副本与主仓 `npm run sync` 快照完全同步，否则 `aliyun-ops-skill.test.js` 与发布快照校验会失败。**
- **【交付风险】在自由操作生产库使用 `dms.py exec` 时，因已按需求取消 DDL/无 `WHERE` 的硬性拦截，最终安全性高度依赖预览清晰度与当前 DMS 账号自身的服务端权限。** 执行前必须确保预览完整打印真实实例、环境、库名、管控模式与风险提示，服务端拒绝信息原文透出。
- 部分旧 RAM 账号可能未授予 `dms:GetPhysicalDatabase` 权限，前置小查询需确保 403/权限不足时无缝回退 `ListInstances`+`ListDatabases` 分页扫描且不引入新强制 RAM 权限。

## Acceptance

- ACK `set-strategy`（含拒绝 `0/0`）、`rollout-restart`、`scale`、`patch`（排除 `secrets`）与 `--direct` 直连写/等待均具备前置校验、预览、`--yes` 执行、白名单拦截与 `写入已生效` 清理语义；`SKILL.md` 与 `references/ack.md` 升级为三级授权边界。
- DMS `inspect` 支持直查与缺权分页回退；`exec` 仅对 `NONE_CONTROL` 放行并支持预览/风险提示/`--yes` 执行且不硬性阻断 DDL 或无 `WHERE` 语句；`order` 预览提示自由操作模式并保持大驼峰与缺元数据权限兼容；`query` 保持纯只读。
- 确认 Hook 注册超时更新为 Claude `15s`、Codex `15s`/`10s`，`flower_confirmation_hook.py` 内层超时为 `8s`，本仓 dogfood 副本已同步且相关 Python/JS 测试通过。
- `vendor/skill-garden` 与 `enhancements` 中 `aliyun-ops` 逐字节一致，无敏感数据或缓存文件残留，`npm test` 全量通过，`aliyun-ops.md` 与 `confirmation-runtime.md` 已更新。

## Next Step

- 待人工确认本 Brief 后，运行 `python3 ./.trellis/scripts/task.py start 12-09-aliyun-ops-write-flexibility` 并经 `trellis-route(target=implement)` 进入实现阶段。
