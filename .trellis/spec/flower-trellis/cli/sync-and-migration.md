---
applies_to: [src/core/sync/**, src/lib/update-transaction.js, src/lib/config-preserver.js, src/commands/init.js, src/commands/update.js]
---

# 同步与五步事务迁移不变量

## 写盘前事务与零写盘预览

- `ftl update --dry-run` 与 `ftl init --dry-run` 必须保持**绝对零写盘**：不仅跳过模板同步，还必须跳过可能创建 `.flower/update-check.tmp` 的 `checkForUpdate` 与遥测入队。
- 任何真实 `update` / 迁移写盘前，必须通过 `src/lib/update-transaction.js` 对 `.trellis/`、`.claude/`、`.codex/`、`.agents/`、`.flower/`、`AGENTS.md`、`.mcp.json` 建立完整快照，且在落盘前将全部计划触达路径纳入快照；任一步骤抛错立即全量原子回滚。首次 `0.5.x` / `0.6.x` → `1.0` 迁移还会落盘 `.trellis/.backup-<timestamp>/`（受 `--backup-retention` 管控）。
- **旧内置垂直技能改名与冲突安全归档**：旧 `aliyun-dms-query` / `aliyun-sls-query` → `aliyun-ops` 迁移内置于 `src/core/sync/engine.js` 事务计划中，严格遵守启用平台范围、纳入 `--dry-run` 预览与快照回滚，并通过 `resolveArchiveDestination`（`.1` / `.2` 递增后缀）确保多次自定义归档绝不覆盖既有归档。
- **版本变化与升级后置治理交接**：`updateProject` 当 `.trellis/.version` 与本机 CLI 版本不同时将 `.trellis/.version` 计入 `addedOrUpdated` 与 `changed`，并基于 5 态 `classifyVersionRelation` 输出 `previousVersion` / `versionRelation` 及跨通道/倒退告警。非 `--dry-run` 升级完成后，`src/commands/update.js`（`collectPostUpdateHealth`）与 `src/commands/self-update.js` 均采集只读 `spec` 体检与未归档已完成任务摘要并写入 JSON / `<flower-update-result>`，按两项独立信号组合生成绑定 `--target` 的 `ai_instruction`（引导同轮先 `ftl-spec prune` / `ftl task archive --completed` 再统一 `ftl-push`）；`self-update` 未触发全局安装（如 `--project-only`）时直接复用当前 CLI 入口执行项目同步，避免 `npx`/CI 无全局包时 `ENOENT`。

## 三方哈希与神圣白名单（P0 数据安全红线）

- **神圣白名单（绝对零触碰）**：`.trellis/spec/**`、`.trellis/tasks/**`、`.trellis/.developer`、不在冻结基线内的用户自建 Skill/Agent/脚本、以及第三方外部 Plugin 独占目录。
- **历史 `workspace` 迁移归档**：仅在 `0.5.x` / `0.6.x` → `1.0` 迁移时将旧工作区日记目录原子归档至 `.trellis/.legacy-preserved/`（纳入事务快照支持原子回滚，遇软链安全跳过并告警）；1.0 常规升级与 `ftl uninstall` 仍保护用户主动通过 `ftl mem note` 创建的新笔记。
- **可信未修改判定**：`src/core/sync/engine.js` 判定 `0.5.x` / `0.6.x` 旧托管文件能否自动删除时，**严禁采信旧 `.trellis/.template-hashes.json` 或旧补丁结果哈希**（历史版本可能录入过用户修改后的磁盘文件）；仅允许命中 `src/migration/legacy-baseline-0.6.json` 同路径冻结基线哈希，或未被叠加补丁的 `flower/skill-garden` 整文件投影哈希。
- **1.0 → 1.x 受管模板退场**：非迁移态常规升级中，当此前 1.0 `.trellis/.template-hashes.json` 记录的模板文件在新版已更名或下线（且属于当前启用平台作用域、不在白名单与外部插件独占目录内）时，哈希未改则自动删除并清掉空目录，用户改过则无 `--force` 原样保留、有 `--force` 先归档至 `.trellis/.legacy-preserved/` 再移除；单平台升级绝不触碰另一平台目录。
- **`--force` 语义红线**：`0.6.14` 的 `self-update` 会强传 `--force` 给 1.0 的 `ftl update`。因此 `--force` 仅表示非交互应用，**凡哈希已修改的用户魔改文件必须先归档至 `.trellis/.legacy-preserved/<原相对路径>`**，绝不可静默覆盖或删除。

## 宿主配置精准清理与可选插件提示

- `src/core/sync/host-config.js` 在 `.claude/settings.json`、`.codex/hooks.json`、`.codex/config.toml` 中按旧 Flower/Trellis 标记精准移除废弃 Python Hook（并兼容替换/摘除早期 `1.0` 预发布版写入的精确 `ft hook` 整命令，绝不误删用户组合命令），统一写入纯 Node.js `ftl hook session-start` / `ftl hook telemetry`（避开 Windows PowerShell 内置 `ft` = `Format-Table` 别名冲突），并在启用 `codex` 时对逐字命中历代纯默认 0.6 模板哈希的 `.codex/config.toml` 自动焕新为极简 1.0 默认配置，对已自定义文件则通过 `src/lib/toml-default-adapter.js` 无损补齐缺失的 `project_doc_fallback_filenames = ["AGENTS.md"]` 与 `features.default_mode_request_user_input = true`（严禁覆盖用户显式配置，语法损坏时 fail-closed 保留原文），完整保留用户自配 Hook、环境变量与配置段落。
- `.trellis/config.yaml` 通过 `src/lib/config-preserver.js` 无损保留 `packages`、`default_package`、`red_team`、`channel`、`session_auto_commit`；旧版迁移时若 `channel:` 仅含纯旧版 `worker_guard` 正整数配置（无 `0`、`trusted_context_dirs` 或未知键）自动规整为 1.0 四键格式，且检测到白名单外自定义顶层键或格式规整时必须在写盘前将原 `.trellis/config.yaml` 归档至 `.trellis/.legacy-preserved/` 并输出告警。首次 `ftl init` 创建缺失的 `.trellis/config.yaml` 时，经 `src/lib/workspace-packages.js` 自动探测 `.gitmodules`（标 `type: submodule`）与 1~2 级独立 `.git/` 子仓（标 `git: true`，自动重名消歧、跳过构建缓存）生成初始 `packages:` 段，单仓保持零额外输出。
- `flower/java-maven` 装回提示仅在项目根目录或一层子目录存在 `pom.xml`，或用户魔改过旧 Maven 验证脚本时触发，并自动过滤已安装插件；不得因 0.6 全量旧文件或空 `.runtime` 目录向非 Java 仓误报。
- 停用态（`ftl disable`）下严禁静默执行 `ftl update` 或 `ftl uninstall`，必须引导先 `ftl enable`。
