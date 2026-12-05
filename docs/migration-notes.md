# Migration notes: Classic Ralph → `/goal` + the Ralph plugin

Notes for the migration guide ([vision](vision.md): "From Ralph loop to
`/goal` + Ralph"), collected as each milestone maps a Classic concept. The
Classic bash loop stays as it is until M6.

## Circuit breaker → loop guards (M2, #418)

Classic Ralph runs Claude in a loop it controls, so its circuit breaker
(`lib/circuit_breaker.sh`) stops the loop. In the plugin the loop is the
native `/goal` (Claude Code's own evaluator decides when it ends); Ralph only
rotates the context. So the loop guards never stop the model: they stop
**Ralph's rotations**, and a goal Ralph gives up on keeps running natively
(Claude Code then compacts on its own when the window fills).

| Classic | Plugin | Notes |
|---|---|---|
| `CB_NO_PROGRESS_THRESHOLD=3`: loops with no file changes → `OPEN` | `NO_PROGRESS_ROTATIONS` = 2: two rotations in a row with the repository unchanged → the goal is **paused** (`goal paused (no progress)` on the status line, a toast, a `paused` event with `reason: no progress`) | "Unchanged" = same `HEAD` and the same `git status`, staged blobs and changed/untracked files' contents (hashed, no filters), leaving out Ralph's own `.ralph/` files. It stands in for "check results", which Ralph can't read. Not a git repository: the guard never fires |
| `OPEN` halts the loop | `paused`: Ralph neither rotates nor re-arms the goal | The native `/goal` is never touched |
| `HALF_OPEN`, `CB_COOLDOWN_MINUTES`, `CB_AUTO_RESET`, `--reset-circuit` | `/ralph resume` | Manual only; resume starts the no-progress count over |
| `--calls` (API calls per hour), loop count | `maxRotations` (default 20, 0 = no limit) per goal; `minTurnsBetweenRotations` (default 3, 0 = none) | Both `userConfig`; reaching `maxRotations` is toasted once and logged as `rotation-skipped` `max-rotations (n)` |
| `CB_SAME_ERROR_THRESHOLD`, `CB_OUTPUT_DECLINE_THRESHOLD` | not mapped | The native evaluator judges each check; Ralph has no error or output stream across rotations to compare |
| `CB_PERMISSION_DENIAL_THRESHOLD` | not mapped | Claude Code's permission rules answer denials directly |
| Question-loop suppression | not mapped | A `/goal` turn that ends on a question is the evaluator's to judge |
