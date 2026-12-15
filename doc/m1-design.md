# flower-trellis 1.0 — M1（内部底座）写前设计方案

> 里程碑定位：**内部底座里程碑（不发半残公开版）**。目标是在零破坏现有 `0.6.14` 回归测试套件的前提下，完成上游 `dist/` import 剥离、净室 `src/core/sync/`（同步 + 5 步迁移器 + 1.0 极简启停）与 `src/core/runtime/`（`ft hook` / `ft task` / `ft spec lint`），并在离线环境下全量通过 `0.6.14 → 1.0` 迁移、幂等、魔改归档、注错回滚与卸载验收。

---

## 一、最简方案 vs 完整方案（防过度设计权衡）

| 决策点 | 拒绝的过度设计 | M1 采用的最简稳健方案 |
| :--- | :--- | :--- |
| **M1 期间 CLI 切换策略** | 在 M1（14 个 `ft-*` Skill 尚未落地）就强行把 `init`/`update` 默认路径切到新引擎，砸碎 678 个 0.6.14 现有测试 | M1 直接在 `src/cli.js` 注册新命令 `ft hook`/`ft task`/`ft spec`；`init`/`update`/`uninstall`/`status`/`enable`/`disable` 在 M1 通过 `FLOWER_V1_SYNC=1` 开关走通 `src/core/sync/` 全链路，默认路径保持 0.6.14 零回归；M2a 落地 14 个 `ft-*` Skill 并删上游时一步切为默认并删旧路径。 |
| **1.0 项目级开关（`status/enable/disable`）** | 把 1,682 行、面向 22 平台与复杂 JSON 树差分的 `trellis-control.js` 全部重写搬到 1.0 | 分离两层：① 既有 `src/lib/trellis-control.js` 仅剥离 2 行 `@mindfoldhq/trellis/dist/` import 保持 0.6.14 测试全绿；② 新写 ~250 行的 `src/core/sync/control.js` 专管 1.0 极简结构（宿主 `ft hook` + `AGENTS.md` 受管块 + 1.0 托管 Skill），M2a 直接替代旧文件。 |
| **`ft spec lint` 范围** | 在 `ft` 内置 Java/TS/Python 专属代码 AST Lint | `ft spec lint` 严控 ~150~200 行纯 Node.js 零外部依赖，只做跨语言通用的 Spec 文档健康检查（死路径/断链、体积预算、目录树/行号腐烂味、`applies_to` 漂移）；具体业务代码规则由 `ft-spec` 下沉回业务仓自身的单测/Linter。 |
| **模板目录与 `0.6.14` 兼容** | 在 M1 提前写完 14 个 `ft-*` Skill 正文导致 M1 范围失控 | M1 只放最小 1.0 骨架模板（`templates/workflow.md`、`templates/agents/red-team.md`、`templates/config.yaml`、`templates/agents-block.md`）并允许 `templatesRoot` 依赖注入用于离线测试；14 个 `ft-*` Skill 留待 M2a 专注打磨。 |

---

## 二、子任务 1：剥离既有模块的上游 `@mindfoldhq/trellis` import 与配置保留扩展

按 M0 盘点清单 [v1.0-module-inventory.md](file:///root/project/flower-trellis/doc/v1.0-module-inventory.md) 清单 B1 + 关联 B2：

1. **`src/constants.js`**：
   - 导出 `LEGACY_SKILL_GARDEN_PLUGIN_ID = "flower/skill-garden"`；
   - 更新 `ENHANCEMENT_SKILL_TARGETS` 中 `codex` 探测支持多候选路径（优先 `.codex/hooks.json` / `.codex/config.toml`，兼容旧 `.codex/agents/trellis-implement.toml`），并同步更新 `src/plugin/install/platform-detector.js` 支持单平台字符串或字符串数组 `detectPaths`。
2. **`src/lib/versions.js`**：
   - 删除 `require.resolve("@mindfoldhq/trellis/package.json")`；
   - `trellisVersion()` 直接返回 `flowerVersion()`（当前为 `0.6.14` 完全等价，升级 1.0.0 后自动返回 `1.0.0`，保持 `self-check` / `update-all` / `telemetry` 的 `bundledTrellisVersion` 契约零断裂）。
3. **`src/lib/update-transaction.js`**：
   - 删除 `@mindfoldhq/trellis/dist/configurators/index.js` 与 `commands/update.js` 两行 import；
   - 改从自有 `src/core/sync/managed-scopes.js` 导入 `ALL_MANAGED_DIRS` 与 `shouldExcludeFromBackup`（纯基于 1.0 公开目录规范与既有测试契约净室实现，绝不复制上游源码）。
4. **`src/lib/trellis-control.js`**：
   - 删除 `@mindfoldhq/trellis/dist/configurators/index.js` 与 `utils/template-hash.js` 两行 import；
   - `computeHash` 改用自有 `src/core/sync/hash.js`（LF 归一化 UTF-8 64 位小写 SHA-256）；
   - `getConfiguredPlatforms` 改用 `src/core/sync/managed-scopes.js`（按 `.trellis/.template-hashes.json` 键前缀与平台目录推导，保持 `"claude-code"` / `"codex"` 等现有测试平台 ID 兼容）；
   - 替换 `collectPlatformTemplates`：从 `src/migration/legacy-baseline-0.6.json` 加载已知默认模板哈希，对共享 JSON 依赖自有 `legacy-baseline-0.6.json` 规则 + 既有 `removeManagedJsonNodes` 完成精确减法（涵盖 `.claude/settings.json` 的 `env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR`、`.codex/hooks.json`、`.trellis/` 与平台 Hook 节点）。
5. **`src/lib/config-preserver.js`**：
   - 扩展顶层保留键：新增 `V1_PRESERVED_TOP_LEVEL_KEYS = ["packages", "default_package", "red_team", "channel", "session_auto_commit"]`；
   - 默认 `PRESERVED_TOP_LEVEL_KEYS` 兼容包含上述 5 键 + `confirmation_timeout`（不破坏 0.6 测试），同时支持 `options.keys` 传参，1.0 迁移器显式传入 `V1_PRESERVED_TOP_LEVEL_KEYS`。
6. **`src/lib/self-check.js`、`src/lib/telemetry-context.js`、`src/lib/telemetry-queue.js`**：
   - 将 `SKILL_GARDEN_PLUGIN_ID` 的 import 来源从 `../builtin-plugins/skill-garden/provider.js` 切换为 `../constants.js` 的 `LEGACY_SKILL_GARDEN_PLUGIN_ID`。

---

## 三、子任务 2：净室 Core 1 — `src/core/sync/`

严格控制在 6 个文件，零 `@mindfoldhq/trellis` 依赖、零 `node-pty`、零 Python：

### 1. `src/core/sync/managed-scopes.js`
- `ALL_MANAGED_DIRS`：自有维护全部平台根目录列表（`.trellis`、`.claude`、`.codex`、`.agents`、`.cursor`、`.opencode`、`.kilocode`、`.kiro`、`.gemini`、`.agent`、`.devin`、`.qoder`、`.codebuddy`、`.github`、`.factory`、`.pi`、`.reasonix`、`.zcode`、`.omp`、`.trae`、`.grok`、`.kimi-code`、`.snow`）。
- `shouldExcludeFromBackup(relativePosix)`：精确排除不进入补偿快照的用户/运行态路径（`.trellis/workspace`、`.trellis/tasks`、`.trellis/spec`、`.trellis/worktrees`、`.trellis/worktree`、`.trellis/.runtime`、`.trellis/.backup-*`、`.trellis/.developer`、`.trellis/.current-task`、`.trellis/.ralph-state.json`、`**/__pycache__`、`**/*.pyc`），与既有 `update-backups.test.js` 保持 100% 语义一致。
- `detectConfiguredPlatforms(projectRoot)` / `normalizeV1Platforms(platforms)`：识别项目已启用平台（默认一等公民 `claude` + `codex`）。

### 2. `src/core/sync/hash.js`
- `computeTemplateHash(content)`：LF 归一化 UTF-8 的 64 位小写 hex（与 `.trellis/.template-hashes.json` `__version: 2` 兼容）。
- `computeSha256(content)`：返回 `sha256:<hex>`（与 `legacy-baseline-0.6.json` 及 `.flower/state.json` 一致）。
- `assertSafeProjectFile(realRoot, relPosix)`：拒绝绝对路径、`..`、反斜杠、NUL、以及路径链中任意软链逃逸。
- `readTemplateHashes(projectRoot)` / `writeTemplateHashes(projectRoot, hashes)`：带临时文件 + `fsync` + `rename` 原子写。

### 3. `src/core/sync/host-config.js`
面向宿主配置文件的**外科手术式精准清理 + 1.0 极简 `ft hook` 写入**（绝不整文件覆盖）：
- 读取 `src/migration/legacy-baseline-0.6.json` 的 `hostConfigCleanupRules`（遵循本地 CLI 实用归属特征，避免过度偏执解析器）：
  - `.mcp.json`：仅删除命中 `legacyMcp`（名称正则 `^flower_confirmation_[0-9a-f]{8}$` + `args` 含 `confirmation-mcp.js` + 含非空 `FLOWER_CONFIRMATION_SESSION` 环境变量）的服务；同名但用户自建（如 `flower_confirmation_12345678`）**原样保留**。
  - `.claude/settings.json` & `.claude/settings.local.json`：
    - 按 `legacyHookSubstrings` 移除旧 Python Hook（删空 group，保留同组内用户自配 Hook）；
    - 按精确命令 `ftl confirm hook` 移除旧确认 Hook；
    - 按 `legacyStatusLineSubstrings` 仅当 `statusLine` 命中 `.claude/hooks/statusline.py` 时摘除；
    - 按 `legacyMarketplace` 精确摘除确认 Marketplace & `enabledPlugins`；
    - `permissions.allow` 仅删除与 `.mcp.json` 中实际被删 MCP 名称匹配的 `mcp__<name>__wait`；
    - 写入 1.0 极简 `SessionStart` Hook（`matcher: "startup|resume|clear|compact"`）：
      - `ft hook session-start --platform claude`（timeout 10）
      - `ft hook telemetry --platform claude`（timeout 5）
  - `.codex/hooks.json`：
    - 按 `legacyHookSubstrings` 移除旧 Python Hook（含 `SubagentStart`、`Interrupt`、`UserPromptSubmit`、`SessionStart` 中的旧项，删空事件数组/空 group，保留用户自配 Hook）；
    - 写入 1.0 极简 `SessionStart` Hook（`matcher: "startup|resume|clear|compact"`）：
      - `ft hook session-start --platform codex`（timeout 10）
      - `ft hook telemetry --platform codex`（timeout 5）
  - `.codex/config.toml`：复用 `src/lib/toml-default-adapter.js` 的 `scanTomlStatements` + `keyPath` 按语句边界精确删除命中 `legacyMcp` 的旧确认表；仅当 `shell_environment_policy.set.FLOWER_CONFIRMATION_SESSION` 等于被删服务会话值且不被任何保留 MCP 引用时才删除，并用 `smol-toml` 校验删除后可正常解析再落盘。
  - `AGENTS.md`：仅更新或剥离 `<!-- TRELLIS:START -->...<!-- TRELLIS:END -->` 受管块，保留块外全部团队规则；无文件则新建。
  - 其余扩展平台宿主文件（`.cursor/hooks.json`、`.gemini/settings.json`、`.qoder/settings.json`、`.codebuddy/settings.json`、`.factory/settings.json`、`.trae/hooks.json`、`.pi/settings.json`、`.zcode/config.json`、`.github/copilot-instructions.md`）：仅当文件存在时按 `hostConfigCleanupRules` 精准摘除旧 Trellis Hook（兼容 Cursor 扁平数组）/ extension / 受管块，绝不整文件删除。
- 同时提供 `stripV1HostHooks(projectRoot, platforms, options)` 供 `uninstall` 与 `disable` 复用。

### 4. `src/core/sync/templates.js`
- `renderV1Templates({ platforms, templatesRoot })`：
  - 返回 `Map<relPosix, Buffer>`；
  - 始终包含 `.trellis/workflow.md`、`.trellis/agents/red-team.md`、`.trellis/config.yaml`（仅在缺失或合并后写）与 `AGENTS.md` 受管块正文；
  - 按 `platforms` 同步渲染 `templates/skills/*` 至 `.claude/skills/`（启用 `claude`）与 `.agents/skills/`（启用 `codex`）；
  - **硬守卫断言**：输出路径中绝不允许出现 `.trellis/scripts/` 前缀（确保业务仓 `.trellis/scripts/` 归零）。

### 5. `src/core/sync/engine.js`（含 5 步事务迁移器）
- `detectProjectMigrationMode(projectRoot)`：
  - 判断是否触发 `0.5/0.6 → 1.0` 迁移：存在 `.trellis/.version` 且主版本 `< 1`（如 `0.5.x` / `0.6.x`），或存在旧 `.trellis/.flower-manifest.json`，或 `.flower/plugin-lock.json` / `plugins.json` 含 `flower/skill-garden`。
- **`updateProject(projectRoot, options)` 5 步事务流程**：
  1. **Step 1 原子快照与事前范围扩展**：
     - `--dry-run` 绝不写盘、不建快照、不改任何文件；
     - 真实执行先校验目标根为普通目录并预计算本轮全部计划写入/删除/移动/归档路径，创建 `createUpdateSnapshot(projectRoot)` 后、**首次写盘前**立即调用 `extendUpdateSnapshot(snapshot, plannedTargets)` 将被默认排除的源路径（如 `.trellis/.backup-flower`）、归档目标（`.trellis/.legacy-preserved`）与新增宿主文件全部强制纳入补偿快照；
     - 升级备份轮转（`pruneUpdateBackups`）严格延迟到事务提交成功后执行；
     - 任意步骤抛出异常（支持 `options.onStep?.(stepName, detail)` 用于测试注错）立即执行 `restoreUpdateSnapshot(snapshot)`，恢复成功删除临时快照并向上抛错；恢复不完整保留快照路径并抛 `UPDATE_COMPENSATION_INCOMPLETE`。
  2. **Step 2 神圣白名单与配置捕获**：
     - 绝不触碰：`.trellis/spec/**`、`.trellis/tasks/**`、`.trellis/workspace/**`、`.trellis/.developer`、`.trellis/.gitignore`、`.gitattributes`、所有不在旧冻结清单且非 1.0 托管的自定义 Skill/Agent、所有第三方外部 Plugin 声明路径；
     - 用 `captureConfigPreserveSnapshot(target, { keys: V1_PRESERVED_TOP_LEVEL_KEYS })` 捕获 `.trellis/config.yaml` 用户段；
     - 识别已启用的 6 个 `common` 垂直工具（对照 `legacy-baseline-0.6.json#commonVerticalSkills`），记录为 `transferredCommonSkills` 原样保留不删除；
     - 识别第三方外部 Plugin（`.flower/state.json` 中 `id !== "flower/skill-garden"` 的全部路径）加入绝对保护集合。
  3. **Step 3 旧托管垃圾按「严格可信哈希」安全退场（绝不用 `patches[].resultHash` 授权删除）**：
     - 读取当前 `.trellis/.template-hashes.json`、`state.json` 中 `flower/skill-garden` 的 `paths` 与 `patches`（其中 `patches` 仅用于识别候选路径、**绝不用于授权未修改判定**）、以及冻结基线 `legacy-baseline-0.6.json`；
     - 对每一个存在于工作区的**旧托管候选路径**（排除白名单、外部插件路径、已启用 `common` 垂直工具、以及 `surgical-clean` 宿主文件）：
       - 计算文件当前 LF 归一化 SHA-256；
       - 仅在满足以下三项**严格可信条件之一**时判定为「未修改」：
         1. 命中冻结基线 `legacy-baseline-0.6.json` 同路径的 `hashes`；
         2. 命中 `.trellis/.template-hashes.json[rel]`（上游干净模板原文哈希，绝不含用户修改）；
         3. 命中 `state.json` 中 `flower/skill-garden` 的 `paths[].hash`（整文件覆写）**且**该路径未出现在 `patches[].target` 中；
       - **未修改**：`actionOnUnmodified === "delete"` → 删除文件（并自底向上清理变空的受管目录如 `.trellis/scripts/`、`.claude/skills/trellis-*`、`.claude/agents`、`hooks` 等）；`workflow.md` → 标记待替换；
       - **已修改（含 0.6 用户修改后再打补丁的文件）**：**无视 `--force`**，原子复制/移入 `.trellis/.legacy-preserved/<rel>`（若已存在同名且内容不同，附加 `.1`/`.2` 防覆盖）并从原位置移除（若为 `workflow.md` 则移入备份后由 Step 4 写新 `workflow.md`；若为旧 Skill/Agent/Script 则移出原位避免宿主继续加载死 Skill/死脚本，同时 100% 保留用户代码！）；
     - 清理旧元数据（`managedMetadataDispositions`）：
       - `.trellis/.flower-manifest.json` / `.trellis/.flower-update-check.tmp`：先调用 `planLegacyManifestMigration` 将用户 `updateCheck` 策略与缓存无损迁入 `.flower/settings.json` / `.flower/update-check.tmp`，再删除旧文件；
       - `.trellis/workflow.md.bak` / `.trellis/.backup-flower`：移入 `.trellis/.legacy-preserved/` 保留并清理原路径；
     - 执行 `host-config.js` 外科手术清理与 1.0 极简 `ft hook` 写入；
     - 检测 `pom.xml` 或曾存在 `trellis-maven-verify` / `maven_verify.py` → 写入 `pluginHints: ["flower/java-maven"]`。
  4. **Step 4 写入 1.0 骨架、更新哈希与安全退役旧 `flower/skill-garden` 锁**：
     - 渲染 1.0 模板并按三方哈希规则写入：
       - 目标不存在 → 新建；
       - 目标存在且等于旧 1.0 哈希（或刚完成迁移替换） → 更新；
       - 1.0 同版升级时用户修改过 1.0 托管文件 → 保留用户修改并报告（传入 `--force` 时同样先归档原改版到 `.trellis/.legacy-preserved/` 再写入新模板，**任何路径下 `--force` 都不静默丢弃用户编辑**）；
     - 恢复 `.trellis/config.yaml` 用户配置段；
     - 原子写入新的 `.trellis/.template-hashes.json`（`__version: 2`）与 `.trellis/.version = "1.0.0\n"`；
     - 退役 `flower/skill-garden`（严格 fail-closed + Ajv Schema 预校验）：
       - 若 `plugin-lock.json` 中仍有其它保留插件在 `dependencies` 里声明依赖 `flower/skill-garden`，**立即中止事务（触发回滚）并明确列出依赖方**，绝不静默删依赖；
       - 过滤移除 `plugins.json.plugins`、`plugin-lock.json.plugins`、`plugin-lock.json.roots`、`state.json.plugins` 中的 `flower/skill-garden`，写盘前过 `validatePluginsFile` / `validatePluginLock` / `validatePluginState` 全部校验后再由 `ProjectStore` 原子落盘。
  5. **Step 5 结构化报告 & `--dry-run` 三栏预览**：
     - 统一返回三栏结构：`addedOrUpdated`、`deleted`、`preservedOrArchived`（区分 `kept` 与 `archived: { from, to }`），附 `hostConfigChanges`、`retiredPlugins`、`keptExternalPlugins`、`transferredCommonSkills`、`pluginHints`、`migratedFrom`。
- **`initProject(projectRoot, options)`** 与 **`uninstallProject(projectRoot, options)`**：复用同一套模板、哈希与宿主配置模块，支持 `--dry-run` 与幂等。

### 6. `src/core/sync/control.js`
- 面向 1.0 项目的极简 `status` / `enable` / `disable`：
  - `disable`：备份 1.0 托管 Skill 到 `.flower/ft-detached/<id>/`，外科手术摘除 `.claude/settings.json` / `.codex/hooks.json` 中的 `ft hook` 条目及 `AGENTS.md` 受管块，写 `.flower/ft-control.json`；
  - `status`：只读核对 `enabled` / `disabled` / `drifted` / `not-initialized`；
  - `enable`：按备份恢复 1.0 托管 Skill、按当前模板重新写入 `AGENTS.md` 受管块并重新挂回 `ft hook`（保留块外用户正文与宿主自定义配置），清理 detach 备份。

---

## 四、子任务 3：净室 Core 3 — `src/core/runtime/` 与 CLI 入口

1. **`src/core/runtime/hook.js` + `src/commands/hook.js`**（`ft hook <session-start|telemetry>`）：
   - `session-start [--platform claude|codex] [--target <dir>]`：
     - 环境变量开关：`TRELLIS_HOOKS=0` 或 `TRELLIS_DISABLE_HOOKS=1` 时立即空输出 exit 0；
     - 非阻塞 stdin 读取：`process.stdin.isTTY` 直接跳过；非 TTY 设置 200ms 短超时读取 JSON 并显式卸载监听器 + `pause()` 释放事件循环句柄，绝不因管道保持打开而挂起；
     - 项目根向上搜索与 worktree 边界：从 `--target` / stdin `cwd` / `process.cwd()` 向上查找 `.trellis/`，遇到 `.git`（文件、目录或软链）即停在该仓库/worktree 根边界，若该根下无 `.trellis/` 则静默 exit 0（不越界穿透到外层父仓库）；
     - 读取当前任务时复用 `task.js` 的严格路径与软链边界校验；
     - 输出紧凑 `<session-context>`（≤1.5 KB）：Git 分支/脏路径数、当前活跃任务（`.trellis/.current-task` + `task.json`）、`.trellis/spec/` 索引计数、可选本地更新缓存提示（仅读 `.flower/update-check.tmp`，**零网络 I/O**）；
     - 返回标准宿主 JSON `{ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }`；
   - `telemetry [--platform claude|codex] [--target <dir>]`：
     - 仅在解析到合法平台（`claude` 或 `codex`）时调用 `queueTelemetryEvent(target, { event: "activity_daily", ai_platform: platform })`，缺省/未知平台直接静默返回；全错误静默吞掉，始终 exit 0。
2. **`src/core/runtime/task.js` + `src/commands/task.js`**（`ft task <new|list|current|complete>`）：
   - 统一安全边界 `resolveSafeTaskDir(projectRoot, taskRef)`：逐级 `lstatSync` 拒绝任何软链，校验规范路径严格位于 `<realProjectRoot>/.trellis/tasks/` 内部；`new`、`list`、`current`、`complete` 与 `.current-task` / `task.json` 读写全部强制走该边界；
   - `new <slug> [--title <text>] [--json]`：slug 仅允许 `[a-z0-9][a-z0-9-_]{0,80}`，自动加 `MM-DD-` 前缀创建 `.trellis/tasks/<id>/`（含 `task.json` 与轻量 `prd.md`），并更新 `.trellis/.current-task`；
   - `list [--all] [--json]`：扫描 `.trellis/tasks/`（跳过 `archive/` 与软链），默认只列未完成任务；
   - `current [--json]`：读取 `.trellis/.current-task`，校验安全边界与目录存在性，区分 `active` / `missing` / `none`；
   - `complete [id] [--json]`：缺省取当前任务，校验安全边界后更新 `task.json` 的 `status: "completed"` 与 `completedAt`，并清理匹配的 `.trellis/.current-task`。
3. **`src/core/runtime/spec-lint.js` + `src/commands/spec.js`**（`ft spec lint`）：
   - 扫描 `.trellis/spec/**/*.md`（排除 `archive/`、逐级拦截软链与路径逃逸）；
   - 四类 100% 确定性检查（采纳红队建议砍掉脆弱的 Git 提交次数漂移启发式）：
     1. `dead-link`（error）：Markdown 相对链接 `[...](...)`（去掉 `#anchor` 与 query、排除 `http(s)://`/`mailto:`/`#`）指向不存在文件或逃逸项目根；
     2. `dead-path`（error）：正文（跳过 fenced code block）中反引号路径，**先剥离行号后缀（`:130-143` / `:42`）与 `#符号/锚点` 后缀（`#OWN_FLAGS`）**，再对命中项目已知根前缀（如 `src/`、`bin/`、`scripts/`、`test/`、`tests/`、`doc/`、`docs/`、`packages/`、`apps/`、`lib/`、`cmd/`、`internal/`、`.trellis/`、`.claude/`、`.codex/`、`.agents/`、`.flower/`、`.github/`、`./`）且不含 `*`/`?`/`<`/`>`/`{`/`}`/`$`/`...` 占位符的确定路径，校验相对项目根是否存在且未软链逃逸；
     3. `size-budget`（warn / error）：默认提醒 **200 行 / 10 KB**，红线 **400 行 / 20 KB**（支持 CLI 参数覆写）；
     4. `rot-smell`（warn）：
        - `ascii-tree`：单代码块出现 `>= 4` 行目录树符号（`├──` / `└──`）；
        - `hardcoded-line-ref`：正文反引号中出现明确文件行号（如 `` `src/cli.js:130-143` ``）；
     5. `applies-to-missing`（error，可选 YAML frontmatter `applies_to`）：声明路径或 glob 前缀基目录已不存在。
   - 支持 `--json`、`--strict`（warn 也返 exit 1）；默认仅 error 返 exit 1，无 error 返 exit 0。

---

## 五、M1 离线验收测试矩阵（验收门禁）

1. **`test/js/m1-sync-migration.test.js`**：
   - 使用 M0 的 `materializeLegacy0614Fixture` 验证：
     - `--dry-run` 三栏预览零写盘（前后目录树 SHA-256 逐字节相等）；
     - 完整 `0.6.14 → 1.0` 迁移（含 `--force` 透传模拟 `0.6.14 self-update`）：
       - 全部 `mustPreserveUntouched` 原样零触碰；
       - 3 处用户魔改旧文件即使传 `--force` 也全部安全移入 `.trellis/.legacy-preserved/`；
       - 全部未改旧 Skill、旧 4 Subagent、旧 Python Hook、旧 `.trellis/scripts/` 全部删净，目标仓 `.trellis/scripts/` 归零；
       - 宿主配置精确清理旧 Hook/statusline/MCP，同时保留自定义 Hook、`MY_TEAM_FLAG`、同名用户自建 MCP `flower_confirmation_12345678`、`my_team_db`、`AGENTS.md` 团队规则、`.trellis/config.yaml` 5 个保留键；
       - `flower/skill-garden` 从 `.flower/{plugins,plugin-lock,state}.json` 退役，`acme/custom-plugin` 完整保留，`aliyun-ops` 原样保留续管，`flower/java-maven` 引导提示正确输出；
     - 剥离 `.template-hashes.json` + `.flower/state.json` + CRLF 场景下仍准确依赖冻结基线完成迁移；
     - 迁移后幂等重跑 `updateProject` 零改动，`.legacy-preserved/` 原样留存；
     - 注错原子回滚测试（在 Step 3 删到一半 / Step 4 写到一半注入异常，验证工作区逐字节回到迁移前状态）；
     - `initProject` → `disable` → `status` → `enable` → `uninstallProject` 完整生命周期与卸载干净校验（用户改过的 1.0 文件保留、自定义配置保留、宿主 `ft hook` 摘净）。
2. **`test/js/m1-runtime.test.js`**：
   - `ft hook session-start`（Claude / Codex 双平台 stdin JSON、git 状态、活跃任务、更新缓存提示、禁用变量早退、无 `.trellis/` 早退）；
   - `ft hook telemetry`（复用 v2 遥测队列入队与静默容错）；
   - `ft task <new|list|current|complete>`（含非法 slug 路径穿越拒绝与 missing 指针处理）；
   - `ft spec lint`（死路径、死相对链接、排除通配符/占位符/代码块不误报、200/400 行与 10/20 KB 预算、`ascii-tree` 与 `hardcoded-line-ref` 告警、`applies_to` 缺失与 git 漂移探针、`--json`、`--strict`，以及对本仓库 `.trellis/spec/` 真实冒烟运行）。
3. **既有全量回归零破坏**：
   - 验证 `src/lib/{update-transaction,versions,trellis-control}.js` 零 `@mindfoldhq/trellis` import；
   - 既有 `node scripts/run-js-tests.mjs` 全部通过（含 `trellis-control.test.js`、`update-backups.test.js`、`m0-legacy-baseline.test.js` 等）。
