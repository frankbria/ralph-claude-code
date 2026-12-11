#!/usr/bin/env bats

setup() {
    cd "$BATS_TEST_TMPDIR"
    export RALPH_DIR=".ralph"
    mkdir -p "$RALPH_DIR/logs"
    set --
    source "$BATS_TEST_DIRNAME/../../ralph_loop.sh"

    LIVE_OUTPUT=true
    CLAUDE_USE_CONTINUE=false
    DRY_RUN=false
    SANDBOX_PROVIDER=""
    CB_NO_PROGRESS_THRESHOLD=3
    CB_SAME_ERROR_THRESHOLD=5
    build_loop_context() { :; }

    local fake_cli="$BATS_TEST_TMPDIR/fake-cli"
    cat > "$fake_cli" <<'MOCK'
#!/bin/bash
if [[ "${MOCK_WRITES:-0}" == 1 ]]; then
    printf 'fresh edit\n' >> tracked.txt
fi
if [[ "${MOCK_STAGES:-0}" == 1 ]]; then
    git add -- tracked.txt
fi
if [[ "${MOCK_COMMITS:-0}" == 1 ]]; then
    git -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm 'mock commit' || exit 1
fi
case "${MOCK_RESULT:-api_error}" in
    success) printf '%s\n' '{"type":"result","is_error":false,"result":"A successful turn"}' ;;
    launch_failure) printf '%s\n' 'fixture: executable unavailable' >&2; exit 127 ;;
    *) printf '%s\n' '{"type":"result","is_error":true,"result":"Prompt is too long"}' ;;
esac
MOCK
    chmod +x "$fake_cli"
    CLAUDE_CODE_CMD="$fake_cli"
    build_claude_command() { CLAUDE_CMD_ARGS=("$CLAUDE_CODE_CMD"); }
    portable_timeout() { shift; "$@"; }
}

@test "exit-zero API errors trip the circuit breaker despite stale progress" {
    init_circuit_breaker
    printf '%s\n' '{"analysis":{"has_completion_signal":true}}' > "$RESPONSE_ANALYSIS_FILE"

    run execute_claude_code 1
    [ "$status" -eq 1 ]
    [[ "$output" == *"returned is_error:true"* ]]
    jq -e '.consecutive_same_error == 1 and .consecutive_no_progress == 1' "$CB_STATE_FILE"

    run execute_claude_code 2
    [ "$status" -eq 1 ]

    run execute_claude_code 3
    [ "$status" -eq 3 ]
    jq -e '.state == "OPEN" and .consecutive_same_error == 3 and .consecutive_no_progress == 3' "$CB_STATE_FILE"
}


init_tracked_fixture() {
    git -c core.hooksPath=/dev/null init -q
    printf 'base\n' > tracked.txt
    git add -- tracked.txt
    git -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
    printf 'already dirty\n' >> tracked.txt
    init_circuit_breaker
}

@test "fresh edits on an already dirty tracked file count, but five failed results still halt" {
    init_tracked_fixture
    export MOCK_WRITES=1
    local n
    for n in 1 2 3 4; do
        run execute_claude_code "$n"
        [ "$status" -eq 1 ]
        jq -e --argjson n "$n" '.state == "CLOSED" and .consecutive_no_progress == 0 and
              .consecutive_same_error == $n and .last_progress_loop == $n' "$CB_STATE_FILE"
    done

    run execute_claude_code 5
    [ "$status" -eq 3 ]
    [ "$(grep -c '^fresh edit$' tracked.txt)" -eq 5 ]
    jq -e '.state == "OPEN" and .consecutive_no_progress == 0 and
           .consecutive_same_error == 5 and .last_progress_loop == 5' "$CB_STATE_FILE"
}

@test "a dirty tracked file with no new edits still halts after three failures" {
    init_tracked_fixture
    local original n
    original=$(git hash-object tracked.txt)
    for n in 1 2; do
        run execute_claude_code "$n"
        [ "$status" -eq 1 ]
    done
    run execute_claude_code 3
    [ "$status" -eq 3 ]
    [ "$(git hash-object tracked.txt)" = "$original" ]
    jq -e '.state == "OPEN" and .consecutive_no_progress == 3' "$CB_STATE_FILE"
}

@test "fresh edits cannot bypass the error cap while the breaker is half-open" {
    init_tracked_fixture
    CB_SAME_ERROR_THRESHOLD=3
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    run execute_claude_code 2
    [ "$status" -eq 1 ]
    jq -e '.state == "HALF_OPEN"' "$CB_STATE_FILE"

    export MOCK_WRITES=1
    run execute_claude_code 3
    [ "$status" -eq 3 ]
    jq -e '.state == "OPEN" and .consecutive_same_error == 3 and .consecutive_no_progress == 0
           and .last_progress_loop == 3' "$CB_STATE_FILE"
}

@test "tracked live log writes do not count as project progress" {
    init_tracked_fixture
    printf 'tracked log\n' > "$LIVE_LOG_FILE"
    git add -f -- "$LIVE_LOG_FILE"
    git -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm 'track generated live log'
    local n original
    original=$(git hash-object "$LIVE_LOG_FILE")
    for n in 1 2; do
        run execute_claude_code "$n"
        [ "$status" -eq 1 ]
    done
    run execute_claude_code 3
    [ "$status" -eq 3 ]
    jq -e '.state == "OPEN" and .consecutive_no_progress == 3' "$CB_STATE_FILE"
    [ "$(git hash-object "$LIVE_LOG_FILE")" != "$original" ]
}

@test "fresh changes to staged content count before the initial commit" {
    git -c core.hooksPath=/dev/null init -q
    printf 'staged content\n' > tracked.txt
    git add -- tracked.txt
    init_circuit_breaker
    export MOCK_WRITES=1
    local n
    for n in 1 2 3 4; do
        run execute_claude_code "$n"
        [ "$status" -eq 1 ]
        jq -e --argjson n "$n" '.consecutive_no_progress == 0 and
              .consecutive_same_error == $n and .last_progress_loop == $n' "$CB_STATE_FILE"
    done
    run execute_claude_code 5
    [ "$status" -eq 3 ]
    [ "$(grep -c '^fresh edit$' tracked.txt)" -eq 5 ]
    jq -e '.state == "OPEN" and .consecutive_no_progress == 0 and .consecutive_same_error == 5' "$CB_STATE_FILE"
}

@test "staging existing tracked edits counts only on the iteration that stages them" {
    init_tracked_fixture
    export MOCK_STAGES=1
    local worktree
    worktree=$(git hash-object tracked.txt)
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    jq -e '.consecutive_no_progress == 0 and .consecutive_same_error == 1 and .last_progress_loop == 1' "$CB_STATE_FILE"
    [ "$(git hash-object tracked.txt)" = "$worktree" ]
    ! git diff --cached --quiet -- tracked.txt

    run execute_claude_code 2
    [ "$status" -eq 1 ]
    jq -e '.consecutive_no_progress == 1 and .consecutive_same_error == 2 and .last_progress_loop == 1' "$CB_STATE_FILE"
}

@test "committing an already-staged project edit counts as fresh progress only once" {
    init_tracked_fixture
    git add -- tracked.txt
    local before i
    before=$(git rev-parse HEAD)
    for i in 1 2; do
        run execute_claude_code "$i"
        [ "$status" -eq 1 ]
    done
    export MOCK_COMMITS=1
    run execute_claude_code 3
    [ "$(git rev-parse HEAD)" != "$before" ]
    [ "$status" -eq 1 ]
    jq -e '.state != "OPEN" and .consecutive_no_progress == 0 and
           .consecutive_same_error == 3 and .last_progress_loop == 3' "$CB_STATE_FILE"

    unset MOCK_COMMITS
    run execute_claude_code 4
    [ "$status" -eq 1 ]
    jq -e '.consecutive_no_progress == 1 and .consecutive_same_error == 4 and .last_progress_loop == 3' "$CB_STATE_FILE"
    run execute_claude_code 5
    [ "$status" -eq 3 ]
    jq -e '.state == "OPEN" and .consecutive_same_error == 5' "$CB_STATE_FILE"
}

@test "a commit containing only a tracked runtime log is not project progress" {
    init_tracked_fixture
    printf 'runtime only\n' > "$LIVE_LOG_FILE"
    git add -f -- "$LIVE_LOG_FILE"
    local before
    before=$(git rev-parse HEAD)
    export MOCK_COMMITS=1
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    [ "$(git rev-parse HEAD)" != "$before" ]
    jq -e '.consecutive_no_progress == 1 and .last_progress_loop == 0' "$CB_STATE_FILE"
}

@test "a fast successful background CLI result is analyzed and visible to the monitor" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_RESULT=success
    run execute_claude_code 1
    [ "$status" -eq 0 ]
    [[ "$output" == *"Analyzing Claude Code response"* ]]
    [[ "$output" != *"Claude Code failed to start"* ]]
    jq -e '.result == "A successful turn"' "$LIVE_LOG_FILE"
}

@test "a fast nonzero background launch failure retains diagnostics and clears the child PID" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_RESULT=launch_failure
    check_launch_failure() {
        local rc=0
        execute_claude_code 1 || rc=$?
        [ "$rc" -eq 1 ] && [ -z "$CLAUDE_CHILD_PID" ]
    }
    run check_launch_failure
    [ "$status" -eq 0 ]
    [[ "$output" == *"Claude Code failed to start"* ]]
    [[ "$output" == *"fixture: executable unavailable"* ]]
    jq -e '.status == "failed"' "$PROGRESS_FILE"
}
