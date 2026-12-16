---
applies_to: [bin/**, src/**, templates/**, scripts/**]
---

# Flower Trellis 1.0 工程活规范索引

本目录只维护跨模块不变量、安全边界与“为什么不这样做”的禁区；凡可机械检查的规则均已下沉至测试与 CI 门禁（`npm test`）。改动规范后必须通过 `ft spec lint --strict`。

## 活跃规范清单

| 文档 | 覆盖范围 | 核心不变量 |
| --- | --- | --- |
| [架构底线与硬预算](./architecture-and-boundaries.md) | `package.json`、`templates/`、`scripts/` | MIT 净室红线、零原生编译/零 Python/零 `postinstall`、模板硬预算 |
| [同步与五步事务迁移](./sync-and-migration.md) | `src/core/sync/`、`src/lib/update-transaction.js` | 三方哈希、神圣白名单、`--force` 必归档、宿主 Hook 清理与回滚 |
| [频道与只读红队](./channel-and-red-team.md) | `src/core/channel/`、`src/commands/red-team.js` | `hc` + `headless` 双轨、自动安装冷却、物理只读指纹、9 种退出码、零凭据入参 |
| [无 Python 运行时与循环引擎](./runtime-and-loop.md) | `src/core/runtime/`、`src/core/loop/`、`src/core/mem/` | `ft hook` 轻量兼容、`ft spec lint`、`ft loop` DAG 与 `commit-only` 隔离 |
| [可选插件运行时](./plugin-system.md) | `src/plugin/`、`src/builtin-plugins/` | 能力授权、lock-first 与 `refreshBuiltins`、脚本投影与外部格式安全边界 |
| [质量门禁与发布流程](./release-and-quality.md) | `.github/workflows/`、`scripts/`、`test/js/` | 跨平台 CI、发版前置一致性校验、OIDC 发布与测试真实性 |

## 通用思考指南

- [思考指南索引](../../guides/index.md)：代码复用与跨层数据流自检清单。
