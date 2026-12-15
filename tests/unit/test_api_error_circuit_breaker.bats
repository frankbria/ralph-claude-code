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
if [[ "${MOCK_SUBMODULE_EDIT:-0}" == 1 ]]; then
    printf 'new child edit\n' >> deps/child/tracked.txt
fi
if [[ "${MOCK_SUBMODULE_NOISE:-0}" == 1 ]]; then
    printf 'untracked child noise\n' >> deps/child/untracked.txt
fi
if [[ -n "${MOCK_WARNING:-}" ]]; then
    printf '%s\n' "$MOCK_WARNING" >&2
fi
if [[ -n "${MOCK_DELAY:-}" ]]; then
    sleep "$MOCK_DELAY"
fi
case "${MOCK_RESULT:-api_error}" in
    success) printf '%s\n' '{"type":"result","is_error":false,"result":"A successful turn"}' ;;
    timeout) exit 124 ;;
    failure) exit 1 ;;
    quota_stdout) printf "%s\n" "You've reached your 5-hour usage limit"; exit 1 ;;
    launch_failure) printf '%s\n' 'fixture: executable unavailable' >&2; exit 127 ;;
    *) printf '{"type":"result","is_error":true,"result":"%s"}\n' "${MOCK_ERROR_TEXT:-Prompt is too long}" ;;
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

init_submodule_fixture() {
    local child="$BATS_TEST_TMPDIR/child-source"
    git init -q "$child"
    printf 'child base\n' > "$child/tracked.txt"
    git -C "$child" add -- tracked.txt
    git -C "$child" -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm child-base
    init_tracked_fixture
    git -c protocol.file.allow=always submodule add -q "$child" deps/child
    git -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm add-child
}

@test "another tracked edit in an already-dirty submodule counts once" {
    init_submodule_fixture
    printf 'old child edit\n' >> deps/child/tracked.txt
    export MOCK_SUBMODULE_EDIT=1
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    jq -e '.consecutive_no_progress == 0 and .last_progress_loop == 1' "$CB_STATE_FILE"
    unset MOCK_SUBMODULE_EDIT
    run execute_claude_code 2
    [ "$status" -eq 1 ]
    jq -e '.consecutive_no_progress == 1 and .last_progress_loop == 1' "$CB_STATE_FILE"
}

@test "untracked-only submodule noise does not count as progress" {
    init_submodule_fixture
    export MOCK_SUBMODULE_NOISE=1
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    [ -s deps/child/untracked.txt ]
    jq -e '.consecutive_no_progress == 1 and .last_progress_loop == 0' "$CB_STATE_FILE"
}

@test "tracked runtime output inside a submodule is not project progress" {
    init_submodule_fixture
    LIVE_LOG_FILE=deps/child/runtime.log
    LIVE_OUTPUT=false
    printf 'old runtime output\n' > "$LIVE_LOG_FILE"
    git -C deps/child add -- runtime.log
    git -C deps/child -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm track-runtime
    git add -- deps/child
    git -c core.hooksPath=/dev/null -c commit.gpgSign=false \
        -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm update-child
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    grep -q 'Prompt is too long' "$LIVE_LOG_FILE"
    jq -e '.consecutive_no_progress == 1 and .last_progress_loop == 0' "$CB_STATE_FILE"
}

@test "different API errors still hit the consecutive failure cap despite fresh progress" {
    init_tracked_fixture
    export MOCK_WRITES=1
    local n
    for n in 1 2 3 4; do
        export MOCK_ERROR_TEXT="fixture failure $n"
        run execute_claude_code "$n"
        [ "$status" -eq 1 ]
        [[ "$output" == *"fixture failure $n"* ]]
    done
    export MOCK_ERROR_TEXT="fixture failure 5"
    run execute_claude_code 5
    [ "$status" -eq 3 ]
    jq -e '.state == "OPEN" and .consecutive_same_error == 5 and
           .consecutive_no_progress == 0 and .reason == "Errors detected in 5 consecutive loops"' "$CB_STATE_FILE"
}

@test "stderr from a later background result stays visible without corrupting successful JSON" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_RESULT=success MOCK_WARNING="Warning: recovered from an Error: during startup" MOCK_DELAY=1.8
    sleep() {
        if [[ "$1" == 10 ]]; then
            touch waited-for-child
            command sleep 0.1
        else
            command sleep "$@"
        fi
    }

    run execute_claude_code 1
    [ "$status" -eq 0 ]
    [ -f waited-for-child ]
    [[ "$output" == *"Analyzing Claude Code response"* ]]
    grep -Fq 'Warning: recovered from an Error: during startup' "$LIVE_LOG_FILE"
    grep -Fq 'A successful turn' "$LIVE_LOG_FILE"
    local response=( "$LOG_DIR"/claude_output_*.log )
    jq -e '.is_error == false and .result == "A successful turn"' "${response[0]}"
    grep -Fq 'Warning: recovered from an Error: during startup' "${response[0]}.stderr"
}

@test "legacy background stderr does not mask a structured API failure" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_WARNING="fixture: legacy diagnostic"
    printf 'fixture prompt\n' > "$PROMPT_FILE"
    build_claude_command() { return 1; }

    run execute_claude_code 1
    [ "$status" -eq 1 ]
    [[ "$output" == *"returned is_error:true"* ]]
    grep -Fq 'fixture: legacy diagnostic' "$LIVE_LOG_FILE"
    jq -e '.consecutive_same_error == 1 and .consecutive_no_progress == 1' "$CB_STATE_FILE"
}

@test "nonzero background rate-limit diagnostics still pause retries" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_RESULT=failure MOCK_WARNING="You've reached your 5-hour usage limit"
    run execute_claude_code 1
    [ "$status" -eq 2 ]
    [[ "$output" == *"Claude API 5-hour usage limit reached"* ]]
    grep -Fq '5-hour usage limit' "$LIVE_LOG_FILE"
    [[ "$output" != *"Claude Code failed to start"* ]]
}

@test "zero-exit stderr authentication failures halt even with a previously dirty tree" {
    init_tracked_fixture
    LIVE_OUTPUT=false
    export MOCK_RESULT=success MOCK_WARNING="Error: authentication failed"
    local n
    for n in 1 2; do
        run execute_claude_code "$n"
        [ "$status" -eq 1 ]
        [[ "$output" == *"Error: authentication failed"* ]]
        [[ "$output" != *"execution completed successfully"* ]]
    done
    run execute_claude_code 3
    [ "$status" -eq 3 ]
    jq -e '.state == "OPEN" and .consecutive_same_error == 3 and
           .consecutive_no_progress == 3 and .last_progress_loop == 0' "$CB_STATE_FILE"
    jq -e '.status == "failed" and .error == "cli_error_on_stderr"' "$PROGRESS_FILE"
    grep -Fq 'Error: authentication failed' "$LIVE_LOG_FILE"
}

@test "stdout quota messages are not buried by a noisy stderr tail" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_RESULT=quota_stdout
    MOCK_WARNING=$(printf 'fixture: harmless diagnostic %s\n' {1..40})
    export MOCK_WARNING
    run execute_claude_code 1
    [ "$status" -eq 2 ]
    [[ "$output" == *"Claude API 5-hour usage limit reached"* ]]
    grep -Fq '5-hour usage limit' "$LIVE_LOG_FILE"
    grep -Fq 'fixture: harmless diagnostic 40' "$LIVE_LOG_FILE"
}

@test "a fast background timeout does not show startup guidance" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    export MOCK_RESULT=timeout
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    [[ "$output" == *"execution timed out"* ]]
    [[ "$output" != *"Claude Code failed to start"* ]]
}

@test "an unexecutable background command still shows startup guidance" {
    init_circuit_breaker
    LIVE_OUTPUT=false
    chmod -x "$CLAUDE_CODE_CMD"
    run execute_claude_code 1
    [ "$status" -eq 1 ]
    [[ "$output" == *"exit code: 126"* ]]
    [[ "$output" == *"Claude Code failed to start"* ]]
}
