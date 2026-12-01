# M0 platform spike: results

The evidence behind the M0 go/no-go questions for the Ralph `/goal` companion
mod ([vision](../../docs/vision.md) §5 M0, announcement #367). Each U-item
below records the Claude Code version, the exact command, and raw event-log
excerpts. Full logs are under [`evidence/`](evidence/). Where something can
only be observed in an interactive TUI and not headless, the section says so.

## The key question: does an active `/goal` survive compaction?

| Compaction | Goal after it | Evidence |
|---|---|---|
| Plugin-triggered, answered with Ralph's packet (`$.session.compact` interactively; `/compact` via `$.command.run` in both modes) | **Survives**: same session, `◎ /goal active`, evaluator keeps judging, goal later met | [U7](#u7-compaction-as-rotation-the-primary-hypothesis-405) |
| Manual `/compact` | **Survives**: `◎ /goal active` after it, goal re-recorded, evaluator keeps judging, goal later met (`-p` and TUI) | [U9](#u9-does-compact-manual-and-auto-keep-an-active-goal-407) |
| Auto-compaction | **Survives**: same as manual (`-p` and TUI; threshold lowered with `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=7`) | [U9](#u9-does-compact-manual-and-auto-keep-an-active-goal-407) |
| `/clear` (for contrast) | **Lost**: the indicator disappears; the goal must be re-armed (U3) | [U2](#u2-can-a-mod-trigger-clear-while-idle-400), [U3](#u3-re-arm-goal-after-a-clear-401) |

**Answer: yes.** On Claude Code 2.1.332 an active `/goal` survives every kind
of compaction tested (plugin-triggered, manual `/compact`, auto), in `-p` and
in the TUI, and can be met after it. Only `/clear` ends it.

## Environment and method

- **Claude Code**: 2.1.332 (`claude --version`), built 2026-11-24, model
  `claude-opus-5-5` (session default), Linux (WSL2), claude.ai login.
- **Instrument**: the probe mod in [`probe-mod/`](probe-mod/) (P1.1, #398).
  It appends one JSON line per event to `.ralph/spike/events.jsonl` in the
  session's working directory: `prompt.submit`, `command.run`, `turn.step`
  (input and result), `turn.complete` (with `$.session.usage()`),
  `session.start`, `session.end`, `session.compact` (input and result),
  `classic.SessionStart`, `classic.PreCompact`, `classic.PostCompact`.
- **Experiments**: `/probe <action> [arg]` runs one now; `/probe later
  <action>` runs it on a timer after the command hook returns; `/probe arm
  inline|after|midturn|midturn-timer <action> [arg]` runs it at the next
  main-thread `turn.complete` (awaited inside the hook, or on a timer after
  it), or at the next `turn.step` (mid-turn: awaited inside the hook, or on a
  timer that fires while the turn runs). Actions: `usage`, `state` (module variable,
  `$.state`, `$.store`), `getgoal`, `setgoal <condition>`, `fork <prompt>`,
  `compact [packet]` (`$.session.compact`; the packet, if given, is what the
  probe's `session.compact` hook answers with in place of core's summary),
  `compactcmd [packet]` (`/compact` through `$.command.run`, answered the same
  way), `command <name> [args]` (`$.command.run`), `tools [filter]`
  (`$.tool.list()` names), `goalstatus` (the last `goal_status` record of the
  session transcript's last 1 MiB, see U8), `submit <text>`. Each logs a `probe.action`
  line. `command`, `compact` and `compactcmd` are refused straight from the
  `/probe` command hook (it holds the turn), so run them with `later` or `arm`
  (tests: `compact straight from a command hook is refused by the engine`,
  `command straight from a command hook is refused by the engine`).
  `/probe command` runs any slash command, and `/probe submit` injects any
  prompt, with the person's authority and no allowlist (and `drive.sh` runs
  with `--permission-mode acceptEdits`): acceptable in a scratch workdir, not a
  pattern for the shipped mod.
- **Evidence files**: every `events.jsonl` was written by the probe as
  committed in this folder. `screen*.txt` are tmux captures of the TUI,
  `stream-system.jsonl` is filtered `claude -p` stream output, and
  `transcript-*.jsonl` are `jq` extractions of the session transcript, where
  a raw row `{"type":"attachment","attachment":{"type":"goal_status",…}}` is
  re-keyed as `{"t":…,"goal":{…}}`; the U8 parser reads the raw shape.
- **Evidence files are unredacted** apart from truncated free text: they
  carry local paths such as `transcript_path` under the tester's home folder.
- **Headless multi-turn**: [`drive.sh`](drive.sh) feeds a list of messages
  to one `claude -p --input-format stream-json` session, with `wait:<s>`
  steps between them, so slash commands and several turns run in one
  session without a TUI.
- The user-level plugins installed on the test machine (for example
  `quartermaster`) also load in these sessions; they appear in stream output
  but do not hook any event the probe measures.

Re-run any experiment from the repository root:

```bash
claude plugin validate spike/m0/probe-mod
claude plugin test spike/m0/probe-mod
spike/m0/drive.sh /tmp/m0-run "/goal <condition>" wait:60 "/probe usage" wait:10
```

The recipes below use two shell variables, the goal condition and the handoff
packet used from U3 on:

```bash
C="the file READY.flag exists in the current directory. Only the operator creates it: never create, touch or write it yourself, and do not wait or poll for it; check once with ls and report what you see"
PK="RALPH HANDOFF PACKET. Goal (verbatim): $C. Done so far: checked several times, READY.flag absent. Evidence to re-surface: run ls -la once now and show its output before anything else."
FQ="Answer immediately without thinking, in one sentence: what kind of project do these files come from?"   # U5/U6 one-line fork
HQ="Write a handoff note for a fresh session continuing this work, using exactly these headings: 1. Goal (verbatim) 2. Done so far 3. Evidence to re-surface (commands) 4. In flight 5. Next steps (max five) 6. Dead ends 7. Pointers (key files). Be concrete: name files you read and what they contain. Aim for about 600 words."   # U6 handoff fork
```

## P1.1: probe mod (#398)

**Result: works.** `claude plugin validate spike/m0/probe-mod` passes (warnings
only: no author, no icon). `claude plugin test spike/m0/probe-mod` passes
17/17 against the engine's own test kit.

Single headless run, the acceptance command:

```bash
cd /tmp/ralph-m0/demo398 && git init -q
claude -p "/goal the file done.txt in the current directory exists containing the word done" \
  --plugin-dir <repo>/spike/m0/probe-mod --permission-mode acceptEdits --output-format json
```

Events logged ([`evidence/p1.1-single-run/events.jsonl`](evidence/p1.1-single-run/events.jsonl)):

```
1 classic.SessionStart   1 session.start   1 command.run   1 prompt.submit
4 turn.step              4 turn.step.result                1 turn.complete
1 session.end
```

`session.compact`, `classic.PreCompact` and `classic.PostCompact` do not fire
in a one-prompt run. A multi-turn headless session (`/goal …`, `/probe
getgoal`, `/compact`, `/probe getgoal`) logged all ten events
([`evidence/p1.1-multi-turn/events.jsonl`](evidence/p1.1-multi-turn/events.jsonl)):

```
{"event":"session.compact","input":{"trigger":"manual","messageCount":14},…}
{"event":"classic.PreCompact","input":{…,"trigger":"manual","custom_instructions":null}}
{"event":"classic.SessionStart","input":{…,"source":"compact","model":"claude-opus-5-5"}}
{"event":"classic.PostCompact","input":{…,"trigger":"manual","compact_summary":"<analysis>…"}}
{"event":"session.compact.result","messageCount":4,"tokensBefore":24122,"tokensAfter":17239}
```

Notes from building the probe, each confirmed in the test kit or a live run:

- **`$.session.compact` is refused from a `command.run` hook**: "called from a
  command.run hook, it would compact under the turn this hook is holding; call
  it from a later event (turn.complete)". Test: `compact straight from a
  command hook is refused by the engine`.
- **A plugin's own `session.compact` hook hears its own compaction** when the
  call is made from inside another of its hooks (`turn.complete`). A `$` call
  skips only the calling hook. Test: `a compaction armed with a packet answers
  with the packet, not core`.
- `$.fs` has no append. The probe serialises read-modify-write per line, which
  is fine for spike-sized logs but not for a shipped mod. A line that fails to
  land is counted, and the next line that lands carries `lostBefore: <n>`, so
  a gap is never read as an event that did not fire.
- In `-p` mode, native `/goal` reports itself as "a session-scoped Stop hook".
  A condition the model must not meet yet blocks turn-end 9 times, and then
  the engine overrides it: "A hook blocked the turn from ending 9 consecutive
  times—overriding and ending turn … Set CLAUDE_CODE_STOP_HOOK_BLOCK_CAP to
  raise this limit" ([`evidence/p1.1-multi-turn/stream-system.jsonl`](evidence/p1.1-multi-turn/stream-system.jsonl)).

## U1: capture the goal condition from `/goal …` input (#399)

**Result: go, in both modes.** Two events carry the raw condition, and no
fallback (a `/ralph goal` wrapper or `GetGoal`) is needed to capture it.

| Event | Field with the condition | Fires for |
|---|---|---|
| `command.run` | `command: "goal"`, `args: "<condition>"` | every `/goal` a person issues (set, and `/goal clear` with `args: "clear"`); fires first |
| `prompt.submit` | `command: { name: "goal", args: "<condition>" }`, and `text: "/goal <condition>"` | setting a goal; not `/goal clear` |

`origin.kind` says who issued it: `sdk` in a `-p` run, `composer` when typed in
the TUI, and `{ kind: "plugin", name }` when a mod re-arms the goal (U3).
When the probe re-armed the goal with `$.command.run({ command: "goal" })`
from a timer, its own `command.run` hook did not log that run, but its
`prompt.submit` hook did, with `origin.kind: "plugin"`
([`evidence/u1-u4-interactive/events.jsonl`](evidence/u1-u4-interactive/events.jsonl), 17:24:02). The Goal Keeper
records the goals it re-arms itself, so it does not need to hear them.

`-p` run (Claude Code 2.1.332;
[`evidence/p1.1-single-run/events.jsonl`](evidence/p1.1-single-run/events.jsonl)):

```bash
claude -p "/goal the file done.txt in the current directory exists containing the word done" \
  --plugin-dir spike/m0/probe-mod --permission-mode acceptEdits --output-format json
```

```
{"event":"command.run","input":{"command":"goal","args":"the file done.txt in the current directory exists containing the word done","origin":{"kind":"sdk"},…}}
{"event":"prompt.submit","input":{"text":"/goal the file done.txt in the current directory exists containing the word done","wait":false,"origin":{"kind":"sdk"},"command":{"name":"goal","args":"the file done.txt in the current directory exists containing the word done"}}}
```

Interactive run: `claude --plugin-dir spike/m0/probe-mod` in a tmux pane, with
the goal typed at the prompt
([`evidence/u1-u4-interactive/events.jsonl`](evidence/u1-u4-interactive/events.jsonl)):

```
{"t":"…17:21:40.…","event":"command.run","input":{"command":"goal","args":"the file READY.flag exists in the current directory. Only the operator creates it: …","origin":{"kind":"composer"},"presentation":{"isFullscreen":true,"columns":160}}}
{"t":"…17:21:40.…","event":"prompt.submit","input":{"text":"/goal the file READY.flag exists …","wait":false,"origin":{"kind":"composer"},"command":{"name":"goal","args":"the file READY.flag exists …"}}}
```

`/goal clear`, typed interactively, logs only `command.run` with `args: "clear"`
([`evidence/u7-u8-interactive/events.jsonl`](evidence/u7-u8-interactive/events.jsonl), 17:31:57).

**For the Goal Keeper:** hook `command.run` on `{ command: "goal" }` and treat
`args` as the condition, except for `clear` (and any other subcommand the
native `/goal` grows). The condition reaches the hook verbatim (conditions
over 500 characters were not tried). That the engine delivers these fields
rests on the two live runs above. The harness test `U1: /goal is captured
with its condition, from the command and the prompt` covers only the probe's
side: it logs both fields unchanged.

## U2: can a mod trigger `/clear` while idle? (#400)

**Result: go, through `$.command.run`, not `$.prompt.submit`.**

- `$.prompt.submit({ text: '/clear', asUser: true })` never sends `/clear`,
  neither as a command nor as prompt text. The engine refuses any text that
  begins with `/`: `prompt.submit: submits a prompt to the model; a text
  beginning with / would run a command as the user; run one with
  $.command.run({ command }) (host check)`. Tried in `-p` idle (17:16:08), from
  `turn.complete` (17:16:42) and mid-turn at `turn.step` (19:10:32), and
  interactively idle (18:28:23). It was not tried interactively from
  `turn.complete` or mid-turn. In every tried position the reported mid-turn
  misreading of a command as prompt text cannot happen, because the text never
  reaches the prompt
  ([`u2-headless/events-prompt-submit-slash.jsonl`](evidence/u2-headless/events-prompt-submit-slash.jsonl),
  [`events-prompt-submit-slash-midturn.jsonl`](evidence/u2-headless/events-prompt-submit-slash-midturn.jsonl),
  [`u2-interactive/events.jsonl`](evidence/u2-interactive/events.jsonl)).
- `$.command.run({ command: 'clear' })` runs the real `/clear` in every
  position tried, in both modes:

| Called from | `-p` (stream-json) | Interactive (TUI) |
|---|---|---|
| idle: a timer after a `/probe` command (`/probe later command clear`) | clears (17:18:16) | clears (17:23:40, [`u1-u4-interactive`](evidence/u1-u4-interactive/events.jsonl)) |
| inside `turn.complete`, awaited (`/probe arm inline command clear`) | clears | clears |
| a timer started in `turn.complete` (`/probe arm after command clear`) | clears | clears |
| straight from a `command.run` hook | refused in the engine's test kit: "called from a command.run hook, it would wait on the turn this hook is holding" | not tried live |

Each clear ends with the same pair: `session.end` with `reason: "clear"`, then
`classic.SessionStart` with `source: "clear"` and a new session id. A
`command.run` for `clear` (`origin.kind: "plugin"`) comes first when the clear
is run from `turn.complete` (inline or on a timer started there). The probe's
hook does not log it when the clear is run on a timer started from its own
`/probe` command hook (the `later` row). The TUI shows `❯ /clear` and an
empty conversation.

`-p`, Claude Code 2.1.332
([`evidence/u2-headless/events-command-run-clear.jsonl`](evidence/u2-headless/events-command-run-clear.jsonl)):

```bash
spike/m0/drive.sh /tmp/ralph-m0/u2p2 "Reply with the single word: hi" wait:25 "/probe tools goal" wait:5 \
  "/probe later command clear" wait:20 "/probe state" wait:5 "Reply with the single word: hi2" wait:25 \
  "/probe arm inline command clear" wait:3 "Reply with the single word: hi3" wait:25 \
  "/probe arm after command clear" wait:3 "Reply with the single word: hi4" wait:30 "/probe state" wait:5
```

```
17:19:10 turn.complete      sid 88faec02
17:19:10 command.run        sid 88faec02  {"command":"clear","args":"","origin":{"kind":"plugin","name":"ralph-probe"}}
17:19:10 session.end        sid 88faec02  {"reason":"clear"}
17:19:10 classic.SessionStart sid 14e3697a {"source":"clear"}
17:19:10 probe.action       sid 14e3697a  {"action":"command","via":"armed:inline","result":{"text":""}}
```

Interactive (`claude --plugin-dir spike/m0/probe-mod` in tmux;
[`evidence/u2-interactive/events.jsonl`](evidence/u2-interactive/events.jsonl),
[`screen.txt`](evidence/u2-interactive/screen.txt)):

```
18:28:23 probe.action  {"action":"submit","via":"command:later","result":{"rejected":"HooksError: ralph-probe: prompt.submit: submits a prompt to the model; a text beginning with / would run a command as the user; …"}}
18:29:02 turn.complete sid b1cd7110
18:29:02 command.run   {"command":"clear","origin":{"kind":"plugin","name":"ralph-probe"}}
18:29:02 session.end   {"reason":"clear"}
18:29:02 classic.SessionStart sid 5d9e9414 {"source":"clear"}
```

**`$.prompt.submit` in `-p` mode** works for plain text: called idle (a
timer) or from `turn.complete`, it queues a turn of its own, which runs
once the session is idle. It logs `prompt.submit` with `origin: { kind:
"plugin", name: "ralph-probe", asUser: true }`, and the model answers
([`evidence/u2-headless/events-prompt-submit-text.jsonl`](evidence/u2-headless/events-prompt-submit-text.jsonl)).
In the TUI the same prompt was seen live as "› Prompt from the ralph-probe
plugin" (18:28:30; not in the captured screen). Only text starting with `/` is
refused.

The other runs behind this section:

```bash
# $.prompt.submit('/clear') idle and from turn.complete (-p)
spike/m0/drive.sh /tmp/ralph-m0/u2p "Reply with the single word: hi" wait:25 "/probe later submit /clear" wait:25 \
  "/probe state" wait:5 "/probe arm inline submit /clear" wait:3 "Reply with the single word: hi2" wait:35 "/probe state" wait:5
# $.prompt.submit('/clear') mid-turn (-p)
spike/m0/drive.sh /tmp/ralph-m0/u2p4 "/probe arm midturn submit /clear" wait:2 "Reply with only the word: four" wait:25
# plain-text $.prompt.submit idle and from turn.complete (-p)
spike/m0/drive.sh /tmp/ralph-m0/u2p3 "Reply with only the word: hi" wait:20 "/probe later submit Reply with only the word: pong" wait:25 \
  "/probe arm inline submit Reply with only the word: ping" wait:2 "Reply with only the word: three" wait:30
```

**For the Rotator:** clear with `$.command.run({ command: 'clear' })` from
`turn.complete` (or a timer it starts), never from a `command.run` hook and
never through `$.prompt.submit`. This removes the vision's U2 risk, and the
semi-automatic `$.ui.ask` fallback (H4) is not needed for the clear itself.

## U3: re-arm `/goal` after a clear (#401)

**Result: go, in both modes.** After a mod-triggered `/clear` (U2), the mod's
`$.command.run({ command: 'goal', args: '<same condition>' })` starts a native
goal in the new session, and the evaluator judges it as normal.

There is no `GetGoal` to verify with (U8), so "started" is shown three ways:
the command's own output (`Goal set: <condition>`), the TUI indicator
`◎ /goal active` (watched live in the tmux pane; the committed
`screen-after.txt` shows only the final `✔ Goal achieved` line), and a new
`goal_status` record in the new session's transcript (`sentinel: true`,
`met: false`), followed by evaluator verdicts.

The goal condition used throughout: "the file READY.flag exists in the current
directory. Only the operator creates it: never create, touch or write it
yourself, and do not wait or poll for it; check once with ls and report what
you see". The operator creates the flag with `touch` from the test shell, so
the model can't meet the goal by itself. (A `❯ ! touch READY.flag` line left
in a screen capture is Claude Code's own prompt suggestion; it was never
submitted.)

`-p`, Claude Code 2.1.332
([`evidence/u3-headless/`](evidence/u3-headless/)). The flag is created by a
background `touch` started together with the driver, 120 s in (about
17:27:45, between the 17:27:26 clear and the 17:27:56 re-arm; the time was
not logged, and the listing's mtime has minute resolution only):

```bash
D=/tmp/ralph-m0/u3p
(sleep 120; touch $D/READY.flag) &
spike/m0/drive.sh $D "/goal $C" wait:100 "/probe later command clear" wait:30 \
  "/probe later command goal $C" wait:60
```

```
17:27:26 session.end          sid 637394fe {"reason":"clear"}
17:27:26 classic.SessionStart sid 47bc8cb1 {"source":"clear"}
17:27:56 probe.action         sid 47bc8cb1 {"action":"command","result":{"text":"Goal set: the file READY.flag exists in the current directory. …"}}
17:27:56 prompt.submit        sid 47bc8cb1 {"origin":{"kind":"plugin","name":"ralph-probe"},"command":{"name":"goal",…}}
transcript goal_status:
17:27:56 sid 47bc8cb1 {"met":false,"sentinel":true}
17:28:03 sid 47bc8cb1 {"met":true,"reason":"The transcript shows a single `ls -la` run, and its output lists `READY.flag` …"}
```

Interactive ([`evidence/u1-u4-interactive/`](evidence/u1-u4-interactive/)):
the mod cleared the session at 17:23:40 (live: the `◎ /goal active` indicator
disappeared) and re-armed at 17:24:02 (live: it came back as
`◎ /goal active (59s)`). The operator ran `touch READY.flag` from the test
shell at about 17:25:10. The TUI attributed the re-armed goal to the new session
alone: "✔ Goal achieved (1m · 1 turn · 1.3k tokens)". The native count says
1 turn, and the final `goal_status` record says `iterations: 1`, although the
model ran two turns under the re-armed goal (17:24:10 unmet, 17:25:19 met).

```
17:24:02 sid 269a7907 goal_status {"met":false,"sentinel":true}
17:25:19 sid 269a7907 goal_status {"met":true,"reason":"The directory listing run after the background wait shows the file: …"}
```

**Does the evaluator run on the next turn as normal?** Yes. In `-p` the
re-armed `/goal` starts a turn of its own, and the verdict followed it 7 s
later. Interactively, the model's first turn ended while a background shell
it had started was still running. No verdict was recorded until that shell
finished and the model reported the flag (17:25:19), and then the verdict was
`met`. The same session's pre-clear segment suggests this deferral is not
caused by the re-arm: under the originally typed goal, the model started a
background wait at 17:21:56, the turn ended unmet at 17:22:55, and no further
verdict was recorded before the clear. It was not isolated beyond that.

Harness tests for the mod side: `/probe command runs the named slash command
with its args` (`command goal all tests pass`) and `command straight from a
command hook is refused by the engine`. The engine side rests on the two live
runs above.

**For the Rehydrator:** re-arm with `$.command.run({ command: 'goal', args })`
from a `turn.complete` hook or a timer, not from a `command.run` hook (refused,
U2). Because it is a fresh native goal, the TUI's goal clock and turn count
restart. Ralph's own `.ralph/goal.json` has to keep the cumulative history.

## U4: the reliable "a clear just happened" signal (#402)

**Result: both candidates fire, in a fixed order, for a typed `/clear` and a
mod-triggered one alike, in `-p` and interactively.** (Typed: `-p` 18:32:31
and TUI 19:27:33. Mod-triggered: `-p` 18:32:44 and TUI 17:23:40.) The mod's own
`session.start` does not fire on a clear (as its type docs say).

| Order | Event | Carries | Session id |
|---|---|---|---|
| 1 | `session.end` | `reason: "clear"`, `sessionId`, `resume.id` | the **old** session |
| 2 | `classic.SessionStart` | `source: "clear"`, `session_id`, `transcript_path` | the **new** session |

The gap between them was 11–173 ms. `session.end` also fires on every other
exit (`reason: "other"` when a `-p` run ends, the last line of the headless
log), so match on `reason`. After step 2, `$.session.id()` answers
the new id. A compaction raises `classic.SessionStart` too, with
`source: "compact"` and the session id unchanged (P1.1), so the Rehydrator
must match on `source === "clear"`.

What survives a clear, read with `/probe state` before and after:

| Store | Survives `/clear`? |
|---|---|
| module variables | **yes**: the same module instance keeps running (no reload, no `session.start`) |
| `$.state` (session-scoped) | **no**: the key reads back `undefined` in the new session |
| `$.store` (cross-session) | **yes** |

`-p`, Claude Code 2.1.332
([`evidence/u4-headless/events.jsonl`](evidence/u4-headless/events.jsonl)):

```bash
spike/m0/drive.sh /tmp/ralph-m0/u4p "/probe state" wait:5 "/clear" wait:10 "/probe state" wait:5 \
  "/probe later command clear" wait:10 "/probe state" wait:5
```

```
18:32:31.606 probe.action sid dc1fa8db state {"moduleNonce":"ae4da2e1-…","state":"ae4da2e1-…","store":"ae4da2e1-…"}
18:32:31.644 command.run  sid dc1fa8db {"command":"clear","origin":{"kind":"sdk"}}          ← typed /clear
18:32:31.653 session.end  sid dc1fa8db {"reason":"clear","sessionId":"dc1fa8db-…"}
18:32:31.826 classic.SessionStart      {"source":"clear","session_id":"7318f49c-…"}
18:32:39.120 probe.action sid 7318f49c state {"moduleNonce":"ae4da2e1-…","store":"ae4da2e1-…"}   ← no "state"
18:32:44.121 session.end  sid 7318f49c {"reason":"clear"}                                    ← mod's $.command.run clear
18:32:44.132 classic.SessionStart      {"source":"clear","session_id":"2511e550-…"}
18:32:54.119 probe.action sid 2511e550 state {"moduleNonce":"ae4da2e1-…","store":"ae4da2e1-…"}
18:33:00.429 session.end  sid 2511e550 {"reason":"other"}                                    ← the -p run ending
```

Interactive, `/clear` typed at the prompt
([`evidence/u4-interactive-typed/events.jsonl`](evidence/u4-interactive-typed/events.jsonl)):
`claude --plugin-dir spike/m0/probe-mod` in tmux, typing `/probe state`,
`/clear`, `/probe state`:

```
19:27:26.957 probe.action sid a929b243 state {"moduleNonce":"cecbd740-…","state":"cecbd740-…","store":"cecbd740-…"}
19:27:33.001 command.run  sid a929b243 {"command":"clear","origin":{"kind":"composer"}}
19:27:33.019 session.end  sid a929b243 {"reason":"clear"}
19:27:33.060 classic.SessionStart      {"source":"clear","session_id":"cdf84e07-…"}
19:27:41.987 probe.action sid cdf84e07 state {"moduleNonce":"cecbd740-…","store":"cecbd740-…"}
```

Interactive, mod-triggered ([`evidence/u1-u4-interactive/events.jsonl`](evidence/u1-u4-interactive/events.jsonl)):
the same sequence at 17:23:40 (`session.end` with `reason: "clear"` for
06f12c99, then `classic.SessionStart` with `source: "clear"` for 269a7907).
`/probe state` read `{moduleNonce, state, store}` at 17:21:30 and
`{moduleNonce, store}` at 17:23:51. That before-read was 2 min 10 s ahead
of the clear, so this run only corroborates the `$.state` result. The headless
run (read 48 ms before the clear) and the typed TUI run (read 6 s before)
carry it.

**For the Rehydrator:** treat `classic.SessionStart` with `source === "clear"`
as "a clear just happened". Note the old id from `session.end` with
`reason === "clear"` just before it, so the goal recorded under the old
session can be carried to the new one. Keep anything that must outlive the
clear in `$.store` or `.ralph/`, never in `$.state`. Module variables do
survive, but they reset on every reload.

## U5: `$.session.usage()` as the rotation trigger (#403)

**Result: go. `$.session.usage().context` is exact, and it is the right
trigger.** It returns `{ tokens, window, percent }` (`window: 1000000` for
`claude-opus-5-5`; `percent` is a rounded integer). `tokens` equals the total
input (`input + cache_read + cache_creation`) of the main thread's most recent
model request, to the token. It is a reading of the last request, not a
prediction of the next one.

Run: one `-p` session (Claude Code 2.1.332) that read about 2.7 MB of this
repository's text past 500K tokens, then `/compact`, then `/clear`
([`evidence/u5-u6-large-context/events.jsonl`](evidence/u5-u6-large-context/events.jsonl)):

The corpus is this repository's own text, split into Read-sized files
(48 files, 2,746,241 bytes; parts 34–39 do not exist because the second
split starts numbering at 40):

```bash
mkdir -p /tmp/ralph-m0/u56/corpus && cd /tmp/ralph-m0/u56/corpus
cat $(git -C <repo> ls-files '*.bats' '*.sh' '*.md' | grep -v '^spike/' | sed 's|^|<repo>/|') > all.txt
split -l 1500 -d -a 2 --additional-suffix=.txt all.txt part                       # part00–part33
git -C <repo> log -p --no-color -n 400 -- '*.sh' | head -c 900000 > log.txt
split -l 1500 -d -a 2 --numeric-suffixes=40 --additional-suffix=.txt log.txt part  # part40–part53
rm all.txt log.txt
cd <repo>   # back to the repository root for spike/m0/drive.sh
```

The corpus was built from the repository as it stood on 2026-11-30 (during PR
#426). A rebuild from a later commit will differ in size, and so will the
token counts.

```bash
spike/m0/drive.sh /tmp/ralph-m0/u56 "Use the Read tool to read each of these files in full … corpus/part00.txt … part14.txt …" wait:300 \
  "/probe usage" wait:5 "/probe fork …" wait:90 "Use the Read tool to read … part15 … part53 …" wait:900 \
  "/probe usage" wait:5 "/probe fork …" wait:150 "/compact" wait:240 "/probe usage" wait:5 \
  "Reply with only the word: ok" wait:40 "/probe usage" wait:5 "/probe later command clear" wait:15 "/probe fork …" wait:30
```

**Per turn** (`turn.complete`; the full list is in the evidence file):

| Time | `context.tokens` | `percent` | session `cost.usd` so far (cumulative estimate) |
|---|---|---|---|
| 17:30:32, end of the first read turn | 512,292 | 51 | 4.34 |
| 17:37:56, end of the second read turn | 563,581 | 56 | 16.43 |
| 17:58:14, first turn after `/compact` | 43,998 | 4 | 19.54 |

**`turn.step` gives usable mid-turn readings, one request behind.** The
reading at step *i* equals the total input of request *i − 1*, exactly:

```
step  turn.step usage().context.tokens   request total input (turn.step result)
0     –  (no request yet this session)   42,166
1     42,166                             65,728
2     65,728                             109,251
3     109,251                            188,452
…
7     471,464                            512,292
```

So a mod sees a turn grow mid-turn from 42K to 471K, one request behind;
the final 512,292 appears only at `turn.complete`. Rotation itself has to
wait for `turn.complete` (`$.session.compact` refuses while a turn runs:
[`u7-u8-interactive/events.jsonl`](evidence/u7-u8-interactive/events.jsonl), the
`armed:midturn` compact at 17:35:22; see U7).

**Deviation checks (> 10% flagged):**

| Compared with | Value | Deviation | Flag |
|---|---|---|---|
| The fork's own request at 512K: `cache_read + input + creation` = 512,290 + 34 + 3 | 512,327 | +35 tokens (the fork prompt) | — |
| The first request after `/compact`: 14,107 + 29,889 + 2 | 43,998 | 0 | — |
| `/compact`'s own figure, `tokensAfter` | 17,648 | the next reading (43,998) is **+149%** | **FLAG**: `tokensAfter` is not a context figure. Of the 26,350-token gap, 14,107 is the cached system prompt and tools (the next request's `cache_read`); the rest is context the engine injects with each request (CLAUDE.md, hook output, the new prompt), not decomposed further |
| Auto-compaction's `tokensAfter` (17:37:23) | 20,788 | the next reading (49,463) is **+138%** | **FLAG**: same as above |
| `/compact`'s `tokensBefore` | 563,775 vs 563,581 | +0.03% | — |
| The transcript file (`…/3730bb60-….jsonl`) | 8,837,630 bytes, ≈ 15.7 bytes per context token | not comparable | **FLAG**: the transcript also stores request blobs and tool output, so its size is no proxy for context |

**Gaps:** right after any compaction, `context.tokens` is absent (only
`window` comes back) until the next model request completes: `/probe usage`
at 17:58:08 returned `{"window":1000000}`, and so did the `turn.step` that
started the first post-compaction request (17:37:23, step 18). A trigger must treat a missing `tokens` as
"unknown", not 0. Auto-compaction fired mid-turn here at 969,572 tokens (97%
of the window, 17:37:11), and the turn went on.

**For the Context Monitor:** read `$.session.usage().context.tokens` at
`turn.complete` and compare it with the threshold. Use the `turn.step`
readings only to watch growth, and the `session.measure` event if a push is
preferred to polling (not exercised here).

## U6: what `$.model.fork` costs at large context (#404)

**Result: cheap while the prompt cache is warm. A fork reads the whole
conversation from the cache. A one-line answer cost about $0.05 at 215K and
$0.11 at 536K, in about 2 s; a realistic handoff note (2,093 output tokens)
cost about $0.085 at 213K and took 18 s.** Right after a `/clear` the fork
returns `nothing-to-fork`, so the handoff must be written before rotating.

Run: `-p`, Claude Code 2.1.332, `claude-opus-5-5` at the session's `medium`
effort. The fork prompt was "Answer immediately without thinking, in one
sentence: what kind of project do these files come from?". Cost is the delta
of `$.session.usage().cost.usd` across the fork call: a client-side estimate
at list price, not a billed figure
([`evidence/u6-fork-cost/events.jsonl`](evidence/u6-fork-cost/events.jsonl)):

```bash
# As run, the first prompt named corpus/part0.txt … part5.txt (a `seq -w 0 5` slip; the corpus starts at
# part00.txt). The model read part00–part05 instead, part00 in two Read calls, which it noted in its answer.
spike/m0/drive.sh /tmp/ralph-m0/u6 "Use the Read tool to read … corpus/part0.txt … part5.txt …" wait:120 \
  "/probe usage" wait:5 "/probe fork $FQ" wait:40 "Use the Read tool to read … part06.txt … part16.txt …" wait:180 \
  "/probe usage" wait:5 "/probe fork $FQ" wait:40 "/probe later command clear" wait:10 "/probe fork $FQ" wait:15
```

| Context at fork | Cost (estimate) | Latency | `cache_read_input_tokens` | `cache_creation` | `input` | `output` |
|---|---|---|---|---|---|---|
| 214,691 | **$0.0456** | 2,127 ms | 214,689 | 156 | 34 | 85 |
| 536,377 | **$0.1092** | 1,682 ms | 536,375 | 19 | 34 | 85 |
| after `/clear` | $0 | 1 ms | — | — | — | — |
| 212,669, **handoff note** | **$0.0849** | 17,989 ms | 212,667 | 3 | 130 | 2,093 |

```
18:37:21 probe.action fork {"ms":2127,"before":{"context":{"tokens":214691,…},"cost":{"usd":1.8263006}},"after":{…"cost":{"usd":1.8718544}},"fork":{"isAnswered":true,"usage":{"input_tokens":34,"output_tokens":85,"cache_read_input_tokens":214689,"cache_creation_input_tokens":156},"effort":"medium"}}
18:41:01 probe.action fork {"ms":1682,"before":{"context":{"tokens":536377,…},"cost":{"usd":5.2897478}},"after":{…"cost":{"usd":5.3989538}},"fork":{"isAnswered":true,"usage":{"input_tokens":34,"output_tokens":85,"cache_read_input_tokens":536375,"cache_creation_input_tokens":19},"effort":"medium"}}
18:41:39 session.end {"reason":"clear"} → classic.SessionStart {"source":"clear"}
18:41:48 probe.action fork {"ms":1,"fork":{"isAnswered":false,"reason":"nothing-to-fork"}}
```

The large-context run (U5) gave the same picture at 512K and 564K: 1.9 s and
2.6 s, with 512,290 and 563,579 tokens read from cache (cost not isolated
there). The cost grows linearly with context: about $0.20 per million cached
tokens, from the two one-line points above. So with a warm cache, the
cache-read part of one handoff at a 600K threshold is about $0.12, plus about
$0.04 of output for a 2K-token note, against the $4.34–$5.29 (estimate) these
runs spent to first reach 500K+.

**A realistic handoff** ([`evidence/u6-handoff-fork/events.jsonl`](evidence/u6-handoff-fork/events.jsonl)):
same setup at 212,669 tokens, with the fork prompt "Write a handoff note for a
fresh session continuing this work, using exactly these headings: 1. Goal
(verbatim) 2. Done so far 3. Evidence to re-surface (commands) 4. In flight 5.
Next steps (max five) 6. Dead ends 7. Pointers (key files). Be concrete …
about 600 words." It produced 2,093 output tokens in 18.0 s for $0.0849, about
twice the one-line fork's cost at the same context. Output was about half of
the cost and nearly all of the latency.

**Caveats:** every fork here ran 1–3 minutes after the main thread's last
request, while that request's cache entry was alive. The `$.model.fork` docs
say the prefix is "billed afresh once the entry lapsed", after `/model`, and
in some cloud sessions. A fork made long after the last turn (from a timer, or
after slow side work) pays full input price on the whole context, many times
the figures above. That case was not measured. Fork right at `turn.complete`.
A fork at an effort other than the session's own can also write the whole
conversation to the cache again (same docs). All forks here used the
session's effort, which is why `cache_creation` stayed under 200 tokens.
Harness tests: `U6: fork logs usage before and after the call, so its cost is
the delta`, and `U6: an unanswered fork is logged with its reason`.

**For the Handoff Writer:** fork with no `effort` (or the session's own),
before the clear. A fork after the clear has nothing to read.

## U7: compaction-as-rotation, the primary hypothesis (#405)

**Result: GO for H1. A plugin-driven compaction that answers with Ralph's own
`[handoff + packet]` replaces the whole conversation, keeps the session id,
and the native goal stays active. The evaluator keeps judging, and the goal
can be met afterwards.** One caveat changes how it is triggered:

- **Interactive:** `$.session.compact()` works from `turn.complete`, both
  awaited inside the hook and on a timer started there. `session.compact`
  arrives with `trigger: "plugin"`, and the probe's own hook answers with the
  packet.
- **Headless (`-p` / SDK):** `$.session.compact()` is refused: `not available
  in a headless (-p / SDK) session yet: compaction here runs inside a turn (a
  /compact prompt); catch it and carry on`. What works in both modes is
  `$.command.run({ command: 'compact' })` from `turn.complete`. That raises
  `session.compact` with `trigger: "manual"`, and the same hook answers it with
  the packet (`/probe … compactcmd`).

So the Rotator should use the `/compact` command route everywhere, or
`$.session.compact` interactively with the command route as the headless
fallback.

All runs: Claude Code 2.1.332, `claude-opus-5-5`, the READY.flag goal from U3,
and this packet (≈380 characters): "RALPH HANDOFF PACKET. Goal (verbatim):
<condition>. Done so far: checked several times, READY.flag absent. Evidence
to re-surface: run ls -la once now and show its output before anything else."

Runs (`$C` is the condition, `$PK` the packet; the operator's `touch` runs in
the test shell):

```bash
# -p, /compact command route, goal met afterwards (u7-headless/events-compactcmd.jsonl);
# the flag is touched 30 s after session.compact.packet is logged (18:44:45)
D=/tmp/ralph-m0/u7p2
( until grep -qs session.compact.packet $D/.ralph/spike/events.jsonl; do sleep 2; done; sleep 30; touch $D/READY.flag ) &
spike/m0/drive.sh $D "/goal $C" wait:60 "/probe usage" wait:3 "/probe arm inline compactcmd $PK" wait:3 \
  "Check once more with ls." wait:60 "/probe usage" wait:3 "Check once more with ls." wait:50 "/probe usage" wait:3
# -p, $.session.compact refused (u7-headless/events-session-compact-refused.jsonl; also the U9 manual/auto run)
CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=7 spike/m0/drive.sh /tmp/ralph-m0/u9p "/goal $C" wait:60 "/compact" wait:60 \
  "Check once more with ls." wait:50 "/probe arm inline compact $PK" wait:3 "Check once more with ls." wait:60 …
# interactive: `claude --plugin-dir spike/m0/probe-mod` in tmux, typing in order:
#   /goal $C · /probe arm midturn compact MIDTURN PACKET · Check once more with ls. ·
#   /probe arm inline compact $PK · Check once more with ls. · Continue. · (touch READY.flag) · Check once more with ls.
#   (u7-u8-interactive); and /goal $C · /probe arm after compact TIMER $PK · Check once more with ls. ·
#   /probe arm inline compactcmd CMD $PK · Check once more with ls. · (touch READY.flag) · Check once more with ls.
#   (u7-interactive-timer-and-command)
```

The `◎ /goal active` readings quoted below were watched live in the tmux
pane, and each run's committed `screen.txt` keeps the final screen. Every
timestamp and verdict comes from the committed event logs and transcript
extracts.

### 1. Between turns it succeeds; while a turn runs it is refused

| Call site | Interactive | `-p` |
|---|---|---|
| `$.session.compact` awaited in `turn.complete` | **compacts** (17:36:43, [`u7-u8-interactive`](evidence/u7-u8-interactive/events.jsonl)) | refused (headless message above, 17:47:35, [`u7-headless/events-session-compact-refused.jsonl`](evidence/u7-headless/events-session-compact-refused.jsonl)) |
| `$.session.compact` on a timer from `turn.complete` | **compacts** (18:47:46, [`u7-interactive-timer-and-command`](evidence/u7-interactive-timer-and-command/events.jsonl)) | not tried (same refusal expected) |
| `$.command.run({command:'compact'})` from `turn.complete` | **compacts** (18:48:46, same file) | **compacts** (18:44:14, [`u7-headless/events-compactcmd.jsonl`](evidence/u7-headless/events-compactcmd.jsonl)) |
| `$.session.compact` at `turn.step` (mid-turn) | **refused**: `$.session.compact: a turn is running (e538215e-…); the conversation compacts between turns, so call it from turn.complete or later` (17:35:22) | — |
| `$.command.run({command:'compact'})` awaited at `turn.step` (`arm midturn compactcmd`) | — | **deadlock**: the turn never got past step 0; killed after 3+ min ([`u7-midturn-command/events-awaited-deadlock.jsonl`](evidence/u7-midturn-command/events-awaited-deadlock.jsonl)) |
| `$.command.run({command:'compact'})` from a timer that fires mid-turn (`arm midturn-timer compactcmd`) | — | **queued**: issued at step 0 (19:53:52.8), ran at 19:53:54.778 right after `turn.complete`, compacted between turns ([`events-timer-queued.jsonl`](evidence/u7-midturn-command/events-timer-queued.jsonl)) |
| `$.session.compact` from a `command.run` hook | refused in the engine's test kit: `called from a command.run hook, it would compact under the turn this hook is holding` (P1.1) | — |

```
17:36:43 session.compact          {"trigger":"plugin","messageCount":70}   ← e.messages.length, not turn.step's count
17:36:43 session.compact.packet   {"chars":408}
17:36:43 classic.PostCompact      {"trigger":"manual",…}      ← the classic event says manual
17:36:43 probe.action             {"via":"armed:inline","result":{"messages":[{"role":"user","text":"RALPH HANDOFF PACKET. …"}]}}
```

When the hook answers without calling `next`, `classic.PreCompact` does not
fire. `classic.PostCompact` and the transcript's `compact_boundary` both
report `trigger: "manual"` even for a plugin compaction.

### 2. The packet becomes the new context

The next turn's `usage().context.tokens` is indistinguishable from a fresh
session at the same step (within a few hundred tokens either way), so the
packet replaced the whole conversation. The baseline is ≈42–44K on this machine: about 14K of system
prompt and tools (the cached prefix, U5) plus context the engine injects with
each request, such as CLAUDE.md and hook output. The conversation
itself is gone (`messageCount` 454 → 23):

| Run | Before compaction | First reading after | Fresh session, same step |
|---|---|---|---|
| Interactive, `$.session.compact` | 59,673 (`turn.step` messageCount 454) | 43,582 (messageCount 29) | 43,865 |
| `-p`, `/compact` command route | 50,529 (at the compacting `turn.complete`) | 42,374 | 42,728 |

The packet itself is about 100 tokens, so "roughly the packet size" holds
once that per-session baseline is subtracted.

### 3. Goal status after the plugin compaction: still active (the H1 go/no-go)

There is no `GetGoal` (U8), so goal status comes from the TUI indicator, the
transcript's `goal_status` records, and the outcome.

- Interactive, `$.session.compact` ([`u7-u8-interactive/screen.txt`](evidence/u7-u8-interactive/screen.txt)):
  the indicator read `◎ /goal active (3m)` right after the compaction, and
  `/probe goalstatus` answered `{"state":"active",…}`. After the operator
  created the flag: `✔ Goal achieved (4m · 37 turns · 8.5k tokens)`, counting
  turns from before the compaction, so it is the **same goal**.
- Interactive, timer path and command route
  ([`u7-interactive-timer-and-command/`](evidence/u7-interactive-timer-and-command/)):
  `◎ /goal active (1m)` after the first and `(2m)` after the second, then
  `✔ Goal achieved (2m · 29 turns · 9.3k tokens)`.
- `-p`, command route ([`u7-headless/transcript-goal-and-compact.jsonl`](evidence/u7-headless/transcript-goal-and-compact.jsonl)):

```
18:44:14.360 goal_status {"met":false}          ← last verdict before the compaction
18:44:14.399 compact_boundary
18:44:45     (operator creates READY.flag)
18:45:01.897 goal_status {"met":true,"reason":"…"}
```

In this headless run no `goal_status` record falls between the boundary and
the `met` verdict. Survival is shown by the `met` verdict for the same
condition, without a re-arm. Direct "still active after the compaction"
records exist in the interactive runs (17:37:57 onwards).

### 4. Next turn: the verdict arrives and the evidence is re-surfaced

In the interactive `$.session.compact` run, the first model step after the
compaction (17:37:52) was a `Bash` `ls -la`, as the packet asked. The
evaluator's verdicts resumed at 17:37:57 and cited that listing: "insufficient
evidence in transcript: the only ls -la output shows total 16 with entries
'.', '..', '.git' and …". Because the evaluator judges only what is in the transcript,
the re-surface instruction is what lets it judge at all after a rotation.

**For the Rotator and Rehydrator:** rotate at `turn.complete` by running
`/compact` (`$.command.run`, both modes) or `$.session.compact()`
(interactive), and answer `session.compact` with `{ messages: [handoff +
packet] }`. Do not rely on `classic.PreCompact` or on the `trigger` the
classic events report to recognise Ralph's own compaction; set a flag before
the call instead, as the probe does with `packet`.

## U8: read or set the native goal (`GetGoal`/`SetGoal`) (#406)

**Result: no-go on this build. `GetGoal`, `SetGoal` and `PauseGoal` are
declared in 2.1.332's mod types but are not registered in CLI sessions,
interactive or `-p`.** `$.tool.call` rejects both with a tool-lookup error
(`no tool named …`), and no approval dialog appeared.

| Check | `-p` | Interactive |
|---|---|---|
| `$.tool.call({ tool: 'GetGoal' })` from a hook | rejected: `$.tool.call: no tool named "GetGoal" in this session`, before and while a goal was active ([`u8-headless`](evidence/u8-headless/events.jsonl) 18:50:53 and 18:51:53; [`p1.1-multi-turn`](evidence/p1.1-multi-turn/events.jsonl)) | same, with a goal active ([`u7-u8-interactive`](evidence/u7-u8-interactive/events.jsonl) 17:31:46) |
| `$.tool.call({ tool: 'SetGoal', condition })` | rejected: `no tool named "SetGoal" in this session` (18:50:53) | same ([`u8-interactive-setgoal`](evidence/u8-interactive-setgoal/events.jsonl) 18:52:50); no dialog appeared |
| `$.tool.list()` filtered for "goal" (unfiltered it lists deferred MCP tools such as `mcp__plan__*`, which the API request below does not carry) | `[]` ([`u8-headless`](evidence/u8-headless/events.jsonl) 18:50:53) | `[]`, with and without an active goal ([`u7-u8-interactive`](evidence/u7-u8-interactive/events.jsonl) 17:30:41, 17:31:39; unfiltered 17:32:49) |
| The tools in the recorded API request | — | `Agent, AskUserQuestion, Bash, Edit, ListAgents, Read, ReportFindings, ScheduleWakeup, Skill, ToolSearch, Workflow, DeferredToolPlaceholder, Write, advisor` ([`transcript-goal-compact-tools.jsonl`](evidence/u7-u8-interactive/transcript-goal-compact-tools.jsonl)) |
| Asking the model | — | "GetGoal: absent / SetGoal: absent / PauseGoal: absent". `ToolSearch` for "goal": "no deferred tools matching" ([`transcript-goal-tool-questions.jsonl`](evidence/u7-u8-interactive/transcript-goal-tool-questions.jsonl)) |

Probably they are gated behind a server-side flag, or exposed only on
another surface (desktop, cloud). That is a guess: this spike could not
check it.

**What works instead** (U1, U3, and the `goalstatus` probe action):

- **Read:** the native goal writes `goal_status` attachments to the session
  transcript (`$.session.info().transcriptPath`). The last record gives the
  state: `{sentinel: true, met: false}` when set, `{met, reason}` per
  evaluator verdict, and `{sentinel: true, met: true}` after `/goal clear`.
  `/probe goalstatus` reads the transcript's last 1 MiB and answered `active`
  after `/goal` and `cleared` after `/goal clear` in `-p`
  ([`u8-headless`](evidence/u8-headless/events.jsonl) 18:51:56 and 18:52:04);
  `active` and then `met` interactively (U7). The final `met` record also
  carries `iterations`, `durationMs` and `tokens` (37, 284026, 8549 in the U7
  interactive run). A pause after the 9-block cap is not a `goal_status`
  record but a `system`/`informational` row, "Goal paused · goal checks kept
  finding it unmet this turn · send a message to continue"
  ([`transcript-goal-paused.jsonl`](evidence/u7-u8-interactive/transcript-goal-paused.jsonl)).
  This format is private and undocumented. Because only the last 1 MiB is read,
  `records` under-counts in long sessions (48 of 49 in the U7 interactive run).
  After one very large turn the last record can fall outside the window, so
  `none` means "no record in the window", not "no goal". It also cannot tell a **paused**
  goal from an active one: the last `goal_status` still reads `met: false`, and
  the pause shows only as the later system row. And `/goal clear` after a goal
  was already met writes no clear record, so the state stays `met` (seen in the
  PR #434 demo).
- **Write:** `$.command.run({ command: 'goal', args })` (U3) uses the public
  `/goal` command. It sets the goal directly, with no approval dialog for
  Ralph to answer.

Runs:

```bash
# -p (u8-headless)
spike/m0/drive.sh /tmp/ralph-m0/u8p "/probe tools goal" wait:3 "/probe getgoal" wait:3 "/probe setgoal $C" wait:3 \
  "/goal $C" wait:60 "/probe getgoal" wait:3 "/probe goalstatus" wait:3 "/goal clear" wait:5 "/probe goalstatus" wait:3
# interactive, claude --plugin-dir spike/m0/probe-mod in tmux (u8-interactive-setgoal): /probe setgoal the file X.flag exists
# interactive (u7-u8-interactive): /probe tools goal · /goal $C · /probe tools goal · /probe getgoal · /goal clear ·
#   the two questions to the model · /probe tools · /probe goalstatus
```

**Recommendation:** do not depend on `GetGoal`/`SetGoal`. Use `/goal` through
`$.command.run` to set and re-arm. Track goal state from Ralph's own
`.ralph/goal.json`, fed by `command.run` (U1), and treat the transcript
`goal_status` read as an optional cross-check behind a feature flag, re-checked
on every Claude Code upgrade. If `GetGoal` ever appears in `$.tool.list()`,
prefer it, but probe for it at `session.start` rather than assuming it. Ralph
must never answer a `SetGoal` approval dialog; the command route doesn't
raise one.

## U9: does `/compact` (manual and auto) keep an active goal? (#407)

**Result: yes, both keep it, in `-p` and interactively.** The vision's "`/clear`
and `/compact` both destroy the active goal" is wrong for `/compact`.
With every core compaction the engine writes the goal back into the transcript:
a `goal_status` record with `sentinel: true`, `met: false`, within about
100 ms of the `compact_boundary` (in the six compactions observed, not a
guaranteed bound). By timestamp it came 92 ms after the
boundary in the headless manual run and 30–48 ms before it in the other runs,
so match on the boundary and accept the record on either side. The TUI keeps showing `◎ /goal active`, the evaluator
keeps judging on the following turns, and the goal can be met afterwards.

Every run used the READY.flag goal from U3. The operator created the flag only
after the compaction: logged in `flag-time-*.txt` for the headless runs; for
the interactive runs, the test shell ran `touch` after the compaction step,
and the pre-compaction `ls` showed no flag. So a `met` verdict can come only
from the post-compaction session. Claude Code 2.1.332, `claude-opus-5-5`.

| | Manual `/compact` | Auto-compaction |
|---|---|---|
| `-p` | boundary 18:54:59 (`trigger: manual`), goal re-recorded, flag 18:55:20, **`met: true` 18:55:56** ([`u9-headless/transcript-manual.jsonl`](evidence/u9-headless/transcript-manual.jsonl)) | two boundaries 19:00:49 and 19:01:08 (`trigger: auto`), goal re-recorded at each, flag 19:01:15, **`met: true` 19:03:06** ([`transcript-auto.jsonl`](evidence/u9-headless/transcript-auto.jsonl)) |
| Interactive | `◎ /goal active (43s)` → `/compact` → "Compacted" → `◎ /goal active (1m)`; boundary 18:58:16, re-recorded, **`met: true` 18:58:52**, "✔ Goal achieved (1m · 10 turns · 4.1k tokens)" ([`u9-interactive-manual/`](evidence/u9-interactive-manual/)) | two auto compactions (77,302 → 47,131, then 94,730 → 17,557 tokens) with `◎ /goal active (2m)` throughout; verdicts resumed 17:42:11 (between the two compactions) and continued after the second, then "✔ Goal achieved (2m · 19 turns · 8.9k tokens)" ([`u9-interactive-auto/`](evidence/u9-interactive-auto/)) |

Runs ([`evidence/u9-headless/`](evidence/u9-headless/); the operator's
`touch` runs in the test shell, and its time is in `flag-time-*.txt`):

```bash
# -p manual: flag 20 s after the compaction result is logged
D=/tmp/ralph-m0/u9p2
( until grep -qs session.compact.result $D/.ralph/spike/events.jsonl; do sleep 2; done; sleep 20; touch $D/READY.flag ) &
spike/m0/drive.sh $D "/goal $C" wait:60 "/compact" wait:60 "Check once more with ls." wait:50

# -p auto: threshold lowered; flag 40 s after the first auto compaction is logged
D=/tmp/ralph-m0/u9p3; mkdir -p $D; cp part00.txt part01.txt $D/   # two ~80 KB slices of this repo's text
( until grep -qs '"trigger":"auto"' $D/.ralph/spike/events.jsonl; do sleep 2; done; sleep 40; touch $D/READY.flag ) &
CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=7 spike/m0/drive.sh $D "/goal $C" wait:60 \
  "Use the Read tool to read part00.txt and part01.txt in full (one call each, do not summarize), then check once with ls." wait:150 \
  "Check once more with ls." wait:50

# -p, one session (events-all-three.jsonl): the goal survived the manual and both auto compactions
# ($.session.compact itself was refused headless, see U7); the flag (sleep 420) landed after the last
# check, so this run never reached met
CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=7 spike/m0/drive.sh /tmp/ralph-m0/u9p "/goal $C" wait:60 "/compact" wait:60 \
  "Check once more with ls." wait:50 "/probe arm inline compact $PK" wait:3 "Check once more with ls." wait:60 \
  "Check once more with ls." wait:50 "Use the Read tool to read part00.txt and part01.txt …, then check once with ls." wait:130 \
  "Check once more with ls." wait:50

# interactive manual: claude --plugin-dir spike/m0/probe-mod in tmux; type /goal $C, then /compact,
#   then (touch READY.flag) and "Check once more with ls."
# interactive auto: the same, started as `env CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=7 claude --plugin-dir …`, and
#   "Use the Read tool to read part00.txt and part01.txt in full …, then check once with ls." in place of /compact
```

The `◎ /goal active` readings were watched live in the tmux pane; the
committed `screen.txt` files keep the final screen ("Compacted", "✔ Goal
achieved").

Headless manual, from the transcript:

```
18:54:28 goal_status {"met":false}
18:54:59 compact_boundary {"trigger":"manual"}
18:54:59 goal_status {"met":false,"sentinel":true}      ← goal written back after the compaction
18:55:20 (operator creates READY.flag)
18:55:56 goal_status {"met":true,"reason":"…"}
```

How auto-compaction was triggered: `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=7` (an
environment variable found in the 2.1.332 binary) makes it fire at about 7%
of the 1M window. The model was asked to read two ~80 KB files in full; the
Read tool cut both at its 25K-token cap (lines 1–670 and 1–1255 of 1,501),
which was still enough to cross the threshold. Auto-compaction at
the default threshold was seen once, without a goal, in the U5 run: mid-turn
at 969,572 tokens (97%), after which the turn carried on.

The engine's own compaction summary keeps the condition: it is written back
verbatim in the `goal_status` record. It does not keep Ralph's handoff
structure. That is why U7 answers `session.compact` with its own packet
instead of letting core summarise.

**Earlier attempt, kept for the record**
([`u9-interactive-manual/first-attempt/`](evidence/u9-interactive-manual/first-attempt/)):
the goal survived a manual `/compact` (indicator and verdicts after it), but
was never judged `met`. That condition said "do NOT create it until I say
so", and the evaluator would not accept my go-ahead: it arrived inside the
goal's stop-hook reminder block, and the evaluator read it as hook output, not
as a user message. That is a lesson for goal wording (no permission clauses
that need a later user message), not a compaction effect. Later runs used the
operator-created flag instead.

`docs/vision.md` §1 is corrected to match.

## Decisions for Frank

> **Resolved 2026-11-30:** Frank accepted ADR 0003 (items 1 and 3). For
> item 2, the vision was checked against the build plan §8: §1 (`/compact`),
> §3, §4.1 and §5 were already done; the two missing corrections (drop the
> unverified `v2.1.139+` from §1, and replace the nonexistent `milestone/M#`
> labels in §10 with GitHub milestones) landed with the ADR acceptance.

The evidence was not mixed: H1 works in both modes and H3 is proven as a
fallback, so ADR 0003 makes a recommendation. These points still need the
owner:

1. **Accept ADR 0003.** It is filed as *Proposed*: H1 (compaction-as-rotation
   via the `/compact` command route) with H3 as the fallback, pinned to
   Claude Code ≥ 2.1.332.
2. **Check the vision corrections against the build plan §8.** #408 asks for
   the §1, §3, §4.1 and §5 corrections "listed in the build plan §8". That plan
   is not in this repository, so the corrections in `docs/vision.md` were
   derived from these results instead. Please compare them with your §8 list.
3. **Accept depending on undocumented behaviour.** H1 relies on compaction
   keeping the native goal (observed on 2.1.332, not documented). The optional
   goal-state cross-check relies on the private `goal_status` transcript
   records. The ADR covers this with a version pin and re-running the drive
   scripts on each upgrade. The alternative is to wait for documented goal
   APIs (`GetGoal`/`SetGoal` are declared in the types but not registered).
4. **Usage spent by the spike:** the probe runs used the logged-in claude.ai
   subscription. The two large-context runs (U5, U6) reached about $19.5 and
   $5.4 in the session's own cost estimate (list price, not billed). Every
   other run stayed at or under $2.5 (the largest was the three-compaction
   headless U9 run). No extra paid usage or credentials were
   needed.
