// Ralph's Claude Code adapter: wires engine events to ralph-core, which is
// vendored into ../vendor (a hooks module may import only files inside its
// plugin folder; `npm run vendor` refreshes the copy).
import type { Register } from 'claude-code'

import { appendEvent, goalFor, onGoalCommand, sessionKey, statusReport } from '../vendor/ralph-core/src/index.ts'
import { engineIO } from './io.ts'

const AGENT = 'claude-code'
const USAGE = 'usage: /ralph status'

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

  on('command.run', { command: 'ralph' }, async ($, e) => {
    const sub = e.args.trim().split(/\s+/)[0] || 'status'
    if (sub !== 'status') return { text: `unknown subcommand "${sub}"\n${USAGE}` }
    const goal = await goalFor(engineIO($), sessionKey(AGENT, await $.session.id()))
    return { text: statusReport(goal) }
  })
}
