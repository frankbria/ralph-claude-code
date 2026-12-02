# context-packet

The contract shared by Ralph and CodeFRAME ([vision §4.4](../../docs/vision.md)):
the `IO` interface every core function receives, and the types of the context
providers that will rebuild a fresh session (M3). Types only; private, not
published.

## Contract

`src/index.ts` is the whole contract. Changing it is a `contract-change`
(vision §10) and needs a note on CodeFRAME compatibility.

- **`IO`**: the only way core code reaches the outside world. Paths are
  relative to the project directory: the directory the session (or CLI
  command) runs in, where `.ralph/` lives, as for Ralph Classic.
  - `read(path)` → `{ text, version }`, or `null` when the file is absent.
  - `write(path, text, { ifVersion? })` → `true` when written. With
    `ifVersion` it writes only while the file stands at that version (`0`:
    only while absent) and resolves `false` on a miss, writing nothing. The
    version is opaque: hand it back to the same `IO`, never compare or order
    by it.
  - `now()` → the current time, ISO-8601.
- **`GoalState`**: `{ condition, state }`, `state` one of `active`,
  `paused`, `met`, `cleared` (`met` and `cleared` are final).
- **`ContextProvider`**, **`ContextSection`**, **`PacketContext`**: as in
  vision §4.4. No builder yet (M3).

Implementations: `$.fs` in [`adapter-claude-code`](../adapter-claude-code)
(atomic `ifVersion` across sessions), Node in [`cli`](../cli), an in-memory
fake in `ralph-core/test/memory-io.ts`.
