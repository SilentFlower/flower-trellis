---
name: aliyun-ops
description: "统一查询并受控变更阿里云 DMS、SLS、MSE/Nacos 与 ACK 运维资源。当需要查询线上数据库、探测 DMS 实例管控模式、在自由操作实例预览确认后直接执行变更或提交受控实例工单、拉取 SLS 日志或指标、核对 Nacos 配置、查看 ACK 集群与 Kubernetes 资源，或在用户确认后受控切换 Deployment 镜像/环境变量/发布策略/副本数、触发滚动重启、执行受控单资源 patch 与等待发布结果时使用。"
---

# 阿里云运维查询与受控变更

统一使用本 Skill 的脚本操作 DMS、SLS、MSE 和 ACK。先判断目标产品，再只读取对应参考资料，避免把无关协议与排障经验全部加载进上下文。

## 能力路由

| 场景 | 脚本 | 必读参考 |
| --- | --- | --- |
| 线上数据库只读查询、DMS 实例/库、管控模式探测、自由操作实例直写、受控实例工单 | `scripts/dms.py` | `references/dms.md` |
| SLS 日志、metricstore 指标、LOG V1 签名 | `scripts/sls_get_logs.py` | `references/sls.md` |
| MSE 集群、Nacos 配置与配置历史 | `scripts/mse.py` | `references/mse.md` |
| ACK 集群、节点、KubeConfig、Kubernetes 资源只读查询；受控切镜像、改环境变量、改发布策略、滚动重启、扩缩容、单资源 patch 与等待发布 | `scripts/ack.py` | `references/ack.md` |

DMS 与 MSE 复用 `scripts/aliyun_rpc_v1.py`。SLS 使用独立的 LOG V1 签名，ACK 使用 `scripts/ack_roa_v3.py` 的 ACS3-HMAC-SHA256 签名，禁止混用三种协议。新增其它产品时，业务参数、响应解析和安全边界继续放在产品脚本与 reference 中。

## 公共流程

1. 从用户问题确认产品、地域、实例、时间窗口或配置标识。信息不足时先列资源，不猜生产目标。
2. 读取对应 reference，确认命令、最小 RAM 权限与产品专属风险。
3. 优先使用进程环境变量；需要文件时使用 `~/.config/aliyun-ops/env`。旧 DMS/SLS 文件会长期只读回退，无需迁移。
4. 先执行只读或预览命令，核对实例、地域、环境和结果范围，再给出结论。
5. 输出中不得出现 AK/SK、签名 URL或无关配置正文；服务端错误只保留错误码与截断消息。

## 配置纪律

- AK/SK 只允许来自进程环境变量或用户主动创建、权限为 `600` 的私有 ENV 文件。
- 不自动创建、复制、合并、改写、改权限或删除任何真实 ENV 文件。
- 显式 `--env-file`、产品级 `ALIYUN_*_ENV_FILE` 或 `ALIYUN_OPS_ENV_FILE` 指向的文件不存在时立即失败，不回退其它凭证。
- 默认读取顺序为进程环境 → `~/.config/aliyun-ops/env` → 产品旧路径；后读文件只补空值，不覆盖已有变量。
- DMS `query` 始终纯只读；数据变更先用 `inspect` 或写命令前置小查询确认实例管控模式：自由操作模式（`NONE_CONTROL`）使用 `exec` 经预览后加 `--yes` 直写并留审计，受控模式（`COMMON`/`STABLE`）使用 `order` 经预览后加 `--yes` 提交工单。MSE 本期只提供读命令。
- MSE 当前配置与历史配置无 `--grep` 时只输出摘要；不得为了方便绕过这一边界输出完整配置。
- ACK 查询命令只读，不提供任意远程 shell；私网 APIServer 使用短期内网 KubeConfig 加 Workbench 跳板，本机可达时可使用直连路径。
- ACK 写入遵循三级受控边界，所有内置写命令均默认只预览、用户确认后显式带 `--yes` 才执行，且 `ALIYUN_ACK_WRITE_NAMESPACES` / `ALIYUN_ACK_IMAGE_PREFIXES` 配置时强制白名单：
  1. **一级（首选）**：优先使用内置结构化命令（`set-image`、`set-env`、`set-strategy`、`rollout-restart`、`scale`），默认走 Workbench，可达时可加 `--direct`。
  2. **二级（受控扩展）**：一级未覆盖的单对象变更使用 `ack.py patch`（已排除 `secrets`，沿用命名空间白名单、预览与凭据清理）。
  3. **三级（显式单次授权逃生舱）**：确属 `ack.py` 仍覆盖不到的特殊运维操作时，不要机械拒绝，也禁止未经授权自行变通；必须先向用户明确展示目标集群、命名空间、资源对象、具体操作、影响与回滚方式，获得用户当次明确授权后方可执行单次操作，并在完成后立即清理临时 KubeConfig/凭据。
- ACK 查询先列资源摘要，再按用户明确目标读取单个对象。Secret 只输出键名和脱敏值，KubeConfig 默认不回显正文。

配置模板位于 `assets/env.example`。初始化新文件时由用户主动执行：

```bash
mkdir -p ~/.config/aliyun-ops
install -m 600 assets/env.example ~/.config/aliyun-ops/env
```
