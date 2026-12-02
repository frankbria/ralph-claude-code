# M1 — Goal persistence (issues #409, #410, #411, #413)

One PR per issue, in order. Scope guard: packages/ are added beside the bash
code; moving the bash loop to legacy/ is M6.

## #409 [P2.1] Scaffold the packages
- [x] packages/context-packet: `IO` + vision §4.4 types
- [x] packages/ralph-core: goal.json schema, `goalFor`, `statusReport`; no `$`, takes `IO`
- [x] packages/adapter-claude-code: plugin `ralph`, registers `/ralph status`; `IO` over `$.fs`
- [x] packages/cli: Node `IO`, `status`
- [x] vendoring (hooks modules can't import outside the plugin folder) + CI freshness check
- [x] CI `packages` job: typecheck, node:test, `claude plugin validate`, `claude plugin test`
- [x] package READMEs state contracts; CLAUDE.md + README

## #410 [P2.2] Capture and persist the goal per session (done)
- `command.run` on `goal`: condition → `.ralph/goal.json` under `claude-code:<sessionId>`; `clear` → `cleared`
- writes are compare-and-swap (`ifVersion`) so concurrent sessions never drop each other's goal
- every change appended to `.ralph/events.jsonl`

## #411 [P2.3] Restore after /clear or /compact (done)
- `session.end` (clear, old id) → `classic.SessionStart` (source clear, new id): move an active goal to the new key, re-arm with `$.command.run({command:'goal'})` from a timer
- before re-arming, read the old transcript's last `goal_status` (U8): met/cleared → mark, never re-arm
- `source: compact`: same session, goal kept natively; only re-check the record

## #413 [P2.4] /ralph status, pause, resume + status line (done)
- status: goal, state, context usage, rotation count
- pause/resume: Ralph stops re-arming/rotating; native goal untouched
- status line `ralph: goal active · ctx 212K/1M · rotation 3`
