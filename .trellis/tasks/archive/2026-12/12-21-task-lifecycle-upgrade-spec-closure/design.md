## 技术方案设计：收口任务归档入库、空 PRD 防护、升级后置治理与 ftl-spec 顺手清理

> 经写前只读红队 `rt-mxwmo7zy-227087`（`codex`）1 轮审查，7 项 P1（Git 参数顺序、`runGit` stdin/timeout、`A `/`AM` 暂存态无损保护、`state.pendingArchive` 崩溃自愈、`startLoop` 保留 `blockedTasks` 兼容契约、升级后仅任务积压分支）已全部核实并收敛进本定稿。

### 1. 现有约束与真实锚点

- **涉及模块与真实符号**：
  - `src/core/runtime/task.js`：`createTask`、`completeTask`、`archiveTask`、`countCompletedUnarchivedTasks`、`getCurrentTask`
  - `src/core/loop/index.js`：`runGit`（当前 L36-42 无 `input` 且无 `timeout`）、`startLoop`（当前 L509-515 返回 `blockedTasks`）、`nextLoopTask`（L568-688）、`commitLoopTask`（L1953-1984 已有 `pendingCommit` 与 `git --literal-pathspecs commit --only`）、`scanUnresolvedOpenQuestions`、`isQueuedTaskMetaPath`、`isPathTrackedInHead`、`captureGitDirtySnapshot`
  - `src/commands/loop.js`：`parseLoopArgs`、`loop`（L568-605 读取 `res.blockedTasks`）、`printLoopHelp`
  - `src/commands/update.js`：`update`（L187-202 仅非 JSON 打印 `lintProjectSpecs` / `countCompletedUnarchivedTasks`）
  - `src/commands/self-update.js`：`executeSelfUpdate`、`printFlowerUpdateResult`（L126-127、L186-187、L255-258）
  - `templates/workflow.md`（当前 5,898 B，硬上限 6,144 B）
  - `templates/skills/ftl-{design,push,spec,update,check,loop}/SKILL.md`（当前 14 个合计 101.4 KB，硬上限 140 KB）
  - 本仓同步副本（`.trellis/workflow.md`、`.claude/skills/ftl-*/SKILL.md`、`.agents/skills/ftl-*/SKILL.md`）与活规范（`.trellis/spec/flower-trellis/cli/{runtime-and-loop,sync-and-migration}.md`）
- **遵循的 `.trellis/spec/` 不变量**：
  - `architecture-and-boundaries.md`：`templates/workflow.md` ≤ 6 KB；14 个 `ftl-*` Skill ≤ 140 KB；模板零裸 `ft` 命令；输出模板通过 `scripts/check-v1-budget.mjs` 四类渲染守卫；业务仓 `.trellis/scripts/` 恒为 0 B。
  - `runtime-and-loop.md`：循环内 `commitLoopTask` 保持 `archive: false` 确保单任务精确回滚与下游 DAG 查询；所有 Git 提交使用 `git --literal-pathspecs commit --only` 绝不污染无关 staged/dirty，严禁自动 `git push`；`ftl hook session-start` 保持纯只读轻量零副作用。
  - `sync-and-migration.md`：`.trellis/spec/**`、`.trellis/tasks/**`、`.trellis/.gitignore` 属于神圣保护白名单，同步引擎绝不擅自改写；`--dry-run` 严格零写盘；兼容 `test/js/update-check.test.js:593` 的 `post_action_preview: run_trellis_push_after_real_update`。

---

### 2. 方案对比（最简基准 vs 完整方案）

| 维度 | 方案 A：最简可行方案（默认基准） | 方案 B：重型自动化方案 |
| --- | --- | --- |
| 核心思路 | 不新增状态机/后台 GC/新文件类型：1) `task.js` 新增纯函数 `isEmptyPrdSkeleton`；2) `loop` 在 `startLoop` 补空 PRD 门禁，在 `nextLoopTask` 终态跃迁时复用 `state.pendingArchive` 一次归档并本地精确提交已完成任务；3) `update`/`self-update` 复用既有 `lintProjectSpecs` + `countCompletedUnarchivedTasks` 输出结构化健康字段和组合式 `ai_instruction`；4) 6 个 Skill + `workflow.md` 精炼衔接闭环 | 恢复 0.6 式 `closeout` 双状态机 + `SessionStart` 后台定时物理 GC 锁 + 自动改写 `.trellis/.gitignore` + 在 `ftl update` CLI 内直接写启发式自动修改 `.trellis/spec/` Markdown |
| 改动范围 | `src/core/runtime/task.js`、`src/core/loop/index.js`、`src/commands/{loop,update,self-update}.js`、`templates/workflow.md`、`templates/skills/ftl-{design,push,spec,update,check,loop}/SKILL.md` + 对应单测与活规范 | 额外引入跨进程文件锁、独立 GC journal、SessionStart 写盘副作用、启发式 Markdown 重写器，违背 1.0 极简定位与神圣白名单 |
| 优点 / 风险 | 零新状态文件、零 SessionStart 写盘副作用、严格防止回到 0.6 繁重同步；唯一变更影响是 `startLoop` 默认阻断空骨架 `prd.md`（提供 `--allow-empty-prd` 显式豁免并同步更新既有单测夹具） | 复杂度高、SessionStart 写盘打 commit 易与并发窗口冲突、CLI 自动改用户 `.trellis/spec/` 违背神圣白名单与可替代性判据 |
| 取舍结论 | ✅ **推荐**（完全满足 4 项闭环，代码增量克制、崩溃恢复与回滚边界清晰） | ❌ 因违背 1.0 极简与只读 SessionStart / 神圣白名单不变量放弃 |

---

### 3. 精确契约与数据/接口变更

1. **空骨架 PRD 判定（`src/core/runtime/task.js`）**：
   - 新增导出函数 `isEmptyPrdSkeleton(content)`：
     - 将内容按行拆解（处理 `\r\n`），剔除多行/单行 HTML 注释 `<!-- ... -->`、空行、Markdown 标题行（`/^#{1,6}\s/`）以及空列表/空复选框占位行（`/^[-*+]\s*(?:\[\s*\])?\s*$/`、`^\d+\.\s*$`）。
     - 若剩余非空实质行数为 `0`（或入参非字符串/为空），返回 `true`；否则返回 `false`。
   - **数据结构无变更**：`task.json` 与 `prd.md` 默认生成骨架保持原样，不增新字段、不增 `brief.md`/`implement.md`/`*.jsonl`。

2. **`ftl loop` 启动门禁、Git 封装扩展与终态自动归档（`src/core/loop/index.js`、`src/commands/loop.js`）**：
   - **`runGit(cwd, args, options = {})` 扩展**：
     - 支持可选 `{ input?: string, timeoutMs?: number }`；当传入 `input !== undefined` 时 `stdio` 使用 `["pipe", "pipe", "pipe"]` 并传递 `input`，否则保持 `["ignore", "pipe", "pipe"]`；支持 `timeout` 参数，统一暴露 `res.error?.code === "ETIMEDOUT"` 供超时回滚判定。
   - **启动门禁（`startLoop` + `ftl loop start`）**：
     - 新增选项 `allowEmptyPrd?: boolean`（CLI 标志 `--allow-empty-prd`）。
     - 在 `startLoop` 扫描队列各任务 `prd.md` 时：跳过已 `status === "completed"` 的历史已完成项；对未完成项：
       - 若 `prd.md` 缺失或 `isEmptyPrdSkeleton(prdRaw)` 为 `true`（且未传 `allowEmptyPrd`），收集到 `emptyPrdTasks: string[]`；
       - 同时继续收集原有 `blockedTasks: Array<{ id, questions }>`（**保留原字段名 `blockedTasks` 不变，保证与 `src/commands/loop.js` 及既有测试兼容**）。
     - 当 `blockedTasks.length > 0 || emptyPrdTasks.length > 0` 时返回 `{ ok: false, exitCode: 2, blockedTasks, emptyPrdTasks, error }`；CLI 文本模式分别输出未决问题列表与空骨架 PRD 任务列表。
     - **限制与影响说明**：此前用 `ftl task new` 创建后未填 `prd.md` 也可直接启动 `ftl loop`；变更后默认 `exit 2` 拦截，保护无人值守循环在上下文压缩后不丢失目标与验收标准，确需跳过时显式传 `--allow-empty-prd`。
   - **终态自动归档入库与崩溃自愈（`nextLoopTask`）**：
     - `commitLoopTask` 保持 `archive: false` 不变（保留单任务回滚与下游 DAG 查询不变量）。
     - 新增可选测试钩子与超时参数：`nextLoopTask(projectRoot, options = {})` 支持 `gitCommitTimeoutMs`（默认 `30_000` ms）与 `onAfterArchiveMove` / `onAfterArchiveCommit`（供确定性崩溃恢复回归测试）。
     - **两阶段持久化锚点 `state.pendingArchive`**（复用 `task.pendingCommit` 设计模式，直接落盘在既有 `.trellis/.runtime/loop/state.json`，不建新状态文件）：
       - 仅在 `nextLoopTask` 中检测到 `state.pendingArchive`（重入自愈）或 `state.status === "running"` 且已无更多就绪任务准备收敛终态时触发 `finalizeLoopArchive(realRoot, state, options)`：
       - **首次规划（无 `state.pendingArchive` 时）**：
         1. 遍历 `state.order` 中 `state.tasks[id].status === "completed"` 且仍位于顶层 `.trellis/tasks/<id>/` 的任务（`failed` / `blocked` 任务留顶层不动）；逐项预检任务目录与预估归档目标不与 `state.protectedBaseline` 冲突且无软链/目标冲突（冲突项记入 `skipped`）；
         2. **移动目录前**采集原路径的 Git 索引快照：
            - `oldTrackedInHead`：通过 `git ls-tree -r --name-only -z HEAD -- <oldDir>` 列出在 `HEAD` 中被追踪的旧路径；
            - `oldStagedOnly`：通过 `git ls-files --stage -z -- <oldDir>` 减去 `oldTrackedInHead`，精确识别原目录中仅处于暂存新增（`A `）的索引条目；
         3. 将整批归档计划写入 `state.pendingArchive = { tasks: [{ id, from, to, oldTracked, oldStagedOnly }], skipped, baseHead, message: "chore(task): archive completed loop tasks", startedAt }` 并立刻 `saveLoopState`；
       - **执行与崩溃重入（有 `state.pendingArchive` 时）**：
         1. **提交后崩溃自愈检测**：若 `currentHead !== baseHead` 且 `HEAD` 的 commit subject 与 `pendingArchive.message` 匹配，且 `HEAD` 提交文件集恰好等于本批预期提交文件集（`expectedCommitFiles`），说明上次在 `git commit` 成功后、`state.json` 写盘前中断 → 清理残留的 `oldStagedOnly` 索引项（`git reset -q HEAD -- <oldStagedOnly>`），写入 `state.archiveResult = { archived, skipped, committed: true, commitSha: currentHead }`，清除 `state.pendingArchive` 并落盘终态；
         2. **幂等目录搬迁**：逐项检查：若 `from` 仍在且 `to` 不存在则执行 `archiveTask(realRoot, { id, allowDuringLoop: true })`；若 `from` 已消失且 `to` 已存在（上次搬完后中断重入）则视为已完成搬迁直接沿用；
         3. **`.gitignore` 过滤与单边删除防护**：
            - 递归枚举每个已归档任务 `to` 目录下的全部常规文件（跳过软链），通过 `runGit(gitRoot, ["check-ignore", "-z", "--stdin"], { input: newFiles.join("\0") + "\0", timeoutMs: 10_000 })` 检测被忽略路径：
              - 退出码 `0`：解析 NUL 分隔的被忽略路径集合；
              - 退出码 `1`：无路径被忽略；
              - 其他非零或超时：fail-safe 跳过自动提交（`committed: false, reason: "gitignore_check_failed"`）；
            - 对按任务粒度存在全部或部分新归档文件被忽略的情况：不将对应任务的任何旧追踪删除纳入本次提交（避免提交“只删旧文件、新归档被忽略”的单边删除）；若全部归档任务均因忽略被排除，则保留磁盘归档、跳过自动提交（`committed: false, reason: "gitignored"`）；
         4. **边界跳过**：若仓库无 `HEAD`（`unborn_head`）或存在 `.git/MERGE_HEAD`（`merge_in_progress`），保留磁盘归档、跳过自动提交，清除 `state.pendingArchive` 并落盘终态；
         5. **精确本地提交（绝不提前破坏原 `A `/`AM` 暂存态）**：
            - 仅对最终待提交的 `newArchivedPaths` 执行 `git --literal-pathspecs add -N -- <newRel>`（记录 `intentAdded`）；
            - 持久化 `pendingArchive.expectedCommitFiles` 到 `state.json`；
            - 使用**顶层参数顺序**执行带超时的精确提交：
              `git --literal-pathspecs commit --only -m "chore(task): archive completed loop tasks" -- <oldTrackedPaths...> <newArchivedPaths...>`（`timeoutMs: options.gitCommitTimeoutMs ?? 30_000`）；
            - **提交成功**（或超时后二次核验发现 `HEAD` 已实际落盘且与 `expectedCommitFiles` 一致）：仅在此时执行 `git reset -q HEAD -- <oldStagedOnlyPaths>` 清除已归档任务的旧 `A ` 索引残留（绝不触碰任何无关 `wip-staged.js`），写入 `state.archiveResult = { archived, skipped, committed: true, commitSha }`，清除 `state.pendingArchive` 并落盘终态；
            - **提交失败或超时且 `HEAD` 未落盘**：
              - 立即 `git --literal-pathspecs reset -q -- <intentAdded>` 清掉新增 `intent-to-add` 痕迹（原 `A `/`AM` 暂存条目从未被改写，100% 保留）；
              - 按逆序将本次已搬迁的目录 `fs.renameSync(to, from)` 移回原顶层路径（恢复提交前磁盘与索引的 100% 一致态，消除 `AD`/`D` 悬挂，同时保留无关 `wip-staged.js` 不动）；
              - 清除 `state.pendingArchive`，写入 `state.archiveResult = { archived: [], rolledBack, skipped, committed: false, reason: timedOut ? "commit_timeout" : "commit_failed", error }`，**并正常将 `state.status` 落盘为终态（`completed` / `finished_with_blocks`）防循环死锁**，提示用户修复后运行 `ftl task archive --completed`。

3. **升级后健康感知结构化与 0.6 文案清理（`src/commands/update.js`、`src/commands/self-update.js`）**：
   - 在 `src/commands/update.js` 导出纯只读 helper `collectPostUpdateHealth(target, report = null)`（复用 `lintProjectSpecs` + `countCompletedUnarchivedTasks`，独立 `try/catch` 容错不阻断升级）：
     ```js
     {
       spec: { scannedFiles, errors, warnings, topFiles } | null,
       unarchivedCompletedTasks: { count, ids } | null,
       legacyPreservedCount: number,
     }
     ```
   - `ftl update`：非 `--dry-run` 且无 `fatalReplayError` 时将 `report.postUpdateHealth` 写入 `report`（`--json` 与文本模式一致采集；文本模式全健康静默）。
   - `ftl self-update`：
     - 清理 L126-127 已废弃的 `Apply Overwrite to all` / `--skip-all` / `--create-new` 注释，清理 `--dry-run` 预览里 1.0 项目冗余的 `捆绑 Trellis` / `项目 Trellis` 两行（仅当项目为 0.6 legacy 且与 `flowerVersion` 不同时才展示）；
     - 保留 `post_action_preview: "run_trellis_push_after_real_update"` 与 `post_action: "run_trellis_push_confirmation"` 键名向后兼容；
     - 真实更新完成后调用 `collectPostUpdateHealth(ctx.target)`，在 `<flower-update-result>` 新增结构化字段 `spec_health` 与 `unarchived_completed_tasks`，并按 **Spec 健康状态与待归档任务数量两个独立条件组合**生成 `ai_instruction`：
       - 若存在 Spec error/warn：先加载 `ftl-spec` 执行 `prune`（纯机械病灶直接清理，无替代删减列对照表确认）；
       - 若存在已完成未归档任务（`count > 0`）：顺带执行 `ftl task archive --completed` 归档（即使 Spec 为 0 错误 0 警告也同样触发！）；
       - 最后统一加载 `ftl-push` 展示包含本次升级及同轮清理/归档结果的精确提交计划等待一次确认（两项均健康时直接进 `ftl-push`）。

4. **模板与 Skill 契约收口（严守预算：单向写入、零 0.6 同步负担）**：
   - `templates/workflow.md`（压紧措辞严守 ≤ 6,000 B）：尺度一/二收尾明确有活跃任务时在 `ftl-push` 确认后同步 `ftl task complete` 归档入库、触发 `ftl-spec` 时顺手修纯机械 Spec 病灶；尺度二明确 `prd.md` 一次写定精炼目标/范围/验收标准（不做开发期反复同步）。
   - `templates/skills/ftl-design/SKILL.md`：Step 2 增加单向一次性规则——有任务目录且 `prd.md` 为空骨架时，落盘 `design.md` 同轮顺手把已对齐的目标、范围与可证伪验收标准写入 `prd.md`（15~30 行，不写实现细节、不做开发期双份同步）。
   - `templates/skills/ftl-push/SKILL.md`：Step 1 查 `ftl task current --json`；Step 3 计划明示收尾任务归档（未确认前不提前写盘）；Step 4 确认后先执行 `ftl task complete` 归档，再把旧追踪路径删除（`git add -u -- .trellis/tasks/<id>`）+ 归档新路径 + 业务改动一并精确提交（`.trellis/` 被忽略时严禁 `-f`）。
   - `templates/skills/ftl-spec/SKILL.md`：模式 1（查规范）与模式 3（自主评估）明确——加载 `ftl-spec` 时，无论本次代码改动本身是 `written` 还是 `no-op`，只要 `SessionStart` 或核验发现纯机械病灶（死路径/断链/目录树/行号/无专属条款的 0.6 思考模板），直接顺手原地修掉并纳入本轮提交计划；涉及无替代删减仍坚持先列对照表确认。
   - `templates/skills/ftl-update/SKILL.md`：Step 3 接入升级后置治理——单项目升级完立即检查 `spec_health` 与 `unarchived_completed_tasks`，有 Spec 病灶同轮加载 `ftl-spec` `prune` 清理、有已完成未归档任务执行 `ftl task archive --completed`，最后汇总进同一份 `ftl-push` 计划一次确认提交；`update-all` 保持保守仅提受管升级文件。
   - `templates/skills/ftl-check/SKILL.md`：Step 1 顺带检查活跃任务 `prd.md` 非空骨架；`templates/skills/ftl-loop/SKILL.md` 同步说明空 PRD 门禁（`--allow-empty-prd`）与终态自动归档本地提交。

---

### 4. 并发、超时与失败回滚路径

- **崩溃自愈与重入幂等**：通过 `state.pendingArchive` 覆盖“目录搬完后 CLI 中断”和“`git commit` 成功后 `state.json` 写盘前中断”两类故障窗口；终态已落盘后再次 `ftl loop next` 直接早退返回 `state.archiveResult`，绝不重复归档或重复提交。
- **暂存态无损保护与失败回滚**：提交前只读采集 `oldTrackedInHead` 与 `oldStagedOnly`，绝不在 `git commit --only` 成功前修改或 `reset` 任何原暂存条目；提交失败或超时后先核验 `HEAD` 是否实际已落盘，未落盘则清除 `intentAdded` 并逆序移回目录，完整恢复原 `A `/`AM` 暂存态与无关 `wip-staged.js`，循环正常落盘终态不死锁。
- **超时控制**：`runGit` 归档 `check-ignore` 限定 10s、归档 `commit --only` 默认限定 30s（支持测试注入 `gitCommitTimeoutMs`），防止阻塞式 hook 让无人值守循环无限挂在 `running`。
- **只读体检容错**：`collectPostUpdateHealth` 纯本地只读（<50ms），独立容错降级 `null`，永不因体检异常阻断升级结果。

---

### 5. 真实行为验证计划

- **自动化回归测试（全部验证真实磁盘、真实 Git 索引/提交与 CLI 退出码）**：
  1. `test/js/m1-runtime.test.js`：验证 `isEmptyPrdSkeleton` 各类空模板与非空正文判定；验证 `ftl update --json` 输出完整 `postUpdateHealth`。
  2. `test/js/m2b-loop.test.js`：
     - 更新既有空骨架测试夹具并验证：`startLoop` 默认以 `exit 2` 拦截空骨架 `prd.md`、支持 `--allow-empty-prd` 豁免、已 `completed` 项不误拦、空 PRD 与 `Open Questions` 混合阻断同时返回 `blockedTasks` 与 `emptyPrdTasks`；
     - 验证 `nextLoopTask` 终态自动归档入库：覆盖**未跟踪新任务**、**已追踪旧任务**、**预暂存 `A `/`AM` 任务文件**、**失败/阻塞任务留顶层**以及无关 `wip-staged.js`/`wip-unstaged.js`/`notes.tmp` 原封不动；
     - 验证异常兜底与崩溃自愈：`.gitignore` 全忽略或部分忽略（不产生单边删除）、`pre-commit` hook 拒绝（无损恢复 `A `/`AM` 与 `wip-staged.js` 且正常进入终态）、阻塞 hook 超时（`gitCommitTimeoutMs`）、搬迁后中断重入、提交后状态写盘前中断自愈、终态重复 `next` 幂等。
  3. `test/js/update-check.test.js`：验证 `self-update` 在三种组合下（仅 Spec 有病灶 / 仅存在待归档已完成任务 / 全健康）输出的 `spec_health`、`unarchived_completed_tasks` 与 `ai_instruction`，及 `post_action_preview` 兼容与 0.6 冗余行清理。
  4. `test/js/m2a-skills-deupstream.test.js` + `node scripts/check-v1-budget.mjs` + `node bin/flower-trellis.js spec lint --strict` + 全量 `npm test`。
- **写后红队**：写完代码与测试后执行物理只读 `ftl red-team --mode diff`（最多 2 轮停损）。
