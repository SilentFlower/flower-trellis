---
name: ft-channel
description: "通过基于 `herdr-core (hc)` 的 `ft channel` 编排 Claude Code / Codex 跨平台持久后台终端与多 Agent 协作（零 node-pty、只读围观 `--observe`、跨窗口 `read`/`send` 与一键 `setup` 安装）。触发：开频道、找 codex、找 claude、派给另一个模型、多 agent 协作、围观终端、channel。"
---

# `ft-channel` — 基于 `herdr-core (hc)` 的持久终端与多 Agent 协作通道

面向需要**双模型协作、后台持久运行原版交互 TUI、随时只读围观或跨窗口对话/干预**的场景。底层以 `herdr-core` (`hc`) 为全平台持久终端内核，零原生编译依赖。

## 常用工作流

```bash
# 1. 自动随装 / 手动体检（ft init、ft update 或首次运行 ft channel / ft red-team 均会默认自动安装 hc）
ft channel doctor
ft channel setup   # 如需手动升级或强制重装

# 2. 后台零弹窗启动原版 Agent（只读调研/审查务必加 --read-only）
ft channel run --bg --name analyst --provider codex --read-only \
  --file doc/spec.md "分析该方案的并发风险"

# 3. 查看所有托管终端 / 不挂接直接读屏 / 跨窗口发消息干预
ft channel ls
ft channel read --lines 60 analyst
ft channel send analyst "重点复核第 2 点的锁顺序"

# 4. 实时围观或交互接管（默认自动适配窗口尺寸，按 Ctrl+\ 退围观绝不杀后台；加 --observe 纯只读不改尺寸）
ft channel attach --last
ft channel open --last --writable

# 5. 等待、中断当前轮次或彻底回收
ft channel wait analyst --timeout 180
ft channel interrupt analyst
ft channel kill analyst && ft channel rm analyst
```

## 使用边界
- **技术红队审查**请优先直接调用 `ft-red-team`（内置异构路由、物理只读 SHA-256 指纹与 `VERDICT` 门禁），无需手工拼装 `ft channel`。
- 未安装 `hc` 时，`ft red-team` 会自动平滑降级到零依赖 `headless` 流式模式；跑完后仍可执行 `ft channel open --last` 拉起原版 TUI 续聊。
