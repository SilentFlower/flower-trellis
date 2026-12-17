# `0.5.x` / `0.6.x` 升级 `1.0.0` 平滑迁移与回滚指南

本文面向已安装 `flower-trellis` `0.5.x` / `0.6.x`（含旧 `@mindfoldhq/trellis` 与 `skill-garden` 强化包）的存量项目，说明如何零丢失、可回滚地升级到 `1.0.0`。

---

## 一、核心变化速览

| 维度 | `0.6.14` 现状 | `1.0.0` 升级后 |
| --- | --- | --- |
| 上游 `@mindfoldhq/trellis` | 强依赖（`AGPL-3.0-only`） | **0 依赖（100% MIT 净室自研）** |
| 原生编译 / `postinstall` | `node-pty` + 全局同步 `postinstall` | **0 原生编译 · 0 `postinstall`** |
| 核心 Python 依赖 | Hook 与 `.trellis/scripts/*.py` 强依赖 Python 3 | **0 Python 依赖（纯 Node.js `ftl hook` / `ftl task` / `ftl spec lint`）** |
| 业务仓 `.trellis/scripts/` | ~2.6 MB（20+ 个框架 `.py`） | **`0 B`** |
| `.trellis/workflow.md` | ~60 KB（11 种伪状态 + 倒计时确认） | **`≤ 6 KB`（三尺度按需分层 + 动前 3~5 行意图预告）** |
| 核心 Skill | 24 个 `trellis-*`（~600 KB） | **14 个 `ftl-*` 按需核心（≤ 140 KB）** |
| 红队与多端终端 | 多轨自研状态文件 | **`herdr-core (hc)` 后台只读 TUI + `headless` 双轨** |

---

## 二、推荐升级步骤

### 1. 先做零写盘预览（强烈推荐）

升级全局 CLI 到 `1.0` 后，先在目标项目运行 `--dry-run` 查看三栏透明预览：

```bash
# 全局升级 CLI（1.0 预览版使用 flower-trellis@next，beta 版使用 flower-trellis@beta）
npm i -g flower-trellis@latest

# 进入项目目录，零写盘查看变更明细
ftl update --dry-run
```

预览会清晰列出三张清单，不改写磁盘任何字节：
- **【新增 / 更新】**：14 个 `ftl-*` 核心 Skill、精简 `.trellis/workflow.md`、`.trellis/agents/red-team.md`、`AGENTS.md` 受管块及纯 Node.js Hook；
- **【自动清理】**：经冻结基线 SHA-256 核对**确认未被用户修改**的旧 `trellis-*` Skill、旧 4 个 Subagent（`.claude/agents/trellis-*.md` / `.codex/agents/trellis-*.toml`）、旧 Python Hook 与旧 `.trellis/scripts/*.py`；
- **【原样保留 / 移入 `.legacy-preserved/` 映射】**：所有用户资产与用户改过的旧托管文件归档去向。

### 2. 执行事务迁移

方式 A（在任意 `0.6.14` 项目直接一键自更新）：

```bash
ftl self-update --target . --yes
```

方式 B（已升级全局 CLI，直接升级单个或批量项目）：

```bash
# 单项目升级
ftl update --target .

# 批量扫描父目录下所有项目：先 --dry-run 预览，再传 --yes 执行升级
ftl update-all --root /path/to/projects --dry-run
ftl update-all --root /path/to/projects --yes
```

### 3. 升级后建议复核项

```bash
# 确认项目处于 1.0 enabled 状态
ftl status

# 验证幂等（应显示 changed: 0）
ftl update --dry-run --json

# 巡检既有 .trellis/spec/ 是否存在死链或超预算文档
ftl spec lint

# 检查 herdr-core (hc)、claude、codex 环境状态
ftl channel doctor
```

如本机曾在 `0.6.x` 时代由 `postinstall` 安装过旧上游全局包，可按需手动卸载（不影响 `ftl` 正常运行）：

```bash
npm uninstall -g @mindfoldhq/trellis
```

---

## 三、五步事务迁移与安全保证

当 `ftl update` 检测到 `.trellis/.version` 为 `0.5.x` / `0.6.x`（或存在旧 `flower/skill-garden` 锁）时，执行以下五步确定性事务：

1. **全量事务快照与原子回滚**：在写盘前对 `.trellis/`、`.claude/`、`.codex/`、`.agents/`、`.flower/`、`AGENTS.md`、`.mcp.json` 建立项目外事务快照；首次 `0.5.x` / `0.6.x` → `1.0` 迁移还会将升级前受管文件完整落盘至时间戳备份 `.trellis/.backup-<timestamp>/`（受 `--backup-retention` 管控）。任一步骤异常即触发全量原子回滚，零半升级脏态。
2. **神圣白名单（绝对零触碰）**：
   - `.trellis/spec/**`（含 `guides/e2e-playbook.md`）、`.trellis/tasks/**`、`.trellis/.developer`；
   - 所有项目自定义 Skill 与 Agent（不在旧 `0.5` / `0.6` 冻结清单内的目录）；
   - 所有第三方外部 Plugin（GitHub / GitLab / 本地来源）及其锁文件；
   - `.trellis/config.yaml` 中的核心用户配置段（`packages`、`default_package`、`red_team`、`channel`、`session_auto_commit`）经 `config-preserver` 无损合并；若旧 `config.yaml` 含有白名单外的自定义顶层键，迁移前会将原始 `config.yaml` 完整归档至 `.trellis/.legacy-preserved/.trellis/config.yaml` 并在报告中显式告警。
3. **旧托管垃圾退场与历史工作区归档**：
   - **未修改旧托管文件（命中冻结基线哈希）**：自动删除；
   - **已修改旧托管文件（用户手动定制过）**：**即使传入 `--force`（含 `0.6.14` `self-update` 自动透传）也严禁静默删除或覆盖**，完整保留权限位并移入 `.trellis/.legacy-preserved/<原相对路径>`；
   - **历史 `.trellis/workspace/` 日记归档**：1.0 已取消每轮手写 `journal-*.md` 仪式，升级时会将旧 `.trellis/workspace/` 整目录原子归档至 `.trellis/.legacy-preserved/.trellis/workspace/`（保留完整内容与历史追溯；若为软链则跳过并告警保护外部目标；升至 1.0 后主动通过 `ftl mem note` 新建的笔记在后续 1.0 升级中保持零触碰）；
   - **绝不误删用户自建脚本**：如 `.trellis/scripts/my-tool.py` 不在旧冻结基线内，保持原样不动。
4. **宿主 Hook 精准摘除与替换**：
   - 在 `.claude/settings.json`、`.codex/hooks.json`、`.codex/config.toml` 中精准移除旧版 `flower_session_start.py`、`flower_update_hook.py`、`flower_telemetry_hook.py`、`flower_confirmation_hook.py`、`inject-workflow-state.py`、`inject-subagent-context.py`；
   - 写入极简的 `ftl hook session-start` 与 `ftl hook telemetry`（零 Python 依赖）；
   - 完整保留团队自定义 Hook、环境变量及 `.mcp.json` / `AGENTS.md` 受管块之外的内容。
5. **写入 1.0 精简骨架并退场旧插件锁**：
   - 写入 14 个 `ftl-*` Skill、精简 `workflow.md`、`.trellis/agents/red-team.md`、更新 `.trellis/.template-hashes.json` 与 `.trellis/.version`；
   - 自动退役 `.flower/{plugins,plugin-lock,state}.json` 中已废弃的 `flower/skill-garden` 锁项（若有第三方插件显式依赖 `flower/skill-garden`，会 fail-closed 阻断并提示，零写盘）。

---

## 四、技术栈插件与垂直工具承接

### 1. Java / Maven 项目装回 `flower/java-maven`

`1.0` 不再向非 Java 项目默认灌入 `trellis-maven-verify` 与 `maven_verify.py`。若项目根目录或一层子目录存在 `pom.xml`（或用户曾定制旧脚本），升级报告会给出装回提示：

```bash
ftl plugin add flower/java-maven
```

安装后：
- 技能投影至 `.claude/skills/java-maven/` 与 `.agents/skills/java-maven/`（兼容旧触发词 `trellis-maven-verify`）；
- 验证脚本投影至 `.flower/content/flower/java-maven/scripts/maven_verify.py`（业务仓 `.trellis/scripts/` 仍保持 `0 B`）；
- 后续执行 `ftl update` 时会自动随包刷新内置插件，且不再重复提示安装。

### 2. 原 `common` 6 个垂直工具无缝续管

若项目在 `0.6.x` 已启用 `aliyun-ops`、`craft-rpa`、`craft-slides`、`humanize-writing`、`open-idea`、`torrent-analyze` 中的任意技能：
- 升级过程原样保护用户改动，绝不覆盖；
- 旧名技能（如 `aliyun-dms-query` / `aliyun-sls-query`）在归档旧目录后无损迁移至 `aliyun-ops`；
- 后续可通过 `ftl skill` 或 `ftl plugin add flower/common-skills` 随时增删。

### 3. 第三方外部插件

GitHub / GitLab / 本地来源的第三方插件在 `.flower/plugins.json` 与 `.flower/plugin-lock.json` 中保持 lock-first 保留；升级后自动重放（若离线或未认证会输出非阻断告警，待联网后手动运行 `ftl plugin replay` 即可）。

---

## 五、旧命令与参数兼容对照

| `0.6.x` 用法 | `1.0.0` 行为 |
| --- | --- |
| `flower-trellis` / `ftl` / `ft` | 全部等价保留（`bin` 不抢占全局 `trellis` / `tl`） |
| `ftl update --force` | 非交互静默应用，**魔改文件仍强制归档至 `.trellis/.legacy-preserved/`** |
| `--variant <old\|0.5\|0.6>` | 保留参数解析不报错，输出弃用提示并忽略 |
| `--no-enhance` | 保留参数解析不报错，仅跳过外部插件重放 |
| `--enhance-only` | 仅重放已安装的第三方外部插件，不触碰核心模板与 `.trellis/.version` |
| `trellis-push`（升级后引导词） | 由 `ftl-push` 的 `description` 触发词无缝承接 |

---

## 六、如何手工回滚到升级前状态

- **单文件恢复**：如果某个曾经手动修改过的旧文件被归档，可直接从 `.trellis/.legacy-preserved/<原相对路径>` 取回对照合并。
- **整仓回滚**：
  - Git 托管项目可直接用 `git status` / `git checkout` / `git restore` 回退工作区变更；
  - 每次 `0.5.x` / `0.6.x` → `1.0` 首次迁移均会在项目内留存完整备份目录 `.trellis/.backup-<timestamp>/`（包含升级前的 `.trellis/`、`.claude/`、`.codex/`、`.agents/`、`.flower/`、`AGENTS.md`，受 `--backup-retention` 管控），必要时可整目录拷回并装回旧版 CLI（`npm i -g flower-trellis@0.6.14`）；常规 1.0 升级则以项目外事务快照保障异常回滚，被覆写的本地魔改受管文件统一归档于 `.trellis/.legacy-preserved/`。
