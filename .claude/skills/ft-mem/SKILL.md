---
name: ft-mem
description: "通过纯 Node.js `ft mem` 跨会话检索项目历史决策、任务文档、Spec、Git 历史与本地会话记录，并随时追加轻量决策笔记。触发：查一下之前怎么定的、历史决策、搜记忆、记一下决策、session insight、ft mem。"
---

# `ft-mem` — 跨会话记忆检索与决策笔记

`ft mem` 是**按需调用的能力工具而非强制流水线**——接手跨天任务、排查“当年为什么这么设计”或回顾历史对话决策时主动调用，零外部数据库依赖。

## 何时该查 / 何时别查

- **应该主动调用**：
  - 用户追问历史背景（“上次怎么解的”“之前讨论过吗”“为什么当时没用方案 B”）；
  - 启动新方案设计或重构前，发现可能与过往踩坑/历史决策重叠；
  - 排查似曾相识的 Bug、跨会话续接长任务或复盘已归档任务。
- **不必调用**：
  - 上下文就在当前对话窗口或可直接通过读源码/跑 `git blame` 唯一确定的事实；
  - 纯一次性小改动、拼写修正或明确全新的独立需求。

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

## 查完如何处理与边界约定

- **不强制落盘**：拿到历史片段后按当下需要自主处置——直接内化指导当前编码、在对话中引用结论回答用户、仅在确实需要留痕时记一条 `ft mem note` 或转交 `ft-spec`；
- **短期决策/排障笔记**记入 `ft mem note`（`.trellis/workspace/`，不进活规范）；
- **长期生效的跨模块不变量**用 `ft-spec` 沉淀到 `.trellis/spec/`（优先下沉为项目单测/Linter）。
