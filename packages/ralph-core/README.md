# ralph-core

Ralph's agent-independent logic: the goal record and the status report.
Private, not published.

## Contract

- **No host APIs.** Nothing here imports `claude-code`, touches `$`, or uses
  Node: every function that needs the outside world takes an `IO`
  ([`context-packet`](../context-packet)). The same code runs inside the
  Claude Code mod (which vendors it, see below), in the CLI and in tests.
- **State file** `.ralph/goal.json`:

  ```json
  { "version": 1,
    "goals": { "claude-code:<sessionId>": {
      "sessionId": "…", "condition": "…", "state": "active",
      "createdAt": "…", "updatedAt": "…", "rotations": 0 } } }
  ```

  Goals are keyed by `<agent>:<sessionId>` (`sessionKey`), never by
  directory or terminal, so concurrent sessions in one repo never share a
  goal. A missing or unreadable file (bad JSON, another schema version, no
  read permission) reads as no goals, and an entry without a string
  `condition`/`state` and an integer `rotations` is dropped; reading never
  throws.
- **Writes** (`updateGoals`, `updateFile`): compare-and-swap through
  `IO.write`'s `ifVersion`, re-reading whenever another writer moved the file
  first (20 attempts, then an error), so concurrent sessions never drop each
  other's change. A `goal.json` that exists but can't be read as goals is
  never overwritten: the write throws instead. An entry Ralph can't read
  (another session's, hand-edited) is written back untouched. goal.json keeps
  the newest 100 `met`/`cleared` goals (`MAX_ENDED_GOALS`) and the newest 100
  `active`/`paused` ones (`MAX_RUNNING_GOALS`, e.g. of sessions that ended
  without a `/clear`), by `updatedAt`; the full history stays in the event log.
- **Goal Keeper** (`onGoalCommand(io, key, sessionId, args)`): `/goal
  <condition>` starts an `active` goal (the same condition while it is
  `active` or `paused` keeps the running record; another condition replaces
  it with a fresh one), `/goal clear` (or an alias the native `/goal` takes for it, in any case:
  `CLEAR_WORDS`) marks it `cleared` (a `met` or
  `cleared` goal is left as is), a bare `/goal` changes nothing.
- **Restore after /clear** (`carryGoalAcrossClear(io, fromKey, to, native)`):
  `native` is what the old session's transcript last said about its goal
  (`nativeGoalFromTranscript`, reading the native `/goal`'s private
  `goal_status` records; `scanNativeGoal` reads a transcript back from the end in
  overlapping 1 MiB steps, at most 64 MiB, so a verdict far behind later work
  still counts; `none` = unknown). Conditions compare whitespace-insensitively. Shown `met`/`cleared` (for this
  condition, or with none named) → the record is marked so and stays under
  the old key. Otherwise an `active` record moves to the new key with its
  history (`createdAt`, `rotations`) and is returned for the caller to
  re-arm. A record already `met`/`cleared` is never returned.
- **Pause / resume / re-arm / settle** (`pauseGoal`, `resumeGoal`,
  `claimRearm`, `releaseRearm`, `settleGoal`): `active` ⇄ `paused` (logged
  `paused`/`resumed`). Every goal carried across `/clear` is marked
  `needsRearm` (its native goal ended with the old session). A re-arm first
  takes the flag with `claimRearm` (compare-and-swap: only for an `active`
  goal with that condition, and only one of two racing re-arms), and
  `releaseRearm` puts it back when the engine refuses. `resumeGoal` returns
  `rearm: true` while the flag stands, also for an `active` goal, so a
  refused re-arm can be retried. `settleGoal` marks an `active`/`paused` goal
  `met`/`cleared` when the transcript says so (`nativeEnding`,
  whitespace-insensitive condition match).
- **Rotation settings** (`rotationConfig(options)` → `{ config }` or
  `{ error }`, never throws; `rotationThreshold(config, window)`,
  `rotationDue(config, usage)`, `rotationSummary(settings, window)`):
  `rotate` (default true), `rotateAtPercent` (whole 0–95, default 60, 0 =
  off), `rotateAtTokens` (whole ≥ 0, default 0 = off), `rotateBy` (`compact`,
  the default, or `clear`: ADR 0003's H1 or H3, as `config.by`); both
  thresholds 0 with `rotate` on is an error. The threshold is the lower of the two in this window; a
  rotation is never due while context is unknown (right after a compaction).
- **Clean boundary** (`boundarySkip(turn, agents)`): why a main-thread
  turn end is not a place to rotate (`aborted`, `turn-<reason>` for any
  reason but `answer`, `subagents-running (<n>)` while an agent is
  `pending`/`running`/`waiting`), or undefined.
- **Handoff** (vision §4.3): `handoffPrompt(condition)` asks a fork for
  sections 2–7 under fixed headings; `parseHandoff` reads them back by number;
  `renderHandoff(goal, key, at, git, note)` writes all seven
  (`HANDOFF_SECTIONS`; 1. Goal is the record's condition, verbatim), a reason
  in any section the fork left out or could not write, then the repository
  state (`gitStatusSection`: `git status` output, or why it failed). Goal and
  git output are indented blocks, so no file name can break the markdown;
  control characters in model text become `?`. `saveHandoff(io, text)` writes
  `HANDOFF_FILE` (`.ralph/handoff.md`, first line `<!-- ralph-handoff n -->`)
  by compare-and-swap after moving the previous one to
  `HANDOFF_DIR/<n mod 20>.md` (`HANDOFF_ARCHIVE_MAX` = 20; the slot is written by compare-and-swap and never replaced by an older handoff), and resolves to `n`.
- **Rotator** (ADR 0003, H1; H3 with `rotateBy: clear`): `rotationPacket(handoff,
  rotation, { via?, verdict? })` is what the rotated context starts from (`via:
  'clear'`: worded for a cleared session whose goal Ralph re-armed, with the
  goal check's last `verdict`; `evidence`: section 3 of the fork's reply, `evidenceOf(note)`, at most `MAX_EVIDENCE_CHARS` (4,000; a longer section is never cut, since a cut could split a command: the packet then quotes only a pointer to section 3 in its own Handoff section), quoted as the first thing to do, #421); for H1 it is what the compacted conversation becomes (what to do first: re-show the evidence
  for the goal's evaluator, continue from in-flight and next steps, never
  retry a dead end; then the handoff); `recordRotation(io, key, condition,
  extra)` adds one to the goal's `rotations` by compare-and-swap (only while
  the record still has that condition) and logs `rotated`;
  `versionAtLeast(base, MIN_CLAUDE_CODE)` gates rotation on Claude Code
  2.1.332 or newer; `resumePrompt(verdict)` is the prompt that resumes a
  `/goal` run after a rotation at the goal's check.
- **Loop guards** (#418; the Classic circuit breaker's job, mapped in
  [docs/migration-notes.md](../../docs/migration-notes.md)): settings
  `minTurns` / `maxRotations` (userConfig `minTurnsBetweenRotations`, default
  3; `maxRotations`, default 20; 0 = none); `guardSkip(config, goal, turns)`
  → `min-turns (k of n)`, `max-rotations (n)` or undefined;
  `progressFingerprint({ head, status, diff })` (HEAD + an FNV-1a hash);
  `recordRotation(…, progress)` keeps it as `progress` and counts unchanged
  rotations in a row as `stale`; `stalled(goal, fingerprint)` is true at the
  `NO_PROGRESS_ROTATIONS`-th (2) such rotation; `pauseGoal(io, key, reason)`
  records `pausedFor` (shown as `paused (no progress)`), `resumeGoal` clears
  it and the count.
- **Status** (`statusReport(goal, usage?, rotation?)`, `statusLine(goal, usage)`,
  `formatTokens`): `/ralph status` text and the status line
  `goal active · ctx 212K/1M · rotation 3`, which Claude Code shows as
  `ralph: goal active · …` (undefined without a goal).
- **Event log** `.ralph/events.jsonl`: one JSON object per line, `{ t, event,
  key, … }`, appended for every change (`captured` with `condition` and
  `replaced` when it replaced another; `cleared`; `met`/`cleared` with `via:
  "transcript"`; `carried` with `from`; `paused`, `resumed`; the adapter's `rearmed`,
  `compacted` and `failed`).
  Earlier lines are kept verbatim (a line cut by a crash gets its newline
  back first); `readEvents` skips a damaged line or one that isn't an event.
  Past `EVENTS_MAX_CHARS` (512 Ki UTF-16 units, under `$.fs.read`'s 4 MiB)
  the log is appended to `.ralph/events.1.jsonl` (compare-and-swap; the
  oldest lines drop past 2 × `EVENTS_MAX_CHARS`) and starts again. A writer
  that lost the race for the log can repeat lines in the archive, never drop
  another's: a consumer counting archived events should dedupe on `t` and
  `key`. `goal.json` is the record and the log its trail: they can't change
  in one step, so a failed append after a recorded change throws "the goal
  was recorded, but its … event was not logged".
- **Built-in providers** (vision §4.4, #420; `builtInProviders(run, docs)`
  in this order, within `PACKET_BUDGET_TOKENS` = 24K): `goalProvider()`
  (priority 0, cap 1K: the condition verbatim as an indented block, with its
  state), `handoffProvider(saved?)` (10, 12K: the handoff a rotation just
  saved, `{text, n}`, never re-read since another session may have replaced
  the shared file; else `.ralph/handoff.md` without its marker line;
  freshness `handoff n`; unavailable without one), `gitStateProvider(run)`
  (20, 2K: branch, `git status` changed files, `git diff --cached --stat`, the
  last 10 commits, freshness the short HEAD; only `GIT_READ_ONLY` subcommands
  — `rev-parse`, `status`, `diff`, `log` — with `--no-optional-locks
  -c core.fsmonitor=false`, `--no-ext-diff --no-textconv`,
  `--no-show-signature`, no working-tree diff; a failed command reads
  `unavailable`, never `none`; unavailable outside a work tree; `run` is the host's process runner), `docsProvider(paths, check?)` (30,
  8K: each listed file under `### <path>` in a fence longer than any backtick
  run in it; `(missing)`, or `(left out: not a path inside the project)` for
  an absolute path or one with `..`; `check` (a `DocCheck`, the host's: the
  adapter resolves links and sizes through `$.fs.stat`) gives a reason to
  leave a file out, `(left out: it leads outside the project)` or `(left out:
  it is over 1 MiB)` or `(left out: it could not be checked)`, asked before
  the read, so a refused file is never read, and again after, so a link
  swapped during the read is caught; files are read one at a time, each path
  once, and none once the section's 8K tokens are used: `(left out: the Docs
  section is full)`). `parseDocsList` reads the setting
  (comma or newline separated; a path containing a comma can't be listed).
- **Packet** (`collectPacket(io, key, providers, ctx)`): `buildPacket` from
  context-packet, with each `failed: …` provider appended to the event log as
  `provider-failed` (`provider`, `reason`; a lost line never stops the packet).
- **Checks** (#422): `lintGoal(condition)` → `{ phrase, why }[]`, the phrases
  that make a condition depend on history (past actions, "again"/"remaining"
  and the like, open ends that wait on the person), in order;
  `packetPreview(full, packet, budget)` is `/ralph packet`'s text: the token
  count per section, what was left out, then `full` verbatim.
- **Display**: `display()` turns control characters into `?`; every report
  passes goal text through it, since `.ralph/` may be committed.
- **API** (`src/index.ts`): `GOAL_FILE`, `sessionKey`, `parseGoals`,
  `readGoals`, `goalFor`, `updateGoals`, `MAX_ENDED_GOALS`, `MAX_RUNNING_GOALS`, `onGoalCommand`, `updateFile`,
  `EVENTS_FILE`, `EVENTS_ARCHIVE`, `EVENTS_MAX_CHARS`, `appendEvent`,
  `readEvents`, `CLEAR_WORDS`, `carryGoalAcrossClear`, `nativeGoalFromTranscript`,
  `scanNativeGoal`, `nativeEnding`, `pauseGoal`, `resumeGoal`, `claimRearm`, `releaseRearm`, `settleGoal`,
  `statusReport`, `statusLine`, `formatTokens`, `display`, `DEFAULT_ROTATION`,
  `MAX_PERCENT`, `rotationConfig`, `rotationThreshold`, `rotationDue`, `rotationSummary`, `boundarySkip`, `HANDOFF_FILE`, `HANDOFF_DIR`, `HANDOFF_ARCHIVE_MAX`,
  `HANDOFF_SECTIONS`, `handoffPrompt`, `parseHandoff`, `renderHandoff`, `gitStatusSection`, `saveHandoff`, `collectPacket`, `goalProvider`, `handoffProvider`, `gitStateProvider`, `GIT_READ_ONLY`, `docsProvider`, `parseDocsList`, `builtInProviders`, `PACKET_BUDGET_TOKENS`, `evidenceOf`, `lintGoal`, `packetPreview`.

## Tests

`npm run test:ts` (Node's test runner, from the repo root).

## The plugin's copy

A Claude Code hooks module may import only files inside its plugin folder, so
`npm run vendor` copies `src/` into `adapter-claude-code/vendor/ralph-core/src`.
Edit here, never in the copy; CI fails when the copy is stale.
