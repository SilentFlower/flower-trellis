# 优化任务归档闭环：循环随提即归档与滞留收口

## Goal

消除 1.0 在“多任务循环中途停下发版”与“任务阶段性保留等验证后无新代码提交”两类真实场景下的任务漏归档问题，同时严格保持 1.0 极简零仪式边界（不新增 Skill、状态文件、业务仓脚本或后台 GC）。

## Scope

- **包含**：
  - `ftl loop commit` 单任务提交时默认顺手自动归档当前任务至 `.trellis/tasks/archive/<YYYY-MM>/<id>/` 并随同一次提交入库（`.gitignore` 忽略降级仅磁盘归档、冲突跳过不阻断代码提交、失败完整回滚），保留 `ftl loop next` 终态归档兜底历史/预完成项；
  - `ftl task archive` 对运行中循环内已 `completed` 且非当前任务的项解除误锁；`ftl loop commit` / `ftl loop stop` 补齐下一步收敛或遗留归档提示；
  - `ftl-push` 预检改用 `ftl task list --all --json`，同时识别 `in_progress` 与滞留 `completed` 任务并分别归档入库；**收紧“默认做完即归档”口径**：代码改动已交付、仅剩 `[上线后验证]` / 真机或时间观察项时默认直接收尾归档（未验项如实记录，出问题另开任务），**仅当明确仍有剩余代码未写完时才「阶段性保留」**；
  - `templates/workflow.md` 尺度二补齐“代码交付默认自动归档；若确有阶段性留待发版/验证的任务，确认通过当轮主动执行 `ftl task complete <id>` 归档”，保持 `≤ 6 KB` 硬预算；
  - `SessionStart`（`src/core/runtime/hook.js`）在存在非当前活跃指针指向的顶层 `in_progress` 任务时输出一行纯只读提醒（无滞留时完全静默）。
- **不包含（Out of Scope）**：
  - 不恢复 0.6 的 `finish-work`、`record-session`、后台自动 GC、`SessionStart` 写盘/打 commit 或强制日常改动建任务目录；
  - 不改变 `ftl loop` 严禁自动 `git push` 的红线。

## Acceptance Criteria

- [ ] `ftl loop commit` 对已追踪、未追踪及 `A `/`AM` 暂存任务均在同一次提交中完成按月归档与入库，循环中途停下发版时已完成任务已在 `HEAD` 归档，不再遗留顶层目录；
- [ ] `ftl loop commit` 遇 `.gitignore` 全忽略或部分忽略时仅磁盘归档不强提、不产生单边删除；遇 `pre-commit` 拒绝时原子回滚代码、归档目录与 `task.json` 且 100% 保留 `A `/`AM` 暂存与无关 `wip-staged`；提交后写盘/索引清理中断可经 `ftl loop next` 无损自愈；
- [ ] 运行中循环内已 `completed` 且非当前任务的项允许手动 `ftl task archive`，而 `in_progress`/`pending`/`failed`/`blocked` 仍被锁定；
- [ ] `ftl-push` 预检覆盖 `ftl task list --all --json` 并明确区分 `in_progress`（`ftl task complete`）与滞留 `completed`（`ftl task archive`）；`ftl-loop` 与 `workflow.md` 同步更新并通过 `scripts/check-v1-budget.mjs`；
- [ ] `SessionStart` 在 `.current-task` 为空或指向其他任务且顶层存在 `in_progress` 任务时输出 1 行提醒，全健康/仅当前任务时静默零噪音；全量 `npm test` 与 `ftl spec lint --strict` 通过。
