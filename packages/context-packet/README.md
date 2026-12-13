# context-packet

The contract shared by Ralph and CodeFRAME ([vision §4.4](../../docs/vision.md)):
the `IO` interface every core function receives, the types of the context
providers that rebuild a fresh session, and the packet builder that turns
their sections into one packet (M3). Contract v1 (`version` 1.0.0). Private
and unpublished until its npm name is picked (#419; `@ralph` is another
owner's npm scope, so the internal name changes at publishing).

## Contract

`src/index.ts` (types) and `src/builder.ts` (the builder) are the whole
contract. Changing either is a `contract-change` (vision §10) and needs a
note on CodeFRAME compatibility.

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
  vision §4.4.
- **`buildPacket(io, providers, ctx)`** → `{ text, sections, skipped }`,
  deterministic given the providers' outputs (they run concurrently; timing
  never changes the result):
  1. collect: a provider whose `isAvailable` is false is skipped
     (`unavailable`), one that answers `null` too (`empty`), one that throws
     or rejects is skipped with `failed: <error>`, never fatal (even a thrown
     value with no string form);
  2. sort by `priority` (lower first), ties by `id`;
  3. cut each section to its provider's `maxTokens` (one that still costs
     more, such as a title longer than the cap, is left out as `over-cap`; a
     cap or budget that isn't a number allows nothing);
  4. fill `ctx.totalBudgetTokens` in that order: a section that doesn't fit
     is cut to what is left (marked `… (cut to fit N tokens)`; a code fence
     the cut leaves open is closed before the marker), or left out as
     `over-budget` when fewer than `MIN_SECTION_TOKENS` (32) remain or even
     the cut one costs more than is left. The blank line joining a section
     to the one before counts as a token, so `estimateTokens(text)` never
     passes the budget;
  5. render each as `## <title>`, the body, and `_As of <freshness>._`,
     separated by a blank line.

  A section is filed under its provider's `id` whatever `providerId` it
  claims, and costs the larger of its `estTokens` and `estimateTokens` of
  its rendered text (the `estTokens` returned in `sections` is that cost) (four characters a token, rounded up). `skipped` lists
  every provider left out, in priority order; logging the failures is the
  caller's (Ralph: `collectPacket` in ralph-core appends `provider-failed`
  to `.ralph/events.jsonl`).

## Publishing (not done yet)

Node runs the `.ts` sources directly inside this repo, but never strips
types under `node_modules`, so the published package is built:
`npm run build:packet` emits `dist/` (JavaScript and declarations,
`tsconfig.build.json`), and `npm pack --dry-run` in this folder shows the
tarball (`dist/`, this README, `package.json`); CI runs both. To publish:
pick the name, set it and drop `"private": true` in `package.json`, then
`npm publish` from this folder (`prepack` builds).

IO implementations: `$.fs` in [`adapter-claude-code`](../adapter-claude-code)
(atomic `ifVersion` across sessions), Node in [`cli`](../cli), an in-memory
fake in `ralph-core/test/memory-io.ts`.
