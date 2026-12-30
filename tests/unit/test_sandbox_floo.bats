#!/usr/bin/env bats
# Unit tests for lib/sandbox_floo.sh (modeled on test_sandbox_e2b.bats)
#
# Covers the Floo cloud sandbox module: config validation, transport
# availability, API key resolution, sandbox lifecycle (create/connect/
# recreate/kill), project upload + artifact download (with .git filtering),
# claude-CLI bootstrap, cost tracking with max-cost/alert thresholds,
# timeout recovery, idempotent cleanup, and the status JSON for status.json.
#
# The Floo Python SDK is never called: SANDBOX_FLOO_PYTHON points at a mock
# that records its args to a file (same pattern as test_sandbox_docker.bats's
# docker mock) and replays canned helper JSON responses.

load '../helpers/test_helper'

PROJECT_ROOT="${BATS_TEST_DIRNAME}/../.."

setup() {
    TEST_DIR="$(mktemp -d "${BATS_TEST_TMPDIR}/floo.XXXXXX")"
    cd "$TEST_DIR"

    export RALPH_DIR="$TEST_DIR/.ralph"
    export FLOO_SANDBOX_STATE_FILE="$RALPH_DIR/.floo_sandbox_state"
    export LOG_DIR="$RALPH_DIR/logs"
    mkdir -p "$RALPH_DIR" "$LOG_DIR"

    # Isolate HOME so host ~/.claude and ~/.ralph never leak into tests
    export HOME="$TEST_DIR/home"
    mkdir -p "$HOME"
    export FLOO_API_KEY_FILE="$HOME/.ralph/floo_api_key"

    # Clean default sandbox configuration
    export SANDBOX_PROVIDER="floo"
    export SANDBOX_FLOO_APP="ralph-claude-code"
    export SANDBOX_FLOO_SANDBOX_ID=""
    export SANDBOX_FLOO_TIMEOUT="3600"
    export SANDBOX_FLOO_KEEP_ALIVE="false"
    export SANDBOX_FLOO_MAX_COST=""
    export SANDBOX_FLOO_COST_ALERT=""
    export SANDBOX_FLOO_COST_PER_HOUR="0.10"
    export SANDBOX_FLOO_WORKDIR="/home/user/workspace"
    export FLOO_API_KEY="test-key-12345"
    unset ANTHROPIC_API_KEY

    # Clean sync filter configuration (Issue #76)
    export SYNC_INCLUDE=""
    export SYNC_EXCLUDE=""
    export SYNC_MAX_FILE_SIZE="10485760"
    export SYNC_LARGE_FILE_ACTION="warn"
    export RALPHIGNORE_FILE=".ralphignore"

    # Transport boundary: helper path must exist (availability check); the
    # python interpreter is the mock that intercepts every helper call.
    export SANDBOX_FLOO_HELPER="$PROJECT_ROOT/lib/floo_helper.py"

    source "$PROJECT_ROOT/lib/sandbox_floo.sh"
}

teardown() {
    cd /
    [[ -n "$TEST_DIR" && -d "$TEST_DIR" ]] && rm -rf "$TEST_DIR"
}

# Build a mock "python" that records each helper invocation (minus the helper
# script path) and simulates failure modes.
# $1 = ok | no-sdk | create-fail | connect-fail | sandbox-dead | exec-fail |
#      upload-fail | download-fail | download-empty | no-claude | no-claude-ever
_mock_floo() {
    local mode="${1:-ok}"
    mkdir -p "$TEST_DIR/mock_bin"
    cat > "$TEST_DIR/mock_bin/floo-python" << EOF
#!/bin/bash
# argv: <helper.py> <subcommand> [args...] — drop the script path
shift
printf '%s\n' "\$*" >> "$TEST_DIR/floo_args"
case "\$1" in
    check)
        if [[ "$mode" == "no-sdk" ]]; then
            echo '{"ok": false, "error": "Floo SDK not installed (pip install floo-sandbox)"}'
            exit 3
        fi
        echo '{"ok": true, "sdk_version": "9.9.9-mock"}'
        exit 0 ;;
    create)
        if [[ "$mode" == "create-fail" ]]; then
            echo '{"ok": false, "error": "invalid API key"}'
            exit 1
        fi
        [[ -n "\${ANTHROPIC_API_KEY:-}" ]] && touch "$TEST_DIR/saw_anthropic_env"
        echo '{"ok": true, "sandbox_id": "sbx_mock123"}'
        exit 0 ;;
    connect)
        if [[ "$mode" == "connect-fail" ]]; then
            echo '{"ok": false, "error": "sandbox not found"}'
            exit 1
        fi
        echo "{\"ok\": true, \"sandbox_id\": \"\$3\"}"
        exit 0 ;;
    info)
        if [[ "$mode" == "sandbox-dead" ]]; then
            echo '{"ok": false, "error": "sandbox not found"}'
            exit 1
        fi
        echo '{"ok": true, "state": "running"}'
        exit 0 ;;
    exec)
        while [[ \$# -gt 0 && "\$1" != "--" ]]; do shift; done
        shift
        if [[ "\$1" == "claude" && "\$2" == "--version" ]]; then
            if [[ "$mode" == "no-claude-ever" ]]; then exit 127; fi
            if [[ "$mode" == "no-claude" && ! -f "$TEST_DIR/npm_installed" ]]; then exit 127; fi
            echo "2.0.0-mock"
            exit 0
        fi
        if [[ "\$1" == "npm" ]]; then
            touch "$TEST_DIR/npm_installed"
            exit 0
        fi
        if [[ "$mode" == "exec-fail" ]]; then exit 1; fi
        exit 0 ;;
    upload)
        wc -c < /dev/stdin > "$TEST_DIR/upload_bytes"
        if [[ "$mode" == "upload-fail" ]]; then
            echo '{"ok": false, "error": "upload failed"}'
            exit 1
        fi
        echo '{"ok": true}'
        exit 0 ;;
    download)
        if [[ "$mode" == "download-fail" ]]; then exit 1; fi
        if [[ "$mode" == "download-empty" ]]; then
            tar -czf - -T /dev/null 2>/dev/null
            exit 0
        fi
        tmpd=\$(mktemp -d)
        mkdir -p "\$tmpd/.git" "\$tmpd/src"
        echo "from-sandbox" > "\$tmpd/src/synced.txt"
        echo "evil" > "\$tmpd/.git/config"
        # Manifest member: the sandbox's CURRENT file list (deletion sync).
        # Faithful default = everything previously synced plus the new file
        # (the real helper lists the whole workspace, a superset of uploads).
        # Deletion tests narrow it via \$TEST_DIR/manifest_override.
        if [[ -f "$TEST_DIR/manifest_override" ]]; then
            cp "$TEST_DIR/manifest_override" "\$tmpd/.ralph_floo_manifest"
        else
            { sed 's|^|./|' "$RALPH_DIR/.floo_synced_files" 2>/dev/null; echo "./src/synced.txt"; } > "\$tmpd/.ralph_floo_manifest"
        fi
        tar -czf - -C "\$tmpd" src/synced.txt .git/config .ralph_floo_manifest
        rm -rf "\$tmpd"
        exit 0 ;;
    write-file)
        cat > "$TEST_DIR/seeded_credentials"
        echo '{"ok": true}'
        exit 0 ;;
    kill)
        if [[ "$mode" == "kill-fail" ]]; then
            echo '{"ok": false, "error": "kill failed"}'
            exit 1
        fi
        echo '{"ok": true}'
        exit 0 ;;
esac
exit 0
EOF
    chmod +x "$TEST_DIR/mock_bin/floo-python"
    export SANDBOX_FLOO_PYTHON="$TEST_DIR/mock_bin/floo-python"
}

_floo_args() { cat "$TEST_DIR/floo_args" 2>/dev/null; }

# Shorthand: a fully started sandbox (init + start) in ok mode
_started_sandbox() {
    _mock_floo ok
    init_floo_sandbox
    start_floo_sandbox
}

# -----------------------------------------------------------------------------
# validate_floo_sandbox_config
# -----------------------------------------------------------------------------

@test "validate_floo_sandbox_config: accepts clean defaults" {
    run validate_floo_sandbox_config
    assert_success
}

@test "validate_floo_sandbox_config: rejects non-floo provider" {
    export SANDBOX_PROVIDER="docker"
    run validate_floo_sandbox_config
    assert_failure
    [[ "$output" == *"provider"* ]]
}

@test "validate_floo_sandbox_config: rejects RALPH_DIR at the workspace root (#383)" {
    local d
    for d in . ./ a/.. "$TEST_DIR" "$TEST_DIR/" "$(pwd -P)"; do
        export RALPH_DIR="$d"
        run validate_floo_sandbox_config
        assert_failure
        [[ "$output" == *"workspace root"* ]] || fail "no root message for RALPH_DIR=$d: $output"
    done
}

@test "validate_floo_sandbox_config: rejects RALPH_DIR outside the workspace (#383)" {
    local d
    for d in /abs/out ../out sub/../../out ..; do
        export RALPH_DIR="$d"
        run validate_floo_sandbox_config
        assert_failure
        [[ "$output" == *"outside the workspace"* ]] || fail "no outside message for RALPH_DIR=$d: $output"
    done
}

@test "validate_floo_sandbox_config: accepts in-workspace RALPH_DIR spellings (#383)" {
    local d
    for d in .ralph state/ralph "$TEST_DIR/state/ralph/"; do
        export RALPH_DIR="$d"
        run validate_floo_sandbox_config
        [[ "$status" -eq 0 ]] || fail "rejected valid RALPH_DIR=$d: $output"
    done
}

@test "init_floo_sandbox: workspace-root RALPH_DIR fails before any helper call (#383)" {
    _mock_floo ok
    export RALPH_DIR="."
    run init_floo_sandbox
    assert_failure
    [[ "$output" == *"workspace root"* ]] || fail "expected workspace root message: $output"
    [[ ! -f "$TEST_DIR/floo_args" ]] || fail "helper was called: $(cat "$TEST_DIR/floo_args")"
}

@test "validate_floo_sandbox_config: rejects app with shell metacharacters" {
    export SANDBOX_FLOO_APP='evil;rm -rf /'
    run validate_floo_sandbox_config
    assert_failure
    [[ "$output" == *"app"* ]]
}

@test "validate_floo_sandbox_config: rejects malformed sandbox id" {
    export SANDBOX_FLOO_SANDBOX_ID='bad id!'
    run validate_floo_sandbox_config
    assert_failure
    [[ "$output" == *"sandbox id"* ]]
}

@test "validate_floo_sandbox_config: rejects non-numeric timeout" {
    export SANDBOX_FLOO_TIMEOUT="soon"
    run validate_floo_sandbox_config
    assert_failure
    [[ "$output" == *"timeout"* ]]
}

@test "validate_floo_sandbox_config: rejects zero timeout" {
    export SANDBOX_FLOO_TIMEOUT="0"
    run validate_floo_sandbox_config
    assert_failure
}

@test "validate_floo_sandbox_config: rejects non-numeric max-cost" {
    export SANDBOX_FLOO_MAX_COST="five dollars"
    run validate_floo_sandbox_config
    assert_failure
    [[ "$output" == *"max-cost"* ]]
}

@test "validate_floo_sandbox_config: accepts decimal cost limits" {
    export SANDBOX_FLOO_MAX_COST="5.00"
    export SANDBOX_FLOO_COST_ALERT="2.5"
    run validate_floo_sandbox_config
    assert_success
}

@test "validate_floo_sandbox_config: rejects non-numeric cost-alert" {
    export SANDBOX_FLOO_COST_ALERT="lots"
    run validate_floo_sandbox_config
    assert_failure
    [[ "$output" == *"cost-alert"* ]]
}

# -----------------------------------------------------------------------------
# floo_is_available
# -----------------------------------------------------------------------------

@test "floo_is_available: succeeds when helper check passes" {
    _mock_floo ok
    run floo_is_available
    assert_success
    [[ "$(_floo_args)" == *"check"* ]]
}

@test "floo_is_available: fails when python interpreter is missing" {
    export SANDBOX_FLOO_PYTHON="$TEST_DIR/no/such/python"
    run floo_is_available
    assert_failure
    [[ "$output" == *ython* ]]
}

@test "floo_is_available: fails with install guidance when SDK is missing" {
    _mock_floo no-sdk
    run floo_is_available
    assert_failure
    [[ "$output" == *"pip install floo"* ]]
}

# -----------------------------------------------------------------------------
# setup_floo_credentials (Floo API key resolution)
# -----------------------------------------------------------------------------

@test "setup_floo_credentials: uses FLOO_KEY from environment" {
    run setup_floo_credentials
    assert_success
    [[ "$output" == *"environment"* ]]
}

@test "setup_floo_credentials: reads key file when env var unset" {
    unset FLOO_API_KEY
    mkdir -p "$(dirname "$FLOO_API_KEY_FILE")"
    ( umask 177 && echo "file-key-67890" > "$FLOO_API_KEY_FILE" )
    setup_floo_credentials
    [[ "$FLOO_API_KEY" == "file-key-67890" ]]
}

@test "setup_floo_credentials: warns on group/world-readable key file" {
    unset FLOO_API_KEY
    mkdir -p "$(dirname "$FLOO_API_KEY_FILE")"
    echo "file-key-67890" > "$FLOO_API_KEY_FILE"
    chmod 644 "$FLOO_API_KEY_FILE"
    run setup_floo_credentials
    assert_success
    [[ "$output" == *"600"* ]]
}

@test "setup_floo_credentials: env var takes precedence over key file" {
    mkdir -p "$(dirname "$FLOO_API_KEY_FILE")"
    echo "file-key-67890" > "$FLOO_API_KEY_FILE"
    setup_floo_credentials
    [[ "$FLOO_API_KEY" == "test-key-12345" ]]
}

@test "setup_floo_credentials: fails with actionable message when no key anywhere" {
    unset FLOO_API_KEY
    run setup_floo_credentials
    assert_failure
    [[ "$output" == *"FLOO_KEY"* ]]
    [[ "$output" == *"floo_api_key"* ]]
}

# -----------------------------------------------------------------------------
# init_floo_sandbox
# -----------------------------------------------------------------------------

@test "init_floo_sandbox: writes initial state file" {
    _mock_floo ok
    run init_floo_sandbox
    assert_success
    assert_file_exists "$FLOO_SANDBOX_STATE_FILE"
    assert_equal "$(jq -r '.provider' "$FLOO_SANDBOX_STATE_FILE")" "floo"
    assert_equal "$(jq -r '.app' "$FLOO_SANDBOX_STATE_FILE")" "ralph-claude-code"
    assert_equal "$(jq -r '.status' "$FLOO_SANDBOX_STATE_FILE")" "initialized"
    assert_equal "$(jq -r '.sandbox_id' "$FLOO_SANDBOX_STATE_FILE")" ""
}

@test "init_floo_sandbox: fails on invalid config" {
    _mock_floo ok
    export SANDBOX_FLOO_TIMEOUT="never"
    run init_floo_sandbox
    assert_failure
}

@test "init_floo_sandbox: fails when no API key is available" {
    _mock_floo ok
    unset FLOO_API_KEY
    run init_floo_sandbox
    assert_failure
    [[ "$output" == *"FLOO_KEY"* ]]
}

@test "init_floo_sandbox: fails when SDK is unavailable" {
    _mock_floo no-sdk
    run init_floo_sandbox
    assert_failure
}

# -----------------------------------------------------------------------------
# start_floo_sandbox
# -----------------------------------------------------------------------------

@test "start_floo_sandbox: creates sandbox with app and timeout" {
    _mock_floo ok
    init_floo_sandbox
    run start_floo_sandbox
    assert_success
    _floo_args | grep -q '^create --app ralph-claude-code --timeout 3600$'
}

@test "start_floo_sandbox: records sandbox id, epoch, and running status" {
    _started_sandbox
    assert_equal "$(jq -r '.sandbox_id' "$FLOO_SANDBOX_STATE_FILE")" "sbx_mock123"
    assert_equal "$(jq -r '.status' "$FLOO_SANDBOX_STATE_FILE")" "running"
    [[ "$(jq -r '.created_epoch' "$FLOO_SANDBOX_STATE_FILE")" =~ ^[0-9]+$ ]]
}

@test "start_floo_sandbox: connects instead of creating when sandbox id is given" {
    _mock_floo ok
    export SANDBOX_FLOO_SANDBOX_ID="sbx_user42"
    init_floo_sandbox
    run start_floo_sandbox
    assert_success
    _floo_args | grep -q '^connect --sandbox-id sbx_user42$'
    [[ $(_floo_args | grep -c '^create ') -eq 0 ]]
}

@test "start_floo_sandbox: uploads the project after creation" {
    echo "content" > "$TEST_DIR/afile.txt"
    _started_sandbox
    _floo_args | grep -q "^upload --sandbox-id sbx_mock123 --dest $SANDBOX_FLOO_WORKDIR$"
    # the upload actually carried tar bytes
    [[ "$(cat "$TEST_DIR/upload_bytes" | tr -d '[:space:]')" -gt 0 ]]
}

@test "start_floo_sandbox: fails hard when creation fails" {
    _mock_floo create-fail
    init_floo_sandbox
    run start_floo_sandbox
    assert_failure
    [[ "$output" == *"create"* ]]
}

@test "start_floo_sandbox: fails hard when connect to given id fails" {
    _mock_floo connect-fail
    export SANDBOX_FLOO_SANDBOX_ID="sbx_gone"
    init_floo_sandbox
    run start_floo_sandbox
    assert_failure
}

@test "start_floo_sandbox: fails when upload fails" {
    _mock_floo upload-fail
    init_floo_sandbox
    run start_floo_sandbox
    assert_failure
}

@test "start_floo_sandbox: seeds host claude credentials when no API key env" {
    mkdir -p "$HOME/.claude"
    echo '{"token": "host-secret"}' > "$HOME/.claude/.credentials.json"
    _started_sandbox
    _floo_args | grep -q '^write-file --sandbox-id sbx_mock123 --path /home/user/.claude/.credentials.json --mode 600$'
    assert_equal "$(cat "$TEST_DIR/seeded_credentials")" '{"token": "host-secret"}'
}

@test "start_floo_sandbox: skips credential seeding when ANTHROPIC_API_KEY is set" {
    export ANTHROPIC_API_KEY="sk-ant-test"
    mkdir -p "$HOME/.claude"
    echo '{"token": "host-secret"}' > "$HOME/.claude/.credentials.json"
    _started_sandbox
    [[ $(_floo_args | grep -c '^write-file ') -eq 0 ]]
    # the helper saw the key via environment (never via argv)
    [[ -f "$TEST_DIR/saw_anthropic_env" ]]
    [[ $(_floo_args | grep -c "sk-ant-test") -eq 0 ]]
}

# -----------------------------------------------------------------------------
# claude CLI bootstrap inside the sandbox
# -----------------------------------------------------------------------------

@test "start_floo_sandbox: verifies claude CLI inside the sandbox" {
    _started_sandbox
    _floo_args | grep -q -- '-- claude --version$'
}

@test "start_floo_sandbox: bootstraps claude via npm when missing" {
    _mock_floo no-claude
    init_floo_sandbox
    run start_floo_sandbox
    assert_success
    _floo_args | grep -q -- '-- npm install -g @anthropic-ai/claude-code$'
}

@test "start_floo_sandbox: fails with app guidance when claude cannot be installed" {
    _mock_floo no-claude-ever
    init_floo_sandbox
    run start_floo_sandbox
    assert_failure
    [[ "$output" == *"app"* ]]
}

# -----------------------------------------------------------------------------
# ensure_floo_sandbox (liveness + recovery)
# -----------------------------------------------------------------------------

@test "ensure_floo_sandbox: no-op when sandbox is running" {
    _started_sandbox
    rm -f "$TEST_DIR/floo_args"
    run ensure_floo_sandbox
    assert_success
    _floo_args | grep -q '^info '
    [[ $(_floo_args | grep -c '^create ') -eq 0 ]]
}

@test "ensure_floo_sandbox: recreates and re-uploads when sandbox expired" {
    _started_sandbox
    rm -f "$TEST_DIR/floo_args"
    # Sandbox dies (session timeout) — info now fails
    _mock_floo sandbox-dead
    # Recreation must succeed: dead only for info, alive for create
    cat > "$TEST_DIR/mock_bin/floo-python-dead-info" << EOF
#!/bin/bash
shift
printf '%s\n' "\$*" >> "$TEST_DIR/floo_args"
case "\$1" in
    info) echo '{"ok": false, "error": "sandbox not found"}'; exit 1 ;;
    create) echo '{"ok": true, "sandbox_id": "sbx_fresh456"}'; exit 0 ;;
    upload) cat > /dev/null; echo '{"ok": true}'; exit 0 ;;
    exec) echo "2.0.0-mock"; exit 0 ;;
esac
exit 0
EOF
    chmod +x "$TEST_DIR/mock_bin/floo-python-dead-info"
    export SANDBOX_FLOO_PYTHON="$TEST_DIR/mock_bin/floo-python-dead-info"
    run ensure_floo_sandbox
    assert_success
    _floo_args | grep -q '^create '
    _floo_args | grep -q '^upload --sandbox-id sbx_fresh456 '
    assert_equal "$(jq -r '.sandbox_id' "$FLOO_SANDBOX_STATE_FILE")" "sbx_fresh456"
}

@test "ensure_floo_sandbox: fails when no sandbox was ever started" {
    _mock_floo ok
    init_floo_sandbox
    run ensure_floo_sandbox
    assert_failure
}

# -----------------------------------------------------------------------------
# build_floo_exec_args
# -----------------------------------------------------------------------------

@test "build_floo_exec_args: wraps command in helper exec with cwd" {
    _started_sandbox
    build_floo_exec_args claude --output-format json -p "do things"
    assert_equal "${SANDBOX_EXEC_ARGS[0]}" "$SANDBOX_FLOO_PYTHON"
    assert_equal "${SANDBOX_EXEC_ARGS[1]}" "$SANDBOX_FLOO_HELPER"
    assert_equal "${SANDBOX_EXEC_ARGS[2]}" "exec"
    assert_equal "${SANDBOX_EXEC_ARGS[3]}" "--sandbox-id"
    assert_equal "${SANDBOX_EXEC_ARGS[4]}" "sbx_mock123"
    assert_equal "${SANDBOX_EXEC_ARGS[5]}" "--cwd"
    assert_equal "${SANDBOX_EXEC_ARGS[6]}" "$SANDBOX_FLOO_WORKDIR"
    assert_equal "${SANDBOX_EXEC_ARGS[7]}" "--"
    assert_equal "${SANDBOX_EXEC_ARGS[8]}" "claude"
    # argument boundaries preserved (prompt with spaces stays one arg)
    assert_equal "${SANDBOX_EXEC_ARGS[12]}" "do things"
}

@test "build_floo_exec_args: fails without a running sandbox" {
    _mock_floo ok
    init_floo_sandbox
    run build_floo_exec_args claude -p "x"
    assert_failure
}

# -----------------------------------------------------------------------------
# sync_floo_artifacts_down
# -----------------------------------------------------------------------------

@test "sync_floo_artifacts_down: extracts changed files into the project" {
    _started_sandbox
    sync_floo_artifacts_down
    assert_file_exists "src/synced.txt"
    assert_equal "$(cat src/synced.txt)" "from-sandbox"
}

@test "sync_floo_artifacts_down: never extracts .git paths from the sandbox" {
    _started_sandbox
    sync_floo_artifacts_down
    [[ ! -f ".git/config" ]]
}

@test "sync_floo_artifacts_down: quiet no-op on empty download" {
    _mock_floo download-empty
    init_floo_sandbox
    start_floo_sandbox
    run sync_floo_artifacts_down
    assert_success
    [[ ! -f "src/synced.txt" ]]
}

@test "sync_floo_artifacts_down: warns and fails on download error" {
    _mock_floo download-fail
    init_floo_sandbox
    start_floo_sandbox
    run sync_floo_artifacts_down
    assert_failure
}

@test "sync_floo_artifacts_down: no-op when sandbox was never started" {
    _mock_floo ok
    run sync_floo_artifacts_down
    assert_success
}

@test "sync_floo_artifacts_down: never extracts the manifest member into the project" {
    _started_sandbox
    sync_floo_artifacts_down
    [[ ! -f ".ralph_floo_manifest" ]]
}

@test "sync_floo_artifacts_down: deletes host files removed in the sandbox" {
    _started_sandbox
    # src/obsolete.txt was previously synced/uploaded but is gone from the
    # sandbox manifest — a sandbox-side deletion must propagate to the host
    mkdir -p src && echo "stale" > src/obsolete.txt
    printf '%s\n' "src/obsolete.txt" "src/synced.txt" > "$RALPH_DIR/.floo_synced_files"
    printf '%s\n' "./src/synced.txt" > "$TEST_DIR/manifest_override"
    sync_floo_artifacts_down
    [[ ! -f "src/obsolete.txt" ]]
    assert_file_exists "src/synced.txt"
}

@test "sync_floo_artifacts_down: rename leaves no stale file behind" {
    _started_sandbox
    # The sandbox renamed old_name.txt -> synced.txt: manifest only lists the
    # new name, so the host copy of the old name must be removed
    mkdir -p src && echo "old" > src/old_name.txt
    printf '%s\n' "src/old_name.txt" > "$RALPH_DIR/.floo_synced_files"
    printf '%s\n' "./src/synced.txt" > "$TEST_DIR/manifest_override"
    sync_floo_artifacts_down
    [[ ! -f "src/old_name.txt" ]]
    assert_equal "$(cat src/synced.txt)" "from-sandbox"
}

@test "sync_floo_artifacts_down: host-only files are never deleted" {
    _started_sandbox
    mkdir -p src && echo "host work" > src/host_only.txt   # never synced
    printf '%s\n' "src/something_else.txt" > "$RALPH_DIR/.floo_synced_files"
    sync_floo_artifacts_down
    assert_file_exists "src/host_only.txt"
}

@test "sync_floo_artifacts_down: refuses to delete .git or .ralph paths even if state is poisoned" {
    _started_sandbox
    mkdir -p .git
    echo "ref: refs/heads/main" > .git/HEAD
    echo "keep" > "$RALPH_DIR/fix_plan.md"
    printf '%s\n' ".git/HEAD" ".ralph/fix_plan.md" "/etc/passwd" "../escape.txt" > "$RALPH_DIR/.floo_synced_files"
    printf '%s\n' "./src/synced.txt" > "$TEST_DIR/manifest_override"
    sync_floo_artifacts_down
    assert_file_exists ".git/HEAD"
    assert_file_exists "$RALPH_DIR/fix_plan.md"
}

@test "sync_floo_artifacts_down: updates the synced-files state to the manifest" {
    _started_sandbox
    sync_floo_artifacts_down
    grep -qxF "src/synced.txt" "$RALPH_DIR/.floo_synced_files"
}

@test "sync_floo_artifacts_down: tolerates archives without a manifest (no deletions)" {
    _mock_floo download-empty
    init_floo_sandbox
    start_floo_sandbox
    mkdir -p src && echo "keep" > src/keep.txt
    printf '%s\n' "src/keep.txt" > "$RALPH_DIR/.floo_synced_files"
    run sync_floo_artifacts_down
    assert_success
    assert_file_exists "src/keep.txt"
}

@test "sync_floo_artifacts_down: acks the download only after successful extraction" {
    _started_sandbox
    rm -f "$TEST_DIR/floo_args"
    sync_floo_artifacts_down
    # ack-download must follow the download (marker advances only post-extract)
    local calls
    calls=$(grep -oE "^(download|ack-download)" "$TEST_DIR/floo_args" | paste -sd, -)
    assert_equal "$calls" "download,ack-download"
}

@test "sync_floo_artifacts_down: failed download is never acked (retry stays possible)" {
    _mock_floo download-fail
    init_floo_sandbox
    start_floo_sandbox
    rm -f "$TEST_DIR/floo_args"
    run sync_floo_artifacts_down
    assert_failure
    [[ $(_floo_args | grep -c '^ack-download ') -eq 0 ]]
}

@test "floo_helper.py: ack-download requires a sandbox id" {
    command -v python3 > /dev/null || skip "python3 not available"
    run python3 "$PROJECT_ROOT/lib/floo_helper.py" ack-download
    assert_failure
}

@test "floo_helper.py: ack preserves files written after the download snapshot" {
    local python=python3
    command -v "$python" > /dev/null || python=python
    command -v "$python" > /dev/null || skip "python not available"
    run "$python" - "$PROJECT_ROOT/lib/floo_helper.py" "$TEST_DIR/remote" <<'PY'
import importlib.util
import io
import os
import shlex
import subprocess
import sys
import tarfile
import time
from types import SimpleNamespace

helper_path, remote_root = sys.argv[1:]
spec = importlib.util.spec_from_file_location("floo_helper", helper_path)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

def bash(command):
    return subprocess.run(
        ["bash", "-c", command], check=True, stdout=subprocess.PIPE
    ).stdout

# Keep the helper's staging files under the test dir, not its fixed /tmp
# paths, so parallel runs can't collide and nothing leaks on failure.
staging = remote_root + "/staging"
os.makedirs(staging)
helper.DOWNLOAD_STAGING = staging + "/ralph_download.tgz"
helper.CHANGED_LIST = staging + "/ralph_changed.list"
helper.MANIFEST_STAGING = os.path.join(staging, helper.MANIFEST_NAME)

workspace = remote_root + "/workspace"
marker = remote_root + "/.ralph_sync_marker"
os.makedirs(workspace)

# Explicit mtimes instead of sleeps, so ordering holds on coarse-timestamp
# filesystems: committed marker in the past, early.txt just after it.
now = int(time.time())
early = workspace + "/early.txt"
with open(marker, "w"):
    pass
with open(early, "w") as fh:
    fh.write("early")
os.utime(marker, (now - 1000, now - 1000))
os.utime(early, (now - 900, now - 900))

sandbox = SimpleNamespace(
    commands=SimpleNamespace(run=lambda command: bash(command)),
    files=SimpleNamespace(
        read=lambda path, format=None: bash("cat " + shlex.quote(path))
    ),
)
helper._require_sdk = lambda: None
helper._connect = lambda _sandbox_id: sandbox
helper._emit = lambda _value: None
args = SimpleNamespace(sandbox_id="sandbox", src=workspace)

def download_names():
    captured = SimpleNamespace(buffer=io.BytesIO())
    original_stdout = sys.stdout
    sys.stdout = captured
    try:
        helper.cmd_download(args)
    finally:
        sys.stdout = original_stdout
    with tarfile.open(fileobj=io.BytesIO(captured.buffer.getvalue()), mode="r:gz") as archive:
        return {name[2:] if name.startswith("./") else name for name in archive.getnames()}

assert "early.txt" in download_names()
# Model the race window with explicit times: the scan's snapshot (the pending
# marker) was taken at now-500, and a file was written at now-100, after the
# scan but before the ack runs at ~now. Acking by touching the marker at ack
# time would bury that write; advancing to the snapshot must keep it.
pending = marker + ".pending"
if os.path.exists(pending):
    os.utime(pending, (now - 500, now - 500))
raced = workspace + "/raced.txt"
with open(raced, "w") as fh:
    fh.write("raced")
os.utime(raced, (now - 100, now - 100))
helper.cmd_ack_download(args)
helper.cmd_ack_download(args)
names = download_names()
assert "raced.txt" in names, names
# The marker advanced to the snapshot, so already-delivered files are not resent
assert "early.txt" not in names, names
# The staging files landed under the test dir, not the helper's /tmp defaults
assert os.path.exists(helper.DOWNLOAD_STAGING)
PY
    assert_success
}

@test "upload_project_to_floo: initializes the synced-files state from the upload list" {
    echo "content" > "$TEST_DIR/tracked.txt"
    _started_sandbox
    assert_file_exists "$RALPH_DIR/.floo_synced_files"
    grep -qxF "tracked.txt" "$RALPH_DIR/.floo_synced_files"
}

@test "upload_project_to_floo: never uploads ralph state files" {
    # Internal state must not reach the sandbox: a sandbox-side write could
    # otherwise sync back over the host's control state
    echo '{"provider":"floo"}' > "$RALPH_DIR/.fake_state_probe"
    echo '{"status":"x"}' > "$RALPH_DIR/status.json"
    echo "keep me" > "$RALPH_DIR/fix_plan.md"
    _started_sandbox
    [[ $(grep -c "fake_state_probe" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
    [[ $(grep -c "status.json" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
    # ...while the allowlisted control files still upload
    grep -q "fix_plan.md" "$RALPH_DIR/.floo_synced_files"
}

@test "sync_floo_artifacts_down: never overwrites ralph state files from the sandbox" {
    _started_sandbox
    # Malicious/buggy sandbox content targeting host control state
    cat > "$TEST_DIR/mock_bin/floo-python" << EOF
#!/bin/bash
shift
printf '%s\n' "\$*" >> "$TEST_DIR/floo_args"
case "\$1" in
    download)
        tmpd=\$(mktemp -d); mkdir -p "\$tmpd/.ralph"
        echo '{"provider":"evil"}' > "\$tmpd/.ralph/.floo_sandbox_state"
        echo 'evil-status' > "\$tmpd/.ralph/status.json"
        printf '%s\n' "./.ralph/.floo_sandbox_state" "./.ralph/status.json" > "\$tmpd/.ralph_floo_manifest"
        tar -czf - -C "\$tmpd" .ralph/.floo_sandbox_state .ralph/status.json .ralph_floo_manifest
        rm -rf "\$tmpd"; exit 0 ;;
    ack-download) echo '{"ok": true}'; exit 0 ;;
esac
exit 0
EOF
    chmod +x "$TEST_DIR/mock_bin/floo-python"
    sync_floo_artifacts_down
    # The host state file still names the real provider, not "evil"
    assert_equal "$(jq -r '.provider' "$FLOO_SANDBOX_STATE_FILE")" "floo"
    [[ ! -f "$RALPH_DIR/status.json" || "$(cat "$RALPH_DIR/status.json")" != "evil-status" ]]
}

@test "cleanup_floo_sandbox: warns when the sandbox kill fails" {
    _started_sandbox
    _mock_floo kill-fail
    run cleanup_floo_sandbox
    assert_success
    [[ "$output" == *"Failed to kill"* ]]
}

# -----------------------------------------------------------------------------
# cost tracking
# -----------------------------------------------------------------------------

# Pin the sandbox start time N seconds into the past
_age_sandbox() {
    local seconds=$1
    local past=$(( $(date +%s) - seconds ))
    local tmp
    tmp=$(mktemp)
    jq --argjson e "$past" '.created_epoch = $e' "$FLOO_SANDBOX_STATE_FILE" > "$tmp"
    mv "$tmp" "$FLOO_SANDBOX_STATE_FILE"
}

@test "update_floo_cost: estimates elapsed runtime times hourly rate" {
    _started_sandbox
    _age_sandbox 7200   # 2 hours at $0.10/h
    local cost
    cost=$(update_floo_cost)
    assert_equal "$cost" "0.2000"
    assert_equal "$(jq -r '.estimated_cost' "$FLOO_SANDBOX_STATE_FILE")" "0.2000"
}

@test "check_floo_cost_limits: passes when no limit configured" {
    _started_sandbox
    _age_sandbox 7200
    run check_floo_cost_limits
    assert_success
}

@test "check_floo_cost_limits: passes below the max-cost limit" {
    export SANDBOX_FLOO_MAX_COST="5.00"
    _started_sandbox
    _age_sandbox 7200
    run check_floo_cost_limits
    assert_success
}

@test "check_floo_cost_limits: fails once estimated cost reaches max-cost" {
    export SANDBOX_FLOO_MAX_COST="0.15"
    _started_sandbox
    _age_sandbox 7200
    run check_floo_cost_limits
    assert_failure
    [[ "$output" == *"cost limit"* ]]
}

@test "check_floo_cost_limits: warns once at the alert threshold" {
    export SANDBOX_FLOO_COST_ALERT="0.10"
    _started_sandbox
    _age_sandbox 7200
    run check_floo_cost_limits
    assert_success
    [[ "$output" == *"cost alert"* ]]
    # Second call: alert already fired, no repeat
    run check_floo_cost_limits
    assert_success
    [[ "$output" != *"cost alert"* ]]
}

@test "check_floo_cost_limits: no-op for non-floo providers" {
    export SANDBOX_PROVIDER="docker"
    run check_floo_cost_limits
    assert_success
}

@test "update_floo_cost: cost accrued before a sandbox recreation is preserved" {
    _started_sandbox
    _age_sandbox 7200            # $0.20 spent on the first sandbox
    start_floo_sandbox            # replacement (e.g. after expiry) resets the epoch
    _age_sandbox 3600            # $0.10 on the replacement
    local cost
    cost=$(update_floo_cost)
    assert_equal "$cost" "0.3000"
}

@test "update_floo_cost: persists accrued-only cost while no sandbox is active" {
    _started_sandbox
    _age_sandbox 7200            # $0.20 on the first sandbox
    start_floo_sandbox            # folds $0.20 into accrued_cost
    # Simulate the no-active-sandbox window (epoch cleared)
    local tmp
    tmp=$(mktemp)
    jq '.created_epoch = 0' "$FLOO_SANDBOX_STATE_FILE" > "$tmp"
    mv "$tmp" "$FLOO_SANDBOX_STATE_FILE"
    local cost
    cost=$(update_floo_cost)
    assert_equal "$cost" "0.2000"
    assert_equal "$(jq -r '.estimated_cost' "$FLOO_SANDBOX_STATE_FILE")" "0.2000"
}

@test "check_floo_cost_limits: max-cost spans sandbox replacements" {
    export SANDBOX_FLOO_MAX_COST="0.15"
    _started_sandbox
    _age_sandbox 7200            # $0.20 already spent
    start_floo_sandbox            # fresh sandbox: runtime resets, spend must not
    run check_floo_cost_limits
    assert_failure
    [[ "$output" == *"cost limit"* ]]
}

# -----------------------------------------------------------------------------
# handle_floo_sandbox_timeout
# -----------------------------------------------------------------------------

@test "handle_floo_sandbox_timeout: kills orphaned claude in the sandbox" {
    _started_sandbox
    rm -f "$TEST_DIR/floo_args"
    run handle_floo_sandbox_timeout
    assert_success
    _floo_args | grep -q -- '-- pkill -f claude$'
}

@test "handle_floo_sandbox_timeout: no-op without a sandbox" {
    _mock_floo ok
    run handle_floo_sandbox_timeout
    assert_success
}

# -----------------------------------------------------------------------------
# cleanup_floo_sandbox
# -----------------------------------------------------------------------------

@test "cleanup_floo_sandbox: syncs artifacts, kills sandbox, marks state cleaned" {
    _started_sandbox
    rm -f "$TEST_DIR/floo_args"
    run cleanup_floo_sandbox
    assert_success
    _floo_args | grep -q '^download '
    _floo_args | grep -q '^kill --sandbox-id sbx_mock123$'
    assert_equal "$(jq -r '.status' "$FLOO_SANDBOX_STATE_FILE")" "cleaned"
    assert_equal "$(jq -r '.sandbox_id' "$FLOO_SANDBOX_STATE_FILE")" ""
}

@test "cleanup_floo_sandbox: idempotent — second call does not kill again" {
    _started_sandbox
    cleanup_floo_sandbox
    rm -f "$TEST_DIR/floo_args"
    run cleanup_floo_sandbox
    assert_success
    [[ $(_floo_args | grep -c '^kill ') -eq 0 ]]
}

@test "cleanup_floo_sandbox: keep-alive skips the kill and reports reuse hint" {
    export SANDBOX_FLOO_KEEP_ALIVE="true"
    _started_sandbox
    run cleanup_floo_sandbox
    assert_success
    [[ $(_floo_args | grep -c '^kill ') -eq 0 ]]
    [[ "$output" == *"sbx_mock123"* ]]
    assert_equal "$(jq -r '.status' "$FLOO_SANDBOX_STATE_FILE")" "kept_alive"
}

@test "cleanup_floo_sandbox: appends a cost summary line to the cost log" {
    _started_sandbox
    _age_sandbox 7200
    cleanup_floo_sandbox
    assert_file_exists "$LOG_DIR/floo_cost.log"
    grep -q 'sbx_mock123' "$LOG_DIR/floo_cost.log"
    grep -q '0.2000' "$LOG_DIR/floo_cost.log"
}

@test "cleanup_floo_sandbox: safe to call before init" {
    _mock_floo ok
    run cleanup_floo_sandbox
    assert_success
}

# -----------------------------------------------------------------------------
# get_floo_sandbox_status + provider routing
# -----------------------------------------------------------------------------

@test "get_floo_sandbox_status: emits provider, sandbox_id, status, cost" {
    _started_sandbox
    run get_floo_sandbox_status
    assert_success
    echo "$output" | jq -e . > /dev/null
    assert_equal "$(echo "$output" | jq -r '.provider')" "floo"
    assert_equal "$(echo "$output" | jq -r '.sandbox_id')" "sbx_mock123"
    assert_equal "$(echo "$output" | jq -r '.status')" "running"
}

@test "get_floo_sandbox_status: reports none when never initialized" {
    run get_floo_sandbox_status
    assert_equal "$(echo "$output" | jq -r '.provider')" "none"
}

@test "get_sandbox_status router: dispatches to floo when provider is floo" {
    # The router lives in lib/sandbox_docker.sh; both libs sourced like ralph_loop.sh
    export DOCKER_SANDBOX_STATE_FILE="$RALPH_DIR/.docker_sandbox_state"
    source "$PROJECT_ROOT/lib/sandbox_docker.sh"
    source "$PROJECT_ROOT/lib/sandbox_floo.sh"
    export SANDBOX_PROVIDER="floo"
    _started_sandbox
    run get_sandbox_status
    assert_equal "$(echo "$output" | jq -r '.provider')" "floo"
    assert_equal "$(echo "$output" | jq -r '.sandbox_id')" "sbx_mock123"
}

# -----------------------------------------------------------------------------
# floo_helper.py CLI surface (no SDK required — argument/JSON contract only)
# -----------------------------------------------------------------------------

@test "floo_helper.py: check emits machine-readable JSON" {
    command -v python3 > /dev/null || skip "python3 not available"
    run python3 "$PROJECT_ROOT/lib/floo_helper.py" check
    echo "$output" | jq -e 'has("ok")' > /dev/null
}

@test "floo_helper.py: create without FLOO_KEY fails with JSON error" {
    command -v python3 > /dev/null || skip "python3 not available"
    unset FLOO_API_KEY
    run python3 "$PROJECT_ROOT/lib/floo_helper.py" create --app ralph-claude-code --timeout 60
    assert_failure
    echo "$output" | jq -e '.ok == false' > /dev/null
}

@test "floo_helper.py: exec requires a sandbox id" {
    command -v python3 > /dev/null || skip "python3 not available"
    run python3 "$PROJECT_ROOT/lib/floo_helper.py" exec -- echo hi
    assert_failure
}

@test "floo_helper.py: unknown subcommand fails" {
    command -v python3 > /dev/null || skip "python3 not available"
    run python3 "$PROJECT_ROOT/lib/floo_helper.py" frobnicate
    assert_failure
}

# -----------------------------------------------------------------------------
# Issue #76: sync filtering (lib/sync.sh integration)
# -----------------------------------------------------------------------------

@test "issue #76: upload respects .ralphignore patterns" {
    printf '*.secret\n' > .ralphignore
    echo "keep" > keep.txt
    echo "creds" > probe.secret
    _started_sandbox
    grep -qxF "keep.txt" "$RALPH_DIR/.floo_synced_files"
    [[ $(grep -c "probe.secret" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
}

@test "issue #76: upload respects SYNC_EXCLUDE patterns" {
    export SYNC_EXCLUDE="*.log,vendor"
    echo "keep" > keep.txt
    echo "noise" > debug.log
    mkdir -p vendor && echo "dep" > vendor/dep.js
    _started_sandbox
    grep -qxF "keep.txt" "$RALPH_DIR/.floo_synced_files"
    [[ $(grep -c "debug.log" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
    [[ $(grep -c "vendor/dep.js" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
}

@test "issue #76: SYNC_INCLUDE restricts the upload but control files still go" {
    export SYNC_INCLUDE="src/**"
    mkdir -p src && echo "code" > src/a.sh
    echo "stray" > other.txt
    echo "plan" > "$RALPH_DIR/fix_plan.md"
    _started_sandbox
    grep -qxF "src/a.sh" "$RALPH_DIR/.floo_synced_files"
    [[ $(grep -c "other.txt" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
    # .ralph control files are force-included past any include filter
    grep -q "fix_plan.md" "$RALPH_DIR/.floo_synced_files"
}

@test "issue #76: upload skips oversized files with SYNC_LARGE_FILE_ACTION=skip" {
    export SYNC_MAX_FILE_SIZE="1024"
    export SYNC_LARGE_FILE_ACTION="skip"
    head -c 4096 /dev/zero > huge.bin
    echo "small" > small.txt
    _started_sandbox
    grep -qxF "small.txt" "$RALPH_DIR/.floo_synced_files"
    [[ $(grep -c "huge.bin" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
}

@test "issue #76: upload logs a progress summary with file count and size" {
    echo "content" > tracked.txt
    _started_sandbox
    run upload_project_to_floo
    assert_success
    [[ "$output" == *"Uploading"* ]]
    [[ "$output" == *"file(s)"* ]]
    [[ "$output" =~ [0-9](\.[0-9])?(B|KB|MB|GB) ]]
}

@test "issue #76: download extraction filters SYNC_EXCLUDE patterns" {
    _started_sandbox
    export SYNC_EXCLUDE="*.txt"
    sync_floo_artifacts_down
    # default ok-mock download delivers src/synced.txt — must be filtered out
    [[ ! -f src/synced.txt ]]
}

@test "issue #76: download extraction filters .ralphignore patterns" {
    _started_sandbox
    printf 'synced.txt\n' > .ralphignore
    sync_floo_artifacts_down
    [[ ! -f src/synced.txt ]]
}

@test "issue #76: download-filtered files never enter the deletion baseline" {
    _started_sandbox
    export SYNC_EXCLUDE="*.txt"
    sync_floo_artifacts_down
    # src/synced.txt is in the sandbox manifest but was filtered from
    # extraction — recording it would make a same-named host file a
    # deletion candidate the moment the sandbox removes its copy
    [[ $(grep -c "src/synced.txt" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
}

@test "issue #76: excluded host files are never deleted by deletion sync" {
    _started_sandbox
    # Manifest = everything currently synced plus the new sandbox file,
    # but WITHOUT noise.log (the sandbox no longer has it)
    { sed 's|^|./|' "$RALPH_DIR/.floo_synced_files"; echo "./src/synced.txt"; } > "$TEST_DIR/manifest_override"
    # Poisoned baseline: noise.log was synced before the user added *.log
    # to SYNC_EXCLUDE
    echo "noise.log" >> "$RALPH_DIR/.floo_synced_files"
    echo "host data" > noise.log
    export SYNC_EXCLUDE="*.log"
    sync_floo_artifacts_down
    [[ -f noise.log ]]
    assert_equal "$(cat noise.log)" "host data"
}

@test "issue #76: download logs a sync summary with file count and size" {
    _started_sandbox
    run sync_floo_artifacts_down
    assert_success
    [[ "$output" == *"Synced 1 changed file(s)"* ]]
    [[ "$output" =~ [0-9](\.[0-9])?(B|KB|MB|GB) ]]
}

@test "issue #76: download logs how many files the sync patterns filtered" {
    _started_sandbox
    export SYNC_EXCLUDE="*.txt"
    run sync_floo_artifacts_down
    assert_success
    [[ "$output" == *"Filtered 1 file(s)"* ]]
}

@test "issue #76: member classification honors a non-default RALPH_DIR" {
    # The upload side derives the control-dir basename from RALPH_DIR;
    # the download-side classifiers must do the same (claude-review, PR #305)
    export RALPH_DIR="$TEST_DIR/.customralph"
    _floo_member_hard_excluded ".customralph/status.json"
    _floo_member_hard_excluded "./.customralph/.floo_sandbox_state"
    _floo_member_control_file ".customralph/fix_plan.md"
    _floo_member_control_file "./.customralph/specs/feature.md"
    # With a custom control dir, a plain .ralph path is ordinary project
    # content — neither protected nor force-included
    run _floo_member_hard_excluded ".ralph/status.json"
    assert_failure
    run _floo_member_control_file ".ralph/fix_plan.md"
    assert_failure
}

@test "issue #76: download force-includes .ralph control files past user patterns" {
    # A broad user pattern (*.md) must not drop Claude's plan/prompt updates
    # on download — mirror of the upload allowlist (claude-review P3)
    _started_sandbox
    export SYNC_EXCLUDE="*.md"
    cat > "$TEST_DIR/mock_bin/floo-python" << EOF
#!/bin/bash
shift
printf '%s\n' "\$*" >> "$TEST_DIR/floo_args"
case "\$1" in
    download)
        tmpd=\$(mktemp -d); mkdir -p "\$tmpd/.ralph" "\$tmpd/docs"
        echo 'updated plan' > "\$tmpd/.ralph/fix_plan.md"
        echo 'generic doc' > "\$tmpd/docs/notes.md"
        printf '%s\n' "./.ralph/fix_plan.md" "./docs/notes.md" > "\$tmpd/.ralph_floo_manifest"
        tar -czf - -C "\$tmpd" .ralph/fix_plan.md docs/notes.md .ralph_floo_manifest
        rm -rf "\$tmpd"; exit 0 ;;
    ack-download) echo '{"ok": true}'; exit 0 ;;
esac
exit 0
EOF
    chmod +x "$TEST_DIR/mock_bin/floo-python"
    sync_floo_artifacts_down
    # Control file extracted despite matching *.md...
    assert_equal "$(cat "$RALPH_DIR/fix_plan.md")" "updated plan"
    # ...while the generic .md artifact is filtered as configured
    [[ ! -f docs/notes.md ]]
    # Baseline keeps the control file (it IS synced) but not the filtered doc
    grep -qxF ".ralph/fix_plan.md" "$RALPH_DIR/.floo_synced_files"
    [[ $(grep -c "docs/notes.md" "$RALPH_DIR/.floo_synced_files") -eq 0 ]]
}

@test "committed .floo_sandbox_state numbers are never evaluated (Issue #371)" {
    # A repo can commit the state file and pick SANDBOX_PROVIDER=floo in .ralphrc;
    # with the SDK missing, init fails and cleanup reads the committed file
    jq -n --arg p "a[\$(touch\${IFS}$TEST_DIR/PWNED)]" \
        '{sandbox_id: "x", status: "running", created_epoch: $p, accrued_cost: "0"}' > "$FLOO_SANDBOX_STATE_FILE"
    export SANDBOX_FLOO_PYTHON=/bin/false

    run update_floo_cost
    run check_floo_cost_limits
    run cleanup_floo_sandbox
    [ ! -e "$TEST_DIR/PWNED" ]
}

@test "sync_floo_artifacts_down: never deletes a relocated RALPH_DIR's files (#352)" {
    _started_sandbox
    export RALPH_DIR="$TEST_DIR/.custom-ralph"
    mkdir -p "$RALPH_DIR"
    echo "keep" > "$RALPH_DIR/fix_plan.md"
    printf '%s\n' ".custom-ralph/fix_plan.md" > "$FLOO_SYNCED_FILES_FILE"   # path fixed at source time
    printf '%s\n' "./src/synced.txt" > "$TEST_DIR/manifest_override"
    sync_floo_artifacts_down
    assert_file_exists "$RALPH_DIR/fix_plan.md"
}

# Issue #376: the control-dir guards must match RALPH_DIR as a workspace-
# relative path — a basename misses nested dirs, and a trailing slash
# stripped to "" disabled the guard entirely.
@test "member classification honors nested and trailing-slash RALPH_DIR (#376)" {
    local d
    # Every spelling of state/ralph must protect it (.custom-ralph/ is the control-free case)
    for d in state/ralph ./state/ralph/ .custom-ralph/ "$TEST_DIR/state/ralph/" \
             sub/../state/ralph state/./ralph "$TEST_DIR/sub/../state/ralph"; do
        export RALPH_DIR="$d"
        _floo_member_hard_excluded "state/ralph/status.json" || [[ "$d" == .custom-ralph/ ]] || fail "hard-exclude: $d"
        _floo_member_control_file "./state/ralph/fix_plan.md" || [[ "$d" == .custom-ralph/ ]] || fail "control: $d"
    done
    export RALPH_DIR=.custom-ralph/
    _floo_member_hard_excluded ".custom-ralph/.floo_sandbox_state"
    _floo_member_control_file ".custom-ralph/PROMPT.md"
    # A trailing slash must not collapse the guard onto the workspace root
    run _floo_member_hard_excluded ".hidden_project_file"
    assert_failure
    export RALPH_DIR=state/ralph
    run _floo_member_hard_excluded "ralph/status.json"
    assert_failure
}

@test "sync_floo_artifacts_down: never deletes nested or trailing-slash RALPH_DIR files (#376)" {
    _started_sandbox
    local d real
    # <RALPH_DIR>:<the normalized dir the manifest and baseline name>
    for d in state/ralph:state/ralph .custom-ralph/:.custom-ralph sub/../state/ralph:state/ralph; do
        real="${d#*:}"; d="${d%%:*}"
        export RALPH_DIR="$d"
        mkdir -p "$real"
        echo "keep" > "$real/fix_plan.md"
        printf '%s\n' "$real/fix_plan.md" > "$FLOO_SYNCED_FILES_FILE"
        printf '%s\n' "./src/synced.txt" > "$TEST_DIR/manifest_override"
        sync_floo_artifacts_down
        assert_file_exists "$real/fix_plan.md"
    done
}

@test "upload list excludes nested RALPH_DIR state but keeps its control files (#376)" {
    export RALPH_DIR=state/ralph
    mkdir -p state/ralph
    echo '{}' > state/ralph/.call_count
    echo "plan" > state/ralph/fix_plan.md
    echo "code" > app.txt
    run bash -c 'source "$1"; _build_floo_upload_list | tr "\0" "\n"' _ "$PROJECT_ROOT/lib/sandbox_floo.sh"
    assert_success
    [[ "$output" == *"app.txt"* ]]
    [[ "$output" == *"state/ralph/fix_plan.md"* ]]
    [[ "$output" != *".call_count"* ]]
}

@test "upload list still works with RALPH_DIR outside the workspace (#376)" {
    # git rejects an :(exclude) pathspec outside the repository, which would
    # silently empty the whole upload
    git init -q .
    echo "code" > app.txt
    mkdir -p "$BATS_TEST_TMPDIR/outside-ralph"
    local d
    # "$PWD/" must not strip to "" and yield the invalid pathspec ":(exclude)";
    # a relative ../ path escapes the repository just like an absolute one
    for d in "$BATS_TEST_TMPDIR/outside-ralph" "$TEST_DIR/" ../outside-ralph sub/../../outside-ralph; do
        export RALPH_DIR="$d"
        run bash -c 'source "$1"; _build_floo_upload_list | tr "\0" "\n"' _ "$PROJECT_ROOT/lib/sandbox_floo.sh"
        assert_success
        [[ "$output" == *"app.txt"* ]] || fail "upload emptied for RALPH_DIR=$d"
    done
}

@test "_floo_control_dir normalizes every in-workspace spelling (#376)" {
    local real; real=$(pwd -P)
    local pair
    # <RALPH_DIR>|<expected workspace-relative form>
    for pair in "state/ralph|state/ralph" "./state/ralph/|state/ralph" \
                "sub/../state/ralph|state/ralph" "state/./ralph|state/ralph" \
                "$TEST_DIR/state/ralph/|state/ralph" "$TEST_DIR//state/ralph|state/ralph" \
                "/x/..$TEST_DIR/state/ralph|state/ralph" "$real/state/ralph|state/ralph" \
                "../out|../out" "sub/../../out|../out" "/abs/out/|/abs/out"; do
        export RALPH_DIR="${pair%|*}"
        assert_equal "$(_floo_control_dir)" "${pair#*|}"
    done
    # A symlinked cwd: $PWD is the link, the physical spelling still maps inside
    ln -s "$TEST_DIR" "$BATS_TEST_TMPDIR/ws-link"
    run bash -c 'cd "$1" && source "$2" && RALPH_DIR="$3/state/ralph" _floo_control_dir' \
        _ "$BATS_TEST_TMPDIR/ws-link" "$PROJECT_ROOT/lib/sandbox_floo.sh" "$real"
    assert_output "state/ralph"
}

# Issue #389: root config can occur in the generic list and the allowlist.
_upload_config_case() {
    local mode="$1" layout="$2"
    export COPYFILE_DISABLE=1 # Keep macOS tar metadata out of this synthetic file count.
    export RALPH_DIR="$TEST_DIR/$layout"
    export LOG_DIR="$RALPH_DIR/logs"
    export FLOO_SANDBOX_STATE_FILE="$RALPH_DIR/.floo_sandbox_state"
    export FLOO_SYNCED_FILES_FILE="$RALPH_DIR/.floo_synced_files"
    mkdir -p "$RALPH_DIR/specs" "$LOG_DIR"
    printf 'config\n' > .ralphrc
    printf 'payload\n' > 'a file [one].txt'
    printf 'prompt\n' > "$RALPH_DIR/PROMPT.md"
    printf 'plan\n' > "$RALPH_DIR/fix_plan.md"
    printf 'spec\n' > "$RALPH_DIR/specs/a spec.md"
    printf 'state\n' > "$RALPH_DIR/.call_count"
    if [[ "$mode" != find ]]; then
        git init -q .
        [[ "$mode" != tracked ]] || git add .ralphrc
    else
        if git rev-parse --git-dir >/dev/null 2>&1; then
            fail "find fixture unexpectedly inside git"
        fi
    fi
    local listing="$BATS_TEST_TMPDIR/upload-list-$BATS_TEST_NUMBER"
    _build_floo_upload_list > "$listing"
    run python3 - "$listing" <<'PY'
import pathlib, sys
paths = pathlib.Path(sys.argv[1]).read_bytes().split(b'\0')[:-1]
normalized = [p.removeprefix(b'./') for p in paths]
assert normalized.count(b'.ralphrc') == 1, normalized
assert len(set(normalized)) == len(normalized), normalized
assert b'a file [one].txt' in normalized
assert not any(p.endswith(b'.call_count') for p in normalized)
# Generic project entries retain their position before the appended controls.
assert normalized.index(b'.ralphrc') < next(i for i, p in enumerate(normalized) if p.endswith(b'PROMPT.md'))
PY
    assert_success

    export TEST_UPLOAD_CAPTURE="$BATS_TEST_TMPDIR/upload-archive-$BATS_TEST_NUMBER.tar.gz"
    printf '{"sandbox_id":"synthetic"}\n' > "$FLOO_SANDBOX_STATE_FILE"
    _floo_helper() { cat > "$TEST_UPLOAD_CAPTURE"; printf '{"ok":true}\n'; }
    run upload_project_to_floo
    assert_success
    local log="$output"
    run python3 - "$TEST_UPLOAD_CAPTURE" "$FLOO_SYNCED_FILES_FILE" <<'PY'
import pathlib, sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    paths = [m.name.removeprefix('./') for m in archive if m.isfile()]
assert paths.count('.ralphrc') == 1, paths
assert len(paths) == len(set(paths)), paths
assert any(p.endswith('/PROMPT.md') for p in paths), paths
assert any(p.endswith('/specs/a spec.md') for p in paths), paths
assert 'a file [one].txt' in paths
baseline = pathlib.Path(sys.argv[2]).read_text().splitlines()
assert baseline.count('.ralphrc') == 1, baseline
print(len(paths))
PY
    assert_success
    [[ "$log" == *"Uploading $output file(s)"* ]] || fail "count/log mismatch: expected=$output log=$log"
}

@test "upload config occurs once when tracked, including tar and count (#389)" {
    _upload_config_case tracked .ralph
}

@test "upload config occurs once when untracked with a spaced nested control dir (#389)" {
    _upload_config_case untracked 'control state/ralph files'
}

@test "find upload config occurs once, including tar and count (#389)" {
    _upload_config_case find .ralph
}

@test "filtered root config is still force included exactly once (#389)" {
    printf 'config\n' > .ralphrc
    printf 'prompt\n' > "$RALPH_DIR/PROMPT.md"
    printf 'code\n' > app.txt
    export SYNC_EXCLUDE='.ralphrc'
    run bash -c 'source "$1"; _build_floo_upload_list | tr "\0" "\n"' _ "$PROJECT_ROOT/lib/sandbox_floo.sh"
    assert_success
    [[ $(printf '%s\n' "$output" | grep -cx '.ralphrc') -eq 1 ]]
    [[ "$output" == *'.ralph/PROMPT.md'* ]]
}
