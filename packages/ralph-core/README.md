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
- **Display**: `display()` turns control characters into `?`; every report
  passes goal text through it, since `.ralph/` may be committed.
- **API** (`src/index.ts`): `GOAL_FILE`, `sessionKey`, `parseGoals`,
  `readGoals`, `goalFor`, `statusReport`, `display`.

## Tests

`npm run test:ts` (Node's test runner, from the repo root).

## The plugin's copy

A Claude Code hooks module may import only files inside its plugin folder, so
`npm run vendor` copies `src/` into `adapter-claude-code/vendor/ralph-core/src`.
Edit here, never in the copy; CI fails when the copy is stale.
