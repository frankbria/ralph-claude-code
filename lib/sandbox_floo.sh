#!/bin/bash
# Floo Cloud Sandbox Execution for Ralph
#
# Runs the Claude Code CLI inside a Floo cloud sandbox (getfloo.com) instead
# of on the host. Modeled directly on the E2B provider
# (lib/sandbox_e2b.sh): Ralph's orchestration (loop control, rate limiting,
# circuit breaker, response analysis, status.json) stays on the host, only
# Claude's execution moves to the cloud. Because Floo sandboxes have no bind
# mounts, the project is uploaded once at startup and changed files are
# downloaded back after every iteration.
#
# Design notes:
#   - All Floo API traffic goes through lib/floo_helper.py, a thin CLI over
#     the official floo-sandbox Python SDK (subcommands emit JSON; exec
#     streams remote output and propagates the remote exit code). Tests
#     substitute the interpreter via SANDBOX_FLOO_PYTHON to mock the
#     transport.
#   - One sandbox per ralph run, reused across iterations: per-loop creation
#     would multiply cost and lose Claude's in-sandbox session state.
#     --sandbox-keep-alive leaves it running for reuse via --sandbox-id.
#   - Secrets never travel via argv: FLOO_KEY (env or 0600
#     ~/.ralph/floo_api_key) and ANTHROPIC_API_KEY reach the helper through
#     the environment; host ~/.claude/.credentials.json is seeded over stdin.
#     The helper maps FLOO_KEY onto FLOO_API_KEY, the variable the
#     floo-sandbox SDK itself reads.
#   - File sync is content-based: commits Claude makes INSIDE the sandbox are
#     not synced back (.git is excluded both directions for host safety) —
#     changes land as uncommitted modifications in the host working tree.
#   - Cost tracking is an estimate: elapsed runtime x SANDBOX_FLOO_COST_PER_HOUR.
#     check_floo_cost_limits stops the loop at --sandbox-max-cost and warns once
#     at --sandbox-cost-alert.
#   - State lives in $RALPH_DIR/.floo_sandbox_state (JSON), mutated through a
#     temp file + mv — same convention as lib/sandbox_docker.sh.

# Source date utilities for cross-platform timestamps
source "$(dirname "${BASH_SOURCE[0]}")/date_utils.sh"
source "$(dirname "${BASH_SOURCE[0]}")/int_utils.sh"
# Sync filter layer: include/exclude/.ralphignore patterns + large-file
# policy applied to upload and download (Issue #76)
source "$(dirname "${BASH_SOURCE[0]}")/sync.sh"

# Use RALPH_DIR if set by the main script, otherwise default to .ralph
RALPH_DIR="${RALPH_DIR:-.ralph}"
LOG_DIR="${LOG_DIR:-$RALPH_DIR/logs}"
FLOO_SANDBOX_STATE_FILE="${FLOO_SANDBOX_STATE_FILE:-$RALPH_DIR/.floo_sandbox_state}"
# Newline list of project-relative paths that exist in the sandbox workspace
# (initialized from the upload, refreshed from each download's manifest) —
# the deletion-sync baseline: only paths on this list may ever be deleted.
FLOO_SYNCED_FILES_FILE="${FLOO_SYNCED_FILES_FILE:-$RALPH_DIR/.floo_synced_files}"
# Archive member name carrying the sandbox's current file list (must match
# MANIFEST_NAME in lib/floo_helper.py)
FLOO_SYNC_MANIFEST_NAME=".ralph_floo_manifest"

# Transport: the Python helper that wraps the official Floo SDK
_FLOO_LIB_DIR="$(dirname "${BASH_SOURCE[0]}")"
SANDBOX_FLOO_PYTHON="${SANDBOX_FLOO_PYTHON:-python3}"
SANDBOX_FLOO_HELPER="${SANDBOX_FLOO_HELPER:-$_FLOO_LIB_DIR/floo_helper.py}"

# Sandbox configuration defaults (overridable via .ralphrc, env, or CLI flags)
SANDBOX_PROVIDER="${SANDBOX_PROVIDER:-}"
SANDBOX_FLOO_APP="${SANDBOX_FLOO_APP:-ralph-claude-code}"
SANDBOX_FLOO_SANDBOX_ID="${SANDBOX_FLOO_SANDBOX_ID:-}"
SANDBOX_FLOO_TIMEOUT="${SANDBOX_FLOO_TIMEOUT:-3600}"
SANDBOX_FLOO_KEEP_ALIVE="${SANDBOX_FLOO_KEEP_ALIVE:-false}"
SANDBOX_FLOO_MAX_COST="${SANDBOX_FLOO_MAX_COST:-}"
SANDBOX_FLOO_COST_ALERT="${SANDBOX_FLOO_COST_ALERT:-}"
# Estimated $/hour for a default sandbox. Floo sandbox pricing is
# usage-based and no per-hour rate is assumed: the default 0 keeps the cost
# estimate (and the max-cost/alert limits built on it) inert until the user
# sets a rate for their sandbox size.
SANDBOX_FLOO_COST_PER_HOUR="${SANDBOX_FLOO_COST_PER_HOUR:-0}"
SANDBOX_FLOO_WORKDIR="${SANDBOX_FLOO_WORKDIR:-/home/user/workspace}"

# API key file fallback when FLOO_KEY is not exported
FLOO_API_KEY_FILE="${FLOO_API_KEY_FILE:-$HOME/.ralph/floo_api_key}"

# --- logging ----------------------------------------------------------------

# _floo_log <level> <message>
# Prefer the main script's log_status() when available; otherwise fall back to
# stderr so the lib is usable (and testable) standalone.
_floo_log() {
    local level="$1"
    local message="$2"
    if declare -F log_status >/dev/null 2>&1; then
        log_status "$level" "$message" >&2
    else
        echo "[$level] $message" >&2
    fi
}

# --- transport --------------------------------------------------------------

# _floo_helper <subcommand> [args...]
# Single boundary to the Python helper — tests replace SANDBOX_FLOO_PYTHON with
# a mock that records argv and replays canned responses.
_floo_helper() {
    "$SANDBOX_FLOO_PYTHON" "$SANDBOX_FLOO_HELPER" "$@"
}

# --- state primitives -------------------------------------------------------

# _floo_apply <jq-program> [jq args...]
# Atomically mutate the sandbox state file with a jq program (temp file + mv).
_floo_apply() {
    local program=$1
    shift
    [[ -f "$FLOO_SANDBOX_STATE_FILE" ]] || return 1
    local now tmp
    now=$(get_iso_timestamp)
    tmp=$(mktemp "${FLOO_SANDBOX_STATE_FILE}.XXXXXX" 2>/dev/null) || return 1
    if jq --arg now "$now" "$@" "($program) | .updated_at = \$now" \
        "$FLOO_SANDBOX_STATE_FILE" > "$tmp" 2>/dev/null; then
        mv "$tmp" "$FLOO_SANDBOX_STATE_FILE" || { rm -f "$tmp"; return 1; }
        return 0
    fi
    rm -f "$tmp"
    return 1
}

# floo_state_get <jq-path>
# Print a value from the sandbox state file ("" if missing/null).
floo_state_get() {
    local path=$1
    [[ -f "$FLOO_SANDBOX_STATE_FILE" ]] || return 1
    jq -r "$path // empty" "$FLOO_SANDBOX_STATE_FILE" 2>/dev/null
}

# --- availability and validation ----------------------------------------------

# floo_is_available
# Returns 0 when the Python interpreter, the helper script, and the Floo SDK
# are all usable.
floo_is_available() {
    if ! command -v "$SANDBOX_FLOO_PYTHON" &>/dev/null; then
        _floo_log "ERROR" "Python interpreter '$SANDBOX_FLOO_PYTHON' not found (Floo sandboxing needs python3)"
        return 1
    fi
    if [[ ! -f "$SANDBOX_FLOO_HELPER" ]]; then
        _floo_log "ERROR" "Floo helper not found: $SANDBOX_FLOO_HELPER"
        return 1
    fi
    local out
    if ! out=$(_floo_helper check 2>/dev/null); then
        local err
        err=$(jq -r '.error // empty' <<<"$out" 2>/dev/null)
        _floo_log "ERROR" "Floo SDK unavailable: ${err:-helper check failed}. Install it with: pip install floo-sandbox"
        return 1
    fi
    return 0
}

# validate_floo_sandbox_config
# Validates the SANDBOX_FLOO_* configuration values. Prints the offending
# setting on failure so CLI users get an actionable message.
validate_floo_sandbox_config() {
    if [[ "$SANDBOX_PROVIDER" != "floo" ]]; then
        echo "Error: unsupported sandbox provider '$SANDBOX_PROVIDER' (expected: floo)" >&2
        return 1
    fi
    # App names allow alphanumerics plus . _ - only — this also blocks
    # shell metacharacters from reaching the remote command line.
    if [[ -z "$SANDBOX_FLOO_APP" || ! "$SANDBOX_FLOO_APP" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]]; then
        echo "Error: invalid Floo app name '$SANDBOX_FLOO_APP'" >&2
        return 1
    fi
    if [[ -n "$SANDBOX_FLOO_SANDBOX_ID" && ! "$SANDBOX_FLOO_SANDBOX_ID" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]]; then
        echo "Error: invalid Floo sandbox id '$SANDBOX_FLOO_SANDBOX_ID'" >&2
        return 1
    fi
    if [[ ! "$SANDBOX_FLOO_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
        echo "Error: invalid FLOO session timeout '$SANDBOX_FLOO_TIMEOUT' (expected seconds, e.g. 3600)" >&2
        return 1
    fi
    if [[ -n "$SANDBOX_FLOO_MAX_COST" && ! "$SANDBOX_FLOO_MAX_COST" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
        echo "Error: invalid max-cost '$SANDBOX_FLOO_MAX_COST' (expected e.g. 5.00)" >&2
        return 1
    fi
    if [[ -n "$SANDBOX_FLOO_COST_ALERT" && ! "$SANDBOX_FLOO_COST_ALERT" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
        echo "Error: invalid cost-alert '$SANDBOX_FLOO_COST_ALERT' (expected e.g. 2.00)" >&2
        return 1
    fi
    if [[ ! "$SANDBOX_FLOO_COST_PER_HOUR" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
        echo "Error: invalid SANDBOX_FLOO_COST_PER_HOUR '$SANDBOX_FLOO_COST_PER_HOUR'" >&2
        return 1
    fi
    # The control-dir guards (upload exclude + allowlist, download and
    # deletion guards) need RALPH_DIR strictly inside the workspace: at the
    # root they can't tell control state from project files, outside it the
    # control files get wrong tar member paths (Issue #383).
    # _floo_control_dir strips the workspace prefix only from a path below it;
    # an absolute RALPH_DIR equal to the workspace comes back whole, hence the
    # two explicit comparisons
    local rb
    rb=$(_floo_control_dir)
    if [[ -z "$rb" || "$rb" == "$(_floo_collapse_path "$PWD")" || "$rb" == "$(_floo_collapse_path "$(pwd -P)")" ]]; then
        echo "Error: RALPH_DIR '$RALPH_DIR' is the workspace root — --sandbox floo needs it in a subdirectory (e.g. .ralph)" >&2
        return 1
    fi
    if [[ "$rb" == /* || "$rb" == ".." || "$rb" == ../* ]]; then
        echo "Error: RALPH_DIR '$RALPH_DIR' is outside the workspace — --sandbox floo needs it inside the project (e.g. .ralph)" >&2
        return 1
    fi
    return 0
}

# --- credentials ---------------------------------------------------------------

# setup_floo_credentials
# Resolves the Floo API key: FLOO_KEY first (FLOO_API_KEY, the name the
# floo-sandbox SDK reads, is accepted too), then the 0600 key file. Both
# names are exported for the helper and the key value is never logged.
setup_floo_credentials() {
    if [[ -n "${FLOO_KEY:-}" ]]; then
        export FLOO_KEY
        export FLOO_API_KEY="$FLOO_KEY"
        _floo_log "INFO" "Floo credentials: FLOO_KEY via environment"
        return 0
    fi
    if [[ -n "${FLOO_API_KEY:-}" ]]; then
        export FLOO_API_KEY
        export FLOO_KEY="$FLOO_API_KEY"
        _floo_log "INFO" "Floo credentials: FLOO_API_KEY via environment"
        return 0
    fi
    if [[ -f "$FLOO_API_KEY_FILE" ]]; then
        # GNU stat -c with BSD stat -f fallback (same convention as log_utils.sh)
        local perms
        perms=$(stat -c '%a' "$FLOO_API_KEY_FILE" 2>/dev/null || stat -f '%Lp' "$FLOO_API_KEY_FILE" 2>/dev/null)
        if [[ -n "$perms" && ! "$perms" =~ 00$ ]]; then
            _floo_log "WARN" "Floo API key file $FLOO_API_KEY_FILE is group/world-accessible (mode $perms) — run: chmod 600 $FLOO_API_KEY_FILE"
        fi
        FLOO_KEY=$(tr -d '[:space:]' < "$FLOO_API_KEY_FILE")
        if [[ -z "$FLOO_KEY" ]]; then
            _floo_log "ERROR" "Floo API key file $FLOO_API_KEY_FILE is empty"
            return 1
        fi
        export FLOO_KEY
        export FLOO_API_KEY="$FLOO_KEY"
        _floo_log "INFO" "Floo credentials: API key via $FLOO_API_KEY_FILE"
        return 0
    fi
    _floo_log "ERROR" "Floo API key not found. Set the FLOO_KEY environment variable or create $FLOO_API_KEY_FILE (chmod 600). Get a key at https://getfloo.com"
    return 1
}

# _seed_floo_claude_credentials
# Claude auth handoff into the sandbox, mirroring setup_docker_credentials:
#   1. ANTHROPIC_API_KEY set      → already passed as a sandbox env at create
#                                   time (helper reads it from the environment)
#   2. host ~/.claude credentials → copied into the sandbox home over stdin
#   3. neither                    → warn and continue (the app may have
#                                   its own auth baked in)
_seed_floo_claude_credentials() {
    local sandbox_id=$1
    if [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
        _floo_log "INFO" "Sandbox credentials: ANTHROPIC_API_KEY via sandbox environment"
        return 0
    fi
    if [[ -f "$HOME/.claude/.credentials.json" ]]; then
        if ! _floo_helper write-file --sandbox-id "$sandbox_id" \
                --path "/home/user/.claude/.credentials.json" --mode 600 \
                < "$HOME/.claude/.credentials.json" >/dev/null; then
            _floo_log "ERROR" "Failed to seed claude credentials into the Floo sandbox"
            return 1
        fi
        _floo_log "INFO" "Sandbox credentials: seeded sandbox claude home from host credentials"
        return 0
    fi
    _floo_log "WARN" "No credentials found (ANTHROPIC_API_KEY unset, no ~/.claude/.credentials.json). Claude may fail to authenticate in the sandbox."
    return 0
}

# --- initialization -----------------------------------------------------------

# init_floo_sandbox
# Validates config + transport + credentials and writes the initial sandbox
# state file. Fails hard (return 1) on any problem — the caller must NOT fall
# back to host execution when the user asked for sandboxing.
init_floo_sandbox() {
    if ! validate_floo_sandbox_config; then
        return 1
    fi
    if ! floo_is_available; then
        return 1
    fi
    if ! setup_floo_credentials; then
        return 1
    fi

    local now tmp
    now=$(get_iso_timestamp)
    tmp=$(mktemp "${FLOO_SANDBOX_STATE_FILE}.XXXXXX" 2>/dev/null) || return 1
    if jq -n \
        --arg now "$now" \
        --arg app "$SANDBOX_FLOO_APP" \
        --arg requested_id "$SANDBOX_FLOO_SANDBOX_ID" \
        --arg timeout "$SANDBOX_FLOO_TIMEOUT" \
        --arg keep_alive "$SANDBOX_FLOO_KEEP_ALIVE" \
        --arg workdir "$SANDBOX_FLOO_WORKDIR" \
        '{
            provider: "floo",
            app: $app,
            requested_sandbox_id: $requested_id,
            timeout: ($timeout | tonumber),
            keep_alive: ($keep_alive == "true"),
            workdir: $workdir,
            sandbox_id: "",
            status: "initialized",
            created_epoch: 0,
            estimated_cost: "0.0000",
            accrued_cost: "0.0000",
            cost_alerted: false,
            created_at: $now,
            updated_at: $now
        }' > "$tmp" 2>/dev/null; then
        mv "$tmp" "$FLOO_SANDBOX_STATE_FILE" || { rm -f "$tmp"; return 1; }
    else
        rm -f "$tmp"
        return 1
    fi

    _floo_log "INFO" "Floo sandbox initialized (app: $SANDBOX_FLOO_APP, session timeout: ${SANDBOX_FLOO_TIMEOUT}s)"
    return 0
}

# --- sandbox lifecycle ----------------------------------------------------------

# start_floo_sandbox
# Creates a fresh sandbox (or connects to SANDBOX_FLOO_SANDBOX_ID), seeds
# Claude credentials, uploads the project, and verifies the Claude CLI exists
# in the sandbox (bootstrapping it via npm once when missing).
start_floo_sandbox() {
    local out sandbox_id
    if [[ -n "$SANDBOX_FLOO_SANDBOX_ID" ]]; then
        if ! out=$(_floo_helper connect --sandbox-id "$SANDBOX_FLOO_SANDBOX_ID"); then
            _floo_log "ERROR" "Failed to connect to Floo sandbox '$SANDBOX_FLOO_SANDBOX_ID': $(jq -r '.error // "unknown error"' <<<"$out" 2>/dev/null)"
            return 1
        fi
    else
        if ! out=$(_floo_helper create --app "$SANDBOX_FLOO_APP" --timeout "$SANDBOX_FLOO_TIMEOUT"); then
            _floo_log "ERROR" "Failed to create Floo sandbox: $(jq -r '.error // "unknown error"' <<<"$out" 2>/dev/null)"
            return 1
        fi
    fi
    sandbox_id=$(jq -r '.sandbox_id // empty' <<<"$out" 2>/dev/null)
    if [[ -z "$sandbox_id" ]]; then
        _floo_log "ERROR" "Floo helper returned no sandbox id"
        return 1
    fi

    # Fold the previous sandbox's runtime cost into the accrued total BEFORE
    # resetting the epoch, so --sandbox-max-cost spans replacements — a run
    # that keeps expiring/recreating must not restart its budget from zero.
    local prev_epoch
    prev_epoch=$(to_int "$(floo_state_get '.created_epoch')")   # repo-committable state (#371)
    if [[ -n "$prev_epoch" && "$prev_epoch" != "0" ]]; then
        local segment_s accrued
        segment_s=$(( $(get_epoch_seconds) - prev_epoch ))
        (( segment_s < 0 )) && segment_s=0
        accrued=$(floo_state_get '.accrued_cost')
        accrued=$(awk -v a="${accrued:-0}" -v s="$segment_s" -v r="$SANDBOX_FLOO_COST_PER_HOUR" \
            'BEGIN{printf "%.4f", a + s / 3600 * r}')
        _floo_apply '.accrued_cost = $a' --arg a "$accrued" || true
    fi

    _floo_apply '.sandbox_id = $sid | .status = "running" | .created_epoch = ($epoch | tonumber)' \
        --arg sid "$sandbox_id" --arg epoch "$(get_epoch_seconds)" || return 1

    if ! _seed_floo_claude_credentials "$sandbox_id"; then
        return 1
    fi
    if ! upload_project_to_floo; then
        return 1
    fi
    if ! _ensure_claude_in_floo "$sandbox_id"; then
        return 1
    fi

    _floo_log "SUCCESS" "Floo sandbox started: ${sandbox_id:0:16} (app: $SANDBOX_FLOO_APP)"
    return 0
}

# _ensure_claude_in_floo <sandbox-id>
# The sandbox has no bind mount to the host CLI, so the app must provide
# `claude` — or we bootstrap it once via npm when the sandbox image ships node/npm.
_ensure_claude_in_floo() {
    local sandbox_id=$1
    if _floo_helper exec --sandbox-id "$sandbox_id" --cwd "$SANDBOX_FLOO_WORKDIR" -- claude --version >/dev/null 2>&1; then
        return 0
    fi
    _floo_log "WARN" "Claude CLI not found in the sandbox — attempting: npm install -g @anthropic-ai/claude-code"
    local npm_output
    npm_output=$(_floo_helper exec --sandbox-id "$sandbox_id" --cwd "$SANDBOX_FLOO_WORKDIR" -- npm install -g @anthropic-ai/claude-code 2>&1) || true
    if _floo_helper exec --sandbox-id "$sandbox_id" --cwd "$SANDBOX_FLOO_WORKDIR" -- claude --version >/dev/null 2>&1; then
        return 0
    fi
    # Surface why the bootstrap failed (registry unreachable vs missing npm)
    # so a broken install is distinguishable from a missing-app case.
    [[ -n "$npm_output" ]] && _floo_log "WARN" "npm bootstrap output: $(tail -3 <<<"$npm_output" | tr '\n' ' ')"
    _floo_log "ERROR" "Claude Code CLI is unavailable in the Floo sandbox. Use a Floo sandbox image with it preinstalled and point SANDBOX_FLOO_APP at that app (see docs/FLOO_SANDBOX.md)"
    return 1
}

# ensure_floo_sandbox
# Liveness probe + recovery, called before each exec. Floo sandboxes expire at
# their session timeout; a dead sandbox is replaced (fresh create + re-upload)
# rather than burning loops until the circuit breaker opens.
ensure_floo_sandbox() {
    local sandbox_id
    sandbox_id=$(floo_state_get '.sandbox_id')
    if [[ -z "$sandbox_id" ]]; then
        _floo_log "ERROR" "No Floo sandbox recorded (start_floo_sandbox first)"
        return 1
    fi

    local out state=""
    if out=$(_floo_helper info --sandbox-id "$sandbox_id" 2>/dev/null); then
        state=$(jq -r '.state // empty' <<<"$out" 2>/dev/null)
    fi
    if [[ "$state" == "running" ]]; then
        return 0
    fi

    _floo_log "WARN" "Floo sandbox not running (expired or killed) — starting a replacement"
    _floo_apply '.sandbox_id = "" | .status = "lost"' || true
    # A replacement is always a fresh create: a user-supplied --sandbox-id that
    # died cannot be reconnected.
    SANDBOX_FLOO_SANDBOX_ID="" start_floo_sandbox
}

# build_floo_exec_args <command> [args...]
# Populates the global SANDBOX_EXEC_ARGS array with the helper-exec wrapping
# of the given command (same convention as the Docker provider). The remote
# command runs in the workspace; its stdout/stderr stream back through the
# helper, and the remote exit code is propagated.
build_floo_exec_args() {
    local sandbox_id
    sandbox_id=$(floo_state_get '.sandbox_id')
    if [[ -z "$sandbox_id" ]]; then
        _floo_log "ERROR" "No running Floo sandbox (start_floo_sandbox first)"
        return 1
    fi
    SANDBOX_EXEC_ARGS=("$SANDBOX_FLOO_PYTHON" "$SANDBOX_FLOO_HELPER" exec
        --sandbox-id "$sandbox_id" --cwd "$SANDBOX_FLOO_WORKDIR" -- "$@")
    return 0
}

# --- file synchronization --------------------------------------------------------

# _floo_collapse_path <path>
# Lexical normalization: drops empty and . segments and collapses .. (read -a,
# not word splitting: no globbing). A leading / is kept, and /.. is /.
_floo_collapse_path() {
    local lead=""
    [[ "$1" == /* ]] && lead="/"
    local -a parts out=()
    local seg n
    IFS=/ read -ra parts <<< "$1"
    for seg in "${parts[@]}"; do
        n=${#out[@]}
        case "$seg" in
            ''|.) ;;
            ..) if (( n > 0 )) && [[ "${out[n-1]}" != ".." ]]; then
                    unset "out[n-1]"
                elif [[ -z "$lead" ]]; then
                    out+=("..")
                fi ;;
            *) out+=("$seg") ;;
        esac
    done
    local IFS=/
    printf '%s%s' "$lead" "${out[*]}"
}

# _floo_control_dir
# RALPH_DIR as a normalized workspace-relative path — the form archive
# members, manifest entries and git pathspecs use. Every control-dir guard
# derives it here; a basename misses a nested dir, and any spelling that
# doesn't normalize to the members' form (trailing slash, sub/../x, $PWD//x,
# the symlink-resolved workspace path) turns the guards off (Issue #376).
# A dir outside the workspace stays absolute or ../x.
_floo_control_dir() {
    local rb base
    rb=$(_floo_collapse_path "$RALPH_DIR")
    if [[ "$rb" == /* ]]; then
        # The logical and the physical (symlink-resolved) workspace spelling
        for base in "$PWD" "$(pwd -P)"; do
            base=$(_floo_collapse_path "$base")
            if [[ "$rb" == "$base"/* ]]; then
                rb="${rb#"$base"/}"
                break
            fi
        done
    fi
    printf '%s' "$rb"
}

# _build_floo_upload_list
# NUL-separated list of project files to upload: tracked + untracked
# non-ignored files (so .git internals, node_modules etc. follow .gitignore),
# plus the .ralph control files Claude needs even when .ralph/ is gitignored.
# The generic lists exclude .ralph/ ENTIRELY — internal state (.floo_*,
# status.json, counters) must never reach the sandbox, where a write could
# sync back over the host's control state. Only the explicit allowlist below
# re-adds the control files.
_build_floo_upload_list() {
    local rb pathspec
    rb=$(_floo_control_dir)
    # Absolute here means not under $PWD/: nothing to exclude (and excluding
    # the workspace root itself would list nothing)
    pathspec=":(exclude)$rb"
    [[ "$rb" == /* ]] && pathspec="."
    # Generic list runs through the sync filter (SYNC_INCLUDE/SYNC_EXCLUDE/
    # .ralphignore/large-file policy, Issue #76); the .ralph control-file
    # allowlist below is appended unfiltered — the loop must never be able
    # to starve itself of its own prompt and plan.
    {
        if git rev-parse --git-dir &>/dev/null; then
            # git rejects (before listing anything) a relative exclude that
            # escapes the repository, in any spelling (../x, a/../../x); a
            # control dir out there has nothing to exclude, so list without it
            git ls-files -coz --exclude-standard -- . "$pathspec" 2>/dev/null \
                || git ls-files -coz --exclude-standard 2>/dev/null
        else
            find . -type f \
                ! -path './.git/*' ! -path './node_modules/*' \
                ! -path "./$rb/*" -print0 2>/dev/null
        fi
    } | sync_filter_file_list | {
        local f ralphrc_listed=false
        while IFS= read -r -d '' f; do
            printf '%s\0' "$f"
            [[ "${f#./}" != .ralphrc ]] || ralphrc_listed=true
        done
        # Keep the first config entry's order and spelling, or force it in if filtered.
        # Allowlist entries must be cwd-relative: an absolute RALPH_DIR would
        # otherwise become a wrong member path in the tar (leading / stripped).
        for f in .ralphrc "$rb/PROMPT.md" "$rb/fix_plan.md" "$rb/AGENT.md"; do
            [[ "$f" != .ralphrc || "$ralphrc_listed" != true ]] || continue
            [[ -f "$f" ]] && printf '%s\0' "$f"
        done
        if [[ -d "$rb/specs" ]]; then
            find "$rb/specs" -type f -print0 2>/dev/null
        fi
    }
}

# upload_project_to_floo
# Tars the project file list and streams it to the sandbox workspace.
upload_project_to_floo() {
    local sandbox_id
    sandbox_id=$(floo_state_get '.sandbox_id')
    if [[ -z "$sandbox_id" ]]; then
        _floo_log "ERROR" "No Floo sandbox to upload to"
        return 1
    fi

    local tarball
    tarball=$(mktemp "${TMPDIR:-/tmp}/ralph-floo-upload.XXXXXX") || return 1
    if ! _build_floo_upload_list | tar -czf "$tarball" --null -T - 2>/dev/null; then
        _floo_log "ERROR" "Failed to build project tarball for Floo upload"
        rm -f "$tarball"
        return 1
    fi

    local file_count tar_size
    # grep -c exits 1 on zero matches (everything filtered) — never let that
    # abort an errexit caller
    file_count=$(tar -tzf "$tarball" 2>/dev/null | grep -cv '/$' || true)
    tar_size=$(_sync_file_size "$tarball")
    _floo_log "INFO" "Uploading $file_count file(s) ($(format_sync_size "$tar_size") compressed) to Floo sandbox..."
    if ! _floo_helper upload --sandbox-id "$sandbox_id" --dest "$SANDBOX_FLOO_WORKDIR" < "$tarball" >/dev/null; then
        _floo_log "ERROR" "Failed to upload project to Floo sandbox"
        rm -f "$tarball"
        return 1
    fi
    # Deletion-sync baseline: what the sandbox workspace now contains
    # (atomic temp+mv — a torn baseline would corrupt deletion propagation)
    local baseline_tmp
    if baseline_tmp=$(mktemp "${FLOO_SYNCED_FILES_FILE}.XXXXXX" 2>/dev/null); then
        tar -tzf "$tarball" 2>/dev/null | grep -v '/$' | sed 's|^\./||' > "$baseline_tmp" \
            && mv "$baseline_tmp" "$FLOO_SYNCED_FILES_FILE" || rm -f "$baseline_tmp"
    fi
    rm -f "$tarball"
    _floo_log "INFO" "Uploaded $file_count file(s) to FLOO workspace $SANDBOX_FLOO_WORKDIR"
    return 0
}

# _apply_floo_deletions <manifest-content>
# Deletes host files that were previously synced with the sandbox but are
# absent from the sandbox's current manifest (sandbox-side rm / rename).
# Only paths recorded in FLOO_SYNCED_FILES_FILE are candidates — host-only
# files are untouchable — and .git/.ralph paths are refused outright even if
# the state file is corrupted or poisoned.
_apply_floo_deletions() {
    local manifest=$1
    [[ -f "$FLOO_SYNCED_FILES_FILE" ]] || return 0
    # comm needs both sides sorted; this keeps the pass O(n log n) instead of
    # a per-line grep subshell over the whole manifest (O(n^2))
    local candidates
    candidates=$(comm -23 <(sort -u "$FLOO_SYNCED_FILES_FILE") <(sort -u <<<"$manifest"))
    [[ -z "$candidates" ]] && return 0
    # Paths the sync filter would never sync are never deletion candidates:
    # a host file matching SYNC_EXCLUDE/.ralphignore must survive even if a
    # stale baseline entry says it once synced (Issue #76). Control files
    # stay candidates — what syncs may also be deletion-synced.
    candidates=$(printf '%s\n' "$candidates" | _floo_filter_download_members)
    [[ -z "$candidates" ]] && return 0
    local deleted=0 old
    # Same control-dir derivation as the sibling guards — never delete a
    # relocated RALPH_DIR's files either (Issue #352)
    local rb; rb=$(_floo_control_dir)
    while IFS= read -r old; do
        [[ -z "$old" ]] && continue
        case "$old" in
            /*|*..*|.git|.git/*|*/.git/*|.ralph|.ralph/*|"$rb"|"$rb"/*) continue ;;
        esac
        if [[ -f "$old" ]]; then
            rm -f "$old" && deleted=$((deleted + 1))
        fi
    done <<<"$candidates"
    if (( deleted > 0 )); then
        _floo_log "INFO" "Removed $deleted file(s) deleted in the Floo sandbox"
    fi
    return 0
}

# _floo_member_hard_excluded <member>
# rc 0 for archive members that must NEVER reach the host regardless of user
# sync patterns: the manifest member, .git paths, and host-owned .ralph state
# (mirrors the tar --exclude list in sync_floo_artifacts_down).
_floo_member_hard_excluded() {
    local m="${1#./}"
    # Same control-dir derivation as _build_floo_upload_list — honors a
    # non-default RALPH_DIR (absolute or relative)
    local rb; rb=$(_floo_control_dir)
    case "$m" in
        "$FLOO_SYNC_MANIFEST_NAME") return 0 ;;
        .git|.git/*|*/.git|*/.git/*) return 0 ;;
        "$rb"/.*) return 0 ;;
        "$rb"/status.json|"$rb"/progress.json|"$rb"/live.log) return 0 ;;
        "$rb"/logs|"$rb"/logs/*) return 0 ;;
    esac
    return 1
}

# _floo_member_control_file <member>
# rc 0 for the .ralph control files (mirror of the upload allowlist): user
# sync patterns never filter these on download — a broad pattern like *.md
# must not silently drop Claude's plan/prompt updates.
_floo_member_control_file() {
    local rb; rb=$(_floo_control_dir)
    # .ralphrc lives at the project root, not under RALPH_DIR
    case "${1#./}" in
        .ralphrc|"$rb"/PROMPT.md|"$rb"/fix_plan.md|"$rb"/AGENT.md|"$rb"/specs/*) return 0 ;;
    esac
    return 1
}

# _floo_filter_download_members
# stdin: newline member paths; stdout: members that survive the user's sync
# patterns, with .ralph control files force-included past them (deduped).
_floo_filter_download_members() {
    local tmp
    tmp=$(mktemp "${TMPDIR:-/tmp}/ralph-floo-members.XXXXXX") || return 1
    cat > "$tmp"
    {
        sync_filter_download_list < "$tmp"
        local m
        while IFS= read -r m; do
            [[ -n "$m" ]] && _floo_member_control_file "$m" && printf '%s\n' "$m"
        done < "$tmp"
    } | awk '!seen[$0]++'
    rm -f "$tmp"
    return 0
}

# sync_floo_artifacts_down
# Downloads files changed in the sandbox since the last sync and extracts them
# into the host project. Tar's default protections reject absolute paths and
# '..' members; .git and .ralph/logs are excluded so sandbox-side git state
# can never clobber the host repository.
sync_floo_artifacts_down() {
    local sandbox_id=""
    if [[ -f "$FLOO_SANDBOX_STATE_FILE" ]]; then
        sandbox_id=$(floo_state_get '.sandbox_id')
    fi
    [[ -z "$sandbox_id" ]] && return 0

    local tarball
    tarball=$(mktemp "${TMPDIR:-/tmp}/ralph-floo-download.XXXXXX") || return 1
    if ! _floo_helper download --sandbox-id "$sandbox_id" --src "$SANDBOX_FLOO_WORKDIR" > "$tarball" 2>/dev/null; then
        _floo_log "WARN" "Failed to download artifacts from Floo sandbox"
        rm -f "$tarball"
        return 1
    fi
    if [[ ! -s "$tarball" ]]; then
        rm -f "$tarball"
        return 0
    fi
    if ! tar -tzf "$tarball" >/dev/null 2>&1; then
        _floo_log "WARN" "Floo download is not a valid archive — skipping sync"
        rm -f "$tarball"
        return 1
    fi

    # The manifest member lists ALL current sandbox files — read it out (it is
    # never extracted into the project) and use it to propagate deletions.
    local manifest=""
    manifest=$(tar -xzOf "$tarball" "$FLOO_SYNC_MANIFEST_NAME" 2>/dev/null | sed 's|^\./||') || manifest=""

    # Member selection: hard exclusions (host-owned state, .git) first, then
    # the user's sync patterns (SYNC_EXCLUDE/.ralphignore, Issue #76) with
    # .ralph control files exempt. The surviving names are extracted
    # explicitly via -T; the tar --exclude flags below stay as defense in
    # depth. Accumulate in a temp file — bash += in a loop is O(n^2).
    local member kept_file file_count filtered_count
    if ! kept_file=$(mktemp "${TMPDIR:-/tmp}/ralph-floo-kept.XXXXXX"); then
        rm -f "$tarball"
        return 1
    fi
    while IFS= read -r member; do
        [[ -z "$member" ]] && continue
        _floo_member_hard_excluded "$member" && continue
        printf '%s\n' "$member" >> "$kept_file"
    done < <(tar -tzf "$tarball" 2>/dev/null | grep -v '/$')
    local selected kept_count
    selected=$(_floo_filter_download_members < "$kept_file")
    # grep -c exits 1 on zero matches — never let that abort an errexit caller
    file_count=$(printf '%s' "$selected" | grep -c . || true)
    kept_count=$(grep -c . "$kept_file" || true)
    rm -f "$kept_file"
    filtered_count=$(( kept_count - file_count ))

    if [[ "$file_count" -gt 0 ]]; then
        # .ralph control files (fix_plan.md, PROMPT.md, specs/) sync back —
        # Claude updates them — but state dotfiles, status.json, progress.json,
        # live.log and logs/ are host-owned and must never be overwritten.
        local list_file
        if ! list_file=$(mktemp "${TMPDIR:-/tmp}/ralph-floo-extract.XXXXXX"); then
            rm -f "$tarball"
            return 1
        fi
        printf '%s' "$selected" > "$list_file"
        local rb; rb=$(_floo_control_dir)
        if ! tar -xzf "$tarball" -C . -T "$list_file" \
            --exclude="$FLOO_SYNC_MANIFEST_NAME" \
            --exclude='.git' --exclude='.git/*' --exclude='*/.git' --exclude='*/.git/*' \
            --exclude="$rb/.*" --exclude="$rb/status.json" \
            --exclude="$rb/progress.json" --exclude="$rb/live.log" \
            --exclude="$rb/logs" --exclude="$rb/logs/*" 2>/dev/null; then
            _floo_log "WARN" "Failed to extract some synced files from the Floo sandbox"
            rm -f "$tarball" "$list_file"
            return 1
        fi
        rm -f "$list_file"
        local tar_size
        tar_size=$(_sync_file_size "$tarball")
        _floo_log "INFO" "Synced $file_count changed file(s) ($(format_sync_size "$tar_size")) from the Floo sandbox"
    fi
    if [[ "$filtered_count" -gt 0 ]]; then
        _floo_log "INFO" "Filtered $filtered_count file(s) from sandbox download (SYNC_EXCLUDE / .ralphignore patterns)"
    fi
    rm -f "$tarball"

    # Deletion sync: archives without a manifest (older helper, empty download)
    # skip this pass — content sync alone, never speculative deletion.
    # Deliberately gated on the manifest, NOT on file_count: a deletion-only
    # iteration carries a manifest but zero changed files and must still run.
    if [[ -n "$manifest" ]]; then
        _apply_floo_deletions "$manifest"
        # Baseline = what is actually synced to the host: members the download
        # filter excludes are dropped so a same-named host file can never
        # become a deletion candidate once the sandbox removes its copy
        # (Issue #76)
        local manifest_synced manifest_tmp
        manifest_synced=$(printf '%s\n' "$manifest" | _floo_filter_download_members)
        if manifest_tmp=$(mktemp "${FLOO_SYNCED_FILES_FILE}.XXXXXX" 2>/dev/null); then
            printf '%s\n' "$manifest_synced" > "$manifest_tmp" \
                && mv "$manifest_tmp" "$FLOO_SYNCED_FILES_FILE" || rm -f "$manifest_tmp"
        fi
    fi

    # Everything landed on the host — advance the sandbox-side sync marker.
    # An ack failure is non-fatal: the next download simply re-delivers the
    # same changes and re-extraction is an idempotent overwrite.
    _floo_helper ack-download --sandbox-id "$sandbox_id" --src "$SANDBOX_FLOO_WORKDIR" >/dev/null 2>&1 || \
        _floo_log "WARN" "Failed to ack Floo download (changes will be re-synced next iteration)"
    return 0
}

# --- cost tracking ----------------------------------------------------------------

# update_floo_cost
# Recomputes the estimated cost — cost accrued by previous (replaced)
# sandboxes plus the active sandbox's elapsed runtime x hourly rate —
# persists it in the state file, and prints it.
update_floo_cost() {
    local accrued created
    accrued=$(floo_state_get '.accrued_cost')
    accrued=${accrued:-0}
    created=$(to_int "$(floo_state_get '.created_epoch')")   # repo-committable state (#371)
    if [[ -z "$created" || "$created" == "0" ]]; then
        # No active sandbox: the estimate is the accrued total alone — still
        # persisted so status.json/monitor never show 0 while accrued > 0
        local idle_cost
        idle_cost=$(awk -v a="$accrued" 'BEGIN{printf "%.4f", a + 0}')
        _floo_apply '.estimated_cost = $c' --arg c "$idle_cost" || true
        echo "$idle_cost"
        return 0
    fi
    local now elapsed cost
    now=$(get_epoch_seconds)
    elapsed=$((now - created))
    (( elapsed < 0 )) && elapsed=0
    cost=$(awk -v a="$accrued" -v s="$elapsed" -v r="$SANDBOX_FLOO_COST_PER_HOUR" \
        'BEGIN{printf "%.4f", a + s / 3600 * r}')
    _floo_apply '.estimated_cost = $c' --arg c "$cost" || true
    echo "$cost"
}

# check_floo_cost_limits
# Returns 1 once the estimated cost reaches --sandbox-max-cost (the loop must
# stop gracefully); warns once at --sandbox-cost-alert. No-op for other
# providers or before init.
check_floo_cost_limits() {
    [[ "$SANDBOX_PROVIDER" == "floo" ]] || return 0
    [[ -f "$FLOO_SANDBOX_STATE_FILE" ]] || return 0
    local cost
    cost=$(update_floo_cost)

    if [[ -n "$SANDBOX_FLOO_MAX_COST" ]] && \
       awk -v c="$cost" -v m="$SANDBOX_FLOO_MAX_COST" 'BEGIN{exit !(c >= m)}'; then
        _floo_log "ERROR" "Floo cost limit reached: estimated \$$cost >= max \$$SANDBOX_FLOO_MAX_COST"
        return 1
    fi
    if [[ -n "$SANDBOX_FLOO_COST_ALERT" ]] && \
       [[ "$(floo_state_get '.cost_alerted')" != "true" ]] && \
       awk -v c="$cost" -v a="$SANDBOX_FLOO_COST_ALERT" 'BEGIN{exit !(c >= a)}'; then
        _floo_log "WARN" "Floo cost alert: estimated \$$cost has reached the \$$SANDBOX_FLOO_COST_ALERT threshold"
        _floo_apply '.cost_alerted = true' || true
    fi
    return 0
}

# --- timeout and cleanup -------------------------------------------------------

# handle_floo_sandbox_timeout
# A host-side timeout (exit 124) kills the local helper client but NOT the
# command inside the cloud sandbox. Kill orphaned claude processes remotely
# so the next iteration starts clean. No-op when no sandbox is recorded.
handle_floo_sandbox_timeout() {
    local sandbox_id=""
    if [[ -f "$FLOO_SANDBOX_STATE_FILE" ]]; then
        sandbox_id=$(floo_state_get '.sandbox_id')
    fi
    [[ -z "$sandbox_id" ]] && return 0
    _floo_log "WARN" "Sandbox timeout: killing orphaned claude processes in the Floo sandbox"
    _floo_helper exec --sandbox-id "$sandbox_id" --cwd "$SANDBOX_FLOO_WORKDIR" -- pkill -f claude >/dev/null 2>&1 || true
    return 0
}

# cleanup_floo_sandbox
# Full teardown: final artifact sync, sandbox kill (unless keep-alive), and a
# cost summary appended to $LOG_DIR/floo_cost.log. Idempotent and safe to call
# from traps, before init, or repeatedly — it always returns 0 so cleanup
# paths never mask the real exit status.
cleanup_floo_sandbox() {
    local sandbox_id=""
    if [[ -f "$FLOO_SANDBOX_STATE_FILE" ]]; then
        sandbox_id=$(floo_state_get '.sandbox_id')
    fi
    [[ -z "$sandbox_id" ]] && return 0

    sync_floo_artifacts_down || true
    local cost created runtime=0
    cost=$(update_floo_cost)
    created=$(to_int "$(floo_state_get '.created_epoch')")
    if [[ -n "$created" && "$created" != "0" ]]; then
        runtime=$(( $(get_epoch_seconds) - created ))
        (( runtime < 0 )) && runtime=0
    fi

    if [[ "$SANDBOX_FLOO_KEEP_ALIVE" == "true" ]]; then
        _floo_apply '.status = "kept_alive"' || true
        _floo_log "INFO" "Floo sandbox kept alive: $sandbox_id (estimated cost so far: \$$cost). Reuse it with --sandbox-id $sandbox_id or kill it from the FLOO dashboard."
    else
        _floo_helper kill --sandbox-id "$sandbox_id" >/dev/null 2>&1 || \
            _floo_log "WARN" "Failed to kill Floo sandbox ${sandbox_id:0:16} (it will expire at its session timeout)"
        _floo_apply '.sandbox_id = "" | .status = "cleaned"' || true
        _floo_log "INFO" "Floo sandbox killed (runtime: ${runtime}s, estimated cost: \$$cost)"
    fi

    if [[ -d "$LOG_DIR" ]]; then
        echo "$(get_iso_timestamp) | sandbox: $sandbox_id | runtime: ${runtime}s | estimated_cost: \$$cost" >> "$LOG_DIR/floo_cost.log" 2>/dev/null
    fi
    return 0
}

# --- status -----------------------------------------------------------------

# get_floo_sandbox_status
# Emits a JSON object for embedding in status.json:
#   {"provider": "floo", "sandbox_id": "...", "status": "running", "estimated_cost": "0.0123"}
# Prints {"provider": "none"} when the sandbox was never initialized.
get_floo_sandbox_status() {
    if [[ ! -f "$FLOO_SANDBOX_STATE_FILE" ]]; then
        echo '{"provider": "none"}'
        return 0
    fi
    jq -c '{provider, sandbox_id, status, estimated_cost}' "$FLOO_SANDBOX_STATE_FILE" 2>/dev/null \
        || echo '{"provider": "none"}'
    return 0
}

# Export public functions for use by ralph_loop.sh
export -f floo_is_available
export -f validate_floo_sandbox_config
export -f setup_floo_credentials
export -f init_floo_sandbox
export -f start_floo_sandbox
export -f ensure_floo_sandbox
export -f build_floo_exec_args
export -f upload_project_to_floo
export -f sync_floo_artifacts_down
export -f update_floo_cost
export -f check_floo_cost_limits
export -f handle_floo_sandbox_timeout
export -f cleanup_floo_sandbox
export -f get_floo_sandbox_status
export -f floo_state_get
