# Flower Trellis 1.0 Workflow

> Three-tier on-demand workflow. No fake state machines, no mandatory breadcrumbs, no countdown prompts.

## Tier 1: Daily Direct Changes (Zero File Rituals)

1. **Read relevant specs**: Check `.trellis/spec/` for the touched package/layer first.
2. **Pre-edit 3–5 line intent alignment** (skip only for single-obvious-fix typos/copy/explicit tests, or when the user says "just do it" or runs `ft loop`):
   Before editing the first line of code on any non-trivial or multi-approach change, briefly state in chat:
   - Which files will change
   - Planned approach and why simpler/alternative options were not chosen
   - Expected blast radius / risks
   Wait for quick alignment before coding. Do **not** create task directories or markdown files for daily edits.
3. **Implement, test, and verify**: Run targeted tests and `ft-check` as needed, then commit cleanly via `ft-push`.

## Tier 2: Complex / High-Risk Tasks (Dual Red-Team Gate)

Trigger when touching state machines, idempotency/dedup, DB migrations/indexes, cross-layer protocols, or >150 lines of production code:

1. **Pre-code design gate (`ft-design` + `ft red-team --mode design`)**:
   Compare the minimal viable approach against the full design. Let the read-only red-team cut over-engineering, redundant tables/indexes, and unnecessary abstractions.
2. **Track only when needed**: Use `ft task new <slug>` for multi-day or multi-session work (keep `.trellis/tasks/<id>/` lean: `prd.md`, optional `design.md` / `check.jsonl`).
3. **Post-code diff gate (`ft red-team --mode diff` + real verification)**:
   Run physical read-only red-team review (cross-provider preferred, fresh same-provider fallback, max 2 rounds) covering path alignment, cross-layer contracts, concurrency/timeouts, and test authenticity. Use `ft-full-chain` for UI + API + DB end-to-end verification when applicable.

## Tier 3: Version Planning & Batch Loop (Explicitly Triggered)

1. **`ft-plan`**: Decompose requirements into verbatim PRDs and cross-verify against original source documents.
2. **`ft loop`**: Drive task queues with explicit DAG dependencies, dirty-baseline isolation, per-task red-team + verification, and strict local `commit-only` termination (never auto-push or deploy).

## Living Specs & Anti-Rot Discipline (`ft-spec` + `ft spec lint`)

- Never write static directory trees, hardcoded line numbers, or mechanical lint rules into `.trellis/spec/`.
- Prefer encoding enforceable rules as project tests or linters, then deleting redundant spec paragraphs.
- Keep `.trellis/spec/` focused on cross-module invariants, state ownership, and "Why Not" pitfalls (target ≤200 lines / 10 KB per file; red line 400 lines / 20 KB). Run `ft spec lint` periodically and prune stale docs via `ft-spec`.
