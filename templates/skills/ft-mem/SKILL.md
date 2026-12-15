---
name: ft-mem
description: "通过纯 Node.js `ft mem` 跨会话检索项目历史决策、任务文档、Spec、Git 历史与本地会话记录，并随时追加轻量决策笔记。触发：查一下之前怎么定的、历史决策、搜记忆、记一下决策、session insight、ft mem。"
---

# `ft-mem` — 跨会话记忆检索与决策笔记

接手跨天任务、排查“当年为什么这么设计”或回顾历史上下文时使用，零外部数据库依赖。

## 常用命令

```bash
# 1. 检索 workspace / tasks / spec 中的历史记录（支持 --since 日期过滤）
ft mem search "<关键词>" --since 2026-11-01 --limit 15

# 2. 联动检索 Git 提交与本机同项目 Claude/Codex 会话记录
ft mem search "<关键词>" --include-git --include-sessions --json

# 3. 查看近期活跃文档与提交时间线
ft mem recent --limit 10

# 4. 沉淀一条简短决策笔记至 .trellis/workspace/<developer>/notes.md
ft mem note "选择乐观锁而非分布式锁，避免跨机时钟漂移" --title "扣款幂等选型"
```

## 边界约定
- **短期决策/排障笔记**记入 `ft mem note`（`.trellis/workspace/`，不进活规范）；
- **长期生效的跨模块不变量**用 `ft-spec` 沉淀到 `.trellis/spec/`（优先下沉为项目单测/Linter）。
