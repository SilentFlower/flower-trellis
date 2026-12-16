# M2b 设计方案：极简原生自动任务循环 `ft loop`（`1.0.0-alpha.2`）

> 对应 `ROADMAP.md` Core 5 & M2b 目标：严禁 1:1 复刻原 4,485 行 `auto_loop.py`；以 **~450~550 行纯 Node.js 核心 + ~160 行 CLI 入口** 净室实现极简、确定性、可断点续跑的显式 DAG 任务循环，业务仓 `.trellis/scripts/` 保持 `0 KB`。

---

## 一、方案对比（极简方案 vs 重型方案）

| 维度 | 完整/重型方案（拒绝） | 极简 1.0 方案（采用） |
|---|---|---|
| 架构模型 | 后台常驻守护进程自动驱动子模型循环、内建选模路由与 `brief.md` 刷新 | **确定性 CLI 状态机（`ft loop`）**：管理队列/DAG/脏基线/门禁/提交/续跑，由主 Agent（或脚本）显式步进 |
| 存储结构 | SQLite / 多表事件日志 / schema migration | 单文件 `.trellis/.runtime/loop/state.json`（原子写 + `.trellis/.runtime/` 天然 gitignore 隔离） |
| 依赖项 | Python 3 / 额外第三方包 | **0 外部依赖**，复用 `src/core/sync/hash.js`、`src/core/runtime/task.js`、`src/core/channel/red-team.js` |
| 代码体量 | 2,000~4,500 行 | **`src/core/loop/index.js` ~450~550 行 + `src/commands/loop.js` ~160 行** |

**为什么采用确定性状态机而非后台自治守护进程**：
1. 真正的多任务开发由主 Agent 在对话上下文中完成代码编写与单测；上下文压缩后，只需通过 `ft hook session-start` 提示 + `ft loop next` 即可毫秒级精确续跑，无多进程抢写工作区风险；
2. 红队与跨层校验已有一等公民 `ft red-team` 与 `ft-full-chain`，`ft loop red-team` 直接编排复用，绝不重复造第二套执行器。

---

## 二、核心模块与文件布局

1. **`src/core/loop/index.js`**（核心引擎，目标 450~550 行）：
   - 状态存储与路径安全（`.trellis/.runtime/loop/state.json`，复用 `assertOrdinaryProjectRoot` / `atomicWriteFile` / `resolveSafeProjectPath`）；
   - 显式 DAG 构建、合法性校验与环检测（Kahn/DFS）+ 失败局部阻塞传播（仅阻塞传递下游，不拖累独立分支）；
   - `prd.md` 未决 `Open Questions` 扫描器；
   - Git 脏基线快照与内容哈希隔离（`git rev-parse --show-toplevel` + `git status --porcelain=v1 -z -uall` + 文件 SHA-256）；
   - 本地 `commit-only` 精确范围暂存与提交（严禁 `git push` / `--no-verify` / `git add -A`）；
   - 衔接 `runRedTeam` 计入修复预算上限；
   - 导出轻量只读摘要函数 `readActiveLoopSummary(projectRoot)` 供 `ft hook session-start` 调用。
2. **`src/commands/loop.js`**（CLI 参数解析与人类/JSON 格式化输出，~160 行）。
3. **既有文件最小接入**：
   - `src/cli.js`：注册 `ft loop` 原始参数直通入口与帮助行；
   - `src/core/runtime/hook.js`：`runSessionStartHook` 增加 ~6 行活跃 loop 续跑提示；
   - `templates/skills/ft-loop/SKILL.md`：移除 `alpha.1` 占位说明，对接原生 `ft loop` 子命令；
   - `package.json`：版本升级为 `1.0.0-alpha.2`；
   - `test/js/cli-help.test.js` + `test/js/m2b-loop.test.js`。

---

## 三、CLI 子命令契约（7 个极简原语）

| 子命令 | 职责与退出码 |
|---|---|
| `ft loop start <t1> [t2...] [--depends-on <child:parent>...] [--max-fix-rounds <n>] [--require-red-team] [--allow-open-questions] [--target <dir>] [--json]` | 校验任务存在、合并 `task.json` 与 CLI `depends_on`、检测 DAG 环、扫描 `prd.md` Open Questions（未决则 `exit 2` 拒绝启动）、抓拍 `protectedBaseline`（自动排除本队列任务自身 `.trellis/tasks/<id>/**` 元数据避免完成冲突）、写入 `state.json`。已有 `running` 循环时拒绝覆盖（`exit 1`）。 |
| `ft loop next [--target <dir>] [--json]` | **幂等断点续跑**：若已有 `in_progress` 任务，原样返回该任务（`resumed: true`）与当前状态；否则按队列顺序选取首个全部 `dependsOn` 均为 `completed` 的 `pending` 任务，激活 `.trellis/.current-task`，拍下 `taskBaseline`，标记 `in_progress`。若无更多就绪任务，自动收敛为 `completed` 或 `finished_with_blocks`。 |
| `ft loop status [--target <dir>] [--json]` | 只读返回当前循环状态、DAG 各节点状态/提交哈希/修复与红队轮数、基线受保护路径数与当前任务自有脏文件列表。 |
| `ft loop red-team [id] [--mode <design\|diff>] [--tui\|--headless] [--provider <p>] [--model <m>] [--context <c>] [--force] [--target <dir>] [--json]` | 对当前（或指定）`in_progress` 任务调用 `runRedTeam`：绑定记录 `{ mode, verdict, exitCode, sessionId, diffFingerprint }`；`diff` 模式独立计入 `redTeamRounds` 并在达到 2 轮硬停损时拒绝第 3 轮（除非显式 `--force`），不与 `fixRounds` 重复扣减；透传 `runRedTeam` 确定性退出码。 |
| `ft loop commit [id] [-m/--message <msg>] [--files <p1,p2>...] [--allow-no-red-team] [--target <dir>] [--json]` | **本地 `commit-only` 终态**：计算任务自有改动 `ownedFiles`；校核 `protectedBaseline`（含前序失败任务遗留文件）无内容哈希漂移；校核红队门禁（`diff` 模式 `REVISE`、或 `PASS` 后代码发生变更致指纹过期、或启用 `--require-red-team` 且无新鲜 `diff PASS` 均拒绝提交；`design PASS` 绝不替代 `diff PASS`）；对未跟踪目标文件先 `git add -N` 再执行 **`git commit --only -m <msg> -- <exactFiles...>`**（严禁影响范围外既有暂存改动、不传 `--no-verify`、绝不 `git push`）；提交失败时精确回滚 `git reset -- <intentAdded>`、`task.json` 原内容与 `.current-task`。 |
| `ft loop fail [id] [--reason <text>] [--retry] [--target <dir>] [--json]` | **唯一修复预算扣减入口**：传 `--retry` 时递增 `fixRounds`（默认上限 `2`），未超限保持 `in_progress`；超限或不传 `--retry` 时标记 `failed`，将本任务遗留脏路径晋升入 `protectedBaseline`（防污染后续独立任务），**仅将传递下游依赖标为 `blocked`**，并清理 `.trellis/.current-task`。 |
| `ft loop stop [--reset] [--target <dir>] [--json]` | 暂停/停止当前循环（`status: "stopped"`）；传 `--reset` 删除 `.trellis/.runtime/loop/state.json`，绝不触碰任何 git 提交或工作区文件。 |

---

## 四、关键不变量与边界设计

### 1. 状态文件结构（`.trellis/.runtime/loop/state.json`）

```json
{
  "schemaVersion": 1,
  "id": "loop-<timestamp>-<rand>",
  "status": "running",
  "createdAt": "2026-12-16T03:30:00.000Z",
  "updatedAt": "2026-12-16T03:30:00.000Z",
  "maxFixRounds": 2,
  "gitRoot": "/abs/path/to/repo",
  "startHead": "abc1234...",
  "currentTaskId": "12-16-task-a",
  "protectedBaseline": {
    "src/wip.js": { "status": " M", "sha256": "..." }
  },
  "order": ["12-16-task-a", "12-16-task-b", "12-16-task-c"],
  "tasks": {
    "12-16-task-a": {
      "id": "12-16-task-a",
      "path": ".trellis/tasks/12-16-task-a",
      "title": "Task A",
      "dependsOn": [],
      "status": "in_progress",
      "fixRounds": 0,
      "taskBaseline": { "src/wip.js": { "status": " M", "sha256": "..." } },
      "lastRedTeam": null,
      "commitSha": null,
      "committedFiles": [],
      "failureReason": null,
      "blockedBy": null
    }
  }
}
```

### 2. 脏基线隔离与 Monorepo 路径一致
- 统一以 `git rev-parse --show-toplevel` 作为路径根，使用 `git status --porcelain=v1 -z -uall`（`-z` 避免中文/空格路径转义问题，正确处理 rename `R` 的双路径项）；
- 忽略 `.trellis/.runtime/` 与 `.trellis/.current-task` 运行态指针；
- 每个脏/未跟踪文件计算内容 `sha256`（已删除文件记为 `null`）；
- `computeTaskOwnedFiles(state, task, currentSnapshot)`：
  - **自有变动**：在 `currentSnapshot` 与 `task.taskBaseline` 之间状态或哈希发生变化，且不在 `state.protectedBaseline` 中的路径；
  - **基线冲突**：在 `state.protectedBaseline` 中且当前哈希与 `state.protectedBaseline[p].sha256` 不一致的路径 → `commit` 时拒绝静默吞并并列明冲突路径；
  - `git commit` 仅暂存 `ownedFiles`（加任务 `task.json` 完成态按需同步：先 commit 业务代码，再 `completeTask` 还是先更新 `task.json`？**关键设计点**：`completeTask` 会修改 `.trellis/tasks/<id>/task.json`，因此若在 `git commit` 之后再调 `completeTask`，工作区会留下未提交的 `task.json` 脏文件！正确顺序为：**先标记 `task.json` 为 completed（或按 `task.json` 是否被 git 跟踪决定是否随本任务一起提交）**，若 `git commit` 失败则回滚 `task.json` 原内容与 `.current-task`！）。

### 3. Open Questions 前置门禁规则
- 解析 `.trellis/tasks/<id>/prd.md`，匹配标题级别为 `##` / `###` 且标题含 `Open Questions` / `待确认问题` / `开放问题` 的段落，直到下一个同级或更高级标题（忽略围栏代码块内的伪标题）；
- 提取段内非空内容行，过滤以下已解决/空置表达：
  - `- [x] ...` / `* [x] ...`（已勾选）；
  - 仅含 `None` / `N/A` / `无` / `暂无` / `已全部确认` / `（无）` / `-` 的占位行；
- 若仍有未决条目，返回 `{ blockedTasks: [{ id, questions }] }` 并以退出码 `2` 拒绝 `start`。

### 4. DAG 依赖与局部阻断
- 支持两种声明合并：`--depends-on child:parent`（可重复，支持 `child:p1,p2`）与 `.trellis/tasks/<id>/task.json` 的可选字符串数组 `depends_on`；
- 若依赖项不在本次队列中：检查其 `.trellis/tasks/<dep>/task.json` 的 `status === "completed"`，已完成则视作满足，否则拒绝 `start`；
- 环检测：Kahn 拓扑排序，若入队计数 `< order.length` 则报错列明成环节点；
- 失败传播：`failTask(id)` 仅对队列中依赖 `id` 的传递下游节点标记 `status = "blocked"`、`blockedBy = id`，同层或无关分支保持 `pending`，继续由 `ft loop next` 推进。

### 5. `ft hook session-start` 压缩续跑联动
- 在 `src/core/runtime/hook.js` 中读取 `readActiveLoopSummary(projectRoot)`（纯只读、异常静默忽略），当存在 `status === "running"` 循环时输出 1 行简洁状态提示（已完成数/总数、当前任务 ID、`ft loop next` 续跑指令），上下文体积开销 < 120 字节。

---

## 五、离线测试验收矩阵（`test/js/m2b-loop.test.js`）

1. **DAG 拓扑推进与环拦截**：`A → B → C` 与独立分支 `D`；成环依赖 `X → Y → X` 启动即拒；外部已完成依赖放行、未完成依赖拒绝；
2. **Open Questions 门禁**：未决条目阻断 `start`（exit 2）；勾选 `[x]` / 写“无” / 围栏代码块内伪标题放行；`--allow-open-questions` 显式绕过；
3. **脏基线隔离与防覆盖**：启动前已有未提交修改 `wip.js` 和未跟踪 `notes.tmp`，任务新增 `feat.js` 后 `ft loop commit` 仅提交 `feat.js`，`wip.js` 和 `notes.tmp` 原样留在工作区；若任务误改了 `wip.js` 则 `commit` 拒提报错并保持 `task.json` 回滚干净；
4. **失败局部阻断与修复预算**：`A` 失败仅阻断下游 `B`，独立任务 `D` 继续被 `ft loop next` 选中并完成；`--retry` 累计超过 `maxFixRounds` 自动转 `failed` + 传播 `blocked`；
5. **红队衔接 + 本地 `commit-only` 终态**：`ft loop red-team` 经离线替身记入 `REVISE` → 预算递增 → `PASS`；验证 `commit` 仅本地提交、无远程操作、`task.json` 同步归档为 `completed`、失败提交原子回滚 `task.json`；
6. **上下文压缩续跑闭环**：模拟中断后 `ft hook session-start` 输出 `Active loop` 提示，再次 `ft loop next` 幂等返回原 `in_progress` 任务（`resumed: true`）直至全部完成。
