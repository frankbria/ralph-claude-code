// Ralph's Claude Code adapter: wires engine events to ralph-core, which is
// vendored into ../vendor (a hooks module may import only files inside its
// plugin folder; `npm run vendor` refreshes the copy).
import type { EngineInterface, Register } from 'claude-code'

import {
  appendEvent,
  carryGoalAcrossClear,
  goalFor,
  onGoalCommand,
  sessionKey,
  statusReport,
  type NativeGoal,
} from '../vendor/ralph-core/src/index.ts'
import { engineIO, readNativeGoal } from './io.ts'

const AGENT = 'claude-code'
const USAGE = 'usage: /ralph status'

// A /clear raises session.end (old id) then classic.SessionStart (new id),
// 11–173 ms apart (M0 U4). The old session's goal, as Ralph and its
// transcript see it, waits here for the start; a module variable survives a
// /clear (U4). One slot: a reload in between, or a second clear before the
// start, loses that re-arm (never re-arms the wrong goal).
let pendingClear: Promise<{ key: string; native: NativeGoal } | undefined> | undefined

// Re-arms the native goal in the new session. Run from a timer: $.command.run
// is refused or blocks inside some hooks (ADR 0003, H3 step 4).
async function rearm($: EngineInterface, key: string, condition: string) {
  const io = engineIO($)
  try {
    // The timer ran after the hook: another /clear may have moved the session
    // on, or a /goal clear (or a new goal) come first. The record is read last,
    // right before the run, to keep that window small.
    if (sessionKey(AGENT, await $.session.id()) !== key) return
    const goal = await goalFor(io, key)
    if (goal?.state !== 'active' || goal.condition !== condition) return
    await $.command.run({ command: 'goal', args: condition })
    // The goal is armed now; a lost log line must not read as a failed re-arm.
    await appendEvent(io, { event: 'rearmed', key, condition }).catch(() => undefined)
  } catch (err) {
    $.ui.toast(`ralph: could not re-arm the goal after /clear: ${String(err)}`)
    await appendEvent(io, { event: 'failed', key, during: 'rearm', reason: String(err) }).catch(() => undefined)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'ralph', description: 'Ralph, the /goal companion: show the goal it keeps', argumentHint: 'status' })
    return next(e)
  })

  // Goal Keeper: `command.run` carries the raw condition (M0 U1). Recorded
  // before the native /goal runs; a failure here never blocks it.
  on('command.run', { command: 'goal' }, async ($, e, next) => {
    const io = engineIO($)
    let key: string | undefined
    try {
      const sessionId = await $.session.id()
      key = sessionKey(AGENT, sessionId)
      await onGoalCommand(io, key, sessionId, e.args)
    } catch (err) {
      $.ui.toast(`ralph: could not record the goal: ${String(err)}`)
      await appendEvent(io, { event: 'failed', key, during: 'goal', reason: String(err) }).catch(() => undefined)
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      const key = sessionKey(AGENT, e.sessionId)
      // Awaited here, while $.session still answers for the old session (its
      // transcript); the start awaits the same promise should it come first.
      pendingClear = (async () => {
        const goal = await goalFor(engineIO($), key)
        // Only an active goal needs the transcript's word (1 MiB read).
        if (goal?.state !== 'active') return undefined
        return { key, native: await readNativeGoal($) }
      })().catch(() => undefined)
      await pendingClear
    }
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const io = engineIO($)
    // Whatever this start is, a pending clear is settled or dropped here.
    const pending = pendingClear
    pendingClear = undefined
    if (e.source === 'clear' && pending) {
      const ended = await pending
      if (ended) {
        const to = { key: sessionKey(AGENT, e.session_id), sessionId: e.session_id }
        try {
          const goal = await carryGoalAcrossClear(io, ended.key, to, ended.native)
          if (goal) $.clock.after(0, () => rearm($, to.key, goal.condition))
        } catch (err) {
          $.ui.toast(`ralph: could not restore the goal after /clear: ${String(err)}`)
          await appendEvent(io, { event: 'failed', key: to.key, during: 'clear', reason: String(err) }).catch(() => undefined)
        }
      }
    } else if (e.source === 'compact') {
      // The native goal survives compaction (M0 U9): only note that the record still holds.
      const key = sessionKey(AGENT, e.session_id)
      const goal = await goalFor(io, key)
      if (goal) await appendEvent(io, { event: 'compacted', key, state: goal.state }).catch(() => undefined)
    }
    return next(e)
  })

  on('command.run', { command: 'ralph' }, async ($, e) => {
    const sub = e.args.trim().split(/\s+/)[0] || 'status'
    if (sub !== 'status') return { text: `unknown subcommand "${sub}"\n${USAGE}` }
    const goal = await goalFor(engineIO($), sessionKey(AGENT, await $.session.id()))
    return { text: statusReport(goal) }
  })
}
