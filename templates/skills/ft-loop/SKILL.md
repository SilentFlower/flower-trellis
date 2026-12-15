---
name: ft-loop
description: "显式触发的多任务自动推进循环（显式 DAG 依赖、脏基线隔离、Open Questions 门禁、红队实测与本地 commit-only 终态）。触发：自动推进、批跑任务、auto loop、ft loop、按队列执行任务。"
---

# `ft-loop` — 显式 DAG 任务队列与本地 `commit-only` 闭环

> **版本提示（`1.0.0-alpha.1`）**：纯 Node.js 原生命令 `ft loop` 将于 **M2b（`1.0.0-alpha.2`）** 交付；在 `alpha.1` 阶段可按下方完全等价的协议由主 Agent 显式逐项推进任务队列。

## 核心安全不变量

1. **脏基线隔离**：启动队列前记录当前工作区已有未提交改动为 `protected`，循环执行与提交绝不覆盖、回滚或混入这些既有改动。
2. **Open Questions 前置门禁**：任务 `prd.md` 存在未决 `Open Questions` 时先停下来向用户确认，绝不带着猜测盲写。
3. **显式 DAG 依赖与局部阻断**：按 `depends_on` 拓扑序推进；某项任务失败时仅标记该任务及下游依赖为 `blocked`，不误伤无依赖的并行任务。
4. **单项质量闭环**：每完成一项任务必须跑齐对应单测，复杂任务过 `ft-red-team`（最多 2 轮硬停损），涉跨层场景补跑 `ft-full-chain`。
5. **精确本地 `commit-only` 终态**：每项任务仅按精确文件范围做本地 `git commit`（参考 `ft-push`），**严禁自动 `git push`、打 tag、发版或部署**。

## 推进流程
1. 用 `ft task list` 确认待执行任务队列与依赖顺序，逐项校验 `prd.md` 无阻塞问题。
2. 对队列中下一个就绪任务：
   - 标记活跃并按需过 `ft-design`；
   - 实现代码与真实行为测试；
   - 高风险改动执行 `ft red-team --mode diff` 并完成三分类分诊；
   - 验证通过后调用 `ft-push` 做精确范围本地提交，随后 `ft task complete <id>`。
3. 全部就绪任务结束或触发修复预算上限时，输出简洁汇总（已完成 commit、阻塞项与原因），交由用户决定后续 `git push`。
