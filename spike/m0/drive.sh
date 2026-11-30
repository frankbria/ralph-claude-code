#!/usr/bin/env bash
# Drive one multi-turn headless Claude Code session with the probe mod loaded.
#
#   spike/m0/drive.sh <workdir> <step>...
#
# Each step is either a prompt/slash command sent as a user message, or
# `wait:<seconds>` (sleep before the next message, so the previous turn ends).
# The session runs in <workdir> (created as a fresh git repo if missing);
# the probe writes <workdir>/.ralph/spike/events.jsonl and the stream output
# lands in <workdir>/stream.jsonl. Extra claude flags: CLAUDE_FLAGS.
set -euo pipefail

[[ $# -ge 2 ]] || { echo "usage: $0 <workdir> <step>..." >&2; exit 2; }
MOD="$(cd "$(dirname "$0")/probe-mod" && pwd)"
WORK="$1"; shift

mkdir -p "$WORK"
# One workdir = one experiment: never let a rerun append to earlier evidence.
for out in .ralph/spike/events.jsonl stream.jsonl stderr.txt claude-version.txt; do
  if [[ -e "$WORK/$out" ]]; then
    echo "refusing: $WORK already holds a run ($out); use a fresh workdir" >&2
    exit 1
  fi
done
[[ -d "$WORK/.git" ]] || git -C "$WORK" init -q

steps() {
  local step
  for step in "$@"; do
    if [[ $step =~ ^wait:([0-9]+)$ ]]; then
      sleep "${BASH_REMATCH[1]}"
    else
      jq -cn --arg t "$step" '{type: "user", message: {role: "user", content: $t}}' || return 1
    fi
  done
}

claude --version > "$WORK/claude-version.txt"
rc=0
# shellcheck disable=SC2086  # CLAUDE_FLAGS is a deliberate word list
steps "$@" | (cd "$WORK" && claude -p --input-format stream-json \
  --output-format stream-json --verbose --plugin-dir "$MOD" \
  --permission-mode acceptEdits ${CLAUDE_FLAGS:-} > stream.jsonl 2> stderr.txt) || rc=$?
LOG="$WORK/.ralph/spike/events.jsonl"
if [[ -f "$LOG" ]]; then
  echo "events: $LOG ($(wc -l < "$LOG") lines)"
else
  echo "no events log written (is the probe loaded? see $WORK/stderr.txt)" >&2
  [[ $rc -ne 0 ]] || rc=1
fi
[[ $rc -eq 0 ]] || echo "claude exited $rc; see $WORK/stderr.txt" >&2
exit "$rc"
