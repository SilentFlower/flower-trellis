## 技术方案设计：打通 `ftl loop` 异步红队、分诊收口与无卡点联动（写前红队修订定稿）

### 1. 现有约束与真实锚点
- 涉及模块与真实符号：
  - `src/core/loop/index.js`：`startLoop`、`nextLoopTask`、`getLoopStatus`、`runLoopRedTeam`、`failLoopTask`、`commitLoopTask`、`stopLoop`、`evaluateRedTeamStatus`、`buildLoopSummary`
  - `src/commands/loop.js`：`printLoopHelp`、`parseLoopArgs`、`loop`
  - `src/core/channel/red-team-jobs.js`：`startRedTeamJob`、`getRedTeamJobStatus`、`waitRedTeamJob`、`sendRedTeamJobMessage`、`recoverRedTeamJob`、`stopRedTeamJob`
  - `src/commands/red-team.js`：`printJobSnapshot`、`printRecoveryHint`（导出复用，避免重复维护展示逻辑）
  - 模板与规范：`templates/workflow.md`、`templates/skills/ftl-loop/SKILL.md`、`templates/skills/ftl-design/SKILL.md`、`templates/skills/ftl-check/SKILL.md`、`.trellis/spec/flower-trellis/cli/runtime-and-loop.md`
- 遵循的 `.trellis/spec/` 不变量：
  - `runtime-and-loop.md`：循环状态仅存 `.trellis/.runtime/loop/state.json`，零业务仓脚本；脏基线隔离、`--files` 审查子集约束、`pendingCommit` 崩溃自愈核验、严禁自动 `git push` 或绕过 `--require-red-team` 硬门禁；
  - `channel-and-red-team.md`：物理只读双保险、9 种确定性退出码（Fail-Closed）、异步 `start/wait/status/send/recover/stop` 零常驻进程；
  - `scripts/check-v1-budget.mjs`：`templates/workflow.md ≤ 6 KB`，14 个 Skill 总计 `≤ 140 KB`，零裸 `ft` 命令残留。

### 2. 方案对比（最简基准 vs 完整方案）

| 维度 | 方案 A：最简可行方案（薄封装复用 `red-team-jobs` + 精确门禁修复） | 方案 B：大改循环引擎（独立作业存储 + 新增全局自治档位） |
| --- | --- | --- |
| 核心思路 | `ftl loop red-team` 直接委托 `red-team-jobs.js` 提供 `start/wait/status/send/recover/stop`（保留原同步调用兼容）；`commit` 仅在 `--require-red-team` 下硬阻断未 `diff PASS`（统一用 `--force` / `--allow-no-red-team` 人工放行），非硬门禁下分诊完直接放行不增新参数；4 份模板补 `ftl loop` 无卡点边界与单任务定位 | 重写循环内嵌红队 worker、引入 `.trellis/config.yaml` 多档位自动驾驶矩阵或新增分诊驳回专用子状态 |
| 改动范围 | `src/core/loop/index.js`、`src/commands/loop.js`、`src/commands/red-team.js`（仅导出打印助手）、4 份模板（+ 本仓同步副本）、`runtime-and-loop.md`、单测 | 额外侵入 `config-preserver.js`、`hook.js`、多个非 loop Skill 与迁移测试 |
| 优点 / 风险 | 零新守护进程、零新配置键、100% 复用既有异步红队与崩溃自愈契约；状态机聚焦轮次防绕过、启动竞态回收与自愈命令闭环 | 用户心智与模板条件分支膨胀，违背 1.0 反膨胀原则 |
| 取舍结论 | ✅ **推荐采用** | ❌ 过度设计，放弃 |

### 3. 精确契约与数据/接口变更

#### 3.1 `ftl loop red-team` 异步子命令（保留原同步调用兼容）
- CLI 入口（`src/commands/loop.js`）：
  - `ftl loop red-team start [<taskId>] [--task <id>] [--mode <design|diff>] [--hc|--tui [--open]|--headless] [--provider <p>] [--model <m>] [--resume <id|last>] [--role <file>] [--context <text-or-file>] [--file <path>...] [--jsonl <path>...] [--stall-timeout <sec>] [--hard-timeout <sec>] [--force] [--target <dir>] [--json] [<prompt>]`
  - `ftl loop red-team wait [<taskId>] [--task <id>] [--timeout <sec>] [--attention-idle <sec>] [--attention-tools <n>] [--target <dir>] [--json]`
  - `ftl loop red-team status [<taskId>] [--task <id>] [--screen] [--lines <n>] [--attention-idle <sec>] [--attention-tools <n>] [--target <dir>] [--json]`
  - `ftl loop red-team send [<taskId>] [--task <id>] "<消息>" [--hard-timeout <sec>] [--target <dir>] [--json]`
  - `ftl loop red-team recover [<taskId>] [--task <id>] [--headless|--homogenous] [--model <m>] [--hard-timeout <sec>] [--force] [--target <dir>] [--json]`
  - `ftl loop red-team stop [<taskId>] [--task <id>] [--target <dir>] [--json]`
  - 兼容原同步用法：`ftl loop red-team [<taskId>] [--mode <design|diff>] ...`（同时支持 `--hc` 别名映射到 `"hc"`）。
  - 位置参数消歧（`start` / `send`）：显式 `--task <id>` 优先；否则仅当 `positionals[0]` 命中当前循环队列任务 ID（含规范化匹配）时消费为 `taskId`，其余位置参数作为 `prompt`/`message`；`wait`/`status`/`recover`/`stop` 不收 prompt，`positionals[0]` 始终按 `taskId` 严格校验。
  - **分命令退出码（与 `ftl red-team` 对齐）**：
    - `start` / `wait`（及 `send` / `recover` 瞬时返回 `snap.done === true` 时）：运行中/心跳返回 `0`，终态返回 `snap.result?.exitCode ?? (snap.status === "completed" ? 0 : 11)`（`PASS=0`，`REVISE=2`，故障 `10/11/12/13/124/125`）；
    - `status` 与 `stop` 成功执行恒返回 `0`（不把已停止或历史 `REVISE` 误报为崩溃码 `11`）。
  - **循环内自愈命令闭环（文本与 `--json` 同步改写）**：
    - `loop` 层包装返回的快照时，将 `attention.suggestedCommand`、`recoveryHint.suggestedCommand` 与 `recoveryHint.resumeCommand` 统一改写为对应的 `ftl loop red-team <status|send|recover> <taskId> ...`（保留 `attachCommand` 为 `ftl channel attach ...`），确保挂机自愈始终受 `loop/state.json` 追踪。
- 核心导出（`src/core/loop/index.js`）：新增 `startLoopRedTeamJob`、`waitLoopRedTeamJob`、`getLoopRedTeamJobStatus`、`sendLoopRedTeamJobMessage`、`recoverLoopRedTeamJob`、`stopLoopRedTeamJob`（均可注入 `redTeamJobsImpl` 便于单测真状态机验证）。

#### 3.2 `state.json` 任务记录与可见性字段（向后兼容 `schemaVersion: 1`，无迁移破坏）
在 `state.tasks[id]` 中仅新增 2 个可选字段（旧 `state.json` 缺省时视为 `null`），不引入 `roundCounted` 或额外分诊子状态：
- `activeRedTeamJob`: `null | { jobId, mode, diffFingerprint, startedAt }`
- `lastRedTeamJobId`: `string | null`（记录最近一次该任务异步发起/续接的作业 ID，同步 `runLoopRedTeam` 落盘时置 `null` 防混用旧失败作业）
- `lastRedTeam` / `lastDiffRedTeam` 的 `rtRecord` 补记可选 `jobId` 字段（同步路径为 `null`），供超时作业 `send` 精确回查原 `mode` 与 `diffFingerprint`。
- `getLoopStatus` 与 `nextLoopTask`（含 CLI 续跑输出）透出 `activeRedTeamJob`，避免上下文压缩后误判 `redTeam=none` 重复 `start`。

#### 3.3 `ftl loop commit` 门禁收口与 `--force` 修复（最简二分，不新增参数）
- **不新增 `--triage-dismiss` 或分诊子状态**，门禁按 `--require-red-team` 一刀切保持简单清晰：
  - **未开 `--require-red-team`（默认）**：红队作为主 Agent 自主参考分诊，分诊完 0 条可采纳 P0/P1 时直接 `ftl loop commit` 放行（若 `rtStatus` 为 `revise`/`stale`，CLI 仅打印一行提示供事后留意，不再硬卡提交）；
  - **开了 `--require-red-team`（显式硬门禁）**：CLI 严格要求有效的 `diff PASS`（`none` / `design_only` / `revise` / `stale` 一律硬阻断），满轮或人工裁决时统一用 `--force`（或等价兼容别名 `--allow-no-red-team`）放行；
- **修复 `--force` 静默被忽略 Bug**：
  - `ftl loop commit` 同时接受 `--force` 与 `--allow-no-red-team`（`commitLoopTask` 识别 `Boolean(options.allowNoRedTeam || options.force)`）；保留 `--allow-no-red-team` 完整向后兼容。

#### 3.4 模板与文档联动更新
- `templates/skills/ftl-design/SKILL.md`：Step 3 在 `ftl loop` 中改用 `ftl loop red-team start/wait`；Step 4 补充 `ftl loop` 例外（无新产品歧义且详设/写前红队收敛后，报备 Brief 直接开工）。
- `templates/skills/ftl-check/SKILL.md`：Step 4 补充 `ftl loop` 例外（当前任务明确缺陷按预算连续修复重检，通过后自主 Spec 评估并直接交 `ftl loop commit`，不走 `ftl-push`）。
- `templates/workflow.md` & `templates/skills/ftl-loop/SKILL.md`：明确支持**单任务挂机 + 多任务 DAG 批跑**；补全 `ftl-check` → 自主 `ftl-spec` → `ftl loop red-team start/wait/send/recover` → `ftl loop commit` 完整链路；`--require-red-team` 与 `--force` 契约 100% 一致。
- 同步更新本仓受管副本（`.trellis/workflow.md`、`.claude/skills/`、`.agents/skills/`）及 `.trellis/spec/flower-trellis/cli/runtime-and-loop.md`。

### 4. 并发、超时与失败回滚路径
1. **并发防重入与启动竞态回收**：
   - `start` / `send` / `recover` 及同步 `runLoopRedTeam` 启动前先 `syncActiveLoopRedTeamJob` 结算已完结/崩退作业；若仍有活跃 `activeRedTeamJob` 或存活 `redTeamInFlightPid`，直接 fail-closed 报错；
   - `start` / `send` / `recover` 跨 `await` 前写入 `redTeamInFlightPid = process.pid`（`finally` 清理）；异步返回后重读 `state.json`，若循环已 `stop`/`fail`/换 ID 或 `activeRedTeamJob` 已被替换，除放弃写盘外必须立即 `stopRedTeamJob(realRoot, newSnap.jobId)` 回收新拉起的后台 worker 与 `hc` 终端；
   - `commitLoopTask` 提交前先 `syncActiveLoopRedTeamJob`；若仍有运行中的红队作业，拒绝提交防触发 `exit 13`。
2. **终态门禁、瞬时结算与轮次单次幂等**：
   - `send` 与 `recover` 均执行严格终态门禁：仅允许对活跃作业（`starting`/`running`/`waiting_intervention`）或未产出合法终态结论的故障作业（`failed` 且 `verdict == null`）执行；**严禁对 `completed`（`PASS`/`REVISE`）、`stopped`、`superseded` 执行 `send` 或 `recover`**；
   - 超时结算后的 `send` 仅通过匹配 `jobId` 的 `lastDiffRedTeam`/`lastRedTeam` 找回原 `mode` 与 `diffFingerprint`（若 `mode === "diff"` 且当前工作区 `diffFingerprint` 已变动，fail-closed 拒绝 `send` 提示改用 `start` 重审）；
   - `recover` 同样核验 `mode === "diff" && !force && redTeamRounds >= maxRedTeamRounds`（`--force` 仅豁免轮次上限，绝不放行 `PASS`/`REVISE` 终态作业），并按当前自有改动重算 `diffFingerprint`；
   - `start` / `send` / `recover` 若收到瞬时终态（`snap.done === true`，如 0ms 缺失 Provider `exit 10`），当场结算并清空 `activeRedTeamJob`，保留 `lastRedTeamJobId`；
   - `wait` / `syncActiveLoopRedTeamJob` 落盘结算前必须核验 `freshTask.activeRedTeamJob?.jobId === expectedJobId`，在同一次原子 `saveLoopState` 中清空 `activeRedTeamJob = null` 并仅在 `mode === "diff"` 且 `verdict === "PASS" || verdict === "REVISE"` 时执行 `redTeamRounds += 1`（`stopped`/`superseded` 不烧轮次、不覆盖 `lastDiffRedTeam`；infra 失败写入 `lastDiffRedTeam` 保持 fail-closed 阻断但不烧轮次）。
3. **资源回收与提交回滚**：
   - `stopLoop`（**含 `--reset` 在 `unlinkSync(statePath)` 前 best-effort 读盘容忍损坏文件**）与 `failLoopTask`（进入终态 `failed`）遍历回收所有受管任务的活跃 `activeRedTeamJob`；
   - `commitLoopTask` 失败回滚沿用既有 `pendingCommit` 与索引/`task.json` 原子回滚路径，无新增冗余状态。

### 5. 真实行为验证计划
- 扩充 `test/js/m2b-loop.test.js`（真实临时 Git 仓 + 真实 CLI 子进程）：
  1. 异步 `start → wait(heartbeat) → wait(completed)` 绑定 `diffFingerprint`、并发双开拦截、进行中拒绝 `commit`、多次 `wait` 不双计轮次、0ms 瞬时终态当场结算；
  2. `send`（`hc_send` 原地注入、`headless_resume` 换 `jobId`、拒绝 `completed`/`stopped` 绕过轮次上限、超时结算后代码改动拒绝 `send`）与 `recover`（失败不烧轮次、禁止恢复 `REVISE` 终态、`--force` 语义）；
  3. 包装快照将 `attention.suggestedCommand` / `recoveryHint.suggestedCommand` 改写为 `ftl loop red-team ...`；`status`/`stop` 恒返 `0`、`wait`/`start` 终态返真实退出码；
  4. 启动竞态回收新拉起作业、`wait` 与 `send`/`recover` 交错不误清空新 `jobId`、`stopLoop`（含 `--reset`）与 `failLoopTask` 自动回收活跃作业；
  5. 门禁二分验证：未开 `--require-red-team` 时 `REVISE` 分诊后可直接 `commit` 并输出提醒；开启 `--require-red-team` 时 `REVISE`/`stale`/`design_only` 一律硬阻断，`ftl loop commit --force` 真 CLI 端到端放行；位置参数消歧与压缩续跑透出 `activeRedTeamJob`；
  6. 全部既有 `m2b-loop.test.js` 同步红队测试零回归。
- 扩充 `test/js/m2a-skills-deupstream.test.js` 断言新模板规则，并运行 `scripts/check-v1-budget.mjs`、`ftl spec lint` 与 `npm test`。
- 写后按尺度二运行 `ftl red-team --mode diff` 异构只读审查。
