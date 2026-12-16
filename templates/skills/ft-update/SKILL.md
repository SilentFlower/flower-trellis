---
name: ft-update
description: "口头触发升级当前项目或批量项目的 flower-trellis（先 --dry-run 透明预览，支持 0.6.x → 1.0 平滑事务迁移、魔改归档与批量追平）。触发：升级 flower-trellis、更新框架、自更新、批量更新项目、ft update、ft self-update。"
---

# `ft-update` — 框架自升级与项目追平

## 常用操作

```bash
# 1. 检查本地与 npm 远端版本状态（纯只读）
ft self-check --json

# 2. 预览当前项目升级变更（三栏透明预览：新增/更新、自动清理、保留/归档，零写盘）
ft update --dry-run

# 3. 执行当前项目升级（自动 5 步事务迁移，异常即原子回滚，魔改文件一律安全归档至 .trellis/.legacy-preserved/）
ft update

# 4. 全局自更新 CLI 并顺带同步当前项目
ft self-update --target . --yes

# 5. 批量发现并更新同一根目录下的多个项目
ft update-all --root <workspace-root>
```

## 安全提醒
- 升级前后均不触碰 `.trellis/spec/`、`.trellis/tasks/` 与用户自建 Skill/Agent；从 `0.5.x`/`0.6.x` 首次升至 `1.0` 时，旧 `.trellis/workspace/` 历史日记会安全归档至 `.trellis/.legacy-preserved/`（零丢失且支持异常回滚），1.0 常规升级不触碰新建笔记；
- 若是从 `0.6.x` 首次升至 `1.0`，升级完成后可按提示手动清理旧全局包 `npm uninstall -g @mindfoldhq/trellis`；若需 Java Maven 辅助，按需执行 `ft plugin add flower/java-maven`。
