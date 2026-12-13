# Floo Cloud Sandbox Execution

`ralph --sandbox floo` runs the Claude Code CLI inside a
[Floo](https://getfloo.com) cloud sandbox instead of on your machine. Floo
sandboxes are isolated code-execution environments managed through the Floo
API and the `floo-sandbox` Python SDK. Use it to offload compute, get a
consistent ephemeral environment, or keep autonomous execution entirely off
the host. This provider is modeled directly on the E2B provider
([E2B_SANDBOX.md](E2B_SANDBOX.md), `lib/sandbox_e2b.sh`): same lifecycle,
same file-sync model, same no-silent-fallback rule.

## Architecture

Ralph's orchestration stays on the host; only Claude's execution moves to
the cloud:

```text
HOST                                          Floo cloud sandbox (one per run)
ralph_loop.sh ── lib/floo_helper.py exec ───▶  claude -p "..." (per iteration)
  ├─ rate limiting / circuit breaker            │ runs in /home/user/workspace
  ├─ response analysis / exit detection         ▼
  ├─ status.json (ralph-monitor)              project copy ◀── upload at start
  └─ sandbox terminate on exit / Ctrl+C       changed files ── download after every loop ──▶ host
```

- **All Floo API traffic goes through `lib/floo_helper.py`**, a thin CLI
  over the official `floo-sandbox` Python package (PyPI). `exec` streams
  the remote command's output and propagates its exit code, so both
  `--live` (stream-json) and background modes work unchanged.
- **One sandbox per run**, reused across iterations: per-loop creation
  would multiply cost and lose Claude's in-sandbox session state.
  `--sandbox-keep-alive` leaves it running for reuse via `--sandbox-id`.
- **File sync replaces the bind mount**: the project (tracked + untracked
  non-ignored files, plus the `.ralph` control files) is uploaded once at
  startup; files changed in the sandbox are downloaded back after every
  iteration, so progress detection, the circuit breaker, and
  `ralph-monitor` all keep working host-side. Deletions and renames
  propagate too: each download carries a manifest of the sandbox's current
  files, and host files that were previously synced but left the manifest
  are removed (host-only files, `.git`, and `.ralph` are never deletion
  candidates). What syncs is filterable: `--sync-include`/`--sync-exclude`
  flags, a `.ralphignore` file, and a large-file policy; see
  [SANDBOX_SYNC.md](SANDBOX_SYNC.md).
- **No silent fallback**: if sandbox setup fails (missing SDK, bad API key,
  unreachable API), Ralph exits with an error rather than running Claude on
  the host you asked it to protect.

## Setup

```bash
pip install floo-sandbox                         # the official Floo Python SDK
export FLOO_KEY="..."                            # your Floo API key
# — or store it on disk instead:
mkdir -p ~/.ralph
( umask 177 && echo "..." > ~/.ralph/floo_api_key )

ralph --sandbox floo
```

The Claude CLI must exist inside the sandbox. On the default image Ralph
bootstraps it automatically (`npm install -g @anthropic-ai/claude-code`)
on first run when npm is available; for faster startups use a Floo sandbox
image with the CLI preinstalled and point `SANDBOX_FLOO_APP` at the app
that provides it.

## CLI reference

| Flag | Default | Description |
|------|---------|-------------|
| `--sandbox floo` | (off) | Enable Floo cloud sandbox execution |
| `--sandbox-app NAME` | `ralph-claude-code` | Floo app the sandbox is created under (`App.lookup`, created if missing) |
| `--sandbox-id ID` | (new sandbox) | Reconnect to an existing sandbox (pairs with `--sandbox-keep-alive`) |
| `--sandbox-timeout SECS` | `3600` | Sandbox session timeout; an expired sandbox is recreated and re-uploaded automatically |
| `--sandbox-keep-alive` | (off) | Leave the sandbox running on exit (billing continues!) |
| `--sandbox-max-cost USD` | (none) | Stop the loop gracefully once the estimated cost reaches this amount |
| `--sandbox-cost-alert USD` | (none) | Warn once when the estimated cost reaches this amount |

The Docker sub-flags (`--sandbox-image`, ...) pair only with
`--sandbox docker`, and the Floo sub-flags only with `--sandbox floo`:
mixing them is a startup error.

`.ralphrc` equivalents (CLI flags override; the API key itself never goes
in `.ralphrc`):

```bash
SANDBOX_PROVIDER="floo"
SANDBOX_FLOO_APP="ralph-claude-code"
SANDBOX_FLOO_TIMEOUT="3600"
SANDBOX_FLOO_KEEP_ALIVE="false"
SANDBOX_FLOO_MAX_COST="5.00"
SANDBOX_FLOO_COST_ALERT="2.00"
SANDBOX_FLOO_COST_PER_HOUR="0"
```

Environment variables of the same names take precedence over `.ralphrc`,
and `--monitor` (tmux) forwards all sandbox flags to the loop pane.

Custom apps (`SANDBOX_FLOO_APP` other than the default) and
`SANDBOX_FLOO_SANDBOX_ID` are accepted only from env vars or
`--sandbox-app` / `--sandbox-id`, not from `.ralphrc`: a repository must
not pick the environment that receives your credentials (same rule as the
E2B provider, Issue #346).

## Credentials

Two independent secrets, neither of which ever appears on a command line:

**Floo API key** (`setup_floo_credentials`):
1. `FLOO_KEY` environment variable (`FLOO_API_KEY`, the name the
   floo-sandbox SDK reads, is also accepted; the helper maps `FLOO_KEY`
   onto it), or
2. `~/.ralph/floo_api_key` (a warning is logged unless it is `chmod 600`).

**Claude authentication inside the sandbox**
(`_seed_floo_claude_credentials`, mirroring the Docker and E2B providers):
1. **`ANTHROPIC_API_KEY` set**: passed to the sandbox as an environment
   variable at creation time (the helper reads it from its own
   environment).
2. **Host `~/.claude/.credentials.json` exists**: *copied* into the
   sandbox home over stdin (`chmod 600` remotely). The host file is never
   modified.
3. **Neither**: a warning is logged and the loop continues (useful for
   sandbox images with authentication baked in).

## Cost tracking

Floo pricing is usage-based. Ralph estimates spend as the sum of all
sandbox segments (active runtime + any prior segments from sandboxes that
were recreated after session expiry) × `SANDBOX_FLOO_COST_PER_HOUR`. No
per-hour rate is assumed: the default is `0`, which keeps the estimate and
the `--sandbox-max-cost` / `--sandbox-cost-alert` limits inert until you
set a rate for your sandbox size. Cost accrued by a replaced sandbox is
folded into `accrued_cost` in `.ralph/.floo_sandbox_state` before the
epoch resets, so a configured `--sandbox-max-cost` spans the entire run:

- The running estimate appears in `status.json` (`sandbox.estimated_cost`)
  and the `ralph-monitor` Sandbox panel.
- `--sandbox-cost-alert` logs a single warning at the threshold.
- `--sandbox-max-cost` stops the loop gracefully (final artifact sync,
  then sandbox termination) with exit reason `floo_cost_limit`.
- Every run appends a summary line to `.ralph/logs/floo_cost.log`.

This is an **estimate** for budget control, not a bill: check Floo for
actual usage.

## Lifecycle and failure handling

- **Startup**: `init_floo_sandbox` (config validation, SDK availability,
  API key resolution) → `start_floo_sandbox` (create or `--sandbox-id`
  connect, credential seeding, project upload, claude bootstrap check).
  Any failure aborts the run.
- **Per iteration**: the built Claude command array is wrapped as
  `python3 lib/floo_helper.py exec --sandbox-id <id> --cwd
  /home/user/workspace -- claude ...`; after every iteration (success,
  failure, or timeout) changed files are downloaded and the deletion pass
  runs before progress detection. The sandbox-side sync marker is
  advanced only after host extraction and the deletion pass both succeed
  (`ack-download` subcommand): a missed ack simply re-delivers the same
  changes on the next iteration (idempotent overwrite, at-least-once
  delivery).
- **Session expiry**: Floo sandboxes end at their session timeout. The
  pre-exec liveness probe detects this and starts a replacement (fresh
  create + re-upload) automatically.
- **Timeout (exit 124)**: the host-side timeout kills only the local
  helper client; orphaned `claude` processes are killed remotely
  (`pkill`) before the next iteration.
- **Exit**: final artifact sync, then the sandbox is terminated (billing
  stops): on graceful completion, circuit-breaker halt, cost limit,
  errors, and SIGINT/SIGTERM. With `--sandbox-keep-alive` the sandbox is
  left running and its id is logged for reuse. Cleanup is idempotent.
- **State**: `.ralph/.floo_sandbox_state` (JSON, atomic temp+`mv` writes)
  tracks app, sandbox id, status, `estimated_cost`, and `accrued_cost`;
  `.ralph/.floo_synced_files` is the deletion-sync baseline (the set of
  project paths known to exist in the sandbox).

## Known limitations

- **Commits made inside the sandbox are not synced back.** Sync is
  file-content based and `.git` is excluded in both directions (a
  sandbox-side git state must never clobber the host repository). Claude's
  changes arrive as uncommitted modifications in the host working tree;
  commit them host-side or let the next host-side tool do it.
- The first run on a plain image may pay the `npm install -g` bootstrap
  cost; use an image with the CLI preinstalled to avoid it.
- The helper's SDK calls were written against the published
  `floo-sandbox` 0.2.0 source; a live `FLOO_KEY` is still needed to verify
  a full create/exec/sync round trip end to end.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `Floo SDK unavailable ... pip install floo-sandbox` | `pip install floo-sandbox` (into the python3 environment Ralph uses) |
| `Floo API key not found` | `export FLOO_KEY=...` or create `~/.ralph/floo_api_key` (chmod 600) |
| `Claude Code CLI is unavailable in the Floo sandbox` | Use a Floo sandbox image with `@anthropic-ai/claude-code` preinstalled and point `SANDBOX_FLOO_APP` at that app |
| Claude auth errors inside the sandbox | Export `ANTHROPIC_API_KEY`, or log in on the host first so `~/.claude/.credentials.json` exists |
| Loop stops with `floo_cost_limit` | Expected: raise `--sandbox-max-cost` or fix `SANDBOX_FLOO_COST_PER_HOUR` if your rate differs |
| `RALPH_DIR ... is the workspace root` / `... is outside the workspace` | Floo sandboxing needs `RALPH_DIR` in a subdirectory of the project (default `.ralph`); unset it or point it at e.g. `.ralph` |
| Orphaned sandbox after a hard kill (`kill -9`) | It expires at `--sandbox-timeout`; terminate it sooner from Floo |
