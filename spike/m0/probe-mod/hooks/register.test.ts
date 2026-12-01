import type { CommandRunInput, On, SessionCompactResult, SessionMessage, TurnStepResult } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const LOG = '.ralph/spike/events.jsonl'
const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' }
const KEPT: SessionMessage = { role: 'user', text: 'kept', toolUses: [] }
const compacted = (): SessionCompactResult => ({ messages: [KEPT] })
const probe = (args: string): CommandRunInput => ({
  command: 'probe',
  args,
  origin: { kind: 'sdk' },
  presentation: { isFullscreen: false, columns: 80 },
})

// The engine beneath the probe: an in-memory file system and fixed session facts.
function world(on: On, failWrites = 0) {
  files.clear()
  mock.store(on)
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    if (failWrites-- > 0) throw new Error('disk full')
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('session.id', () => ({ value: 's1' }))
  costUsd = 0
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 10, window: 100, percent: 10 }, rateLimits: [], cost: { usd: costUsd } } }))
  on('session.version', () => ({ value: { version: '2.1.332', base: '2.1.332' } }))
  on('command.register', () => ({ value: { command: 'probe' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.SessionStart', () => ({}))
  on('classic.PreCompact', () => ({}))
  on('classic.PostCompact', () => ({}))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.info', () => ({ value: { transcriptPath: TRANSCRIPT } }))
  on('fs.stat', (_, e) => ({ value: { size: (files.get(e.path) ?? '').length, kind: 'file', mtimeMs: 0, isLink: false } }))
}

const TRANSCRIPT = '/t/session.jsonl'
const goalRow = (attachment: Record<string, unknown>) =>
  JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', condition: 'c', ...attachment } })

const files = new Map<string, string>()
// The session's cost estimate as session.usage answers it; a test moves it.
let costUsd = 0

function events() {
  const text = [...files].find(([path]) => path.endsWith(LOG))?.[1] ?? ''
  files.clear()
  return text.trim().split('\n').map(line => JSON.parse(line) as { event: string; input?: Record<string, unknown> })
}

test('every event Ralph depends on lands in the log, in order', async ($, on) => {
  world(on)
  on('turn.complete', () => ({ text: 'ok' }))
  on('session.compact', compacted)
  on('prompt.submit', () => ({ text: '/goal x' }))
  on('command.run', () => ({ text: '' }))
  on('turn.step', async function* (_, e): AsyncGenerator<never, TurnStepResult> {
    return { turnId: e.turnId, index: e.index, answer: 'a', toolUses: [], stopReason: 'end_turn', usage: USAGE }
  })

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'clear' })
  await $.prompt.submit({ text: '/goal x', origin: { kind: 'sdk' }, wait: false, command: { name: 'goal', args: 'x' } })
  await $.command.run({ ...probe('x'), command: 'goal' })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 })) void _
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.session.compact({ trigger: 'manual', instructions: 'x', messages: [KEPT] })
  await $.classic.PreCompact({ trigger: 'manual', custom_instructions: null })
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 's' })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const names = (events()).map(e => e.event)
  expect(names).toEqual([
    'session.start',
    'classic.SessionStart',
    'prompt.submit',
    'command.run',
    'turn.step',
    'turn.step.result',
    'turn.complete',
    'session.compact',
    'session.compact.result',
    'classic.PreCompact',
    'classic.PostCompact',
    'session.end',
  ])
})

test('the clear signal keeps its source and reason', async ($, on) => {
  world(on)

  await $.classic.SessionStart({ source: 'clear' })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const [start, end] = events()
  expect(start?.input?.source).toBe('clear')
  expect(end?.input?.reason).toBe('clear')
})

test('compact straight from a command hook is refused by the engine', async ($, on) => {
  world(on)
  on('session.compact', compacted)

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  await $.command.run(probe('compact'))

  const action = events().find(e => e.event === 'probe.action') as { result?: { rejected?: string } }
  expect(action.result?.rejected).toContain('turn.complete')
})

test('a compaction armed with a packet answers with the packet, not core', async ($, on) => {
  world(on)
  on('turn.complete', () => ({ text: 'ok' }))
  let coreRan = false
  on('session.compact', () => ((coreRan = true), compacted()))
  on('command.run', () => ({ text: '' }))

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  await $.command.run(probe('arm inline compact HANDOFF PACKET'))
  await $.turn.complete({ answer: 'a', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  const logged = events()
  expect(coreRan).toBe(false)
  expect(logged.some(e => e.event === 'session.compact.packet')).toBe(true)
})

test('a refused compaction does not leave its packet to answer the next /compact', async ($, on) => {
  world(on)
  let coreRan = false
  on('session.compact', () => ((coreRan = true), compacted()))

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  await $.command.run(probe('compact STALE PACKET'))
  await $.session.compact({ trigger: 'manual', messages: [KEPT] })

  expect(coreRan).toBe(true)
  expect(events().some(e => e.event === 'session.compact.packet')).toBe(false)
})

test('a line that fails to land is counted on the next one', async ($, on) => {
  world(on, 1)

  await $.classic.SessionStart({ source: 'startup' })
  await $.classic.SessionStart({ source: 'clear' })

  const [line] = events() as { lostBefore?: number; input?: Record<string, unknown> }[]
  expect(line?.input?.source).toBe('clear')
  expect(line?.lostBefore).toBe(1)
})

test('a /probe payload keeps its newlines', async ($, on) => {
  world(on)
  on('prompt.submit', () => ({ text: '' }))

  await $.command.run(probe('submit line one\n  line two'))

  const action = events().find(e => e.event === 'probe.action') as { arg?: string }
  expect(action.arg).toBe('line one\n  line two')
})

test('an unknown arm mode arms nothing and keeps the pending experiment', async ($, on) => {
  world(on)
  on('turn.complete', () => ({ text: 'ok' }))

  await $.command.run(probe('arm inline usage'))
  const refused = await $.command.run(probe('arm inlne usage'))
  await $.turn.complete({ answer: 'a', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  expect(refused.text).toContain('nothing armed')
  const ran = events().filter(e => e.event === 'probe.action') as { via?: string }[]
  expect(ran.map(e => e.via)).toEqual(['armed:inline'])
})

test('U1: /goal is captured with its condition, from the command and the prompt', async ($, on) => {
  world(on)
  on('prompt.submit', () => ({ text: '' }))
  on('command.run', () => ({ text: '' }))
  const condition = 'all tests in test/auth pass'

  await $.command.run({ ...probe(condition), command: 'goal' })
  await $.prompt.submit({ text: `/goal ${condition}`, origin: { kind: 'composer' }, wait: false, command: { name: 'goal', args: condition } })

  const [run, submit] = events() as { input?: { command?: unknown; args?: string; text?: string } }[]
  expect(run?.input?.command).toBe('goal')
  expect(run?.input?.args).toBe(condition)
  expect(submit?.input?.command).toEqual({ name: 'goal', args: condition })
  expect(submit?.input?.text).toBe(`/goal ${condition}`)
})

test('/probe command runs the named slash command with its args', async ($, on) => {
  world(on)
  const ran: string[] = []
  on('command.run', (_, e) => (ran.push(`${e.command}|${e.args}`), { text: 'Goal set' }))
  on('turn.complete', () => ({ text: 'ok' }))

  // Refused straight from the /probe command hook, so run it at turn.complete.
  await $.command.run(probe('arm inline command goal all tests pass'))
  await $.turn.complete({ answer: 'a', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  expect(ran).toContain('goal|all tests pass')
})

test('U8: goalstatus reads the last goal_status record of the transcript', async ($, on) => {
  world(on)
  const status = async (rows: string[]) => {
    files.set(TRANSCRIPT, `${rows.join('\n')}\n`)
    await $.command.run(probe('goalstatus'))
    const action = events().find(e => e.event === 'probe.action') as { result?: { state?: string } }
    return action.result?.state
  }

  expect(await status(['{"type":"user"}'])).toBe('none')
  expect(await status([goalRow({ met: false, sentinel: true })])).toBe('active')
  expect(await status([goalRow({ met: false, sentinel: true }), goalRow({ met: true, reason: 'ok' })])).toBe('met')
  expect(await status([goalRow({ met: false, sentinel: true }), goalRow({ met: true, sentinel: true })])).toBe('cleared')
})

test('compactcmd answers the /compact it runs with the packet', async ($, on) => {
  world(on)
  let coreRan = false
  on('session.compact', () => ((coreRan = true), compacted()))
  // Core's /compact raises session.compact (trigger manual) under the command.
  on('command.run', async (_, e) => {
    if (e.command === 'compact') await $.session.compact({ trigger: 'manual', messages: [KEPT] })
    return { text: '' }
  })
  on('turn.complete', () => ({ text: 'ok' }))

  await $.command.run(probe('arm inline compactcmd HANDOFF PACKET'))
  await $.turn.complete({ answer: 'a', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  expect(coreRan).toBe(false)
  expect(events().some(e => e.event === 'session.compact.packet')).toBe(true)
})


test('command straight from a command hook is refused by the engine', async ($, on) => {
  world(on)
  on('command.run', () => ({ text: '' }))

  await $.command.run(probe('command goal x'))

  const action = events().find(e => e.event === 'probe.action') as { result?: { rejected?: string } }
  expect(action.result?.rejected).toContain('called from a command.run hook')
})

test('arm checks the action up front and defaults a bare arm to after usage', async ($, on) => {
  world(on)

  const typo = await $.command.run(probe('arm inline usgae'))
  const bare = await $.command.run(probe('arm'))

  expect(typo.text).toContain('unknown action "usgae"')
  expect(bare.text).toBe('probe: armed usage (after)')
})

test('U6: fork logs usage before and after the call, so its cost is the delta', async ($, on) => {
  world(on)
  costUsd = 1
  const usage = { input_tokens: 34, output_tokens: 85, cache_read_input_tokens: 199966, cache_creation_input_tokens: 0 }
  on('model.fork', () => ((costUsd = 1.05), { value: { isAnswered: true, text: 'a Ralph spike', usage, effort: 'medium' } }))

  await $.command.run(probe('fork What is this?'))

  const action = events().find(e => e.event === 'probe.action') as {
    result?: { before?: { cost?: { usd?: number } }; after?: { cost?: { usd?: number } }; fork?: { usage?: unknown } }
  }
  expect(action.result?.before?.cost?.usd).toBe(1)
  expect(action.result?.after?.cost?.usd).toBe(1.05)
  expect(action.result?.fork?.usage).toEqual(usage)
})

test('U6: an unanswered fork is logged with its reason', async ($, on) => {
  world(on)
  on('model.fork', () => ({ value: { isAnswered: false, reason: 'nothing-to-fork' } }))

  await $.command.run(probe('fork x'))

  const action = events().find(e => e.event === 'probe.action') as { result?: { fork?: { reason?: string } } }
  expect(action.result?.fork?.reason).toBe('nothing-to-fork')
})

test('an auto compaction does not consume a pending packet', async ($, on) => {
  world(on)
  const triggers: string[] = []
  on('session.compact', (_, e) => (triggers.push(e.trigger), compacted()))
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      await $.session.compact({ trigger: 'auto', messages: [KEPT] })
      await $.session.compact({ trigger: 'manual', messages: [KEPT] })
    }
    return { text: '' }
  })
  on('turn.complete', () => ({ text: 'ok' }))

  await $.command.run(probe('arm inline compactcmd PACKET'))
  await $.turn.complete({ answer: 'a', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  expect(triggers).toEqual(['auto'])
  expect(events().filter(e => e.event === 'session.compact.packet').length).toBe(1)
})
