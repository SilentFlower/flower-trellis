# Implement: 改造 aliyun-ops 的 ACK 受控写入口、DMS 变更路由及确认 Hook 超时修复

## 1. 实施顺序

### Step 1：ACK 直连请求与扩展写能力（作者源）
- 修改 `vendor/skill-garden/.common/.claude/skills/aliyun-ops/scripts/ack_roa_v3.py`：
  - 扩展 `k8s_request` 支持 `method="GET"` / `"PATCH"`、`body`、`content_type`，保持 `GET` 默认兼容与写入后证书清理失败带 `写入已生效` 前缀。
- 修改 `vendor/skill-garden/.common/.claude/skills/aliyun-ops/scripts/ack.py`：
  - 抽离 `DirectK8sClient`（直连 GET/PATCH、Deployment rollout 轮询、临时证书清理）与统一写命令传输调度。
  - 为 `set-image`、`set-env`、`rollout-status` 增加 `--direct` / `--internal` 支持（默认 Workbench 不变）。
  - 新增 `set-strategy`、`rollout-restart`、`scale`、`patch` 子命令与前置参数校验、白名单校验、现网预览及双路径执行。

### Step 2：DMS 前置小查询、直写与工单增强（作者源）
- 修改 `vendor/skill-garden/.common/.claude/skills/aliyun-ops/scripts/dms.py`：
  - 新增 `list_all_instances`、`list_instance_databases`、`list_all_logic_databases` 分页查询及 `resolve_db_context`（优先 `GetPhysicalDatabase`/`GetLogicDatabase`，缺权自动回退 `ListInstances`+`ListDatabases`）。
  - 新增只读子命令 `inspect`。
  - 新增自由操作实例直写子命令 `exec`（前置强制验证 `Mode == NONE_CONTROL`，预览展示完整元信息与非阻断高危提示，无 `--yes` 不执行，`--yes` 调 `ExecuteScript` 并输出影响行数/结果或原始报错）。
  - 增强 `order` 预览前的非阻塞前置小查询：展示实例与管控模式，对 `NONE_CONTROL` 醒目提示改用 `exec`，缺元数据权限时优雅降级。
  - 保持 `query` 纯只读拦截并更新提示指引 `inspect` / `exec` / `order`。

### Step 3：更新 Skill 文档与双平台作者源同步
- 更新 `vendor/skill-garden/.common/.claude/skills/aliyun-ops/SKILL.md`、`references/ack.md`、`references/dms.md`、`agents/openai.yaml`（若描述需补齐写能力摘要）：
  - ACK 建立一级结构化命令 / 二级 `ack.py patch` / 三级显式单次授权逃生舱与凭据清理规范；
  - DMS 补充前置 `inspect` 探测、自由操作实例 `exec` 直写与受控实例 `order` 路由说明。
- 将 `.claude/skills/aliyun-ops` 全量镜像复制到 `vendor/skill-garden/.common/.codex/skills/aliyun-ops`，验证两份作者源逐字节一致且无 `__pycache__`/`.pyc`。
- 运行 `npm run sync` 同步到 `enhancements/common/.common/.claude|.codex/skills/aliyun-ops` 与 `enhancements/MANIFEST.json`。

### Step 4：确认 Hook 超时修复与本仓 dogfood 同步
- 修改 `src/patches/platforms/claude/confirmation-hooks/patch.json`（4 个事件 `timeout: 5 -> 15`）。
- 修改 `src/patches/platforms/codex/confirmation-hooks/patch.json`（`UserPromptSubmit: 5 -> 15`，`Interrupt: 3 -> 10`）。
- 修改 `src/assets/flower_confirmation_hook.py`（增加 `HOOK_FORWARD_TIMEOUT = 8` 并将子进程转发超时由 `4` 调整为 `8`）。
- 同步本仓 dogfood 副本：`.trellis/scripts/flower_confirmation_hook.py`、`.claude/settings.json`、`.codex/hooks.json`。

### Step 5：Spec 更新与测试补齐
- 更新 `.trellis/spec/flower-trellis/cli/aliyun-ops.md` 与 `.trellis/spec/flower-trellis/cli/confirmation-runtime.md`。
- 扩充 `test/python/test_aliyun_ops.py`：
  - ACK：`set-strategy`（含 `0/0` 拒绝、无变化跳过、`Recreate` 切换、预览/执行）、`rollout-restart`、`scale`（含 0 副本提醒、负值拒绝）、`patch`（含 `secrets` 拒绝、JSON 校验、`--wait` 限制、`strategic`/`merge`/`json`）、`--direct` 写入与 rollout 轮询及证书清理失败 `写入已生效` 语义。
  - DMS：`inspect`（直查与 403 分页回退、逻辑库多实例严格模式）、`exec`（`NONE_CONTROL` 预览/高危提示不阻断/执行结果渲染、`COMMON`/`STABLE`/未知模式拦截、`query` 只读回归）、`order`（`NONE_CONTROL` 预警与无元数据权限降级兼容）。
- 扩充 `test/python/test_flower_confirmation_hook.py`（断言转发子进程 `timeout=8` 及 `TimeoutExpired` 返回 `0`）。
- 扩充 `test/js/confirmation-install.test.js`（断言安装后 Claude 确认 Hook 超时为 `15`、Codex `UserPromptSubmit` 为 `15`、`Interrupt` 为 `10`）。

## 2. 验证命令

```bash
# 1) 同步 vendor/skill-garden 到 enhancements 快照
npm run sync

# 2) 聚焦 Python 单元测试（aliyun-ops + confirmation hook）
python3 -m unittest test/python/test_aliyun_ops.py test/python/test_flower_confirmation_hook.py

# 3) 聚焦 JS 测试（aliyun-ops 分发一致性 + confirmation 安装超时）
node --test test/js/aliyun-ops-skill.test.js test/js/confirmation-install.test.js

# 4) 全量仓库校验（JS 测试 + Python 测试 + Patch 冲突 + 编译目标 + 上下文预算 + 输出模板）
npm test
```

## 3. 评审与验收关卡

- `vendor/skill-garden/.common/.claude|.codex/skills/aliyun-ops` 与 `enhancements/common/.common/.claude|.codex/skills/aliyun-ops` 逐字节一致，且不存在 `__pycache__` / `.pyc` / 真实环境敏感字面量。
- 所有新增与既有 Python/JS 测试及 `npm test` 全部通过。
- 完成代码修改后按 Trellis Phase 2.2 走 Check-All 复核与 Spec 检查，再进入交付前确认。

## 4. 回滚点

- `aliyun-ops` 改动集中在 `vendor/skill-garden/.common/.../aliyun-ops` 与 `npm run sync` 快照，可独立回退子模块及快照提交。
- 确认 Hook 改动集中在 `src/assets/flower_confirmation_hook.py`、两份 `confirmation-hooks/patch.json` 及本仓 3 个 dogfood 文件，可独立回退。
