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
[[ -d "$WORK/.git" ]] || git -C "$WORK" init -q

steps() {
  local step
  for step in "$@"; do
    if [[ $step =~ ^wait:([0-9]+)$ ]]; then
      sleep "${BASH_REMATCH[1]}"
    else
      jq -cn --arg t "$step" '{type: "user", message: {role: "user", content: $t}}'
    fi
  done
}

claude --version > "$WORK/claude-version.txt"
# shellcheck disable=SC2086  # CLAUDE_FLAGS is a deliberate word list
steps "$@" | (cd "$WORK" && claude -p --input-format stream-json \
  --output-format stream-json --verbose --plugin-dir "$MOD" \
  --permission-mode acceptEdits ${CLAUDE_FLAGS:-} > stream.jsonl 2> stderr.txt)
echo "events: $WORK/.ralph/spike/events.jsonl ($(wc -l < "$WORK/.ralph/spike/events.jsonl") lines)"
