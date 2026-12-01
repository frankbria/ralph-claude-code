// M0 probe: logs every event the Ralph /goal companion depends on, one JSON
// line each, to .ralph/spike/events.jsonl (relative to the session's cwd).
// `/probe <action> [arg]` runs a platform experiment now; `/probe arm <mode>
// <action> [arg]` runs it at the next main-thread turn (see ACTIONS below).
import type { EngineInterface, Register } from 'claude-code'

import type { ProbeNonce } from '../types'

type $ = EngineInterface

const LOG = '.ralph/spike/events.jsonl'
const NONCE = { plugin: 'ralph-probe', key: 'nonce' } as const

// U4: a module variable, compared with $.state and $.store after a /clear.
let moduleNonce: ProbeNonce = ''
// An experiment waiting for the next turn: 'inline' runs it awaited inside
// turn.complete, 'after' on a timer once the turn is over, 'midturn' at the
// first turn.step (a turn is running then).
let armed: { mode: string; action: string; arg: string } | undefined
// A packet the next session.compact answers with in place of core's summary (U7).
let packet: string | undefined
// shortcut: $.fs has no append, so each line is read-modify-write, serialised
// here; fine for spike-sized logs (< 4 MiB), not for a shipped mod.
let writes: Promise<unknown> = Promise.resolve()
// Lines that failed to land; reported on the next line that does, so a gap in
// the log is never mistaken for an event that did not fire.
let lost = 0

export const clip = (s: unknown, n = 400): string => {
  const t = typeof s === 'string' ? s : JSON.stringify(s) ?? ''
  return t.length > n ? `${t.slice(0, n)}…(+${t.length - n})` : t
}

function log($: $, event: string, data: Record<string, unknown> = {}) {
  writes = writes
    .then(async () => {
      const sessionId = await $.session.id().catch(() => null)
      const gap = lost > 0 ? { lostBefore: lost } : {}
      const line = `${JSON.stringify({ t: new Date().toISOString(), event, sessionId, ...gap, ...data })}\n`
      const prev = (await $.fs.exists(LOG)) ? await $.fs.read(LOG) : ''
      await $.fs.write(LOG, prev + line)
      lost = 0
    })
    .catch(() => {
      lost += 1
    })
  return writes
}

async function usage($: $) {
  try {
    const u = await $.session.usage()
    return { context: u.context, cost: u.cost }
  } catch (err) {
    return { error: String(err) }
  }
}

// U8 fallback for GetGoal: the native goal leaves `goal_status` attachments in
// the session transcript (set: sentinel+unmet; verdict: met+reason; /goal
// clear: sentinel+met). Reads the last 1 MiB only.
// shortcut: private transcript format, undocumented; re-check on every upgrade.
async function goalStatus($: $) {
  const { transcriptPath } = await $.session.info()
  const { size } = await $.fs.stat(transcriptPath)
  const offset = Math.max(0, size - 2 ** 20)
  const tail = await $.fs.read(transcriptPath, { offset, length: size - offset })
  const records = tail
    .split('\n')
    .filter(line => line.includes('"goal_status"'))
    .flatMap(line => {
      try {
        const row = JSON.parse(line) as { attachment?: { type?: string; met?: boolean; sentinel?: boolean; condition?: string; reason?: string } }
        return row.attachment?.type === 'goal_status' ? [row.attachment] : []
      } catch {
        return [] // the first line of a ranged read can be cut
      }
    })
  const last = records.at(-1)
  const state = !last ? 'none' : !last.met ? 'active' : last.sentinel ? 'cleared' : 'met'
  return { state, condition: last?.condition, lastReason: last?.reason, records: records.length }
}

// Each experiment logs its outcome as `probe.action`; errors are results here.
async function act($: $, action: string, arg: string, via: string) {
  const started = Date.now()
  let result: unknown
  try {
    switch (action) {
      case 'usage':
        result = await usage($)
        break
      case 'state': {
        const state = await $.state.get(NONCE)
        result = { moduleNonce, state: state.value, store: await $.store.get('nonce') }
        break
      }
      case 'getgoal':
        result = await $.tool.call({ tool: 'GetGoal' })
        break
      case 'setgoal':
        result = await $.tool.call({ tool: 'SetGoal', condition: arg })
        break
      case 'fork': {
        const before = await usage($)
        const r = await $.model.fork({ prompt: arg || 'Reply with the single word: ok' })
        // U6: the session's cost estimate counts an answered fork, so the delta is its cost.
        const after = await usage($)
        result = { before, after, fork: r.isAnswered ? { ...r, text: clip(r.text) } : r }
        break
      }
      case 'compact':
        packet = arg || undefined
        try {
          result = await $.session.compact({ instructions: 'M0 probe compaction' })
        } finally {
          // A refused or skipped call must not leave the packet to answer a later /compact.
          packet = undefined
        }
        break
      case 'command': {
        // `/probe command clear`, `/probe command goal <condition>`.
        const [command, args] = word(arg)
        result = await $.command.run({ command, args })
        break
      }
      case 'goalstatus':
        result = await goalStatus($)
        break
      case 'tools':
        result = (await $.tool.list()).map(t => t.name).filter(n => !arg || n.toLowerCase().includes(arg.toLowerCase()))
        break
      case 'compactcmd':
        // Headless route: /compact as a command, answered by our session.compact hook.
        packet = arg || undefined
        try {
          result = await $.command.run({ command: 'compact' })
        } finally {
          packet = undefined
        }
        break
      case 'submit':
        result = await $.prompt.submit({ text: arg, asUser: true })
        break
      default:
        result = { error: `unknown action ${action}` }
    }
  } catch (err) {
    result = { rejected: String(err) }
  }
  await log($, 'probe.action', { action, arg: clip(arg), via, ms: Date.now() - started, result })
  return result
}

const ACTIONS = ['usage', 'state', 'getgoal', 'setgoal', 'fork', 'compact', 'compactcmd', 'command', 'tools', 'goalstatus', 'submit']

// The first word and the rest verbatim, so a payload keeps its newlines.
export const word = (s: string): [string, string] => {
  const m = /^\s*(\S*)\s*([\s\S]*)$/.exec(s)
  return [m?.[1] ?? '', m?.[2] ?? '']
}

async function runArmed($: $, mode: string) {
  if (!armed || armed.mode !== mode) return
  const { action, arg } = armed
  armed = undefined
  await act($, action, arg, `armed:${mode}`)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // U4: what survived from before this start, read before it is overwritten.
    const previous: Record<string, unknown> = { moduleNonce }
    const errors: string[] = []
    const attempt = async (what: string, run: () => Promise<unknown>) => {
      try {
        return await run()
      } catch (err) {
        errors.push(`${what}: ${String(err)}`)
        return undefined
      }
    }
    previous.state = await attempt('state.get', async () => (await $.state.get(NONCE)).value)
    previous.store = await attempt('store.get', () => $.store.get('nonce'))
    moduleNonce = crypto.randomUUID()
    await attempt('state.set', () => $.state.set(NONCE, moduleNonce))
    await attempt('store.set', () => $.store.set('nonce', moduleNonce))
    await attempt('command.register', () =>
      $.command.register({
        name: 'probe',
        description: 'M0 spike: run or arm a platform experiment',
        argumentHint: '[later | arm inline|after|midturn|midturn-timer] <usage|state|getgoal|setgoal|fork|compact|submit|command|tools|goalstatus|compactcmd> [arg]',
      }),
    )
    const version = await attempt('session.version', () => $.session.version())
    await log($, 'session.start', { input: e, previous, moduleNonce, version, errors })
    return next(e)
  })

  on('command.run', { command: 'probe' }, async ($, e) => {
    await log($, 'command.run', { input: e })
    const [first, rest] = word(e.args)
    if (first === 'arm') {
      const [rawMode, more] = word(rest)
      const [rawAction, arg] = word(more)
      const mode = rawMode || 'after'
      const action = rawAction || 'usage'
      if (!['inline', 'after', 'midturn', 'midturn-timer'].includes(mode)) {
        return { text: `probe: unknown arm mode "${mode}" (inline|after|midturn|midturn-timer); nothing armed` }
      }
      if (!ACTIONS.includes(action)) return { text: `probe: unknown action "${action}"; nothing armed` }
      armed = { mode, action, arg }
      await log($, 'probe.armed', { armed })
      return { text: `probe: armed ${action} (${mode})` }
    }
    if (first === 'later') {
      // The engine refuses compact from a command.run hook ("it would compact
      // under the turn this hook is holding"), so run it once this hook is done.
      const [rawAction, arg] = word(rest)
      const action = rawAction || 'usage'
      if (!ACTIONS.includes(action)) return { text: `probe: unknown action "${action}"; nothing scheduled` }
      $.clock.after(0, () => act($, action, arg, 'command:later'))
      return { text: `probe: ${action} scheduled` }
    }
    const result = await act($, first, rest, 'command')
    return { text: `probe ${first}: ${clip(result, 2000)}` }
  })

  on('command.run', async ($, e, next) => {
    await log($, 'command.run', { input: e })
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await log($, 'prompt.submit', { input: e })
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    await log($, 'turn.step', { input: e, usage: await usage($) })
    if (e.agentId === undefined) {
      await runArmed($, 'midturn')
      // A timer that fires while the turn runs: the hook does not wait for it.
      if (armed?.mode === 'midturn-timer') $.clock.after(0, () => runArmed($, 'midturn-timer'))
    }
    const r = yield* next(e)
    await log($, 'turn.step.result', {
      turnId: e.turnId,
      index: e.index,
      stopReason: r.stopReason,
      usage: r.usage,
      toolUses: r.toolUses.map(t => t.name),
    })
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const { answer, ...rest } = e
    await log($, 'turn.complete', { input: { ...rest, answer: clip(answer) }, usage: await usage($) })
    if (e.agentId === undefined && !e.isAborted) {
      await runArmed($, 'inline')
      if (armed?.mode === 'after') $.clock.after(0, () => runArmed($, 'after'))
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    await log($, 'session.compact', {
      input: { trigger: e.trigger, agentId: e.agentId, instructions: e.instructions, messageCount: e.messages?.length },
      usage: await usage($),
    })
    // An auto compaction that lands first must not consume the packet meant for ours.
    if (packet !== undefined && e.trigger !== 'auto') {
      const text = packet
      packet = undefined
      await log($, 'session.compact.packet', { chars: text.length })
      return { messages: [{ role: 'user', text, toolUses: [] }] }
    }
    const r = await next(e)
    await log($, 'session.compact.result', {
      skip: r.skip,
      messageCount: r.messages?.length,
      tokensBefore: "tokensBefore" in r ? r.tokensBefore : undefined,
      tokensAfter: "tokensAfter" in r ? r.tokensAfter : undefined,
    })
    return r
  })

  on('session.end', async ($, e, next) => {
    await log($, 'session.end', { input: e })
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    await log($, 'classic.SessionStart', { input: e })
    return next(e)
  })

  on('classic.PreCompact', async ($, e, next) => {
    await log($, 'classic.PreCompact', { input: e })
    return next(e)
  })

  on('classic.PostCompact', async ($, e, next) => {
    await log($, 'classic.PostCompact', { input: e })
    return next(e)
  })
}
