# adapter-claude-code (plugin `ralph`)

The Claude Code plugin for Ralph, the `/goal` companion: a mod (function
hooks) that wires Claude Code events to [`ralph-core`](../ralph-core).
Private, not published to any marketplace. Needs Claude Code **2.1.332** or
newer ([ADR 0003](../../docs/adr/0003-rotation-strategy.md)).

## Contract

What the plugin hooks and does in a session:

| Event | What Ralph does |
|---|---|
| `session.start` | registers the `/ralph` command |
| `command.run` on `goal` | records what `/goal` did in `.ralph/goal.json` under `claude-code:<sessionId>` (a condition → `active`, `clear` → `cleared`, bare `/goal` → nothing) and appends the change to `.ralph/events.jsonl`, **before** the native `/goal` runs. A failure (e.g. an unreadable `goal.json`, which is never overwritten) is toasted and logged as `failed`; the native `/goal` runs regardless |
| `session.end` (`reason: clear`) | for an `active` goal, reads the old session's transcript back from the end (1 MiB steps that each re-read the step after, at most 64 MiB) until a `goal_status` record turns up, while `$.session` still answers for the old session |
| `classic.SessionStart` (`source: clear`) | settles the old goal (`carryGoalAcrossClear`): shown **met** or **cleared** in the transcript → marked so, never re-armed; still active → moved to `claude-code:<newId>` and re-armed with `$.command.run({ command: 'goal', args })` from a timer (not inside the hook, ADR 0003), which first re-checks that the goal is still active (a `/goal clear` in between wins). Logs `carried`, then `rearmed` (or `failed`, toasted). A goal Ralph has as `cleared`/`met` is never re-armed |
| `classic.SessionStart` (`source: compact`) | the native goal survives compaction (M0 U9): logs `compacted` with the goal's state and runs nothing |
| `command.run` on `ralph` | `/ralph status` (or bare `/ralph`): prints this session's goal from `.ralph/goal.json`, or that there is none |

It reads and writes files only under `.ralph/` through `$.fs` (writes are
compare-and-swap, so two sessions in one repo never lose each other's goal), makes no network calls,
runs no processes and never approves a tool call (vision §8).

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
- `tests/`: harness tests; `tests/world.ts` stands in for the engine (an
  in-memory `$.fs` with the `ifVersion` contract, fixed session ids).
- Type-check: the engine lays its API types in `.claude-plugin/types/` when it
  loads the plugin from a folder it hot-reloads (`tsc -p
  packages/adapter-claude-code`). Elsewhere, use the `tsconfig.json` in the
  header of the API file the `plugin-authoring` skill writes, with
  `allowImportingTsExtensions` added.
