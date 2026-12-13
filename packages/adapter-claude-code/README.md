# adapter-claude-code (plugin `ralph`)

The Claude Code plugin for Ralph, the `/goal` companion: a mod (function
hooks) that wires Claude Code events to [`ralph-core`](../ralph-core).
Private, not published to any marketplace. Needs Claude Code **2.1.332** or
newer ([ADR 0003](../../docs/adr/0003-rotation-strategy.md)).

## Contract

What the plugin hooks and does in a session:

| Event | What Ralph does |
|---|---|
| `session.start` | registers the `/ralph` command; draws the status line |
| `command.run` on `goal` | records what `/goal` did in `.ralph/goal.json` under `claude-code:<sessionId>` (a condition → `active`, `clear` or an alias the native `/goal` takes for it, any case: `stop`, `off`, `reset`, `none`, `cancel` → `cleared`; bare `/goal` → nothing) and appends the change to `.ralph/events.jsonl`, **before** the native `/goal` runs. A failure (e.g. an unreadable `goal.json`, which is never overwritten) is toasted and logged as `failed`; the native `/goal` runs regardless |
| `session.end` (`reason: clear`) | for an `active` goal, reads the old session's transcript back from the end (1 MiB steps that each re-read the step after, at most 64 MiB) until a `goal_status` record turns up, while `$.session` still answers for the old session |
| `classic.SessionStart` (`source: clear`) | settles the old goal (`carryGoalAcrossClear`): shown **met** or **cleared** in the transcript → marked so, never re-armed; still active → moved to `claude-code:<newId>` and re-armed with `$.command.run({ command: 'goal', args })` from a timer (not inside the hook, ADR 0003), which first re-checks that the goal is still active (a `/goal clear` in between wins). Logs `carried`, then `rearmed` (or `failed`, toasted). A goal Ralph has as `cleared`/`met` is never re-armed |
| `classic.SessionStart` (`source: compact`) | the native goal survives compaction (M0 U9): logs `compacted` with the goal's state and runs nothing |
| `turn.complete` (main thread only) | settles an `active`/`paused` goal from the transcript (the native verdict `met`, or a native clear → marked so) and redraws the status line with the exact context use (M0 U5). Then the **Context Monitor**: for an `active` goal whose context reached the threshold (Settings), only at a **clean boundary**: never after an interrupted turn (`isAborted`), a turn whose `reason` is not `answer` (error, refusal), or while a subagent is `pending`, `running` or `waiting` (`$.agent.list()`). There it runs `git status --porcelain=v1 --branch`, then the **Handoff Writer**: `$.model.fork` asks the session's own model (from the warm prompt cache, M0 U6) for sections 2–7 of the vision §4.3 template, and Ralph writes `.ralph/handoff.md` with all seven (1. Goal, verbatim from Ralph's record; 2. Done so far; 3. Evidence to re-surface; 4. In flight; 5. Next steps; 6. Dead ends; 7. Pointers) plus the repository state as Ralph ran it. A section the fork left out, or a fork that could not answer, still gets its heading with the reason. The handoff before it is archived to `.ralph/handoffs/NN.md` (a ring of 20: handoff *n* goes to slot *n* mod 20; each file's first line is `<!-- ralph-handoff n -->`). Logged `handoff` with `n` (and `writer: <reason>` when the fork failed); otherwise it logs `rotation-skipped` with the reason (`aborted`, `turn-error`, `subagents-running (2)`, `min-turns (1 of 3)`, `max-rotations (20)`, `claude-code <v> is older than 2.1.332`, or, after the handoff is written, `the packet has no handoff (…)` or `the handoff is over its share of the packet (12K tokens) and would be cut`: Ralph never rotates on a packet that lost the handoff or its later sections). Then the **Rotator** (ADR 0003, H1: compaction is the rotation): `$.command.run({ command: 'compact' })`, answered by Ralph's own `session.compact` hook with the packet below; the session, its id and the native `/goal` stay (M0 U7, U9). The goal's `rotations` goes up by one and `rotated` is logged with `rotation` and `tokensBefore`; a compaction that is refused or never reaches Ralph is toasted and logged as `failed` (`during: rotate`), and the count stays (a count that can't be written after a compaction that happened is logged as `failed`, `during: record-rotation`) |
| `classic.Stop` | a `/goal` run is one turn (the native goal blocks the turn's end at each check, so `turn.complete` comes only when the goal is met): where the goal's check blocks (not met: the block is the native goal's own verdict, `[<condition>]: …`; another Stop hook's block always stands) and a rotation is due for an `active` goal with no subagent working, Ralph drops the block so the turn ends there; `turn.complete` then rotates, and Ralph submits `Continue toward the /goal. Its last check said: <verdict>` as the next prompt, rotated or not (a refused submit is toasted: send any prompt to go on). Any other Stop result passes through unchanged |
| `session.compact` | only for Ralph's own compaction (main thread, trigger not `auto`/`precompute`): the conversation becomes one user message, the **packet**: "Ralph rotated this session's context (rotation N)…", what to do first (rerun the commands of *3. Evidence to re-surface*, quoted right there from the handoff (#421), and show their output, so the goal's evaluator sees progress again; without them, a pointer to the section; continue from *4. In flight* and *5. Next steps*; never retry *6. Dead ends*), then the sections built from Ralph's providers (#420, within 24K tokens, in this order): *Goal* (the condition verbatim), *Handoff* (the note just written), *Repository* (branch, changed files, staged diff stat, the last 10 commits, from read-only git) and *Docs* (the files the `docs` setting lists); a provider that fails is left out and logged `provider-failed`. Every other compaction (`/compact` by hand, auto, a subagent's) keeps Claude Code's own summary |
| `command.run` on `ralph` | `/ralph status` (or bare `/ralph`): the goal, its state (settled from the transcript first), context use, rotation count and the rotation threshold (Settings). `/ralph pause`: an `active` goal becomes `paused`, so Ralph neither re-arms it after `/clear` nor (M2) rotates; the native `/goal` is not touched. `/ralph resume`: back to `active`; when a `/clear` ended the native goal while paused, it is re-armed from a timer. `/ralph packet` (#422): the packet a rotation would inject now (from the last handoff on disk; a rotation writes a new one first): a table of its sections with their token counts and freshness, what was left out and why, then the exact text. Nothing is logged. With `rotateBy: clear` a rotation also quotes the goal check's last verdict, which exists only during a goal check, so the preview can't show it. `lint-goal`'s warnings are a heuristic and never block a goal. `/ralph lint-goal [condition]` (#422): checks the session's goal, or the condition given, for phrases that depend on history, which the evaluator can't check once a rotation has replaced the transcript ("after migrating", "you fixed", "again", "remaining", "keep going", "until I say"); each warning says why and asks for the end state instead |

## Settings

Rotation thresholds are the plugin's `userConfig` (`/config`, or
`pluginConfigs.ralph.options` in settings.json); a change reloads the module.

| Field | Default | Meaning |
|---|---|---|
| `rotate` | `true` | Rotate the context of a long goal at the threshold. `false`: Ralph only keeps the goal. |
| `rotateAtPercent` | `60` | Rotate once context reaches this percent of the model's window: a whole number from 1 to 95, or 0 for off. |
| `rotateAtTokens` | `0` (off) | Rotate once context reaches this many tokens: a whole number, or 0 for off. |
| `minTurnsBetweenRotations` | `3` | Model responses (each `classic.Stop`, also inside a `/goal` run) since Ralph's last rotation in this session before the next: a whole number, 0 for none. The first rotation in a session (or after a reload), or of a new goal, never waits; `/goal` with the same condition again changes nothing. |
| `maxRotations` | `20` | Most rotations for one goal: a whole number, 0 for no limit. Past it the goal runs on, Ralph says so once (toast), and Claude Code compacts on its own. |
| `docs` | empty | Files a rotated session starts from besides the handoff (e.g. `docs/PRD.md, fix_plan.md`): paths inside the project, comma or newline separated. They go into the packet's *Docs* section (#420). A file whose real location (symlinks resolved) is outside the project folder, or one over 1 MiB, is left out unread. A path containing a comma can't be listed. |
| `rotateBy` | `compact` | How a rotation is made ([ADR 0003](../../docs/adr/0003-rotation-strategy.md)). `compact` (H1): compaction with the packet; the session and its native `/goal` stay. `clear` (H3, opt-in): see **Rotating by /clear** below. |

**Rotating by /clear** (`rotateBy: clear`, #450), for a build where
compaction drops the goal or keeps too much: at a `/goal` run's check
where an H1 rotation would end the turn and compact (never at an ordinary
turn end: under an active goal that means the native goal stopped on its own,
and a re-arm would restart it; logged `rotation-skipped`), Ralph writes the
handoff, then runs `/clear`
(`$.command.run`, from `turn.complete`). Inside that command the old session
ends and the new one starts (live on 2.1.337): the goal moves to the new
session id as after any `/clear`, and the new session's start hands the model
the packet as context (`classic.SessionStart` `additionalContext`), worded for
a cleared session and carrying the goal check's last verdict when Ralph ended
a `/goal` run's turn there. Then, still in the same `turn.complete`, Ralph
claims the re-arm and runs `/goal <condition>` (no timer, unlike a `/clear`
you type); the re-armed goal starts the next turn itself, so no resume prompt
is sent. The count, the loop guards and the no-progress pause work as for
H1; the event log shows `carried`, `rotated` (with `via: clear`), `rearmed`.
The re-armed native goal is a new one: its clock and turn count start over
(M0 U3). A refused `/clear` is toasted and logged `failed` (`during:
rotate`), nothing moves, and the rotation is tried again after
`minTurnsBetweenRotations` goal checks (H1 instead waits for a rotation at an
ordinary turn end, which H3 never makes; with 0 it retries at every check,
a fork each time); a re-arm refused after the clear keeps `needsRearm`
(toast, status) and `/ralph resume` re-arms it.

**No-progress pause** (not a setting): when a rotation is due and the
repository is unchanged since the last rotation (same `HEAD`, `git status`
the staged blobs (`git diff --cached --raw`) and the content of every changed or untracked file (`git hash-object --no-filters`; a name with a newline or a leading quote is hashed on its own, by argument), leaving out Ralph's own `.ralph/` files; with up to 100 changed files, a symbolic link counts by where it leads (`$.fs.stat` `realPath`; a dangling one by its being dangling) and a file git can't read by its size and modification time (#452); a repository with no commit yet counts too), for the second rotation in a row, Ralph pauses the goal
instead of rotating: a toast, the status line `goal paused (no progress)`, a
`paused` event with `reason: no progress`. The native `/goal` keeps running;
`/ralph resume` rotates again with the count started over. Outside a git
repository it never fires. How these guards map the Classic circuit breaker:
[migration notes](../../docs/migration-notes.md).

With both thresholds set, the lower one counts (60% of a 1M window is 600K;
`rotateAtTokens: 300000` makes it 300K, and 60% of a 200K window, 120K, beats
both). The cap of 95% stays under Claude Code's own auto-compaction (97% in
M0 U5). An invalid value (out of range, not a whole number, both thresholds 0
with `rotate` on) turns rotation off for that load and says why: a toast at
session start, and the `rotation:` line of `/ralph status`
(`off (invalid setting: rotateAtPercent must be a whole number from 0 (off) to 95, not 99)`).
The goal is still kept. A value of the wrong type (text where a number goes)
is refused by Claude Code before the module loads, naming the field
(`Rotate at percent of the window must be a number`): then no part of Ralph
runs until it is fixed.

`/ralph status` shows the threshold in force, e.g. `rotation: at 600K: 60% of the window`.

**Status line** (`$.ui.status`): `ralph: goal active · ctx 212K/1M · rotation 3`
(`ctx ?/1M` right after a compaction, when the engine has no count yet); no
line when the session has no goal. Redrawn on `/goal`, `/ralph`, `/clear`,
`/compact`, session start and every main-thread turn.

It reads and writes files only under `.ralph/` through `$.fs` (writes are
compare-and-swap, so two sessions in one repo never lose each other's goal), makes no network calls of its own (the handoff
writer is a `$.model.fork` of the session's model), looks at the metadata (`$.fs.stat`) of up to 100 changed files, runs read-only git only (`git status`, `git rev-parse HEAD`, `git diff --cached --raw`, `git rev-parse --show-toplevel`, `git hash-object --no-filters --stdin-paths` from the repository root, and for the packet `git rev-parse --short HEAD`, `git diff --cached --stat`, `git log --oneline -n 10`, file by file when the batch fails on a dangling symlink or a submodule, whose checked-out commit stands in for its content; all repository-wide, whatever folder the session started in) for the handoff and the no-progress guard (with `--no-optional-locks -c core.fsmonitor=false`, `--no-ext-diff --no-textconv`, no working-tree diff, and files hashed with `--no-filters`, so no fsmonitor hook, external diff or textconv runs, and none of Ralph's own reads runs a clean filter; `git status` itself may still run one, as git does for any status), and never approves a tool call (vision §8).

## Known limits

- The re-arm claim window (#442, reviewed for H3 in #450): a re-arm first
  takes `needsRearm` (compare-and-swap), then runs `/goal`. For a `/clear`
  you type, the claim waits for a timer after the new session starts. For
  Ralph's own `/clear` (H3) carry, claim and `/goal` run back to back inside
  the one `turn.complete` hook that started the clear, so no `/goal clear`,
  pause or second clear of this session can land in between; another
  session's write can't take the claim (the key is this session's). What is
  left is a process dying between the claim and the command, which ends the
  session too.
- A re-arm the engine refuses is toasted and logged as `failed`; the goal
  keeps `needsRearm`, and `/ralph resume` retries it. A process that dies
  between claiming the re-arm and running `/goal` loses it: run `/goal
  <condition>` by hand. A `/ralph pause` in that same instant leaves a native
  goal running under a `paused` record (pause never touches the native goal).
- In a `/goal` run, a rotation shows as the turn ending and a prompt from
  the ralph plugin starting the next one; the native goal's own block count
  starts over with it.
- The no-progress fingerprint (#452): past 100 changed files a symbolic link
  counts by its target's content and an unreadable file leaves the guard off
  for that rotation; re-pointing a dangling link to another missing target
  looks unchanged; past 100 names that need a git each (a newline, a leading
  `"`) the guard is off for that rotation. `git status` itself may run a clean filter, as git does for
  any status (it refreshes stat-dirty entries); Ralph's own reads run none.
- A rotation whose count can't be written to `goal.json` (logged `failed`,
  `during: record-rotation`) is still counted toward `maxRotations` in memory,
  added to the written count (also after writes work again) and moved with
  the goal across a `/clear`, until the module reloads.
- After a failed rotation (`failed`, toasted), Ralph stops ending `/goal`
  turns to rotate until a rotation succeeds at an ordinary turn end or the
  session restarts, so a failure can't repeat at every goal check.
- A rotation runs inside the turn's end: the fork that writes the handoff
  (seconds, from the warm prompt cache) and the compaction hold the next
  prompt until they finish.
- Ralph cannot read the native goal's evaluator: the packet asks the model
  to re-show the evidence, and the handoff carries the commands, but a
  goal whose evidence cannot be rerun (a one-off output) is judged on what
  the model restates.
- The per-turn settle reads the transcript's last 1 MiB: a verdict followed
  by more than 1 MiB within the same turn shows on the status line only after
  `/ralph status` or `/clear` (full scan).
- A met verdict more than 64 MiB back in the transcript (or one goal record
  over 1 MiB) reads as unknown at `/clear`; the per-turn settle normally marks
  the goal met long before that, otherwise Ralph re-arms it from its record.
- The native goal's own pause (after repeated unmet checks) leaves no
  `goal_status` record (M0 U8), so Ralph still shows it as `active`.
- Ralph tells the native goal's Stop block from another hook's by its text, `[<condition>]: …` (2.1.336). If a release changes it, Ralph stops rotating inside `/goal` runs (it never drops a block it can't place); re-check it with the drive scripts before moving the pin.
- The transcript records Ralph reads are private to Claude Code; re-check
  them (spike/m0 drive scripts) before moving the Claude Code pin.
- A `/goal <condition>` the native command rejects (none seen so far) still
  stands as `active` in Ralph's record: Ralph records before the native
  command runs and has no way to read its answer (M0 U8).

## Upgrading Claude Code

Before moving the `@anthropic-ai/claude-code` pin in `.github/workflows/test.yml`:

1. Re-run the spike/m0 drive scripts (U7, U9): compaction must keep the goal,
   and the `goal_status` transcript records must keep their shape.
2. Check what the native `/goal` takes as `clear`. In an empty directory,
   `claude -p "/goal <word>" --max-turns 1` prints `No goal set` for a clear
   word and starts a turn for a condition. On 2.1.333 and 2.1.336 the whole
   argument, in any case, is `clear` for `clear`, `stop`, `off`, `reset`,
   `none` and `cancel` (`CLEAR_WORDS` in ralph-core), and `clear the cache`
   is a condition. Update `CLEAR_WORDS` and its tests when that changes.

## Run it

```bash
claude --plugin-dir packages/adapter-claude-code
```

## Develop

```bash
npm run vendor        # after any change in packages/ralph-core or context-packet
npm run test:plugin   # claude plugin validate + claude plugin test (tests/*.test.ts)
```

- `hooks/register.ts`: the hooks module; `hooks/io.ts`: `IO` over `$.fs`.
- `vendor/`: a generated copy of the core packages (a hooks module may import
  only files inside its plugin folder). Don't edit it; CI checks it is fresh.
- `evals/`: `claude plugin eval` cases (model behaviour the harness can't
  fake). Always run with `--no-publish` (eval publishes the report by
  default); results land in `evals/results/` (git-ignored).
  `dead-end-after-rotation` (#451) and `evidence-after-rotation` (#421: the
  first tool call after each rotation reruns a section-3 evidence command,
  judged by an `llm` grader over the trace) are blocked: eval can't set the plugin's
  `userConfig` (no case field, `execution.env` takes only `EVAL_*`, the child
  reads eval's own settings), so it can't make Ralph rotate; see the case
  file. Scripting the run is not the gap: a `/goal` run is one prompt with a
  check per response, and `context.history_file` seeds the earlier
  conversation.
- `tests/`: harness tests; `tests/world.ts` stands in for the engine (an
  in-memory `$.fs` with the `ifVersion` contract, fixed session ids).
- Type-check: the engine lays its API types in `.claude-plugin/types/` when it
  loads the plugin from a folder it hot-reloads (`tsc -p
  packages/adapter-claude-code`). Elsewhere, use the `tsconfig.json` in the
  header of the API file the `plugin-authoring` skill writes, with
  `allowImportingTsExtensions` added.
