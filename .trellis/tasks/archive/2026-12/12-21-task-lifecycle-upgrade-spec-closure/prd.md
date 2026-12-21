# 收口任务归档入库、空 PRD 防护、升级后置治理与 ftl-spec 顺手清理

## Goal

补齐 Flower Trellis 1.0 的 4 处流程与运行时断链，在不回退到 0.6 重型多文件双状态机的前提下，实现任务、活规范与升级流程的轻量端到端闭环：

1. **任务归档入库闭环（`.trellis/tasks/` 保持团队共有、不进 `.gitignore`）**：普通交互收尾通过 `ftl-push` 确认后同步执行 `ftl task complete` 并将归档任务随代码一起精确入库；`ftl loop` 到达终态（`completed` / `finished_with_blocks`）时自动将本轮已完成任务归档至 `.trellis/tasks/archive/<YYYY-MM>/<id>/` 并做精确本地提交（不碰无关 dirty/staged、不自动 push）。
2. **空骨架 `prd.md` 防护（单向一次性写入，不做开发期反复同步）**：`ftl-design` 落盘 `design.md` 时若同目录 `prd.md` 仍为空骨架，一次性同步写入精炼目标、范围与验收标准；`ftl loop start` 拦截空骨架 `prd.md`（提供 `--allow-empty-prd` 显式豁免），`ftl-check` 对活跃任务给出空 PRD 提醒。
3. **`ftl-spec` 触发时顺手修机械病灶**：当任务途中或写后评估触发 `ftl-spec` 且发现 `.trellis/spec/` 存在纯机械病灶（死路径、断链、静态目录树、硬编码行号、无专属条款的 0.6 泛工程思考模板）时，无论本次代码改动本身是否 `no-op`，均顺手原地清理；涉及现行有效条款的无替代删减仍坚持先列对照表确认。
4. **1.0 升级流程收口**：`ftl update` / `ftl self-update` 输出结构化 `specHealth` 与 `unarchivedCompletedTasks`（清理 0.6 遗留文案）；单项目升级完成后由 `ftl-update` 同轮直进 `ftl-spec prune` 处理告警并按需归档已完成任务，最后合并进一次 `ftl-push` 确认提交。

## Scope

- **包含**：
  - `src/core/runtime/task.js`：确定性空骨架 PRD 检测 `isEmptyPrdSkeleton`；
  - `src/core/loop/index.js` & `src/commands/loop.js`：启动空 PRD 门禁（含 `--allow-empty-prd`）与循环终态自动归档已完成任务并精确本地提交；
  - `src/commands/update.js` & `src/commands/self-update.js`：结构化升级后健康报告、清理 0.6 残留输出文案与动态 `ai_instruction`；
  - `templates/workflow.md`（严守 ≤ 6 KB）与 `templates/skills/ftl-{design,push,spec,update,check,loop}/SKILL.md`（严守总预算 ≤ 140 KB）及本仓同步产物与活规范更新；
  - 对应单元测试与真实 Git 行为回归测试。
- **不包含（Out of Scope）**：
  - 不恢复 0.6 的 `brief.md` / `implement.md` / `*.jsonl`、`closeout` 双状态机或 SessionStart 3 天自动 GC；
  - 不将 `.trellis/tasks/` 加入 `.trellis/.gitignore`，不破坏 `.trellis/.gitignore` 的神圣保护白名单；
  - 不改变 `ftl update-all` 批量升级的保守边界（批量升级不自动改业务仓 `.trellis/spec/`）。

## Acceptance Criteria

- [ ] `isEmptyPrdSkeleton` 准确识别 `ftl task new` 默认空模板与纯标题/空列表项，对含任意实质正文的 `prd.md` 零误报；`ftl loop start` 默认以 `exit 2` 阻断空 `prd.md` 且支持 `--allow-empty-prd` 豁免。
- [ ] `ftl loop next` 进入终态（`completed` / `finished_with_blocks`）时自动将本轮 `completed` 任务移入 `.trellis/tasks/archive/<YYYY-MM>/<id>/` 并以精确路径本地提交（涵盖原先已追踪和未追踪任务文件），同时证明无关 staged/dirty 文件原封不动，`.gitignore` 忽略 `.trellis/` 或 merge-in-progress/hook 失败时 fail-safe 不卡死循环终态。
- [ ] `ftl update --json` 包含 `postUpdateHealth`，`ftl self-update` 输出结构化 `spec_health` / `unarchived_completed_tasks` 与按健康态分流的 `ai_instruction`，并移除 1.0 已废弃的 0.6 Trellis 冗余文案。
- [ ] 模板更新后 `node scripts/check-v1-budget.mjs`、`ftl spec lint --strict` 与全量 `npm test` 全部通过（`workflow.md` ≤ 6 KB、14 个 Skill 渲染守卫零缺陷）。
