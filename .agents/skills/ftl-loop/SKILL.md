---
name: ftl-loop
description: "显式触发的多任务自动推进循环（显式 DAG 依赖、脏基线隔离、Open Questions 门禁、红队实测与本地 commit-only 终态）。触发：自动推进、批跑任务、auto loop、ftl loop、按队列执行任务。"
---

# `ftl-loop` — 极简原生显式 DAG 任务循环与本地 `commit-only` 闭环

基于纯 Node.js 内置命令 `ftl loop`（状态存 `.trellis/.runtime/loop/state.json`，业务仓 `.trellis/scripts/` 保持 `0 KB`），支持显式 DAG 编排、脏基线隔离、压缩断点续跑与本地精确提交。

## 核心安全不变量

1. **脏基线隔离**：`ftl loop start` 记录工作区既有未提交改动（含预暂存文件）为 `protectedBaseline`，后续提交采用 `git commit --only` 严格排除受保护文件，且若基线文件发生漂移则拒绝提交；失败任务遗留改动自动晋升保护，绝不污染独立任务。
2. **Open Questions 前置门禁**：启动前自动扫描队列内各任务 `prd.md` 的 `Open Questions` 段落，存在未决问题时以 `exit 2` 阻断，必须先向用户确认（无阻塞或显式确认后再启动）。
3. **显式 DAG 依赖与局部阻断**：支持 `--depends-on <child:parent>` 及 `task.json` `depends_on` 合并并自动检环；某项任务失败仅将传递下游标为 `blocked`，无依赖的并行任务继续推进。
4. **单项质量闭环与停损/人工裁决规则**：红队门禁为显式可选项——启动时传 `--require-red-team` 后，`ftl loop commit` 由 CLI 硬阻断未绑定有效 `diff PASS` 的任务（`design PASS` 不替代 `diff PASS`，代码变动后自动失效）。单任务红队默认最多 **2 轮停损**（`red_team.max_rounds` 默认 `2`，可按需配置）；满轮仍为 `REVISE` 时停止推进交由用户人工裁决，仅在人工明确授权时允许 `--force` 放行；单测/构建失败通过 `ftl loop fail --retry` 独立计入修复预算上限。
5. **精确本地 `commit-only` 终态与活跃任务锁**：循环运行期间 CLI 自动锁定受管任务的手动 `ftl task complete/switch/clear/archive` 操作防止状态脱节；`ftl loop commit` 仅对当前任务自有改动范围（`--files` 仅允许在其内收缩，不得夹带未审查文件）执行本地 `git commit --only`（不传 `--no-verify`、不碰无关暂存），**严禁自动 `git push`、打 tag、发版或部署**。

## 标准推进命令

```bash
# 1. 启动队列（默认检查 Open Questions 并锁定脏基线；高风险批量可加 --require-red-team）
ftl loop start <task-a> <task-b> <task-c> --depends-on <task-b:task-a> --max-fix-rounds 2

# 2. 幂等拉取 / 上下文压缩后断点续跑下一就绪任务（自动激活 .trellis/.current-task）
ftl loop next --json

# 3. 实现代码与单测后执行红队复核（绑定当前 diff 指纹，最多 2 轮）
ftl loop red-team --mode diff

# 4. 校验未通过时申请修复重试（超预算自动转 failed 并仅阻塞下游）
ftl loop fail --retry --reason "单测失败：xxx"

# 5. 验证通过后精确本地提交并标记任务完成（严禁自动 push）
ftl loop commit -m "feat(<scope>): <摘要>"

# 6. 随时巡检状态或安全停止/重置（绝不触碰已提交代码）
ftl loop status
ftl loop stop [--reset]
```

当 `ftl loop next` 返回 `completed` 或 `finished_with_blocks` 时，汇总已完成 commit 与阻塞原因，交由用户决定后续 `git push`。

> **多仓边界**：`ftl loop` 按单个 Git 仓库边界执行脏基线隔离与精确提交；在 Submodule 或“仓库清单 + 脚本”多仓工作区中如需批跑，请针对单个目标子仓分别执行（`--target <子仓路径>`）。
