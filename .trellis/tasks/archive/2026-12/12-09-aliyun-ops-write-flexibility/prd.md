# 改造 aliyun-ops 的 ACK 受控写入口、DMS 变更路由及确认 Hook 超时修复

## Goal

解除 `aliyun-ops` 公共 Skill 中过死的一刀切写限制，并修复确认 Hook 5 秒超时丢弃输出的问题：
1. **ACK 侧**：采用“内置结构化命令优先 + 受控通用 `patch` + 显式单次授权逃生舱”的三级边界，并支持写命令直连 APIServer，消除不同 AI 窗口对用户已授权运维操作的行为分裂。
2. **DMS 侧**：通过前置只读小查询自动识别目标库所属实例的管控模式与可用写入通道；自由操作模式（`NONE_CONTROL`）实例支持经预览和 `--yes` 确认后通过 `ExecuteScript` 直接变更并保留审计，不做会卡死业务的硬性防呆拦截。
3. **确认 Hook 超时修复**：修复 `flower_confirmation_hook.py` 在外层 5 秒（Codex `Interrupt` 3 秒）超时下容易被宿主强杀并丢弃输出的问题。

## Background & Context

- **ACK 现状缺口**：
  - `vendor/skill-garden/.common/.claude/skills/aliyun-ops/SKILL.md:37-38` 与 `references/ack.md:87` 将 ACK 写入限定为 `set-image` 与 `set-env` 且禁止变通，导致用户已明确授权临时调整滚动策略（如 `maxSurge: 0, maxUnavailable: 1`）时，严格遵规的窗口直接拒绝，而另一窗口绕过脚本裸调 API，丢失预览、白名单与凭据清理保障。
  - `scripts/ack.py:1042-1150` 仅实现了 `set-image`、`set-env`、`rollout-status`，强制走 Workbench；`scripts/ack_roa_v3.py:176-252` 的 `k8s_request` 仅实现 `GET`。
- **DMS 现状缺口与业务约束**：
  - `vendor/skill-garden/.common/.claude/skills/aliyun-ops/SKILL.md:35` 与 `references/dms.md:11-26` 基于早期 SRM `COMMON`（安全协同）实例经验，将所有 DMS 写操作固定为必须走 `CreateDataCorrectOrder` 工单。
  - `scripts/dms.py:297-306` 在 `query` 入口发请求前拦截一切非只读 SQL 并一律引导走 `order`。
  - `scripts/dms.py:240-282` 的 `ListInstances` 已返回 `EnvType`、`StandardGroup.GroupName`、`StandardGroup.GroupMode`（`NONE_CONTROL` / `STABLE` / `COMMON`）；`ListDatabases` 已返回库列表，现有最小 RAM 权限已涵盖 `dms:ListInstances` 与 `dms:ListDatabases`。
  - 业务现实：AI 组所在的 `NONE_CONTROL`（自由操作模式）实例当前工单审批模式走不通，但 DMS 允许在 SQL 窗口 / `ExecuteScript` 直接变更并保留审计；若工具侧对直写施加硬性防呆拦截并导向工单，会形成无法执行的死胡同。
- **确认 Hook 5 秒超时根因**：
  - `src/patches/platforms/claude/confirmation-hooks/patch.json:27,53,80,106` 给 4 个事件（`SessionStart` / `UserPromptSubmit` / `Stop` / `SessionEnd`）配置了 `timeout: 5`；`src/patches/platforms/codex/confirmation-hooks/patch.json:27,54` 配置了 `UserPromptSubmit: 5`、`Interrupt: 3`。
  - `src/assets/flower_confirmation_hook.py:46-47` 转发事件时会再启动第二个 Python 子进程执行 `flower_confirmation.py hook`，且内层 `subprocess.run(..., timeout=4)` 与外层 5 秒仅留 1 秒裕量（Codex `Interrupt` 甚至出现内层 4 秒 > 外层 3 秒的超时倒挂）。
  - `flower_confirmation.py:96-103` 在锁竞争时最多重试 3 次（`store.py:313` 每次最长等待 1 秒）且落盘执行 `os.fsync`（`store.py:217`），叠加双次 Python 启动后一旦遇到容器/WSL I/O 抖动或并发锁竞争即突破 5 秒，被 Claude Code 强杀并报 `timed out after 5s — output discarded`。
- **分发与安全约束**：
  - `aliyun-ops` 作者源位于 `vendor/skill-garden/.common/.codex/skills/aliyun-ops` 与 `.claude/skills/aliyun-ops`（两份逐字节一致），经 `npm run sync` 同步到 `enhancements/common/.common/.codex|.claude/skills/aliyun-ops`。
  - 确认 Hook 作者源位于 `src/assets/flower_confirmation_hook.py`、`src/patches/platforms/claude/confirmation-hooks/patch.json` 与 `src/patches/platforms/codex/confirmation-hooks/patch.json`，本仓 dogfood 副本为 `.trellis/scripts/flower_confirmation_hook.py`、`.claude/settings.json` 与 `.codex/hooks.json`。
  - 源码、文档、规范与测试均不得硬编码任何真实集群 ID、命名空间、镜像仓库、数据库名、DbId 或 AK/SK。

## Requirements

### R1. ACK 扩展结构化写命令与受控通用 `patch`
- 保留 `set-image`、`set-env`、`rollout-status` 既有 CLI 契约、默认预览与 `--yes` 确认机制、`ALIYUN_ACK_WRITE_NAMESPACES` / `ALIYUN_ACK_IMAGE_PREFIXES` 白名单、临时 KubeConfig 双端清理与 `写入已生效` 错误前缀语义。
- 在 `scripts/ack.py` 新增高频发布运维结构化写命令：
  - `set-strategy`：受控修改 Deployment 发布策略（`RollingUpdate` 的 `maxSurge` / `maxUnavailable` 或 `Recreate`），校验参数合法性并拒绝有效 `maxSurge` 与 `maxUnavailable` 同时为 0，读取现网策略预览对比，无变化不写入。
  - `rollout-restart`：受控触发 Deployment 滚动重启，读取现网 Deployment 预览后经 `--yes` 提交。
  - `scale`：受控调整 Deployment 副本数（非负整数，0 副本在预览中醒目提示），无变化不写入。
- 在 `scripts/ack.py` 新增受控通用单对象变更命令 `patch`：
  - 支持白名单命名空间内资源类型（排除 `secrets`）的单对象 `strategic` / `merge` / `json` patch（支持 `--patch` 或 `--patch-file`）。
  - 校验资源类型、命名空间白名单、JSON 结构与 `--wait` 仅允许 `deployments` 后，先读取现网对象并输出完整变更预览，确认后 `--yes` 才执行。

### R2. ACK 写命令与 `rollout-status` 支持可选直连 APIServer（`--direct`）
- 扩展 `scripts/ack_roa_v3.py` 的 `k8s_request` 支持 `PATCH` 与自定义 `Content-Type`，保持 `GET` 默认签名与证书清理语义向后兼容；非 `GET` 写入后清理证书失败时错误信息必须包含 `写入已生效`。
- 所有 ACK 写命令（`set-image` / `set-env` / `set-strategy` / `rollout-restart` / `scale` / `patch`）与 `rollout-status` 默认仍走 Workbench（保持向后兼容），新增 `--direct`（及 `--internal`）直连 APIServer 执行写入与轮询等待 rollout 完成，无需本机安装 `kubectl` 或经过 Workbench。

### R3. ACK 规则升级为三级授权边界
- 更新 `SKILL.md` 与 `references/ack.md`，取消对超出 `set-image` / `set-env` 运维需求的一刀切拒死，建立清晰的三级口径：
  1. **一级**：优先使用 `ack.py` 内置结构化子命令（`set-image` / `set-env` / `set-strategy` / `rollout-restart` / `scale`）。
  2. **二级**：结构化命令未覆盖的单资源变更，使用 `ack.py patch`。
  3. **三级（显式单次授权逃生舱）**：确有 `ack.py` 仍覆盖不到的特殊操作时，先向用户明确展示集群、命名空间、目标资源、具体操作、预期影响和回滚方式，在取得用户本轮明确单次授权后方可执行，并在完成后立即清理临时凭据；未获明确授权一律不执行。

### R4. DMS 前置小查询（元数据与通道探测）
- 在 `scripts/dms.py` 新增前置只读元数据探测逻辑与独立只读子命令 `inspect --db <DbId>`（可选 `--instance`、`--logic`）：
  - 无需新增强制 RAM 权限或人工本地白名单：优先尝试 `GetPhysicalDatabase` / `GetLogicDatabase`，若缺少权限或未命中则自动分页回退 `ListInstances` + `ListDatabases`（逻辑库回退 `ListLogicDatabases`），解析目标库的 `InstanceId`、`Alias`、`EnvType`、`Schema`、`Mode`（`NONE_CONTROL` / `STABLE` / `COMMON`）与 `SafeRule`，明确判定可用变更通道。

### R5. DMS 保留只读 `query`，新增自由操作实例直写 `exec`，增强 `order` 提示
- `query` 保持绝对只读，继续在发出 RPC 前拒绝一切非只读语句并返回退出码 `2`，提示文案同步指引 `inspect` / `exec` / `order`。
- 新增 `exec` 子命令（`--db`、`--sql` / `--file`、`--instance`、`--rows`、`--logic`、`--timeout`、`--yes`）：
  - 执行前强制完成前置小查询；仅当确认目标实例 `Mode == NONE_CONTROL` 时允许继续，若为 `COMMON` / `STABLE` 或模式无法确认则在发出写请求前拦截（退出码 `2`）并提示改走 `order` 或核对模式。
  - **不做硬性 SQL 防呆阻断**（不封死 DDL 或无 `WHERE` 的 `UPDATE`/`DELETE`）；对高危语句在预览中输出醒目风险提示，默认不带 `--yes` 仅预览完整目标元信息与 SQL，用户确认后加 `--yes` 调 `ExecuteScript` 直接执行并保留 DMS 审计，输出各结果集影响行数或服务端原始拒绝原因。
- 增强 `order` 子命令：
  - 预览前做非阻塞前置小查询：展示解析出的实例、环境、管控模式与库名；若查到目标实例为 `NONE_CONTROL`，在预览中醒目警告“该实例为自由操作模式，工单模式可能不可用，建议改用 `exec`”；若元数据查询权限不足则降级提示，不阻断既有工单提交契约。

### R6. 确认 Hook 超时预算对齐与修复
- 上调确认 Hook 的外层宿主注册超时：
  - `src/patches/platforms/claude/confirmation-hooks/patch.json` 四个事件由 `5` 调至 `15`（与 `inject-workflow-state.py` 对齐）。
  - `src/patches/platforms/codex/confirmation-hooks/patch.json` 的 `UserPromptSubmit` 由 `5` 调至 `15`，`Interrupt` 由 `3` 调至 `10`。
- 调整 `src/assets/flower_confirmation_hook.py` 的内层子进程转发超时由 `4` 调至 `8`（严格小于两平台外层最小超时 `10` 秒与 `15` 秒），保留既有 `resolve_confirmation_entry` + `subprocess.run` 原载荷转发契约与静默安全退出（返回码 `0`）行为，避免超时倒挂与宿主强杀丢弃输出。
- 同步更新本仓 dogfood 副本（`.trellis/scripts/flower_confirmation_hook.py`、`.claude/settings.json`、`.codex/hooks.json`），保持与作者源及 Patch 声明一致。

### R7. 同步、规范与测试覆盖
- `vendor/skill-garden/.common/.claude/skills/aliyun-ops` 与 `.codex/skills/aliyun-ops` 逐字节一致，运行 `npm run sync` 同步 `enhancements/common/.common/...` 快照。
- 同步更新 `.trellis/spec/flower-trellis/cli/aliyun-ops.md` 与 `.trellis/spec/flower-trellis/cli/confirmation-runtime.md`。
- 补充无网络 Python 单元测试与 JS 集成测试覆盖全部新增行为与回归边界，全量 `npm test` 通过。

## Non-Goals

- 不开放 `dms.py query` 执行写 SQL（查询与变更入口保持分离）。
- 不为 DMS 引入强制本地 `DbId` 白名单或要求新增 RAM 权限才能运行基础探测。
- 不移除 `flower_confirmation_runtime/store.py` 对状态文件的 `os.fsync` 持久性保障，也不改变确认状态机与锁语义。
- 不新增 MSE 写命令或修改 SLS 签名逻辑。

## Acceptance Criteria

- [ ] **AC1（ACK 结构化写命令）**：`ack.py set-strategy`、`rollout-restart`、`scale` 在 Workbench 模式下支持参数前置校验、预览（无 `--yes` 不写入）、无变化跳过写入、`--yes` 执行、`--wait` 等待 rollout、`ALIYUN_ACK_WRITE_NAMESPACES` 白名单拦截与 `写入已生效` 清理失败提示；`set-strategy` 拒绝有效 `maxSurge` 与 `maxUnavailable` 同时为 0。
- [ ] **AC2（ACK 受控 `patch`）**：`ack.py patch` 拒绝 `secrets`、非法 JSON、非 Deployment 传 `--wait` 及未命中白名单的命名空间；合法输入先读取现网对象并预览 patch 内容，无 `--yes` 不写入，带 `--yes` 按指定 `strategic`/`merge`/`json` 类型执行。
- [ ] **AC3（ACK `--direct` 直连写与等待）**：所有 ACK 写命令与 `rollout-status` 在传 `--direct` 时不调用 Workbench，通过 `k8s_request` 发起直连 GET/PATCH 与 rollout 轮询；写入后证书清理失败时错误信息包含 `写入已生效`；不传 `--direct` 时既有 Workbench 行为与测试完全不变。
- [ ] **AC4（ACK 三级规则口径）**：`SKILL.md` 与 `references/ack.md` 明确一级内置命令、二级 `ack.py patch`、三级显式单次授权逃生舱与临时凭据清理要求，移除对超出 `set-image`/`set-env` 需求的一刀切禁止表述。
- [ ] **AC5（DMS 前置小查询与 `inspect`）**：`dms.py inspect --db <DbId>` 能通过 `GetPhysicalDatabase`/`GetLogicDatabase` 及权限不足时自动回退 `ListInstances`+`ListDatabases` 分页查询解析实例与管控模式，并准确判定 `NONE_CONTROL` → `direct`、`COMMON`/`STABLE` → `order`。
- [ ] **AC6（DMS `exec` 直写与无硬性防呆阻断）**：`dms.py exec` 对 `NONE_CONTROL` 实例支持预览（含高危 DDL / 无 `WHERE` 风险提示但不阻断）和 `--yes` 调 `ExecuteScript` 执行并展示结果/影响行数；对 `COMMON`/`STABLE` 或未知模式在调用 `ExecuteScript` 前拒绝并返回退出码 `2`；`dms.py query` 继续拦截所有非只读语句。
- [ ] **AC7（DMS `order` 模式提醒与兼容）**：`dms.py order` 预览时附带前置探测结果，对 `NONE_CONTROL` 实例输出醒目提醒建议改用 `exec`；既有大驼峰 `Param` 结构与无元数据权限时的降级行为全部保持兼容。
- [ ] **AC8（确认 Hook 超时修复）**：Claude 四个确认 Hook 注册超时为 `15`，Codex `UserPromptSubmit` 为 `15`、`Interrupt` 为 `10`，`flower_confirmation_hook.py` 内层子进程转发超时为 `8`（严格小于外层最小超时），本仓 dogfood 副本已同步，`test_flower_confirmation_hook.py` 与 `confirmation-install.test.js` 校验通过。
- [ ] **AC9（分发一致与全量回归）**：`vendor/skill-garden/.common/.claude|.codex/skills/aliyun-ops` 与 `enhancements/common/.common/.claude|.codex/skills/aliyun-ops` 逐字节一致，无真实环境敏感数据残留，`npm test` 全量通过，相关 Spec 已同步更新。
