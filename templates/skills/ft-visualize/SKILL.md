---
name: ft-visualize
description: "把架构、流程、业务逻辑与状态流转可视化为离线单文件 HTML/SVG 图解（内联 CSS/SVG、零外链、零 JavaScript、复用随 skill 分发的 templates/template.html）。触发：画架构图、系统图、流程图、业务流程图、状态流转、画活动图、draw UML、diagram、visualize。"
---

# `ft-visualize` — 离线单文件 HTML/SVG 图解

将复杂架构、业务流程、规则链路或状态机转化为浏览器直接双击打开即可复核的离线单文件 HTML/SVG。

## 硬约束
1. **先读随 Skill 分发的基准模板**：生成任何 HTML/SVG 前，先读取同目录下 `templates/template.html`，沿用其暗色网格背景、SVG `<defs>` 箭头 marker、分层容器与说明卡片视觉系统，不从零另写一套样式。
2. **离线自包含**：单一 `.html` 文件，CSS 与 SVG 全部内联，**不使用 JavaScript**，不依赖外链 CDN、Mermaid 运行时或第三方渲染服务（字体优先系统无衬线/等宽字体栈）。
3. **先建图模型再写坐标**：
   - 先用简短清单锁定：分层/泳道、节点列表（控制 6~18 个核心节点，拒绝密密麻麻堆文字）、有向边（主路径 / 异常分支 / 异步事件）与图例；
   - 显式规划画布 `viewBox` 与安全留白，保证文字不溢出节点框、连线不穿字、箭头端点精准贴合边框。
4. **不越界替代其他 Skill**：正式需求拆包用 `ft-plan`，代码审查用 `ft-red-team`，跨层实测用 `ft-full-chain`。

## 推荐落盘位置
默认写入项目 `doc/visualize/<kebab-case-name>.html`（或用户指定路径），完成后告知文件路径与图内覆盖的关键分层/主路径。
