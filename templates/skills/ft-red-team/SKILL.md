---
name: ft-red-team
description: "调用物理只读红队 `ft red-team` 执行写前设计评审或写后 Diff 审查，并由主 Agent 执行三分类分诊与最多 2 轮硬停损。触发：红队、red team、审一下设计、审一下改动、交叉审查、review diff。"
---

# `ft-red-team` — 物理只读红队与两轮硬停损分诊

红队只负责**独立只读翻漏**，没有一票否决权；主 Agent 掌握**分诊与停损拍板权**，严禁为了刷出 `VERDICT: PASS` 陷入无止境返工。

## 调用命令

```bash
# 写前设计评审
ft red-team --mode design --file <design.md> "Audit design against existing codebase"

# 写后 diff 审查（默认自动选异构 Provider，对端不可用自动降级同厂商独立只读上下文）
ft red-team --mode diff "Audit current workspace changes"

# 第 2 轮复核（可重开干净上下文，或用 --resume last 同会话续接并透传 --context 驳回摘要，杜绝左右互搏）
ft red-team --mode diff --resume last --context "Round 1 rejected as intentional: <摘要>" "Review only Round 2 fixes"
```

可选覆写：`--provider <codex|claude>`、`--model <model>`、`--resume <session-id|last>`、`--role <file>`（临时替换角色卡）、`--hc`（已装 `herdr-core (hc)` 时默认后台零弹窗运行原版只读 TUI，运行中随时 `ft channel attach --last --observe` 围观，`Ctrl+\` 退围观绝不杀后台）、`--open`（在支持的分屏终端中自动拉起只读围观）、`--headless`（强制无头 `-p`/`codex exec` + stdin）、`--interactive`（纯人工接管立即返回 `exit 3`）、`--json`。

## 退出码处理（Fail-Closed）
- `0`：`VERDICT: PASS` → 直接通过；
- `2`：`VERDICT: REVISE` → 进入下方三分类分诊；
- `3`：`--interactive` 人工接管（未产出自动 `VERDICT`，**绝不可当作门禁通过**，需等待用户确认结果）；
- `10`（双端不可用/鉴权失败）、`12`（非法 VERDICT）、`13`（只读越界漂移）、`124/125`（超时）：**绝不静默跳过**，立即向用户报告原因与诊断信息。

## 主 Agent 强制分诊与 2 轮硬停损纪律

1. **三分类逐条核验（先读真实代码再定性，绝不照单全收）**：
   - **✅ 采纳**：真实用户路径可触发的 `P0` / `P1`（数据丢失、跨层契约断裂、回滚缺口、资源泄漏、误报/漏检、有害吞错兜底或显著过度防御膨胀）→ 修代码/删冗余 + 补回归测试；
   - **❌ 驳回**：假想本地攻击者（伪造本地状态、手工构造极端畸形语法）、过度防御、与上一轮意见左右互搏或正常产品权衡 → **不改代码**，记录 1 句驳回理由；
   - **📌 忽略 / 优先删简**：低优装饰性 `P2`（3 行内顺手改就改，否则跳过）；若为高确定性的 `P2 [BLOAT]`（删掉不影响真实外部边界安全），**优先做减法删简**，不留防御债务。
2. **第 1 轮直接停损条件**：若分诊后 **0 条可采纳的 P0/P1**，直接向用户汇报分诊结果并收口，**不跑第 2 轮**。
3. **第 2 轮封顶条件**：仅当第 1 轮确实改了代码时才跑第 2 轮，且必须附带 `--context` 列出第 1 轮驳回项；第 2 轮修完新引入的真 P0/P1 后**强制退出循环**（若有产品权衡直接请用户拍板，**严禁第 3 轮**）。
