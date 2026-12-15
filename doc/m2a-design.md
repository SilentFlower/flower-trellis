# flower-trellis 1.0 — M2a（去上游主干 `1.0.0-alpha.1`）写前设计方案

> 里程碑定位：**首个可完整跑通的 100% MIT 净室、零上游、零原生 C++ 编译依赖版本**。
> 为消除“先拆后造”的中间断裂风险，M2a 严格按 **M2a-1（先造新内核与 14 个 Skill，旧 0.6 测试保持全绿）→ M2a-2（切换 CLI 默认入口 + 彻底切除上游、`node-pty` 与 `skill-garden`）** 两步推进，每步独立验收提交。

---

## 一、最简方案 vs 完整方案（写前防膨胀权衡）

| 决策点 | 拒绝的过度设计 | M2a 采用的最简稳健方案 |
| :--- | :--- | :--- |
| **执行顺序** | 一上来就删 `node_modules/@mindfoldhq/trellis` 和 `enhancements/`，导致 1000+ 行改动期间无法分段回归 | **M2a-1 先造新**：完成 `src/core/channel/`、`src/core/mem/`、14 个 `templates/skills/ft-*/`、把 6 个 `common` 垂直工具迁入 `src/builtin-plugins/` 并跑通全套新离线测试；**M2a-2 再切旧**：切默认 CLI 入口、解耦清单 B2、删清单 C / 上游 / `node-pty` / `.gitmodules` / `vendor/skill-garden` / `enhancements/`，补齐 1.0 纯 Node CI 门禁。 |
| **`ft channel` 传输与存储** | 上 SQLite / Unix Socket 守护进程 / 后台常驻 broker | 零常驻进程：纯 `node:child_process` + `.trellis/.runtime/channels/<id>/{meta.json,events.jsonl,<worker>.stderr.log}` 追加日志 + 跨平台进程树回收（POSIX `-pgid` / Windows `taskkill /T /F`）。 |
| **`ft red-team` 轮次控制** | 在 CLI 里写复杂多轮状态机与自动裁决引擎 | 遵循已验证的 **「红队立纪律 + 主 Agent 最多 2 轮硬停损分诊」**：`ft red-team` 专注单次可靠执行（选端/降级/只读/指纹核对/`VERDICT` 追问 1 次/退出码/可选 `--context` 透传上轮驳回摘要），`max_rounds: 2` 与三分类分诊由 `ft-red-team` Skill 驱动。 |
| **`ft mem` 检索** | 引入向量库、嵌入模型或 SQLite FTS5 原生扩展 | 纯 Node.js 零外部依赖全文扫描与词元打分（覆盖 `.trellis/{workspace,tasks,spec}/` + 可选 `--include-git` / `--include-sessions`），提供 `search / recent / note` 三个子命令（~220 行）。 |
| **6 个 `common` 垂直工具承接** | 重写一套新的可选插件格式 | 复用既有 `BuiltinSourceProvider`（`src/plugin/sources/builtin-provider.js`）与 `src/builtin-plugins/` 目录规范：迁入 `src/builtin-plugins/common-skills/`（保留 `skill-migrations.json` 与 `aliyun-ops` 等 6 个 MIT 技能目录），让 `ft skill` 与 `ft plugin` 直接读主仓目录，彻底脱离 `enhancements/`。 |
| **M3 `flower/java-maven` 资产保种** | 在 M2a 提前写完整 `flower/java-maven` 插件导致范围膨胀，或误把 `maven_verify.py` 删丢 | M2a-2 删除 `enhancements/` 前，将 `enhancements/0.6/scripts/maven_verify.py` 与 `trellis-maven-verify/SKILL.md` 暂迁入 `src/builtin-plugins/java-maven/`（或保留最小 `plugin.json` 骨架）以防资产丢失，M3 专注实测打磨。 |

---

## 二、M2a-1：净室新建 1.0 三大能力（零破坏现有 0.6 测试）

### 1. Core 4：`src/core/channel/` + `ft channel` + `ft red-team`

模块划分（严格按单一职责，控制在 ~900 行以内）：

1. **`src/core/channel/process-tree.js`（~80 行）**
   - `spawnDetached(command, args, options)`：POSIX 使用 `detached: true` 建独立进程组，Windows 使用普通子进程并记录根 PID；
   - `isPidAlive(pid)`：`process.kill(pid, 0)` 跨平台探活；
   - `killProcessTree(pid)`：POSIX 先 `process.kill(-pid, "SIGTERM")` 宽限 300ms 后 `SIGKILL`（容错 `ESRCH`）；Windows 调用 `taskkill /PID <pid> /T /F`；
   - 注册进程 `SIGINT` / `SIGTERM` / `exit` 清理钩子，防止父进程意外退出留下孤儿 worker。

2. **`src/core/channel/store.js`（~190 行）**
   - 频道存储根：`<projectRoot>/.trellis/.runtime/channels/<channelId>/`
     - `meta.json`：`{ schemaVersion: 1, id, createdAt, ephemeral, projectRoot, workers: Record<name, WorkerMeta> }`（`WorkerMeta` 显式记录双 PID：`runnerPid` 与 `providerPid`）
     - `events.jsonl`：每行一条 JSON `{ ts, channelId, worker, type, ... }`（事件类型：`worker_start`、`tool_use`、`text_delta`、`turn_done`、`worker_exit`、`message`、`error`、`interrupted`）
     - `<worker>.stderr.log`：worker 原始 stderr 追加日志
   - **短临界区互斥锁**：项目级 `.trellis/.runtime/channels/.lock`（`wx` 原子锁 + 过期锁回收），保护 `max_live_workers` 容量检查、worker 登记与状态自修复免于并发竞态；
   - **双 PID 幽灵探活自清理**：`inspectChannel` / `listChannels` 读取时同时核对 `runnerPid` 与 `providerPid`，若 `state === "running"` 但进程已死，在锁内原地修复为 `crashed`（`exitCode: 11`）并补记 `worker_exit`；
   - **OOM 守卫**：读取 `.trellis/config.yaml` 的 `channel.max_live_workers`（默认 4）与 `channel.idle_timeout_sec`（默认 900），新启 worker 前先清理已死或超时空闲 worker；超上限即 fail-closed 报错；
   - `pruneChannels(projectRoot, { all, olderThanSec })`：清理已退出或过期的临时频道。

3. **`src/core/channel/adapters.js`（~170 行）**
   - `codex` adapter（严格对齐本机 `codex-cli` 实测参数位置）：
     - 可执行文件：`process.env.FLOWER_CHANNEL_CODEX_BIN || "codex"`（支持离线替身注入）
     - 首轮参数：`["exec", ...(readOnly ? ["--sandbox", "read-only"] : []), "-C", cwd, "--json", "--skip-git-repo-check", ...(model ? ["--model", model] : []), "-"]`（**绝不传 `--ephemeral`**，确保 `sessionId` 可靠持久化供追问与 `--resume` 续接；频道临时清理与 Provider 会话持久化完全解耦）
     - 续接参数（`--resume <sessionId>`）：`["exec", ...(readOnly ? ["--sandbox", "read-only"] : []), "-C", cwd, "resume", sessionId, "--json", "--skip-git-repo-check", ...(model ? ["--model", model] : []), "-"]`（`--sandbox` 与 `-C` 严格置于 `resume` 之前）
     - 解析 JSONL 行提取 `sessionId`（`thread_id`/`session_id`）、`tool_use`（`currentTool`）、`text_delta` / 最终文本、`error` / `429` 瞬态错误识别。
   - `claude` adapter（严格对齐本机 `claude` 实测参数语义）：
     - 可执行文件：`process.env.FLOWER_CHANNEL_CLAUDE_BIN || "claude"`
     - 参数：`["-p", "--output-format", "stream-json", "--verbose", ...(readOnly ? ["--tools", "Read,Glob,Grep,LS", "--disallowedTools", "Bash,Edit,Write,NotebookEdit"] : []), ...(model ? ["--model", model] : []), ...(resumeSessionId ? ["--resume", resumeSessionId] : [])]`（用 `--tools` 物理限定可用内置工具集合而非仅 `--allowedTools`，prompt 经 stdin 传入）
     - 解析 `stream-json` 行提取 `session_id`、`tool_use`、`assistant` 文本与 `result`。
   - `probeProviderAvailability(provider)`：检测可执行文件是否存在（或替身路径存在）。

4. **`src/core/channel/worker-host.mjs`（~110 行）+ `src/core/channel/runner.js`（~260 行）**
   - **清晰的跨进程执行主体（消除后台无主状态）**：
     - 独立轻量化单轮监督进程 `worker-host.mjs`（后台由 `spawn` `detached: true` 启动，`runnerPid = process.pid`，内部拉起 Provider 子进程并记录 `providerPid`）；
     - 负责消费 Provider stdout JSONL → 追加 `events.jsonl`、转发 stderr → `<worker>.stderr.log`、在单轮内独立执行 `stall_timeout`（`exit 125`）与 `hard_timeout`（`exit 124`）、回写最终 `sessionId`/`state`/`exitCode` 至 `meta.json`，轮次结束即自动退出（零常驻空闲 broker）；
     - 后续 `ft channel send` 独立 CLI 调用只需再起一轮 `worker-host.mjs` 并携带 `meta.json` 中保存的 `sessionId` 自动续接上下文。
   - **上下文安全加载**：`--file <path>` / `--jsonl <path>` 经 `resolveSafeProjectPath` 校验项目边界后拼装发送给 worker。
   - **增强型物理只读指纹核对**：`readOnly: true` 时在轮次前后抓取 `git status --porcelain=v1 --untracked-files=all`，并**对所有已修改（`M`）及未跟踪（`??`）文件逐一计算内容 SHA-256**（非 git 目录退化为目录文件哈希快照），彻底杜绝“已修改文件再次被写入导致状态字母不变而漏检”的绕过；发现任何漂移立即 kill 进程树并返回 **`exit 13`**。
   - **双视角可观测性**：
     - 人类流式输出（默认）：将 `worker_start` / `tool_use` / 摘要 / 耗时简洁打印；
     - `watchChannel({ channelId, followLatest, openWindow })`：持续跟踪 `events.jsonl`；`--follow-latest` 自动切换至最新频道；`--open-window` 检测 `TMUX`（`tmux split-window`）或 Windows Terminal（`wt.exe split-pane`），无环境时静默降级为当前终端只读跟播；
     - 主 Agent 视角：`status --json` 返回 `{ channelId, workers: [{ name, provider, model, runnerPid, providerPid, alive, state, sessionId, currentTool, idleSeconds, charsStreamed, stderrTail }] }`；`wait --heartbeat 30s` 定期吐出一行心跳摘要。

5. **`src/core/channel/red-team.js`（~220 行）**
   - 读取 `.trellis/config.yaml` 的 `red_team` 段（`max_rounds` 默认 2，`by_host.<host>.{primary,fallback,model}`）；自动识别宿主（`--host` > 环境变量 `CLAUDECODE`/`CODEX_SANDBOX` > 默认 `claude`）。
   - Provider 路由与降级：
     - 显式 `--provider` 仅使用该端；未显式指定时先探测 `primary`（异构优先），不可用或鉴权失败自动降级 `fallback`（同厂商全新只读上下文）；两端全不可用立即返回 **`exit 10`**（绝不静默跳过红队）。
     - 429 / 瞬态网络断开：退避重试 1 次，仍失败切 `fallback` 端。
   - Prompt 拼装：读取项目 `.trellis/agents/red-team.md`（不存在时回退内置 `templates/agents/red-team.md`）+ `--mode <design|diff>` 任务上下文 + `--file` / `--context`（支持第 2 轮透传上轮驳回摘要）。
   - **严格 `VERDICT` 契约**：
     - 匹配输出最后非空行 `^VERDICT:\s*(PASS|REVISE)\s*$`；
     - 若输出为空或缺失/非法 `VERDICT`：复用同一 `sessionId` 自动追问 1 次（明确要求只补最后一行 `VERDICT: PASS` 或 `VERDICT: REVISE`）；
     - 追问后仍非法 → fail-closed 返回 **`exit 12`**（绝不当 `PASS` 放行）。
   - 退出码表（严格对齐 Roadmap）：
     - `0`：`VERDICT: PASS`（或 `--allow-revise` 仅审阅模式）
     - `2`：`VERDICT: REVISE`（明确区别于基础设施故障，便于脚本/Agent 识别）
     - `10`：双端均不可用 / 鉴权失败
     - `11`：worker 崩溃 / 幽灵 PID
     - `12`：空回复或非法 `VERDICT`（追问 1 次后仍无效）
     - `13`：只读越界 / 工作区指纹漂移
     - `124`：`hard_timeout`
     - `125`：`stall_timeout`
   - 结束后默认自动 `kill` 临时 worker（保留 `sessionId` 在输出中供显式 `--resume` 续接）。

6. **CLI 命令注册**：`src/commands/channel.js`、`src/commands/red-team.js`，并在 `src/cli.js` 注册 `channel`、`red-team`、`mem`。

---

### 2. Core 4b：`src/core/mem/` + `ft mem`

- **`src/core/mem/index.js`（~240 行）** + **`src/commands/mem.js`（~95 行）**：
  - `searchMemory(projectRoot, query, { scope, limit, since, includeGit, includeSessions })`：
    - 默认 `scope = "all"` 扫描 `.trellis/workspace/**/*.md`、`.trellis/tasks/*/{prd,design}.md`、`.trellis/spec/**/*.md`（跳过软链与隐藏目录）；
    - 支持 `--since <YYYY-MM-DD>` 按文件修改时间或记录日期过滤；
    - 按词元命中数 + 完整短语加权排序，返回 `{ path, line, score, snippet, source, updatedAt }`；
    - `--include-git` 追加 `git log -n 100` 摘要检索（联动 `--since`）；
    - `--include-sessions` 扫描本地 `~/.claude/projects/` 与 `~/.codex/sessions/`（支持环境变量 `FLOWER_MEM_CLAUDE_DIR`/`FLOWER_MEM_CODEX_DIR` 离线测试注入）中严格匹配当前项目路径的 JSONL 会话摘要（零网络、纯只读）。
  - `listRecentMemory(projectRoot, { limit })`：汇总最近修改的 workspace 笔记、活跃/近期任务与最近 10 条 git commit。
  - `appendMemoryNote(projectRoot, { text, title, developer })`：向 `.trellis/workspace/<developer>/notes.md` 追加带 ISO 日期标题的简短决策记录（不引入额外元数据目录）。

---

### 3. 14 个 `ft-*` 核心 Skill（`templates/skills/ft-*/SKILL.md`）+ 6 个 `common` 垂直工具迁入主仓

- **14 个核心 Skill 硬预算**：全部按需懒加载，总计严控 **≤ 140 KB**（目标 **~85–110 KB**），**零 `.trellis/scripts/` 拷贝**：
  1. `ft-spec`（读取 / 初始化 / `ft spec lint` 体检 / 先下沉单测或 Linter 再原地覆盖 / `prune` 瘦身模式）
  2. `ft-plan`（3 合 1：需求拆包 + 逐字保真 PRD 提取 + 双向原文核对与批量修正）
  3. `ft-design`（复杂任务设计、最简 vs 完整对比、触发 `ft red-team --mode design`）
  4. `ft-red-team`（直连 `ft red-team`，内置 **三分类分诊 + 最多 2 轮硬停损 + 第 2 轮 `--context` 透传驳回摘要**）
  5. `ft-channel`（直连纯 Node.js `ft channel` 双端协作）
  6. `ft-loop`（直连 `ft loop` 队列批跑、显式 DAG、脏基线隔离、`commit-only` 终态）
  7. `ft-full-chain`（语言无关 UI + API + DB 跨层端到端实测与 `.trellis/spec/guides/e2e-playbook.md` 沉淀）
  8. `ft-check`（轻量规范/单测/跨层质量核验）
  9. `ft-diff-brief`（按需解读当前 git diff 人话摘要）
  10. `ft-push`（精确文件范围本地提交，`description` 保留 `trellis-push` 触发词平滑承接 `0.6.14` 升级提示）
  11. `ft-break-loop`（修顽固 Bug 陷入死循环时的根因分析与破局）
  12. `ft-mem`（直连 `ft mem <search|recent|note>` 跨会话检索）
  13. `ft-visualize`（离线单文件 HTML/SVG 架构/流程/状态图解，零外链零 JS）
  14. `ft-update`（口头触发 `ft self-update` / `ft update` / `ft update-all`）
- **6 个 `common` 垂直工具迁移**：
  - 将 `enhancements/common/.common/` 下的 6 个 MIT 垂直工具（`aliyun-ops`、`craft-rpa`、`craft-slides`、`humanize-writing`、`open-idea`、`torrent-analyze`）完整迁入 `src/builtin-plugins/common-skills/`，并补齐标准 `plugin.json`（`id: "common-skills"`、`compatibility.flower: ">=0.5.0 <2.0.0"`、`content.skills` 指向 6 个技能目录），确保 `BuiltinSourceProvider` 可直接发现与安装；
  - 保留 `src/builtin-plugins/common-skills/skill-migrations.json`（`skills` 数组：`aliyun-dms-query`/`aliyun-sls-query` → `aliyun-ops`），同步改造 `src/lib/skill-catalog.js` 直接读取该文件而非旧 `MANIFEST.json`；
  - 将 `src/builtin-plugins/flower-plugin-author/plugin.json` 的 `compatibility.flower` 放宽至 `>=0.5.0 <2.0.0`；
  - 将 `enhancements/0.6/scripts/maven_verify.py` 与 `trellis-maven-verify/SKILL.md` 保种迁入 `src/builtin-plugins/java-maven/` 供 M3 打包验证。

---

## 三、M2a-2：切换默认 CLI 入口 + 彻底移除上游 / `node-pty` / `skill-garden`

### 1. 默认 CLI 入口切换与清单 B2 解耦（含写前红队补全的 5 处隐式耦合）
- **`src/commands/{init,update,uninstall,trellis}.js`**：默认直接走 `src/core/sync/`（不再需要 `FLOWER_V1_SYNC=1`），移除 `runTrellisPty` / `skill-garden` / `trellis-control.js` 调用；
  - `--enhance-only` 在进入 `updateProject` 之前显式分流，仅重放外部插件（不触发核心文件/版本写入）；
  - 保留 `--variant`、`--no-enhance` 参数解析并输出清晰弃用提示。
- **`src/cli.js` & `src/lib/cli-args.js` & `src/lib/command-completion.js`**：移除 `trellis-runner.js`、`variant.js`、`terminal-state.js`；帮助文本切换 1.0 命令集。
- **`src/commands/{plugin,plugin-interactive,self-update,skill}.js`**：
  - `plugin.js` / `plugin-interactive.js` 移除 `SkillGardenBuiltinProvider` 与 `legacy-confirmation-config.js` 特判，接入通用 `BuiltinSourceProvider`（指向 `src/builtin-plugins/`）；同时替换 `plugin.js:801` 对 `trellis-control.js` 的动态导入（改用 `src/lib/update-transaction.js` 直接做快照扩展与回滚，保证真实插件写入/回滚不断裂）；
  - `self-update.js` 升级后提示 `ft-push` 与手动 `npm uninstall -g @mindfoldhq/trellis`，保持 JSON 契约向后兼容；
  - `skill.js` 与 `src/lib/skill-catalog.js` 改为读取 `src/builtin-plugins/common-skills/` 与 `templates/skills/`，彻底断开 `ENHANCEMENTS_ROOT` 与 `enhancement-catalog.js`。
- **1.0 项目发现与版本契约统一（防 `update-all` / `self-check` 断裂）**：
  - `src/core/sync/engine.js` 写入 `.trellis/.version` 时统一使用 `flowerVersion()`（与 `package.json` 同步，不再硬编码 `"1.0.0"` 与 `1.0.0-alpha.1` 脱节）；
  - `src/lib/update-all-projects.js`、`src/lib/self-check.js`、`src/lib/telemetry-context.js`、`src/commands/update-all.js` 统一识别纯 1.0 项目（存在 `.trellis/.version` 且主版本 `>= 1` 即纳入发现与版本比较，不再依赖旧 `.flower-manifest.json` 或 `flower/skill-garden`）。
- **外部 Plugin Patch 引擎保活（防踩清单 #1）**：
  - `src/lib/patch-engine.js` & `src/lib/patch-conflicts.js` & `src/plugin/install/patch-planner.js`：剥离 `trellis-python-command.js`、`skill-filter.js` 与 `flower-remove-legacy-confirmation-config` 特判，保留外部第三方 Plugin `patch.*` 完整能力；
  - `src/plugin/application-service.js`：移除 `invalidateChangedConfirmations`（`confirmation-lifecycle.js`）调用。

### 2. 彻底删除清单 C 与仓级旧资产（含发版生命周期脚本清理）
- `package.json`：
  - `version` 升为 `1.0.0-alpha.1`；
  - 删除 `dependencies` 中的 `@mindfoldhq/trellis` 与 `node-pty`；
  - 删除 `scripts.postinstall`、`sync`、`patch:targets*` 与旧 Python/patch 检查脚本；将 `prepublishOnly`、`release`、`release:stable` 切换为执行 `scripts/check-v1-licenses.mjs && scripts/check-v1-budget.mjs`（不再调用 `sync-enhancements.mjs` / `check-snapshot.mjs`）；
  - `files` 移除 `enhancements` 与 `scripts/sync-global-trellis.mjs`，纳入 `templates` 与 `src/migration`；
  - `bin` 严格保留 `flower-trellis` / `ftl` / `ft`（**严禁声明 `trellis`/`tl`**）；
  - 刷新 `package-lock.json` 确保 `@mindfoldhq/trellis`、`@mindfoldhq/trellis-core`、`node-pty` 全部清零。
- 删除仓库旧目录与文件：
  - `.gitmodules`、`vendor/skill-garden/`、`enhancements/`；
  - `src/builtin-plugins/skill-garden/`、`src/assets/`、`src/patches/`、`src/uninstall-patches/`；
  - 清单 C 全部模块（`trellis-runner.js`、`global-trellis-sync.js`、`trellis-update-entry.js`、`trellis-update-fetch.js`、`terminal-state.js`、`trellis-control.js`、`apply-enhancements.js`、`enhancement-catalog.js`、`copy-scripts.js`、`copy-skills.js`、`skill-filter.js`、`variant.js`、`workflow-inject.js`、`legacy-blocks.js`、`claude-tweaks.js`、`codex-tweaks.js`、`flower-assets.js`、`trellis-python-command.js`、`platform-patch-adapters.js`、`patch-fixture.js`、`confirmation-lifecycle.js`、`confirmation-uninstall.js`、`legacy-confirmation-config.js`）；
  - 退役的旧补丁/Python 脚本与对应旧测试，同步更新 `test/js/plugin-e2e-pack.test.js` 与 `test/js/plugin-e2e-interactive.test.js` 对接新内置插件与 14 个核心 Skill。

### 3. 1.0 纯 Node CI 门禁（替换旧补丁/Python 门禁）
- **`scripts/check-v1-licenses.mjs`**：扫描 `package.json`、`package-lock.json` 的依赖与许可证，并按 `import`/`require` 语句正则（不误报文档注释）硬拦截任何 `AGPL`、`@mindfoldhq/*`、`node-pty` 或 `bin` 抢占 `trellis`/`tl`。
- **`scripts/check-v1-budget.mjs`**：硬拦截 `templates/workflow.md > 6 KB`、14 个 `ft-*` Skill 总计 `> 140 KB`、任何 `.trellis/scripts/` 模板输出，以及校验 `templates/skills/` 精准包含 14 个 `ft-*` Skill（其中 `ft-loop` 在 `alpha.1` 明确标注 `ft loop` 将于 `M2b / 1.0.0-alpha.2` 提供并提供手工退路）。
- `npm test` 切换为：`node scripts/run-js-tests.mjs && node scripts/check-v1-licenses.mjs && node scripts/check-v1-budget.mjs`。

---

## 四、M2a 离线验收矩阵

1. **`test/js/m2a-channel-redteam.test.js`**（使用纯 Node 离线 CLI 替身，零真实 API 依赖）：
   - `claude ↔ codex` 异构互审、对端缺失自动降级同厂商、双端均不可用返回 `exit 10`；
   - `--read-only` 沙箱参数传递 + 工作区指纹漂移拦截返回 `exit 13`；
   - `--model` 覆写、`--resume` 会话续接、`--context` 驳回摘要透传；
   - `status --json` 心跳与双 PID 探活、幽灵 PID 自清理（`exit 11`）、`watch --follow-latest` 事件流；
   - `stall_timeout`（`exit 125` 含 `currentTool` + `stderrTail`）、`hard_timeout`（`exit 124`）；
   - 429 瞬态退避重试 1 次后切降级端；
   - 空/非法 `VERDICT` 自动追问 1 次，仍非法按 `exit 12` 阻断；
   - `interrupt` / `kill` 跨平台进程树回收验证无孤儿残留；
   - `max_live_workers` OOM 守卫。
2. **`test/js/m2a-mem.test.js`**：
   - `ft mem search` / `recent` / `note` 覆盖 workspace / tasks / spec / `--include-git` / `--json`。
3. **`test/js/m2a-skills-deupstream.test.js`**：
   - 14 个 `ft-*` Skill 预算与 frontmatter 校验（含 `ft-push` 保留 `trellis-push` 触发词）；
   - 6 个 `common` 垂直工具经 `ft skill` / `BuiltinSourceProvider` 安装与 `aliyun-dms-query → aliyun-ops` 迁移兼容；
   - 默认无 `FLOWER_V1_SYNC` 环境变量下，真实 CLI 跑通全新 `ft init`、存量 `0.6.14 → 1.0` `ft update --dry-run` / `ft update --force`、`ft status/disable/enable/uninstall`；
   - `check-v1-licenses.mjs` 与 `check-v1-budget.mjs` 门禁全绿。
