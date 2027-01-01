## 技术方案设计：优化任务归档闭环（循环随提即归档与滞留收口）

> 经写前只读红队 `rt-mycys0h0-cec954`（`codex`）1 轮审查，5 项 P1（`archive.lock` 并发提交互斥、提交前硬中断索引恢复依据、`HEAD` 前进后范围核验与歧义 fail-closed、`isQueuedTaskMetaPath` 扩展覆盖队列任务归档目录、`git check-ignore --no-index` 覆盖已暂存文件）与 1 项 P2（`SessionStart` 严格过滤 `status === "in_progress"`）已全部核实并收敛进本定稿。

### 1. 现有约束与真实锚点

- **涉及模块与真实符号**：
  - `src/core/loop/index.js`：`commitLoopTask`（L2652-2901）、`nextLoopTask`（L1399-1538）、`finalizeLoopArchive`（L910-1389）、`stopLoop`（L2910-2933）、`buildLoopSummary`（L1540-1559）、`isQueuedTaskMetaPath`（L158-166）、`acquireArchiveLock`、`listTrackedFilesInHead`、`listIndexFiles`、`checkMergeInProgress`、`hasProtectedBaselineCollision`、`collectRegularFilesRecursive`、`checkGitIgnoredPaths`（L755-787）、`cleanupArchivedStagedOnlyIndex`、`tryRemoveEmptyArchiveParents`、`readTaskMeta`（已支持 `includeArchive: true`）
  - `src/commands/loop.js`：`loop` 的 `commit`（L823-839）、`next`（L714-758）、`stop`（L859-864）文本输出
  - `src/core/runtime/task.js`：`archiveTask`（L387-425，当前 L393-400 对循环内所有任务无差别加锁）、`listTasks`（L299-331）、`countCompletedUnarchivedTasks`（L374-378）
  - `src/core/runtime/hook.js`：`runSessionStartHook`（L536-631）、`summarizeUnarchivedCompletedTasks`（L397-407）
  - `templates/workflow.md`（当前 6,056 B，硬上限 6,144 B）、`templates/skills/ftl-push/SKILL.md`、`templates/skills/ftl-loop/SKILL.md` 及本仓同步副本（`.trellis/workflow.md`、`.claude/skills/`、`.agents/skills/`）
  - 活规范：`.trellis/spec/flower-trellis/cli/runtime-and-loop.md`
  - 回归测试：`test/js/m2b-loop.test.js`、`test/js/m1-runtime.test.js`、`test/js/m2a-skills-deupstream.test.js`
- **遵循的 `.trellis/spec/` 不变量**：
  - `architecture-and-boundaries.md`：`templates/workflow.md` 严守 ≤ 6 KB（6,144 B）；14 个 `ftl-*` Skill ≤ 140 KB；模板零裸 `ft` 命令；输出模板零折叠缺陷；业务仓 `.trellis/scripts/` 恒为 0 B；
  - `runtime-and-loop.md`：所有 Git 提交强制 `--literal-pathspecs` + `git commit --only` 绝不污染无关 staged/dirty，严禁自动 `git push`；`ftl hook session-start` 纯只读轻量零写盘副作用；原/新路径命中 `.gitignore` 绝不强提且绝不提交单边删除；失败完整回滚且保留 `A `/`AM` 暂存态与 `wip-staged`。

---

### 2. 方案对比（最简基准 vs 完整方案）

| 维度 | 方案 A：单任务随提即归档 + 默认交付即归档 + 极轻滞留收口（推荐基准） | 方案 B：维持终态批归档，仅解开已完成项锁 + `stop` 顺手归档 |
| --- | --- | --- |
| 核心思路 | 1) `commitLoopTask` 复用既有辅助函数与 `archive.lock`，在单任务提交时直接把当前任务归档合并进**同一笔 commit**（`nextLoopTask` 原 `finalizeLoopArchive` 退为幂等兜底，自动跳过已归档项）；2) `isQueuedTaskMetaPath` 同步排除队列任务的归档目录防跨任务串味；3) `archiveTask` 仅锁定未完成、当前活跃或锁持有中的任务；4) `ftl-push` 预检升为 `ftl task list --all --json` 并收紧“代码交付默认自动归档（不因待线上/真机观察长期挂在顶层）”；5) `workflow.md` 尺度二与 `SessionStart` 补轻兜底 | 不动 `commitLoopTask`，继续把每个已完成任务留在顶层，直到整队跑完再打单独一笔 `chore(task): archive completed loop tasks`；仅允许手工归档已完成项并在 `ftl loop stop` 时补归档 |
| 改动范围 | `src/core/loop/index.js`、`src/commands/loop.js`、`src/core/runtime/task.js`、`src/core/runtime/hook.js`、`templates/{workflow.md,skills/ftl-push/SKILL.md,skills/ftl-loop/SKILL.md}` + 测试与活规范 | 少改 `commitLoopTask`，其余 4 处相同 |
| 优点 / 风险 | ✅ **根治两类真实痛点**：循环做完 1 个即已归档入库，中途随时停下来发版零滞留，且比原方案**少一笔多余的归档碎提交**；普通交互代码交付默认直接归档，不再因待观察项无限挂在顶层；<br>⚠️ `commitLoopTask` 返回的 `committedFiles` 会包含该任务归档路径（同步更新既有测试断言），需严守并发锁、索引恢复与 `.gitignore --no-index` 边界 | ❌ **实证硬伤**：与 `flower` 仓真实踩坑直接冲突——3 任务 loop 做完 2 个中途去发版而不跑 `stop`，前 2 个任务依然滞留顶层；单任务循环忘跑末次 `next` 也依然漏归档 |
| 取舍结论 | ✅ **推荐**（零新状态文件、零新 Skill、零额外提交，真正自动归档） | ❌ 无法根治“中途停下发版 / 单任务漏跑末次 next 导致滞留”，放弃 |

---

### 3. 精确契约与数据/接口变更

#### 3.1 `commitLoopTask` 随提即归档与并发/隔离加固（`src/core/loop/index.js`）
- **核心行为变更（影响说明）**：
  - 原行为：`commitLoopTask` 内部传 `archive: false`，仅原地更新 `task.json`（若已追踪则入库），全部归档拖到整条队列跑完的末次 `ftl loop next` 才另打一笔 `chore(task): archive completed loop tasks`。
  - 新行为：**每完成一个任务，`ftl loop commit` 默认在同一笔本地提交中将该任务目录按月归档到 `.trellis/tasks/archive/<YYYY-MM>/<id>/` 并一并入库**（与 `ftl-push` 一致）；若本轮所有完成任务已在提交时归档入库，末次 `ftl loop next` 不再额外产生一条 `chore(task): archive completed loop tasks` 提交（`archiveResult.reason = "nothing_to_archive"`）。
- **基础隔离与忽略检查加固（红队 P1-4 / P1-5 收敛）**：
  1. **`isQueuedTaskMetaPath(gitRelPath, projectPrefix, queuedIds)` 扩展**：同时识别 `.trellis/tasks/<taskId>(/...)?` 与 `.trellis/tasks/archive/<YYYY-MM>/<taskId>(/...)?`（其中 `queuedIds.has(taskId)` 且月份段匹配 `/^\d{4}-\d{2}$/`）。由此统一保护 `startLoop` 基线抓拍、`computeWorkspaceDiffView`（`ownedFiles`、红队 diff 指纹与恢复）与 `commitLoopTask --files` 白名单：即使队列中已完成任务 A 被手工归档或仅磁盘归档，也**绝不会被后续活跃任务 B 混入提交或红队指纹**。
  2. **`checkGitIgnoredPaths` 补 `--no-index`**：调用 `git check-ignore --no-index -z --stdin`，确保原路径即使处于 `A `/`AM` 已暂存态，只要命中 `.gitignore`（如 `.trellis/tasks/*/local.secret`），原路径与新路径检查均能精确识别并阻断泄露。
- **受保护边界与降级语义（明确写清对用户结果的影响）**：
  1. **存在进行中的合并（`.git/MERGE_HEAD`）**：在写盘与搬移目录前 fail-closed 拒绝提交（避免先搬移再因 `git commit --only` 不支持合并而报错）。
  2. **归档目标已存在或命中受保护脏基线（`dest_exists` / `protected_baseline_collision`）**：**不阻断业务代码提交**；自动降级为 `archive: false`（沿用原原地更新 `task.json` 行为），保留任务在顶层，返回 `archived: false, archiveCommitted: false, archiveReason` 并在 CLI 打印 `⚠ 未归档` 提醒。
  3. **任务原路径或新归档路径命中任意 `.gitignore` 规则（全忽略或部分忽略），或 `git check-ignore` / 索引查询失败**：**保留磁盘归档**，但**绝不将旧路径删除或新路径文件纳入本次提交**（既不 `git add -f`，也不产生单边删除），且**不清理原 `oldStagedOnly` 暂存项**；仅提交 `targetFiles`，返回 `archived: true, archivedTo, archiveCommitted: false, archiveReason: "gitignored" | "gitignore_check_failed" | "git_index_check_failed"`。
  4. **无初始提交仓库（`unborn HEAD`）**：若 `oldStagedOnly.length > 0`（原任务路径已有 `A`/`AM` 暂存，无法用 `--only` 且变更索引在硬中断下难还原原 blob），自动降级为 `archive: false` 保留原地并按原 `foreignStaged` 规则保护既有暂存；仅当 `oldStagedOnly.length === 0` 且可归档入库时，将 `newFiles` 随 `targetFiles` 经 `git add` 纳入初始提交（并将 `unbornAddedPaths` 持久化进 `pendingCommit` 供硬中断清理）。
- **执行顺序（在 `acquireArchiveLock` 互斥保护内执行提交临界区）**：
  1. 完成原有前置校验（活跃循环、红队作业与门禁、基线漂移、`--files` 白名单、`targetFiles.length > 0`、`readTaskMeta`、`checkMergeInProgress`）。
  2. 获取 `acquireArchiveLock(realRoot)` 后重新读取 `state` 并二次校验当前任务与状态未变（杜绝与并发 `next` / 终态归档竞争）。
  3. 预检归档条件，**搬移前**采集 `oldTracked`、`oldStagedOnly`、`oldFiles`（含拟写入的 `task.json` 原路径防新写文件命中原路径忽略规则）及 `oldIgnoreCheck`。
  4. 写入预提交锚点 `task.pendingCommit`（含 `ownerPid: process.pid`、`baseHead`、`archiveFrom`、`archivedTo`、`prevTaskJson`、`commitFiles: null`、`intentPaths: []`、`unbornAddedPaths: []`、`committedSha: null`），立刻 `saveLoopState`，再执行 `completeTask(realRoot, { id: task.id, archive: canMoveToArchive, allowDuringLoop: true, now })`。
  5. 搬移完成后采集 `newFiles` 与 `newIgnoreCheck`，计算 `archiveCommittable` 与最终 `commitFiles`；同时提前算出将要执行 `add -N` 的精确路径列表 `intentPaths`（`hasHead` 下所有 `currentSnapshot[rel]?.status === "??"` 或属于 `newFiles` 的路径）或 `!hasHead` 下的 `unbornAddedPaths = commitFiles`，**在首次修改 Git 索引前**刷新持久化 `task.pendingCommit`（含 `commitFiles`、`intentPaths`、`unbornAddedPaths`、`archiveCommitted`、`archiveReason`、`cleanupStagedOnly`）。
  6. 执行 Git 索引准备与提交：
     - `hasHead === true`：逐项 `git --literal-pathspecs add -N -- <rel>`（记入 `intentAdded`）后 `git --literal-pathspecs commit --only -m <message> -- ...commitFiles`；
     - `hasHead === false`：`git --literal-pathspecs add -- ...commitFiles` 后 `git commit -m <message>`。
  7. **提交成功后立刻拿到 `commitSha` 并第一时间持久化 `task.pendingCommit.committedSha = commitSha`**（先于 `onAfterGitCommit` 与 `cleanupArchivedStagedOnlyIndex`，消除 `committedSha` 落盘前崩溃与外部前进 `HEAD` 的歧义窗口）。
  8. 若 `archiveCommittable && oldStagedOnly.length > 0`，执行 `cleanupArchivedStagedOnlyIndex(state.gitRoot, oldStagedOnly)`：
     - 若索引清理失败（如 `.git/index.lock` 被占）：**不回滚已成功的提交**，更新 `task.pendingCommit.cleanupStagedOnly = cleanupRes.failedPaths`、`ownerPid: null` 并落盘抛错，提示重跑 `ftl loop next` 完成索引收尾。
  9. 清理 `task.pendingCommit`，写入 `task.status = "completed"`、`task.commitSha`、`task.committedFiles`、`task.archivedTo`、`task.archiveCommitted`、`task.archiveReason`、`state.currentTaskId = null` 并落盘，在 `finally` 释放 `archive.lock`。
- **返回值增量字段（向后兼容）**：
  - `commitLoopTask` 保留全部既有字段，新增 `archived: boolean`、`archivedTo: string | null`、`archiveCommitted: boolean`、`archiveReason: string | null`；
  - `buildLoopSummary` 的 `commits[]` 新增 `archivedTo`、`archiveCommitted`、`archiveReason`；
  - `finalizeLoopArchive` 保留为 `nextLoopTask` 终态幂等兜底（对预完成/历史未归档任务仍可自动归档）。

#### 3.2 `archiveTask` 循环锁精准化与锁互斥（`src/core/runtime/task.js`）
- 修改 `archiveTask`（L393-400）：
  - 首先若 `.trellis/.runtime/loop/archive.lock` 存在且记录的 `pid` 仍存活（通过复用 `isPidAlive`），直接拒绝手工归档（消除终态归档/单任务提交持锁期间的并发窗口）；
  - 若存在运行中 `ftl loop` 且目标任务在 `runningLoop.tasks` 中，**仅当** `runningLoop.currentTaskId === info.id || runningLoop.tasks[info.id]?.status !== "completed" || Boolean(runningLoop.pendingArchive)` 才拒绝；对队列中**已 `completed` 且非当前任务**的项直接放行手工 `ftl task archive` / `ftl task archive --completed`。
- `completeTask`、`switchTask`、`clearCurrentTask` 循环锁保持严格不变。

#### 3.3 `ftl loop` CLI 提示补齐（`src/commands/loop.js`）
- `ftl loop commit` 非 JSON 输出明确展示归档结果（已归档入库目标路径 / 仅磁盘归档原因 / `⚠ 未归档` 原因），并追加 1 行 `  下一步: ftl loop next`。
- `ftl loop stop`（含 `--reset`）后纯只读检查 `countCompletedUnarchivedTasks(opts.target)`，若有遗留已完成未归档任务追加 1 行提示，0 项静默。

#### 3.4 `SessionStart` 滞留进行中任务只读感知（`src/core/runtime/hook.js`）
- 新增只读 helper `summarizeOtherUnfinishedTasks(projectRoot, currentTaskId)`：复用 `listTasks(projectRoot)`，**严格过滤 `item.status === "in_progress" && item.id !== currentTaskId`**（排除 `unknown` 与当前活跃任务）；仅当剩余数量 `> 0` 时输出 1 行：
  `未归档进行中任务：${count} 个（${sample}${suffix}）。若已验收完结，请运行 \`ftl task complete <id>\` 归档。`
- 当前仅存在 `.current-task` 指向的活跃任务或无滞留项时严格静默。

#### 3.5 模板与活规范最小同步（严守体积预算）
- `templates/skills/ftl-push/SKILL.md`：
  - Step 1 预检命令升为 `ftl task list --all --json`；
  - Step 2 **收紧“默认做完即自动归档”口径**：代码改动已交付时**默认收尾归档**——即使仍有 `[上线后验证]` / 真机试用 / 等时间观察类非编码项，也直接随提交自动归档（未验项如实记录，后续发现问题另开任务），**仅当明确仍有未写完的代码实现时**才标为「阶段性保留」并写出剩余编码工作；同时对顶层已 `completed` 未归档任务默认纳入本轮计划标为「补归档已完成 `<id>`」；
  - Step 3「任务归档」栏与 Step 4 执行前复核区分两类：`in_progress` 走 `ftl task complete <id>`，`completed` 补归档走 `ftl task archive <id>`（复核 `ftl task list --all --json` 状态未变，严禁无参调用，`.gitignore` 忽略仅磁盘归档）。
- `templates/skills/ftl-loop/SKILL.md`：说明 `ftl loop commit` 默认单任务随提即归档、`next` 终态作遗留兜底，并在命令示例 `#6` 后显式补上 `#7 再次运行 ftl loop next --json 推进下一项或收敛循环终态`。
- `templates/workflow.md`（收紧同义措辞，严格 **≤ 6,144 B**）：
  - 尺度二明确：任务代码交付随 `ftl-push` 默认自动归档（不因待线上/真机观察长期挂在顶层）；确因发版/验证留存的任务，确认通过当轮主动执行 `ftl task complete <id>` 归档；
  - 尺度三同步 `ftl loop` 为“单任务提交即归档、终态兜底”。
- 同步本仓托管副本（`.trellis/workflow.md`、`.claude/skills/`、`.agents/skills/`、`.trellis/.template-hashes.json`）与 `.trellis/spec/flower-trellis/cli/runtime-and-loop.md`。

---

### 4. 并发、超时与失败回滚路径

1. **跨进程并发互斥（红队 P1-1 收敛）**：
   - `commitLoopTask`（提交临界区）、`nextLoopTask`（当检测到 `activeTask.pendingCommit` 需要自愈或回滚时）与 `finalizeLoopArchive` **共用同一把 `O_EXCL` 互斥锁 `.trellis/.runtime/loop/archive.lock`**（含死 PID 陈旧锁回收），持锁后重新读取 `state.json`；
   - `pendingCommit.ownerPid` 存活时并发 `next` 同样拒绝接管并明确报错，彻底消除终端 A 正在跑 `pre-commit` 时终端 B 跑 `next` 误回滚现场的竞态。
2. **同步失败原子回滚**：
   - `commitLoopTask` `try` 块内任何失败（`pre-commit` 拒绝、`git add -N` 失败等）触发 `rollbackCommitPrep()`：① `git --literal-pathspecs reset -q -- ...intentAdded`（仅清本轮新增 intent-to-add，不动原 `A `/`AM` 与 `wip-staged`）；② `!hasHead` 时按 `unbornPrevIndexBytes` 逐字节还原 `.git/index`；③ 若已搬移目录，移回 `info.absPath` 并 `tryRemoveEmptyArchiveParents`；④ 恢复 `prevTaskJson` 与 `prevCurrentTask`；清除 `task.pendingCommit` 并落盘。
3. **三类崩溃窗口自愈（`nextLoopTask` 持 `archive.lock` 执行，红队 P1-2 / P1-3 收敛）**：
   - **提交核验（优先判断提交是否已落盘）**：
     1. 若 `pending.committedSha` 已落盘，直接用该 SHA 核验 `commitFiles` / `message` / 红队门禁；
     2. 若 `pending.committedSha` 为空但 `currentHead && currentHead !== pending.baseHead`（极窄窗口：`git commit` 刚落盘即崩溃且另一终端又推进了 `HEAD`），在 `pending.baseHead..HEAD`（上限最近 20 个提交；无 `baseHead` 时扫最近 20 个提交）内按 `commitFiles` + `message` 查找匹配提交；
     3. 若命中合法提交（**窗口 B / C**）：执行 `cleanupArchivedStagedOnlyIndex(pending.cleanupStagedOnly)`（失败则持久化 `committedSha` 与剩余 `cleanupStagedOnly`、释放锁并抛错等待下次重跑 `next`）；清理成功后晋升遗留改动（`isQueuedTaskMetaPath` 已自动排除队列任务归档路径）、清除 `pendingCommit` 并推进 `activeTask` 至 `completed`。
     4. **严防误回滚（fail-closed）**：若 `currentHead !== pending.baseHead` 且范围内未找到匹配提交，说明状态存在外部歧义，**严禁回滚目录或清除 `pendingCommit`**，直接报错提示人工核查 Git 历史。
   - **仅当确认 `currentHead === pending.baseHead`（提交确定未发生，窗口 A）**：
     1. 先按持久化的 `pending.intentPaths` 执行 `git --literal-pathspecs reset -q -- ...intentPaths`（或无 `HEAD` 时按 `pending.unbornAddedPaths` 执行 `git --literal-pathspecs rm --cached -q --ignore-unmatch -- ...unbornAddedPaths`），彻底清除硬中断遗留索引痕迹；
     2. 若 `archiveFrom` 不存在而 `archivedTo` 存在，将目录移回 `archiveFrom`、`tryRemoveEmptyArchiveParents` 并还原 `pending.prevTaskJson`；
     3. 清除 `activeTask.pendingCommit` 并保存状态，无缝续跑 `activeTask`。
4. **超时控制**：
   - `commitLoopTask` 内的 `listTrackedFilesInHead`、`listIndexFiles`、`checkMergeInProgress`、`checkGitIgnoredPaths`、`cleanupArchivedStagedOnlyIndex` 统一沿用 10s `DEFAULT_ARCHIVE_GIT_OP_TIMEOUT_MS`；用户业务 `git commit --only` 不额外强加短超时，避免误杀正常的测试/Lint `pre-commit` 钩子。

---

### 5. 真实行为验证计划

- **自动化回归测试（全部基于真实临时 Git 仓库、真实磁盘与真实 CLI 进程）**：
  1. `test/js/m2b-loop.test.js`：
     - `commitLoopTask` 随提即归档覆盖**已追踪旧任务**、**未追踪新任务**、**`A `/`AM` 预暂存任务**（入库最新工作区内容、清旧 `A ` 暂存、`wip-staged.js`/`wip-unstaged.js`/`notes.tmp` 100% 不动）；
     - **中途停下发版场景**：3 任务队列完成前 2 个后不跑第 3 个，前 2 个已在各自 commit 中归档入库，第 3 个留顶层；
     - **`.gitignore` 全忽略、局部忽略与已暂存 `AM` + 原路径忽略规则（P1-5）**：仅磁盘归档不强提、绝不提交单边删除、保留未提交任务原暂存且不污染后续 `t2`；
     - **跨任务手工归档隔离（P1-4）**：B 活跃期间手工 `ftl task archive A` 后执行默认 `commitLoopTask`，B 的提交绝不混入 A 的归档目录；
     - **`pre-commit` 拒绝回滚**（`A `/`AM` blob、工作区内容、目录位置、`task.json`、`wip-staged.js` 100% 无损恢复）与 `MERGE_HEAD` 提前拒绝、`dest_exists` 冲突降级不阻断代码提交；
     - **三类崩溃与并发保护（P1-1 / P1-2 / P1-3）**：
       - `archive.lock` / `pendingCommit.ownerPid` 存活时并发 `next` 与手工 `archiveTask` 均被拒绝；
       - `add -N` 后（及无 HEAD `git add` 后）提交前硬中断 → `next` 自动清理遗留索引痕迹并移回目录还原 `in_progress`；
       - `onAfterGitCommit` 提交后写盘前中断、`.git/index.lock` 导致索引清理失败 + 外部前进 `HEAD` 后重跑 `next` 自愈；
       - `committedSha` 未落盘且 `HEAD` 已前进但存在匹配提交时由 `baseHead..HEAD` 扫描自愈；`HEAD` 前进但无匹配提交时 fail-closed 报错绝不误回滚；
     - `archiveTask` 循环锁精准放行（已完成非当前项放行，`in_progress`/`pending` 仍锁定）及 `finalizeLoopArchive` 对预完成任务兜底不退化；
     - `ftl loop commit` / `ftl loop stop` 真实 CLI 文本输出验证。
  2. `test/js/m1-runtime.test.js`：
     - `SessionStart` 对非当前顶层 `in_progress` 任务输出 1 行提醒，忽略 `status === "unknown"`（无 `task.json` 历史目录，P2-1），仅当前任务或无任务时静默零噪音。
  3. `test/js/m2a-skills-deupstream.test.js`：
     - 断言 `ftl-push` 预检/复核用 `ftl task list --all --json`、覆盖默认交付即归档与滞留 `completed` 补归档；断言 `ftl-loop` 说明随提即归档与末次 `next` 收敛；断言 `workflow.md` 尺度二归档口径。
  4. `node scripts/check-v1-budget.mjs` + `node bin/flower-trellis.js spec lint --strict` + 全量 `npm test`。
- **写后红队**：写完后对真实 diff 跑物理只读 `ftl red-team start --mode diff`（最多 2 轮停损）。
