# flower-trellis

[![npm version](https://img.shields.io/npm/v/flower-trellis.svg)](https://www.npmjs.com/package/flower-trellis)
[![node](https://img.shields.io/node/v/flower-trellis.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/flower-trellis.svg)](./LICENSE)

> **100% MIT 净室自研、零原生编译、核心零 Python 依赖**的轻量高杠杆 AI 工程协作框架（面向 Claude Code 与 Codex）。

`flower-trellis`（简称 `ftl`）在 `1.0` 大版本完成了全面净室独立化，彻底移除停更的上游 `@mindfoldhq/trellis`、`node-pty` 原生 C++ 编译依赖、`postinstall` 钩子、外部 `skill-garden` 子模块，以及业务仓内 ~2.6 MB 的框架 Python 脚本。核心工作流与运行时能力全部收敛为纯 Node.js CLI 与 14 个按需懒加载的 `ftl-*` Skill，业务仓 `.trellis/scripts/` 保持 **`0 B`**。

> **从 `0.5.x` / `0.6.x` 升级？** 支持通过 `ftl self-update --yes` 或 `ftl update` 一键执行五步事务迁移与原子回滚，魔改文件自动归档至 `.trellis/.legacy-preserved/` 绝不静默丢失。详见 **[《0.5.x / 0.6.x 升级 1.0.0 指南》](./doc/migration-0.6-to-1.0.md)**。

---

## 核心特性

- **100% MIT 净室与零环境包袱**：零 `@mindfoldhq/trellis`（零 AGPL）、零 `node-pty` 原生编译、零 `package.json postinstall`、核心运行零 Python 依赖，Node.js ≥ 20.17.0 即装即用。
- **三尺度按需分层 + 动前 3~5 行轻护栏**：
  - **尺度一 · 日常改动**：改法唯一直接改；多方案或范围未对齐时，动代码前发 3~5 行人话意图预告，零文件仪式、无倒计时。
  - **尺度二 · 单任务红队门禁（写前与写后按需解耦）**：高风险改动（状态机/防重、迁移/索引、跨层协议/迁移兼容或生产代码 >150 行）按需启用——方案存在架构/数据取舍时走写前设计红队（`ftl-design` + `ftl red-team --mode design`），方案明确时用 3~5 行意图预告替代；写完后可独立触发物理只读 Diff 红队（`ftl red-team --mode diff` + 跨层实测）。
  - **尺度三 · 整版本需求拆包与自动循环**：有原始需求文档时用 `ftl-prd` 逐字保真拆包 → `ftl loop` 显式 DAG 队列推进 + 脏基线隔离 + 精确本地 `commit-only`。
- **物理只读跨端技术红队（`ftl red-team`）与持久终端通道（`ftl channel`）**：
  - 默认自动安装跨平台单二进制 `herdr-core (hc)`（Apache-2.0，支持 Linux / macOS / Windows ConPTY），后台零弹窗运行原版只读 Claude / Codex TUI，运行中随时 `ftl channel attach --last` 实时围观（`Ctrl+\` 退围观绝不杀后台）；
  - 未安装 `hc`、离线环境或传 `--headless` 时自动平滑降级为零依赖流式管道（`claude -p --output-format stream-json` / `codex exec --json` + `stdin`）；
  - 叠加轮次前后工作区 SHA-256 指纹核验（`exit 13`）与 9 种确定性 Fail-Closed 退出码。
- **活规范发现/体检（`ftl spec find` / `ftl spec lint`）与无 Python Hook（`ftl hook`）**：
  - `ftl spec find "<关键词>" [--files ...]`（别名 `route`）用纯 Node.js 按中英文意图、`index.md` 摘要、`triggers` 与 `applies_to` 精准路由项目 SOP/规范，大文档自动给出章节级行号加载计划；
  - `ftl spec lint` 纯 Node.js 巡检 `.trellis/spec/**/*.md` 的死链、死路径、体积预算（提醒 200 行/10 KB，红线 400 行/20 KB）、静态 ASCII 目录树与硬编码行号；
  - `ftl hook session-start` / `ftl hook telemetry` 取代旧版 6 个 Python Hook，彻底告别 Windows `python3 -X utf8` 兼容坑。
- **核心 vs 插件清晰分界**：核心 14 个 `ftl-*` Skill 语言无关（总预算 ≤ 140 KB）；语言专属工具（如 `flower/java-maven`）、6 个垂直工具（`flower/common-skills`）与团队 GitHub/GitLab 外部插件均按需安装、默认零灌入。

---

## 安装

```bash
# 全局安装（推荐），安装后统一使用 ftl 或 flower-trellis（全平台零冲突；ft 仅作为兼容短别名保留）
npm i -g flower-trellis

# 升级到最新稳定版
npm i -g flower-trellis@latest

# 体验 1.0 隔离预览版（next 通道，显式 opt-in，不影响 0.6.x latest/beta）
npm i -g flower-trellis@next

# 体验 beta 预发布版（显式 opt-in）
npm i -g flower-trellis@beta
```

也可免安装通过 `npx flower-trellis <命令>` 临时运行。

- **环境要求**：Node.js ≥ 20.17.0（Linux / macOS / Windows 均支持）。
- **关于 `herdr-core (hc)`**：执行 `ftl init`、`ftl update` 或首次使用 `ftl channel` / `ftl red-team` 时会自动安装 `hc`（`ftl init` / `ftl update` 支持传 `--no-install-hc` 跳过安装；`ftl red-team` 可通过 `--headless` 或 `.trellis/config.yaml` 的 `red_team.transport: headless` 走零依赖流式轨道；离线自动进入 24h 冷却并平滑降级）。
- **与旧版共存及 Windows PowerShell 说明**：`1.0` 不在 `bin` 中抢占全局 `trellis` / `tl` 命令，确保老用户全局升级零 `EEXIST` 冲突；因 Windows PowerShell 内置 `ft` = `Format-Table` 别名优先于外部命令，全平台宿主 Hook、14 个核心 `ftl-*` Skill 与文档统一使用 `ftl`（或 `flower-trellis`），`ft` 仅作兼容短别名保留。迁移完成后可按需执行 `npm uninstall -g @mindfoldhq/trellis` 清理旧上游包。

---

## 快速上手

```bash
# 1. 在项目根目录初始化 1.0 精简骨架（默认 Claude Code + Codex 双平台）
ftl init

# 非交互初始化，或仅启用单平台
ftl init -y --claude
ftl init -y --codex

# 2. 存量 0.5.x / 0.6.x 项目：先零写盘预览，再执行事务升级
ftl update --dry-run
ftl update

# 3. 路由发现项目 SOP/规范 & 巡检 .trellis/spec/ 健康度
ftl spec find "发版"
ftl spec lint

# 4. 发起一轮物理只读跨端红队审查（默认 Claude ↔ Codex 异构互审）
ftl red-team --mode diff "审查当前工作区改动与测试覆盖"

# 运行中随时实时围观（Ctrl+\ 退围观绝不杀后台）
ftl channel attach --last

# 5. 检查本机 hc / claude / codex 运行环境
ftl channel doctor
```

---

## CLI 命令一览

| 命令 | 说明 |
| --- | --- |
| `ftl [init]` | 初始化 1.0 精简工程骨架（`.trellis/workflow.md`、`.trellis/agents/red-team.md`、14 个 `ftl-*` Skill 与无 Python Hook） |
| `ftl update` | 升级受管骨架；检测到 `0.5.x` / `0.6.x` 时自动执行五步事务迁移（支持 `--dry-run`、`--force`、`--enhance-only`、`--backup-retention <n>`） |
| `ftl uninstall` | 按哈希安全卸载受管文件，保留全部用户资产（支持 `--dry-run`） |
| `ftl status \| enable \| disable` | 项目级开关：查看状态、彻底停用或恢复全部平台集成 |
| `ftl hook <session-start\|telemetry>` | 纯 Node.js 无 Python 宿主 Hook 运行时（Claude Code / Codex 共用） |
| `ftl task <new\|list\|current\|switch\|clear\|complete\|archive>` | 极简任务目录与活跃指针管理（`complete` 默认按月自动归档，不向业务仓拷脚本） |
| `ftl spec <find\|lint> [...]` | 纯 Node.js `.trellis/spec/` SOP/规范路由发现（支持中英文关键词、`--files` 与章节定位）及确定性健康体检（死链、死路径、体积预算等） |
| `ftl channel <setup\|doctor\|run\|ls\|get\|attach\|read\|send\|wait\|interrupt\|kill\|rm\|open>` | 基于 `herdr-core (hc)` 的跨平台持久终端与多 Agent 协作通道 |
| `ftl red-team [start\|status\|wait\|send\|recover\|stop] [--mode design\|diff]` | 一等公民物理只读跨端技术红队（支持异步作业与同步直跑、`hc` 后台 TUI + `headless` 双轨，9 种确定性退出码） |
| `ftl loop <start\|next\|status\|red-team\|commit\|fail\|stop>` | 极简原生显式 DAG 任务循环状态机（状态存 `.trellis/.runtime/loop/`，精确本地 `commit-only`） |
| `ftl mem <search\|recent\|sessions\|show\|note>` | 跨会话记忆检索（本地扫描 Claude / Codex 历史会话 JSONL、列出/回看清洗对话）与决策笔记 |
| `ftl plugin [add\|list\|update\|remove\|verify\|replay\|source\|auth\|search\|init\|validate]` | 可选内置插件、第三方 GitHub/GitLab/本地插件管理与作者脚手架 |
| `ftl skill` | 交互式管理主仓内置 6 个可选垂直工具技能 |
| `ftl self-check --json [--manual]` | 输出结构化更新检查 JSON（供 Hook 与 AI 自动化消费） |
| `ftl self-update --target <dir> --yes` | 受控自更新全局 CLI 并同步当前项目（支持 `--dry-run`、`--project-only`） |
| `ftl update-all --root <dir>` | 批量扫描并升级多个项目 |
| `ftl update-check <get\|set\|enable\|disable\|snooze\|skip\|reset>` | 管理 `.flower/settings.json` 中的更新检查策略与提示节流 |
| `ftl telemetry <status\|enable\|disable>` | 查询、启用或停用匿名遥测 |
| `ftl -v` / `ftl -h` | 显示版本号 / 帮助 |

**常用选项**：`--target <dir>`（指定目标项目目录）、`--claude` / `--codex`（显式指定平台）、`--backup-retention <n>`（保留最近 n 份迁移备份，默认 1，0 表示不自动清理）、`--no-update-check`、`--json`；`--install-hc` / `--no-install-hc` 适用于 `ftl init` 与 `ftl update`。

---

## 14 个核心 `ftl-*` Skill

统一渲染到已启用平台目录（`.claude/skills/` 与 `.agents/skills/`），全部按需懒加载，总预算严格控制在 **≤ 140 KB**（`workflow.md ≤ 6 KB`）：

| 分组 | Skill | 职责 |
| --- | --- | --- |
| **规范** | `ftl-spec` | 读取、初始化、覆盖精炼与 `prune` 瘦身 `.trellis/spec/`（配合 `ftl spec lint`） |
| **需求拆包与 PRD** | `ftl-prd` | 面向原始需求文档的整版本拆包、逐字保真提取 PRD 与双向原文核对修正 |
| **技术设计** | `ftl-design` | 复杂/高风险单任务的技术方案与实现计划（最简对比 + 写前砍复杂度） |
| **只读红队** | `ftl-red-team` | 直连 `ftl red-team`：写前砍过度设计，写后查全路径/跨层/并发/测试真实性/反膨胀 |
| **多端协作** | `ftl-channel` | 直连 `ftl channel`：跨窗口持久终端查看与多轮实时通信 |
| **自动循环** | `ftl-loop` | 直连 `ftl loop`：显式 DAG 队列推进、脏基线隔离、压缩续跑与本地精确提交 |
| **跨层实测** | `ftl-full-chain` | 语言无关的 UI + API + DB 跨层端到端验证与 `e2e-playbook.md` 沉淀 |
| **质量核验** | `ftl-check` | 轻量规范、单测与跨层校验 |
| **改动摘要** | `ftl-diff-brief` | 按需输出当前 `git diff` 的人话摘要 |
| **精确提交** | `ftl-push` | 按精确文件范围一次确认完成 `git commit + push`（无远端或指定时仅本地提交，兼容 `trellis-push`） |
| **破局排查** | `ftl-break-loop` | 顽固 Bug 陷入死循环时的根因分析与破局工具 |
| **跨会话记忆** | `ftl-mem` | 直连 `ftl mem` 检索历史会话决策与改动 |
| **可视化图解** | `ftl-visualize` | 生成纯离线单文件 HTML/SVG 架构/流程/状态图解 |
| **框架升级** | `ftl-update` | 口头触发单项目或批量升级 `flower-trellis` |

---

## 物理只读红队（`ftl red-team`）与终端通道（`ftl channel`）

```bash
# 写前设计红队（--hc 默认后台跑原版只读 TUI，传 --open 可自动开右侧分屏围观）
ftl red-team --mode design --file .trellis/tasks/01-demo/design.md "审查方案是否过度设计"

# 写后 diff 红队（传 --headless 强制走零依赖流式管道）
ftl red-team --mode diff --headless "核查未提交改动与测试真实性"

# 续接上一轮红队会话
ftl red-team --mode diff --resume last "已修复 P1 问题，请复审"

# 通用持久终端协作（跨窗口查看与多轮通信）
ftl channel run --bg --name reviewer --provider codex --read-only "分析当前目录结构"
ftl channel ls
ftl channel read reviewer --lines 60
ftl channel send reviewer "再检查一下超时处理" --wait
ftl channel attach reviewer --observe   # 纯只读围观，Ctrl+\ 退出不杀后台
ftl channel kill reviewer
```

**`ftl red-team` 确定性退出码（严格 Fail-Closed）**：

| 退出码 | 含义 |
| --- | --- |
| `0` | `VERDICT: PASS`（或带 `--allow-revise` 正常产出 `REVISE`） |
| `2` | `VERDICT: REVISE`（存在必须修复的 P0/P1 问题） |
| `3` | `--interactive` 已移交人工交互接管（不可作自动门禁通过） |
| `10` | 双端 Provider 均不可用或鉴权失败（绝不静默跳过） |
| `11` | 子进程崩溃 / 提前异常退出 |
| `12` | 回复为空或缺失合法 `VERDICT`（自动追问 1 次后仍无效） |
| `13` | 只读越界 / 工作区 SHA-256 指纹漂移拦截 |
| `124` | `hard_timeout` 超过总时长预算 |
| `125` | `stall_timeout` 长时间无新事件早退 |

---

## 可选插件生态（`ftl plugin`）

`1.0` 默认零灌入任何语言专属或垂直场景工具，均按需通过 `ftl plugin`（或 `ftl skill`）管理。

### 内置可选插件（随包提供，离线可用）

- **`flower/java-maven`**：大型/多模块 Maven 项目分层增量验证与只读证据复用（脚本投影至 `.flower/content/flower/java-maven/scripts/maven_verify.py`，不污染 `.trellis/scripts/`）。
- **`flower/common-skills`**：原 6 个垂直工具（`aliyun-ops`、`craft-rpa`、`craft-slides`、`humanize-writing`、`open-idea`、`torrent-analyze`），也可通过 `ftl skill` 按单个技能启停。
- **`flower/flower-plugin-author`**：插件作者脚手架与清单规范指南。

### 插件命令面

```bash
# 查看项目已安装 Plugin、安装/更新/移除/校验
flower-trellis plugin list --target .
flower-trellis plugin add flower/java-maven --target .
flower-trellis plugin update flower/java-maven --target .
flower-trellis plugin remove flower/java-maven --target .
flower-trellis plugin verify --target .

# 管理第三方来源、认证与检索（支持 GitHub / GitLab / 本地路径）
flower-trellis plugin source list
flower-trellis plugin source add <source-id> --type gitlab --host <host> --project <group/repo>
flower-trellis plugin auth login <source-id>
flower-trellis plugin search <keyword> --source <source-id>

# 插件作者脚手架与 CI 校验
flower-trellis plugin init --id rd-guide/example --name "示例规范" --version 1.0.0 --profile standard --non-interactive
flower-trellis plugin validate .flower-plugin --subject plugin --json
```

**外部插件安全边界**：

- `plugin add` 支持自动识别 Flower、Codex、Claude Code 与 Skill-only 仓库格式，并在项目 `.flower/plugin-lock.json` 中记录精确版本与内容树 SHA-256 摘要，升级时保持 lock-first 可重放。
- 对于第三方仓库中的 `hooks、agents、MCP` 等可执行扩展，当前版本只展示兼容性诊断，不会执行。
- 独立的 `plugin add` 仅安装目标插件并写入 `.flower/plugin-lock.json`，不会隐式安装 `skill-garden` 或覆盖核心工作流模板。

---

## 匿名遥测说明

默认启用轻量匿名安装与使用遥测：远程版本检查及 `init` / `update` / `self-update` / `plugin add` 完成后记录操作终态与耗时口径，并在 Claude Code / Codex 会话启动时通过 `ftl hook telemetry` 记录 UTC 每日活动。帮助、预览（`--dry-run`）与交互菜单不计操作。

- **采集范围**：随机安装/事件 ID、观测时间、OS/架构、AI 平台、Flower 版本、操作结果与有限错误分类，以及可选的开发者名称（优先取 `.trellis/.developer`，其次 Git `user.name`，可为空）。
- **严格不采集**：提示词、对话正文、session ID、错误原文、命令参数、外部插件 ID、Git 邮箱、MAC、主机名、系统用户名、项目路径或仓库地址。
- **可控与退出**：事件落盘用户配置目录 `telemetry-v2/`，后台独立进程异步发送、绝不阻塞主命令；随时可通过 `ftl telemetry status` 查看、`ftl telemetry disable` 永久停用并清空待发队列，或设 `FLOWER_NO_TELEMETRY=1` 临时关闭且零落盘。

---

## 开发与发布

```bash
# 安装依赖（零原生 C++ 编译、零 postinstall）
npm install

# 运行完整测试套件（含 430+ JS 回归、MIT 许可证与零上游门禁、1.0 体积预算门禁）
npm test

# 单独运行门禁检查
npm run check:licenses
npm run check:budget

# 本地试跑 CLI（勿直接对非预期目录写盘，推荐用临时目录）
node bin/flower-trellis.js init -y --target /tmp/ft-demo
```

**发布流程**（本地把关 + GitHub Actions OIDC Trusted Publishing）：

```bash
# 预览版本与 CHANGELOG（零写盘）
npm run release:dry -- --release-as 1.0.0-next.2   # 隔离 next 通道预览
npm run release:dry -- --prerelease beta           # beta 预发布预览
npm run release:stable:dry                         # 稳定版预览

# 定版、生成 CHANGELOG 与 package.json.flowerReleaseNotes 并打 tag
npm run release -- --release-as 1.0.0-next.2       # 仅推送 --tag next
npm run release -- --prerelease beta               # 推送 --tag beta
npm run release:stable                             # 推送 --tag latest

# 核对 diff 后推送分支与 tag，触发 .github/workflows/release.yml 自动发布至 npm
git push --follow-tags origin <branch>
```

---

## 许可证

[MIT](./LICENSE)
