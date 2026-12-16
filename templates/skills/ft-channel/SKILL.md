---
name: ft-channel
description: "通过纯 Node.js `ft channel` 编排 Claude Code / Codex 多 Agent 轻量协作通道（零 node-pty、双超时守卫、进程树回收与实时观测）。触发：开频道、找 codex、找 claude、派给另一个模型、多 agent 协作、channel。"
---

# `ft-channel` — 多 Agent 轻量协作通道

面向需要**双模型协作、并行只读调研、独立复核或长任务委派**的场景。底层基于纯 Node.js `ft channel`（`.trellis/.runtime/channels/` 追加日志 + 独立单轮监督进程），零原生编译依赖。

## 常用工作流

```bash
# 1. 创建频道（一次性任务建议加 --ephemeral）
CH=$(ft channel create --ephemeral)

# 2. 启动 worker（只读调研/审查务必加 --read-only；--file/--jsonl 按项目安全边界加载上下文）
ft channel spawn "$CH" --provider codex --name analyst --read-only \
  --file doc/spec.md --wait --stream "分析该方案的并发风险"

# 3. 多轮追问（自动复用上一轮 sessionId 续接上下文）
ft channel send "$CH" analyst --wait --stream "针对第 2 点给出最小改动建议"

# 4. 非阻塞派发 + 主 Agent 轮询观测 / 中断纠偏
ft channel spawn "$CH" --provider claude --name worker1 --read-only "扫描接口契约"
ft channel status "$CH" --json
ft channel wait "$CH" --heartbeat 30 --json
ft channel interrupt "$CH" worker1

# 5. 人类独立分屏跟播（关窗不影响后台执行）或右侧弹原版交互 TUI 人工接管
ft channel watch --follow-latest --open-window
ft channel open --last --writable "接管最近一次红队并直接修复"
ft channel open --provider codex --resume <session-id> "继续排查"

# 6. 清理回收（释放进程树与临时频道）
ft channel kill "$CH"
ft channel prune --all
```

## 使用边界
- **技术红队审查**请优先直接调用 `ft-red-team`（内置自动异构路由、降级与 `VERDICT` 门禁），无需手工拼装 `ft channel`。
- **只读任务**务必传 `--read-only`，叠加工作区内容指纹核对，越界修改自动按 `exit 13` 阻断。
- 若遇到 `exit 125`（`stall_timeout` 无新事件早退）或 `exit 124`（`hard_timeout`），先看 `ft channel logs <id> <worker>` 定位卡住的工具，再决定是否 `interrupt` 或精简上下文重跑。
