<!-- TRELLIS:START -->
# Flower Trellis Instructions

This project uses **Flower Trellis 1.0** (`ft`). Core workspace files live under `.trellis/`:

- `.trellis/workflow.md` — three-tier workflow and pre-edit 3–5 line intent alignment guardrail
- `.trellis/spec/` — living engineering specs (run `ft spec lint` to detect dead paths or bloat)
- `.trellis/tasks/` — optional multi-day task folders (managed via `ft task`)
- `.trellis/agents/red-team.md` — read-only technical red-team role (`ft red-team`)

Core `ft-*` skills are loaded on demand from `.claude/skills/` and `.agents/skills/`.
Managed by Flower Trellis. Edits outside this block are preserved across `ft update`.
<!-- TRELLIS:END -->

# Project Instructions

## Language Boundaries

- 用户沟通、项目自有源码中新写的维护性注释使用中文。
- Patch、模板和生成载荷必须继承目标文件的语言与风格。
- `content.*`、`selector.*`、`baseline-*` 属于目标内容或匹配材料，不受“代码注释必须使用中文”规则约束。
- `selector.*` 和 `baseline-*` 必须逐字保留目标原文；`content.*` 注入英文目标时使用英文，注入中文目标时使用中文。
- 本节规则优先于通用的代码注释语言要求。
