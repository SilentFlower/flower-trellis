# flower-trellis 1.0 独立化与瘦身 Roadmap

> **历史设计文档说明**：本文记录 1.0 演进阶段的规划与取舍背景（部分早期草案命名如 `ft-plan` 后续已收口为 `ft-prd` 等）。**现行有效的工作流规则、CLI 命令面与模块不变量请以 [`.trellis/workflow.md`](./.trellis/workflow.md)、[`README.md`](./README.md) 及 [`.trellis/spec/`](./.trellis/spec/flower-trellis/index.md) 为准。**

> **核心目标**：彻底解除对已停更上游 `@mindfoldhq/trellis` 的依赖，将 `flower-trellis` 升级为 **100% MIT 净室自研、零原生 C++ 编译依赖、核心零 Python 依赖、轻量高杠杆** 的 AI 工程协作框架；同时硬性保证所有 `0.5.x` / `0.6.x` 存量项目可通过 `ft self-update` / `ft update` **一键无损平滑升级且支持原子回滚**。

---

## 一、为什么要做 1.0 大版本独立？

截至 `0.6.14`，继续以“给上游 Trellis 叠补丁”的方式演进已经遇到结构性瓶颈：

1. **上游已停更，套壳成本远高于收益**：为了封装停更的上游，仓库背负了 **49 个 `0.6` 覆盖补丁**、**91 KB `conflicts.json`**、两套重叠的模板更新逻辑（上游 `trellis update` + Flower `replayPlugins`），以及屏蔽上游横幅/升级提示、强同步全局上游 CLI 的大量胶水代码。
2. **许可证边界风险**：上游 `@mindfoldhq/trellis` 采用 `AGPL-3.0-only`，而 `flower-trellis` 采用 `MIT`。彻底脱离上游并通过净室自研（clean-room rewrite）替代其核心运行时，可彻底消除协议传递隐患。
3. **重型流程与脚本膨胀已不适配前沿模型**：`0.5` / `0.6` 为约束早期模型堆出的 **60 KB `workflow.md`（11 种伪状态）**、**24 个 `trellis-*` Skill（含 `meta` 128 KB、`route` 62 KB、`check-all` 56 KB 等巨型单体）**、**~2.6 MB `.trellis/scripts/` Python 脚本** 与 **100s/200s 倒计时确认**，对当今前沿模型反而成了上下文噪音和执行阻力（主力仓 `flower-loop` 甚至被迫写明“默认跳过 Trellis 建任务、Brief、路由、Check-All、Push 模板与倒计时”）。
4. **真正的质量短板变了**：前沿模型不需要 60 KB 流程文档提醒基础动作，真正需要防的是**单模型自写自审时的过度防御、复杂度膨胀、并发/状态机漏口、以及缺乏跨层实测**。这靠 **「活规范（`ft-spec`）+ 写前砍方案 + 物理只读红队（`ft-red-team`）+ 跨层全链路实测（`ft-full-chain`）」** 才能真正兜住。

---

## 二、1.0 核心哲学、分界原则与量化目标

### 1. 设计哲学：三尺度按需分层 + 动前 3~5 行轻护栏
- **尺度一 · 日常改动模式（零文件仪式，但绝不闷头瞎改）**：
  - **改法唯一、一眼见底的微改**（改明确文案、修已知拼写、补明确单测）：读相关 `.trellis/spec/` → **直接改** → 跑测试 → 提交，零废话。
  - **存在多种改法或范围未对齐的普通改动**：**动第一行代码前，先在对话里发 3~5 行人话意图预告**（改哪几个文件、打算怎么改、为何不选别的方案、影响范围），待确认后再动手（除非用户明确说“直接改不用问”或启动了 `ft loop`）；不建文件、不建 Task、无倒计时。
- **尺度二 · 单任务 + 双红队门禁（高风险阈值：状态机/防重、新迁移/索引、生产代码 >150 行、跨层协议）**：
  1. **写前闸口（`ft-design` + `ft red-team --mode design`）**：动代码前对比“最简方案 vs 完整方案”，由只读红队砍掉过度防御与无谓新表/新索引。
  2. **写后闸口（`ft red-team --mode diff` + 实测）**：由物理只读红队（优先 Claude ↔ Codex 异构互审，对端不可用时自动降级同厂商全新独立只读上下文，最多 2 轮收敛）排查全路径对齐、跨层协议一致、并发切号超时竞态与测试真实性。
- **尺度三 · 整版本规划与自动批跑闭环（显式触发，零日常侵入）**：
  - `ft-plan`（需求拆包 + 逐字保真 PRD + 双向原文核对修正）→ `ft loop`（原生 CLI 自动推进任务队列、显式 DAG、脏基线隔离、单项过红队与 `ft-full-chain` 跨层实测）→ **精确本地 `commit-only` 即自动终点**（严禁自动 push / 发版 / deploy）。

### 2. 核心 vs 插件清晰分界
- **默认核心（`ft-*` 命名空间，14 个按需懒加载 Skill）**：一切**语言无关、技术栈无关**的通用 AI 工程协作、版本规划、自动循环、跨层实测与可视化图解能力；框架逻辑全部收进 `ft` CLI，业务仓零脚本包袱。
- **可选插件（默认零灌入，按需 `ft plugin add`）**：强绑定特定语言/构建工具（如 `flower/java-maven`）或特定垂直场景工具（如 `aliyun-ops`、`craft-rpa`、`craft-slides` 等原 `common` 技能）及第三方 GitHub/GitLab 外部 Plugin。

### 3. 量化瘦身对比（`0.6.14` 现状 → `1.0.0` 目标）

| 维度 | `0.6.14` 现状 | `1.0.0` 目标 |
| --- | --- | --- |
| 上游 `@mindfoldhq/trellis` 依赖 | 强依赖（`AGPL-3.0-only`） | **0 依赖（100% MIT 净室自研）** |
| 原生 C++ 编译依赖 | 依赖 `node-pty` | **0 原生依赖（纯 Node.js + `@inquirer/prompts`）** |
| 核心运行 Python 依赖 | Hook 与 `.trellis/scripts/` 强依赖 Python 3 | **0 Python 依赖（Hook / Task / Loop 全部内置 `ft` CLI）** |
| 上游覆盖补丁与双仓同步 | 49 个 `patch.json` + 91 KB `conflicts.json` + `vendor/skill-garden` 子模块 | **0 补丁 · 单仓单一真相源（彻底移除 `skill-garden`）** |
| 默认落盘 `.trellis/scripts/` | ~2.6 MB（含 `auto_loop` 189K、`maven_verify` 124K 等 20+ `.py`） | **`0 KB`（业务仓不再拷贝框架 Python 脚本）** |
| 默认核心 Skill | 24 个 `trellis-*`（~600 KB，含 128K `meta` 等巨型单体） | **14 个 `ft-*` 按需核心（总计 ≤ 140 KB）** |
| `.trellis/workflow.md` | ~60 KB / 11 种伪状态 + 倒计时确认 | **≤ 6 KB / 3 尺度按需分层** |
| 一等公民平台 | 22 个平台模板（多为无人维护） | **Claude Code + Codex 一等公民**（保留极简平台扩展表） |

---

## 三、1.0 目标架构（复用底座 + 6 大自研核心 + 可选插件生态）

### 复用并解耦既有高质量底座
- `src/plugin/`（Plugin Runtime、`ProjectStore`、GitHub/GitLab 来源、锁文件与树哈希完整性校验）
- `src/lib/update-transaction.js`（原子快照与失败回滚 — **M1 须先剥离其对 `@mindfoldhq/trellis/dist/` 的直接 import**）
- `src/lib/update-backups.js`（备份轮转）
- `src/lib/config-preserver.js`（`.trellis/config.yaml` 用户配置保留合并）
- `src/lib/self-check.js` / `update-check.js` / `src/commands/self-update.js` / `update-all.js`
- `src/lib/telemetry*.js`（匿名遥测 v2）

### 6 大净室自研 / 重构核心模块

#### Core 1：自有模板渲染与三方哈希同步引擎（`src/core/sync/`）
- 取代上游 `trellis init / update / uninstall` 以及 `patch-engine.js`、`trellis-runner.js`、`global-trellis-sync.js`。
- **单一真相源模板**：`templates/` 直接存放最终形态文件，按已启用平台（默认 Claude Code + Codex）一次性渲染。
- **三方哈希合并**：继续使用 `.trellis/.template-hashes.json` 记录托管文件 SHA-256——未改过的静默升级，用户改过的自动保护不覆盖，废弃旧资产按冻结清单安全退场。
- **项目级开关（`status / enable / disable`）极简化**：仅面向自有配置结构，取代 61 KB 的 `trellis-control.js`。

#### Core 2：极简核心工作流骨架与 14 个 `ft-*` Skill（`templates/`）
- **保留与精简项目资产**：
  - `.trellis/spec/`（按包/分层组织的活规范体系，含 `guides/e2e-playbook.md`，升级零触碰）
  - `.trellis/tasks/`（跨天大需求/版本包按需创建，仅保留轻量的 `prd.md` / `design.md` / `check.jsonl`，彻底删除 98 KB `task_lifecycle.py` 重型状态机）
  - `.trellis/agents/red-team.md`（共享纯粹技术红队角色卡片）
  - `.trellis/config.yaml`（精简配置：`packages`、`red_team`、`channel`、`session_auto_commit`）
- **统一采用 `ft-*` 前缀（防宿主与用户 Skill 撞名、品牌独立、与旧 `trellis-*` 升级零路径冲突）**；同步渲染至 `.claude/skills/` 与 `.agents/skills/`：

| 分组 | 1.0 Skill 名称 | 来源与瘦身目标 | 职责一句话 |
| --- | --- | --- | --- |
| **规范** | `ft-spec` | 合 `before-dev` + `update-spec` + `spec-bootstrap`（~10 KB） | 读取、初始化、精炼更新（先下沉程序/再覆盖/禁追加）与 `prune` 瘦身清理 `.trellis/spec/`（配合 `ft spec lint` 扫死路径/超预算/目录树味，把可机械检查的规则下沉进项目自身测试或 Linter 并删掉文档段落） |
| **需求与规划** | `ft-plan` | **3 合 1**：`plan-version` + `extract-prd` + `verify-task`（64.3K → ~12 KB） | 统一需求侧真源：① 拆包与逐字保真提取 PRD；② 对照原文双向核对与批量修正（大版本可借 `ft channel` 交叉扫，与红队职责完全正交） |
| **技术设计** | `ft-design` | 替 `brainstorm`（~8 KB） | 复杂/高风险单任务方案设计、最简方案对比与写前砍复杂度 |
| **只读红队** | `ft-red-team` | 1.0 核心新增（~8 KB） | 纯粹技术工程红队：写前砍过度设计/新表，写后查全路径/跨层/并发/测试真实性；直连 `ft red-team` |
| **多 Agent 协作** | `ft-channel` | 原 `trellis-channel` 瘦身（53.1K → ~10 KB） | 对接纯 Node.js `ft channel`，去掉 forum 看板与上游历史包袱 |
| **自动任务循环** | `ft-loop` | 原 `trellis-auto-loop` 瘦身（18.8K → ~8 KB，0K 脚本） | 对接 CLI 内置 `ft loop`；显式 DAG、脏基线隔离、红队实测、本地 `commit-only` 与压缩续跑 |
| **跨层实测** | `ft-full-chain` | 原 `trellis-run-full-chain` 瘦身（18.8K → ~10 KB，0K 脚本） | 语言无关的 UI + API + DB 跨层端到端验证，自动沉淀 `.trellis/spec/guides/e2e-playbook.md`、工具降级与回滚 |
| **质量核验** | `ft-check` | 替 `check` + `check-all`（~8 KB） | 轻量规范/单测/跨层校验，剥离 56K 重型路由与倒计时耦合 |
| **改动摘要** | `ft-diff-brief` | 原 `trellis-diff-brief` 保留（3.4 KB） | 按需解读当前 git diff，“这轮改了啥”人话摘要 |
| **精确提交** | `ft-push` | 原 `trellis-push` 瘦身（43.2K → ~6 KB） | 按精确文件范围提交（description 保留 `trellis-push` 触发词以无缝承接 `0.6.14` 首次 `self-update` 提示） |
| **死循环破局** | `ft-break-loop` | 原 `trellis-break-loop` 保留（6.8 KB） | 修顽固 Bug 陷入死循环时的根因分析与破局工具 |
| **跨会话记忆** | `ft-mem` | 原 `session-insight` 瘦身（18.5K → ~6 KB） | 直连净室自研 `ft mem`，跨会话检索历史决策与改动 |
| **可视化图解** | `ft-visualize` | 原 `trellis-visualize` 保留（~20 KB） | 离线单文件 HTML/SVG 架构/流程/状态图解（内置模板，零外链零 JS） |
| **框架自升级** | `ft-update` | 原 `trellis-flower-update` 保留（~6 KB） | 口头触发单项目或批量升级 `flower-trellis` |

- **坚决砍掉（彻底退出历史舞台）**：
  - `trellis-meta`（128 KB）、`trellis-route`（62 KB）、`trellis-task-brief`（13.8 KB）、`trellis-create-command`（12.9 KB）、`trellis-release`（11 KB，名实不符的手工上线单）、`trellis-check-all` 重型躯壳（56 KB）、旧 4 个 Subagent（`.claude/agents/trellis-*.md` / `.codex/agents/trellis-*.toml`）以及全套倒计时确认与状态面包屑 Hook。

#### Core 3：无 Python 轻运行时 `ft hook`、`ft task` 与 `ft spec lint`（`src/core/runtime/`）
- 用纯 Node.js CLI 命令取代目标仓里全部 `.trellis/scripts/*.py` 和多段 Python Hook，同时提供通用的 Spec 健康体检能力：
  - `ft hook session-start`：合并原连跑 3 遍的 `flower_session_start.py` + `flower_update_hook.py`（轻量输出工作区状态、活跃任务与异步更新提示）；
  - `ft hook telemetry`（按需异步，极低开销）；
  - `ft task <new|list|current|complete>`：极简任务目录与状态管理，不拷 `task.py` / `task_lifecycle.py` 到业务仓；
  - `ft spec lint [--json]`（~150~200 行纯 Node.js，零外部依赖）：确定性巡检 `.trellis/spec/**/*.md` 的四大腐烂信号——① **死路径/断链**（反引号代码路径与相对 Markdown 链接指向不存在文件）、② **体积预算**（单文件提醒线 **200 行 / 10 KB**、红线 **400 行 / 20 KB**）、③ **高腐烂特征味**（静态 ASCII 目录树 `├──`/`└──`、硬编码行号 `:123-145` 等可实时查代码或程序化的内容）、④ **作用域漂移**（可选 frontmatter `applies_to` 对应代码目录已删或长期失同步）；不硬编码特定语言业务 Lint，具体业务规则由 `ft-spec` 下沉至项目自身单测/Linter 后删除对应文档段落。
- `.claude/settings.json` 与 `.codex/hooks.json` 只需挂 1~2 条 `ft hook ...` 命令，**业务项目 `.trellis/scripts/` 直接归零（0 KB）**，彻底消除 Windows `python3 -X utf8` 兼容坑，且全局升级 `ft` 即刻生效无需脏化业务仓 git diff。

#### Core 4：净室自研 `ft channel` 与一等公民 `ft red-team`（`src/core/channel/`）
- **纯 Node.js 零原生编译**：基于 `node:child_process` + `events.jsonl` 追加日志 + 独立 `<worker>.stderr.log`，零 `node-pty`，提供 `create / spawn / send / wait / status / watch / messages / logs / interrupt / kill / list / prune` 与 `--ephemeral` 临时频道；保留 OOM 守卫（`idle_timeout`、`max_live_workers`）、`--file` / `--jsonl` 上下文沙箱加载，以及跨平台进程树回收（Linux/macOS `-pgid` + Windows `taskkill /T /F`）与父进程退出连带清理。
- **双 Provider 适配层与物理级 `--read-only`**：
  - `codex` adapter：封装 `codex exec --json` / `resume`，`--read-only` 映射 `--sandbox read-only`；
  - `claude` adapter：封装 `claude -p --output-format stream-json` / `--resume`，`--read-only` 映射只读工具白名单；叠加审查前后 `git status` 指纹核对。
- **一等公民命令 `ft red-team`**：
  - 读取 `.trellis/config.yaml` 的 `red_team.by_host.<host>`，解析主选/降级 provider 与 model（支持 `--provider`、`--model` 当次覆写，空模型继承目标 CLI 默认）；
  - 优先异构（Claude ↔ Codex）→ 对端不可用自动降级同厂商全新独立只读上下文 → 多轮复用同一 worker（支持显式 `--resume <session-id>` 续接空闲历史会话记忆）→ 结束后自动 `kill` 回收。
- **人机双视角可观测性与窗口复用（执行与展示彻底解耦，禁止劫持活跃 TUI 窗口）**：
  - **人类视角**：`ft red-team` / `ft channel wait --stream` 默认实时内联输出精简进度流（启动、只读工具、读到的文件、流式摘要与耗时）；提供 `ft channel watch <id>` 独立只读观察台，支持 `--open-window`（`tmux split-window` / Windows Terminal `wt.exe split-pane`，无 GUI 静默降级）以及 **`ft channel watch --follow-latest`** 常驻单一监控分屏自动跟播最新频道，关窗不影响后台执行。
  - **主 Agent 视角**：提供非阻塞 `ft channel status <id> --json`（双 PID 探活、`state`、`current_tool`、`idle_seconds`、`chars_streamed`、`stderr_tail`）、`wait --heartbeat 30s` 轻量心跳汇报、以及运行中 `ft channel interrupt <id>` 纠偏。
- **双超时与 Fail-Closed 异常处理契约**：
  - 区分 **`stall_timeout`（默认 120s 零新事件，`exit 125`）** 与 **`hard_timeout`（总上限默认 10m，`exit 124`）**，活着但不吐字（MCP 卡启动 / 工具挂死）立刻早退并附 `current_tool` 与 `stderr_tail`；
  - 确定性退出码与兜底：对端不可用/鉴权失败自动降级（双端全不可用返 `exit 10`，绝不静默跳过红队）；429/网络抖动退避重试 1 次后切降级端；崩溃/幽灵 PID 在 `status`/`list` 时自动探活清理（`exit 11`）；空回复或缺失 `VERDICT` 自动追问 1 次，仍非法按 `exit 12` 阻断（绝不当 `PASS` 放行）；只读越界或工作区指纹漂移按 `exit 13` 阻断告警。

#### Core 5：极简原生自动任务循环 `ft loop`（`src/core/loop/`）
- **严禁 1:1 复刻原 4,485 行 `auto_loop.py`**；按 `1.0` 精简模型净室重写为 **~400~600 行极简状态机**（状态存 `.trellis/.runtime/loop/`）：
  - 保留高价值核心：显式任务队列、`--depends-on` 显式 DAG、启动前捕获脏基线隔离（owned dirty vs protected）、Open Questions 全收敛门禁、单项失败只阻塞下游不拖累独立项、修复预算上限、单项触发模式二红队与实测、精确本地 `commit-only` 自动终态、以及上下文压缩恢复后 `ft loop next` 精确续跑；
  - 彻底抛弃 0.6 时代的 `trellis-route` 选模、`brief.md` 刷新、`pre_check_state`、复杂 manifest revision 与旧 schema 1 兼容包袱。

#### Core 6：净室自研轻量 `ft mem`（`src/core/mem/`）
- 扫描 `~/.claude/projects/` 与 `~/.codex/sessions/` 会话 JSONL，提供关键字/日期/项目过滤检索与摘要输出，完全独立于上游。

### 可选插件生态（默认零灌入，单仓内置 + 外部远端，彻底移除 `skill-garden`）
- **彻底移除 `skill-garden` 子模块与双仓同步链**：删除 `.gitmodules`、`vendor/skill-garden`、`scripts/sync-enhancements.mjs`、`enhancements/` 与 `src/builtin-plugins/skill-garden/`（64 KB 胶水层）；`flower-trellis` 单仓即唯一真源，不再双仓双推。
- **主仓内置可选插件（按需 `ft plugin add` / `ft skill`，默认零灌入）**：
  - `flower/java-maven`：收纳原 `trellis-maven-verify`（17.9 KB）与 `maven_verify.py`（124 KB），仅 Java 多模块仓按需装。
  - `flower/flower-plugin-author`：内置插件脚手架与清单校验工具。
  - 原 `common` 6 个垂直工具（直接并入 `flower-trellis` 主仓随包按需启用）：`aliyun-ops`、`craft-rpa`、`craft-slides`、`humanize-writing`、`open-idea`、`torrent-analyze`。
- **第三方外部 Plugin（GitHub / GitLab 来源）**：保留锁文件与树哈希校验，升级自动重放。

---

## 四、`0.5.x` / `0.6.x` → `1.0.0` 平滑升级与回滚契约（硬约束）

### 1. CLI 自升级链（零桥接版直升）
- `0.6.14` 的 `src/lib/update-check.js` 原生按 `(major, minor, patch)` 比较版本号，`0.6.14 < 1.0.0` 可直接被老版 `self-check` 识别。
- 老用户执行 `ft self-update --yes` 时，会先执行 `npm i -g flower-trellis@1.0.0 --prefer-online`，随后由 `1.0.0` 接管执行 `flower-trellis update --target <dir> --no-update-check --force`。
- `1.0.0` 移除 `postinstall` 同步全局 `@mindfoldhq/trellis` 逻辑；**且禁止在 `package.json` 的 `bin` 中声明 `trellis`**（避免与本机残留 `@mindfoldhq/trellis` 触发 `npm EEXIST` 安装失败），升级报告中提示用户可按需执行 `npm uninstall -g @mindfoldhq/trellis`。

### 2. 存量项目 5 步事务迁移（基于解耦后的 `update-transaction.js`）

当 `1.0.0` 的 `ft update` 检测到项目 `.trellis/.version` 为 `0.5.x` / `0.6.x`（或存在旧 `flower/skill-garden` lock）时，执行确定性迁移：

1. **全量事务快照**：对 `.trellis/`、`.claude/`、`.codex/`、`.agents/`、`.flower/`、`AGENTS.md`、`.mcp.json` 创建回滚快照与时间戳备份（遵循 `--backup-retention`）。任一步骤异常即触发原子回滚，确保零半升级脏态。
2. **用户资产神圣白名单（绝对零触碰）**：
   - `.trellis/spec/**`（含 `guides/e2e-playbook.md`）、`.trellis/tasks/**`、`.trellis/workspace/**`、`.trellis/.developer`；
   - 所有项目自定义 Skill 与 Agent（如 `flower-loop`、`agent-cc*`、`agent-agy*`、`trellis-red-team` 等不在旧托管清单内的路径）；
   - 所有第三方外部 Plugin（GitHub / GitLab 来源）与锁记录；
   - `.trellis/config.yaml` 中的用户配置段（`packages`、`red_team`、`channel`、`session_auto_commit` 等，经 `config-preserver` 无损合并）。
3. **旧托管垃圾按「冻结清单 + 哈希核对」安全退场（含旧 Skill、旧 Agent、旧 Hook 与旧 `.trellis/scripts/`）**：
   - 对照 M0 冻结的 `0.5` / `0.6` 托管清单与项目内 `.trellis/.template-hashes.json`：
     - **哈希未修改（纯旧托管文件）**：自动删除（旧 `trellis-*` Skill、旧 `.claude/agents/trellis-*.md` & `.codex/agents/trellis-*.toml`、旧 `.claude/hooks/*.py` & `.codex/hooks/*.py`、以及 `.trellis/scripts/` 下全部未改旧 Python 脚本）；
     - **哈希已修改（用户手动定制过）**：**即使传入 `--force` 也严禁静默删除或覆盖**，原子移至 `.trellis/.legacy-preserved/<原相对路径>` 并在升级报告中逐项列明；
     - **语言专属能力引导**：若检测到项目曾用 `trellis-maven-verify`（或存在 `pom.xml`），在升级报告中给出 `ft plugin add flower/java-maven` 一键装回命令。
   - **宿主 Hook 精准摘除与替换**：在 `.claude/settings.json`、`.codex/hooks.json`、`.codex/config.toml` 中，按旧 Flower/Trellis 标记精准移除已废弃的 `confirmation-hooks`、`inject-workflow-state`、`inject-subagent-context`、`flower_session_start.py`、`flower_update_hook.py`、`flower_telemetry_hook.py`，写入极简 `ft hook ...` 条目，完整保留用户自配的其它 Hook 与设置。
4. **写入 `1.0` 精简骨架并落盘新基线**：
   - 写入精简 `.trellis/workflow.md`（≤6 KB，含动前 3~5 行意图对齐轻护栏）、`.trellis/agents/red-team.md`、14 个 `ft-*` 核心 Skill（同步至已启用平台），**不向 `.trellis/scripts/` 写入任何框架脚本**；
   - 更新 `.trellis/.template-hashes.json` 与 `.trellis/.version = 1.0.0`；自动清理 `.flower/plugin-lock.json` / `.flower/plugins.json` 中已退役的旧 `flower/skill-garden` 锁项；
   - 已启用的原 `common` 垂直工具（如 `aliyun-ops`、`craft-rpa` 等）无缝切到 1.0 主仓内置可选插件源继续保留刷新；外部第三方插件继续按现有 `replayPlugins` 重放。
5. **`--dry-run` 三栏透明预览**：
   - `ft update --dry-run` 零写盘，清晰输出三张清单：**【新增 / 更新】**、**【自动清理】**、**【原样保留 / 移入 `.legacy-preserved/` 映射】**。

### 3. 命令与 Flag 兼容策略

| 旧用法（`0.6.x`） | `1.0.0` 行为 |
| --- | --- |
| `flower-trellis` / `ftl` / `ft` | 全部等价保留（**不在 `bin` 中抢占 `trellis`**） |
| `ft init` / `ft update` / `ft uninstall` / `ft status` / `ft enable` / `ft disable` | 全部保留，底层切换为自有同步引擎 |
| `ft self-check` / `ft self-update` / `ft update-all` / `ft plugin` / `ft telemetry` | 全部保留，JSON 输出契约向后兼容 |
| `ft channel` / `ft red-team` / `ft loop` / `ft mem` / `ft hook` / `ft task` / `ft spec` | 全部由 1.0 纯 Node.js 净室自研核心直接提供 |
| `--force`（含 `0.6.14` `self-update` 自动透传） | 非交互静默应用，**仍严格执行哈希核对并将魔改文件移入 `.legacy-preserved/`**，绝不静默删用户修改 |
| `--variant <old\|0.5\|0.6>` / `--no-enhance` / `--enhance-only` | 保留参数解析不报错，输出清晰弃用提示并按安全语义处理（`--enhance-only` 等价仅重放外部插件） |

---

## 五、分阶段里程碑与验收门禁（消除先拆后造）

### M0：基线冻结与兼容清单锁定（前置准备，不改功能）
- **交付物**：
  1. 导出并冻结 `0.5.x` / `0.6.14` 全部已知托管文件路径与默认哈希清单（**覆盖旧 Skill、旧 4 个 Subagent、旧 Python Hook 及旧 `.trellis/scripts/` 全部文件**）；
  2. 录制真实的 `0.6.14` 项目目录快照作为自动化回归 fixture（含 Claude + Codex 双平台、自定义 Skill/Agent、用户修改过的旧托管文件、外部 Plugin、自定义 `.claude/settings.json` Hook、`.trellis/spec/guides/e2e-playbook.md`）；
  3. 明确 `src/` 内保留模块、待解耦上游 import 模块与待删除模块三张清单。
- **验收门禁**：fixture 可离线复现 `0.6.14` 完整项目态；零破坏现有 `0.6.14` 测试套件。

### M1（内部底座里程碑，不发半残公开版）：解耦上游 import + `src/core/sync/` + `ft hook`/`ft task`/`ft spec lint` + 5 步迁移器
- **交付物**：
  1. 剥离 `update-transaction.js`、`versions.js`、`trellis-control.js` 对 `@mindfoldhq/trellis/dist/` 的全部直接 import，并扩展 `config-preserver.js` 保留键；
  2. 实现 `src/core/sync/` 自有模板渲染与三方哈希同步引擎，接管 `init` / `update` / `uninstall` / `status` / `enable` / `disable`；
  3. 实现 `src/core/runtime/`（`ft hook session-start` / `ft hook telemetry` / `ft task` / `ft spec lint`），验证 Claude Code / Codex 双端 Hook 零 Python 跑通及 Spec 死路径/超预算/腐烂味/漂移扫描；
  4. 实现 `0.5.x` / `0.6.x` → `1.0.0` 的 5 步事务迁移器、`--dry-run` 三栏预览、`--force` 魔改安全归档（`.legacy-preserved/`）、旧 Agent/Hook 精准清理与注错原子回滚。
- **验收门禁**：全量 `0.6.14 → 1.0` 迁移、幂等重跑、魔改归档、注错回滚、卸载干净回归测试离线全绿。

### M2a（`1.0.0-alpha.1`：首个可完整跑通的去上游版本）：`ft channel` + `ft red-team` + `ft mem` + 14 个 `ft-*` Skill
- **交付物**：
  1. 净室实现 `src/core/channel/`（纯 Node.js `events.jsonl` 运行时 + `claude`/`codex` 双 adapter + 物理 `--read-only` + OOM 守卫 + 跨平台进程树回收）与一等公民 `ft red-team`；
  2. 净室实现 `src/core/mem/` 轻量跨会话检索；
  3. 落地精简 `templates/`（≤6 KB `workflow.md`、`.trellis/agents/red-team.md`、14 个 `ft-*` 核心 Skill，其中 `ft-push` 兼容 `trellis-push` 触发词，业务仓 `.trellis/scripts/` 归零）；
  4. **从 `package.json` 彻底移除 `@mindfoldhq/trellis` 与 `node-pty`**，彻底移除 `.gitmodules`、`vendor/skill-garden`、`scripts/sync-enhancements.mjs`、`src/builtin-plugins/skill-garden/`、49 个 `patch.json`、`conflicts.json`、`enhancements/{old,0.5,0.6}`、`patch-engine.js`、`trellis-runner.js`、`global-trellis-sync.js`、`legacy-confirmation-*` 与核心 Python 脚本；将原 6 个 `common` 垂直工具直接并入主仓可选插件目录。
- **验收门禁**：
  - `package.json` 与 `package-lock.json` 中 `@mindfoldhq/trellis`、`@mindfoldhq/trellis-core`、`node-pty` 全部清零，CI license 扫描零 `AGPL`、`npm ci` 零 C++ 编译；
  - 离线替身测试覆盖：`claude ↔ codex` 互审、对端缺失自动降级同厂商、`--read-only` 拦截写操作与工作区指纹核对、`--model` 覆写、`--resume` 多轮/历史会话续接、`status --json` 心跳探活、`watch --follow-latest` 事件流、幽灵 PID 自清理、`stall_timeout`（`exit 125`）、`hard_timeout`（`exit 124`）、空/非法 `VERDICT` 追问阻断（`exit 12`）与跨平台进程树 `kill` 回收。

### M2b（`1.0.0-alpha.2`）：极简原生 `ft loop`
- **交付物**：
  1. 在 `src/core/loop/` 实现精炼版 `ft loop`（目标 ~400~600 行纯 Node.js）：显式任务队列、DAG 依赖、脏基线隔离、Open Questions 门禁、单项失败仅阻塞下游、修复预算上限、单项衔接 `ft red-team` 与实测、精确本地 `commit-only` 终态与 `.trellis/.runtime/loop/` 断点续跑；
  2. 对接 `ft-loop` Skill 并完成离线端到端回归（含压缩续跑、脏文件保护、DAG 阻塞传播测试）。
- **验收门禁**：零拷贝任何脚本进业务仓，队列批跑与异常恢复全覆盖通过。

### M3（`1.0.0-beta.1`）：技术栈插件化 + 真实仓库狗食验证
- **交付物**：
  1. 将 `flower/java-maven` 封装为官方可选插件，验证 `0.6.x` Java 仓升级提示与装回流程；
  2. 发布 `flower-trellis@1.0.0-beta.1` 并在 `vibecoding-bench` 等主力仓库实测真实 `0.6.14 → 1.0.0-beta.1` 升级（先 `--dry-run` 再 `ft self-update --yes`），连续 1~2 周实战验证日常直改、红队门禁、`ft-plan`、`ft-loop` 与 `ft-full-chain`。
- **验收门禁（黄金标准）**：
  - `vibecoding-bench` 升级零资产丢失、`.trellis/spec/`（含 `e2e-playbook.md`）与 `flower-loop` 完整保留、`.trellis/scripts/` 归零、项目框架体积缩减 ≥75%；
  - `flower-loop` 可自然复用 `1.0` 的 `ft-spec` + `ft-red-team` + `ft-channel`，不再需要写“默认跳过 Trellis 全套流程”的绕路声明。

### M4（`1.0.0` 正式发布）
- **交付物**：
  1. 重写 `README.md`、`CHANGELOG.md` 与《`0.6.x` 升级 `1.0.0` 指南》；
  2. 冻结 `0.6.x` 维护分支（仅做必要安全修复），正式发布 `flower-trellis@1.0.0` 至 npm `latest`。
- **验收门禁**：全新项目 `ft init`、存量 `0.6.14` 项目 `ft self-update --yes`、批量 `ft update-all` 在 Linux / macOS / Windows 均实测通过。

---

## 六、已查明的升级硬坑与防踩清单（代码实证）

在动工前通过审计 `0.6.14` 源码，已确认以下 **6 个必须作为硬约束编码防御的真实陷阱**：

| 级别 | 已查明硬坑 | 代码实证 | 1.0 强制防踩策略 |
| --- | --- | --- | --- |
| **P0** | **`package.json` 的 `bin` 抢占 `trellis` 会导致老用户升级 100% 报错** | `0.6.14` `postinstall` 已全局安装 `@mindfoldhq/trellis`（占着全局 `trellis` / `tl`）；`src/lib/update-check.js:210` 执行 `npm i -g flower-trellis@<ver> --prefer-online`（无 `--force`）。 | **严禁在 `package.json` 的 `bin` 中声明 `trellis` / `tl`**；1.0 全部使用 `ft`，升级后仅提示用户可手动 `npm uninstall -g @mindfoldhq/trellis`。 |
| **P0** | **`0.6.14` `self-update` 会默认强传 `--force` 给 `1.0` 的 `ft update`** | `src/lib/self-check.js:211-214` 与 `src/commands/self-update.js:150-156` 自动拼装 `--no-update-check --force`；且结束后硬编码提示 `trellis-push`（`src/commands/self-update.js:244-245`）。 | 1.0 规定 **`--force` 仅表示非交互执行，仍严格核对哈希并将魔改文件移入 `.legacy-preserved/`**，绝不静默删改用户编辑；`ft-push` 在 `description` 保留 `trellis-push` 触发词平滑承接首次跨版升级提示。 |
| **P1** | **业务仓留 Python 脚本会导致核心仍甩不掉 Python 与 Windows 兼容坑** | `.claude/settings.json` 与 `.codex/hooks.json` 依赖 `python3 -X utf8` 反复调用 `.trellis/scripts/*.py`。 | 引入 `src/core/runtime/`（`ft hook` + `ft task`），用纯 Node.js CLI 承接全部 Hook 与轻量任务操作，目标仓 `.trellis/scripts/` 降至 **`0 KB`**，核心零 Python 依赖。 |
| **P1** | **旧 Subagent 定义与 `inject-subagent-context.py` 易在迁移后留死 Hook** | 仓内实际存在 `.claude/agents/trellis-{implement,check,check-all,research}.md`、`.codex/agents/trellis-*.toml` 及 `PreToolUse` / `SubagentStart` 的 `inject-subagent-context.py`。 | M0 冻结清单必须完整覆盖旧 Agent、旧 `.claude/hooks/`、`.codex/hooks/` 与旧 `.trellis/scripts/`，迁移时按哈希退场并同步摘除对应 Hook。 |
| **P1** | **“直接复用”模块其实直接 `import` 了 `@mindfoldhq/trellis/dist/`，且旧 `flower/skill-garden` 锁项需退役** | `src/lib/update-transaction.js:4-5`、`versions.js`、`trellis-control.js`、`src/builtin-plugins/skill-garden/runtime.js` 均直接 import 上游内部路径；且老仓 `.flower/plugin-lock.json` 记录着 `flower/skill-garden`。 | M1 先剥离全部上游 `dist/` import 并仅作内部离线验收，并在迁移器中自动退役旧 `flower/skill-garden` 锁项、无缝续管已启用的 `common` 垂直工具；待 M2a 闭环去上游与移除 `vendor/skill-garden` 后，再发首个 `1.0.0-alpha.1`。 |
| **P2** | **按 4,485 行 `auto_loop.py` 1:1 重写 `ft loop` 会引发严重范围膨胀** | `.trellis/scripts/auto_loop.py` 共 4,485 行 / 147 函数，90% 在兼容 `0.6` 的 `trellis-route`、`brief.md`、`pre_check_state` 等旧协议。 | M2 拆为 `M2a`（去上游主干）与 `M2b`（`ft loop`）；`ft loop` 严控在 **~400~600 行精炼内核**，绝不搬运 0.6 重型历史包袱。 |

---

## 七、持续防膨胀纪律与底线红线

| 风险 | 应对策略 |
| --- | --- |
| **净室自研混入 AGPL 代码** | `channel` / `mem` / `sync` 严格基于公开 CLI 行为契约净室编写，禁止复制 `node_modules/@mindfoldhq/trellis` 源码；CI 增加依赖协议检查确保零 AGPL。 |
| **老项目升级误删用户魔改文件** | 严格遵循“不在旧冻结清单 = 零触碰；在清单且哈希未变 = 自动清理；在清单但哈希已变 = 移入 `.legacy-preserved/` 绝不删除”，叠加事务快照回滚与 `--dry-run` 预览。 |
| **`.trellis/spec/` 滚雪球腐烂膨胀** | 确立“能查代码不写、能下沉单测/Lint 不写、只留不变量与禁区”准入原则；CLI 内置 `ft spec lint` 守卫死路径、静态目录树/行号味、作用域漂移与单文件预算（提醒 200 行/10 KB，红线 400 行/20 KB）；`ft-spec` 更新默认“先下沉、再覆盖、禁追加”并提供 `prune` 瘦身清理模式。 |
| **1.0 再次膨胀回重型流程机** | 立硬预算：核心 Skill 严控在 14 个 `ft-*`（总计 ≤ 140 KB，全按需懒加载）、业务仓 `.trellis/scripts/` 保持 `0 KB`、`workflow.md` ≤ 6 KB（红线 10 KB）；永不复辟每轮强制状态面包屑、强制路由与倒计时确认；语言专属或重型工具一律走 Plugin；1.0 自身重构每个关键里程碑动代码前必须过一次写前红队。 |
