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
printf '%s\n' '{"type":"result","is_error":true,"result":"Prompt is too long"}'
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
