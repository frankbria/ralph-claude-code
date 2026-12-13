# ADR 0003: Rotation Strategy for the `/goal` Companion Mod

- **Status:** Accepted (2026-11-30, by Frank Bria; this closes the M0 exit criterion)
- **Date:** 2026-11-30
- **Deciders:** Frank Bria
- **Tracking issue:** [#408](https://github.com/frankbria/ralph-claude-code/issues/408) (`[P1.11]`), M0 exit criterion
- **Evidence:** [`spike/m0/RESULTS.md`](../../spike/m0/RESULTS.md) (U1–U9, issues #398–#407), raw logs in [`spike/m0/evidence/`](../../spike/m0/evidence/)
- **Relates:** [vision](../vision.md) §3 (the loop Ralph adds), §4.1 (components), §5 M0; announcement #367

## Context

Ralph's mod keeps a long native `/goal` healthy by rotating context at safe
points. The vision assumed that `/clear` and `/compact` both destroy the goal,
so rotation would need `/clear` followed by re-arming `/goal`. Whether a mod
could do that at all was unknown. M0 tested the platform on Claude Code
**2.1.332**, in `-p` (stream-json) sessions and in the interactive TUI, with a
probe mod (`spike/m0/probe-mod`).

Four strategies were on the table:

- **H1 — compaction-as-rotation.** At `turn.complete`, compact the
  conversation and answer the `session.compact` hook with Ralph's own
  `[handoff + packet]` messages. Same session, same goal.
- **H2 — compaction + re-arm.** Like H1, then submit `/goal <condition>`
  again, in case compaction drops the goal.
- **H3 — `/clear` + re-arm.** Write the handoff, clear, then re-submit
  `/goal <condition>` and the packet into the new session.
- **H4 — semi-automatic.** At the threshold, write the handoff and ask the
  person (`$.ui.ask`) to rotate; re-arm after they `/clear`.

## Decision

**Adopt H1 as the rotation strategy, with H3 as the fallback.** H2 and H4 are
not needed.

### Why H1

The U7 go/no-go and U9 both say yes:

- **The goal survives compaction**, plugin-triggered, manual and auto, in `-p`
  and in the TUI. The TUI kept `◎ /goal active`, the evaluator kept judging,
  and the goal was met afterwards, counting turns from before the compaction
  ("✔ Goal achieved (4m · 37 turns …)"). After core compactions (manual and
  auto, U9) the engine also writes the goal back into the transcript
  ([U7](../../spike/m0/RESULTS.md#u7-compaction-as-rotation-the-primary-hypothesis-405),
  [U9](../../spike/m0/RESULTS.md#u9-does-compact-manual-and-auto-keep-an-active-goal-407)).
- **Ralph's packet replaces the conversation.** The next turn's context fell
  to the same session's early-turn level (43,582 tokens, against 43,865 at the
  same step before any work; that is not a separate fresh-session control),
  and `messageCount` went 454 → 23
  ([U7 §2](../../spike/m0/RESULTS.md#2-the-packet-becomes-the-new-context)).
- **The evaluator re-judges from re-surfaced evidence.** When the packet asked
  for it, the model's first step after the compaction re-ran the check, and
  the evaluator cited that output
  ([U7 §4](../../spike/m0/RESULTS.md#4-next-turn-the-verdict-arrives-and-the-evidence-is-re-surfaced)).
- **It is simpler than H3.** There is no new session to detect, no state to
  carry across a session id, and the goal's history, clock and turn count stay
  intact.

### How H1 is triggered (a constraint from the evidence)

| Session | Trigger | Hook result |
|---|---|---|
| Interactive | `$.session.compact()` from `turn.complete` (awaited, or a timer started there) → `session.compact` with `trigger: "plugin"` | answer `{ messages: [handoff + packet] }` |
| Headless (`-p` / SDK) | `$.session.compact()` is refused ("not available in a headless (-p / SDK) session yet"). Instead: `$.command.run({ command: 'compact' })` from `turn.complete` → `session.compact` with `trigger: "manual"` | same answer |

The command route works in both modes, so **use `$.command.run({ command:
'compact' })` everywhere** unless a later release lifts the headless
restriction. Ralph recognises its own compaction by a flag it sets before the
call (and never answers an `auto` compaction that lands first with the packet), not by `trigger` (the classic events report `manual` for both) and not
by `classic.PreCompact` (it does not fire when the hook answers without
`next`). Issue the compaction at `turn.complete`. Mid-turn,
`$.session.compact()` is refused (`a turn is running …`). The command route
issued from a timer that fires mid-turn was queued until the turn ended and
then compacted between turns (observed once; do not design on it). **Awaiting `$.command.run` inside a turn hook
(`turn.step`) deadlocks the turn**
([U7 §1](../../spike/m0/RESULTS.md#1-between-turns-it-succeeds-while-a-turn-runs-it-is-refused)).

### A /goal run is one turn (found while building M2, #417)

The native `/goal` is a Stop hook that blocks the turn's end until its
condition is met (U1 note: "a session-scoped Stop hook"), so a whole goal run
is **one turn**: `classic.Stop` fires at every goal check, `turn.complete`
only once, at the end (live on 2.1.336, 3 Stops and 1 `turn.complete` for a
three-step goal). Rotating only at `turn.complete` would never rotate a goal
run. So the Rotator also acts at the goal's check: when `classic.Stop`'s
result beneath Ralph is a `block` (the goal is not met; its text is the
evaluator's verdict) and a rotation is due, Ralph drops the block, so the
turn ends; `turn.complete` rotates as above; then Ralph submits the verdict
as the next prompt (`$.prompt.submit`, which from `turn.complete` queues a
turn of its own, U2), and the native goal, which compaction kept, checks
again at that turn's end. The resume is sent whether or not the rotation
succeeded, so the run never stops at Ralph's hand. This is a code path, not a
change of strategy: still H1.

### H3 as the fallback

H3 is fully proven ([U2](../../spike/m0/RESULTS.md#u2-can-a-mod-trigger-clear-while-idle-400),
[U3](../../spike/m0/RESULTS.md#u3-re-arm-goal-after-a-clear-401),
[U4](../../spike/m0/RESULTS.md#u4-the-reliable-a-clear-just-happened-signal-402)).
Ralph keeps it behind a setting for the day compaction stops preserving the
goal, which a compatibility check at `session.start` can detect:

1. Write the handoff with `$.model.fork` **before** clearing: after `/clear`
   it returns `nothing-to-fork` ([U6](../../spike/m0/RESULTS.md#u6-what-modelfork-costs-at-large-context-404)).
2. Clear with `$.command.run({ command: 'clear' })` from `turn.complete`.
   `$.prompt.submit('/clear')` is refused for any `/` text.
3. Detect the clear by `session.end` (`reason: "clear"`, old id) followed by
   `classic.SessionStart` (`source: "clear"`, new id). The mod's
   `session.start` does not fire, and `$.state` is reset, so state lives in
   `$.store` or `.ralph/`. Drop the old id captured from `session.end` once the
   matching `SessionStart` arrives, so a stale id can't be paired with a later
   clear.
4. Re-arm with `$.command.run({ command: 'goal', args: condition })` from a
   timer started after the clear (the tested path), not awaited inside the
   `classic.SessionStart` hook (untested; `$.command.run` is refused or blocks
   inside some hooks). Then submit the packet with `$.prompt.submit`. The re-armed goal is a new native
   goal: its clock and turn count restart.

### H3 as a setting (#450, 2026-12-12)

H3 is built as the opt-in `rotateBy: clear` (userConfig); `compact` (H1)
stays the default. Live on 2.1.337, a `/clear` Ralph awaits from
`turn.complete` runs `session.end` and `classic.SessionStart` before it
returns, so the rotation does steps 3–4 inside that one hook: the start
hook moves the goal and hands the packet to the new session as
`additionalContext` (step 4's `$.prompt.submit` is not needed, and the
packet is in context before the re-armed goal's first turn), and the
re-arm runs right after the clear returns, not from a timer. The re-armed
`/goal` starts the next turn itself, so the one-turn rule above sends no
resume prompt: the verdict goes into the packet. H3 rotates only at a goal check: an ordinary turn end under an active goal means the native goal stopped on its own (its pause), which a re-arm would override. Live: one `/goal` run, three
H3 rotations (`rotated` 1–3 with `via: clear`, each in a new session id, each
`rearmed`), then `met`. Running carry, claim and re-arm back to back inside
Ralph's own hook closes the claim window #442 left open for this path (see
the adapter README's Known limits). The ADR's step 4 timer stays for a
`/clear` the person types.

### Why not H2 or H4

- **H2** adds a re-arm that nothing needs: compaction never dropped the goal
  in any run (re-submitting `/goal` over an active goal was not tested).
- **H4** solved a risk that U2 removed: a mod *can* clear or compact on its own.
  A `$.ui.ask` prompt stays available as a user-facing option ("ask before
  rotating"), not as the mechanism.

### Supporting facts the components rely on

- **Goal capture:** `command.run` with `command: "goal"` carries the raw
  condition in `args` (also `/goal clear`); `prompt.submit.command` too
  ([U1](../../spike/m0/RESULTS.md#u1-capture-the-goal-condition-from-goal--input-399)).
- **Trigger:** `$.session.usage().context.tokens` at `turn.complete` is exact
  (the last request's total input). Mid-turn `turn.step` readings lag one
  request. `tokens` is absent right after a compaction
  ([U5](../../spike/m0/RESULTS.md#u5-sessionusage-as-the-rotation-trigger-403)).
- **Handoff cost:** a fork reads the conversation from the prompt cache. A
  realistic §4.3 handoff note (2,093 output tokens) at 213K cost about $0.085
  and took **18 s**. One-line forks cost about $0.05 at 215K and $0.11 at
  536K, in about 2 s (estimates, warm cache; U6). Output is about half the
  cost and nearly all the latency, and a fork after the cache entry has lapsed
  pays full input price. So fork right at `turn.complete`.
- **Goal state:** `GetGoal`/`SetGoal` are declared in the types but not
  registered on 2.1.332
  ([U8](../../spike/m0/RESULTS.md#u8-read-or-set-the-native-goal-getgoalsetgoal-406)).
  Ralph tracks the goal itself, from `command.run`, and may cross-check the
  transcript's `goal_status` records behind a feature flag.

## Minimum Claude Code version

**2.1.332.** Every result above was observed on 2.1.332 (built 2026-11-24).
Earlier releases with the mod API (2.1.287+) were not tested, and the
headless `$.session.compact` restriction and the absent goal tools show this
surface still moves between releases. Ralph checks `$.session.version()` at
`session.start` and refuses to rotate on an older build. Each new release
re-runs `claude plugin test` and the U7/U9 drive scripts before the pin moves.

## Consequences

- The Rotator becomes "compact with our packet": no new-session handling on
  the main path.
- The Rehydrator's main entry point is the `session.compact` hook, not
  `session.start`. `classic.SessionStart` with `source: "clear"` stays as the
  fallback's entry point.
- The packet must ask Claude to re-surface current-state evidence first
  (vision §3), because the evaluator judges only the transcript.
- Ralph depends on two behaviours that are observed but not documented: that
  compaction keeps the goal, and the `goal_status` transcript records. Both are
  covered by the probe's drive scripts, to be re-run on every upgrade.
- Vision §3, §4.1 and §5 are corrected in the same change as this ADR (§1 in
  the U9 change, #407).
