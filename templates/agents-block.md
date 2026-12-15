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
