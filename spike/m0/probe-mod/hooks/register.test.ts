import type { CommandRunInput, On, SessionCompactResult, SessionMessage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const LOG = '.ralph/spike/events.jsonl'
const KEPT: SessionMessage = { role: 'user', text: 'kept', toolUses: [] }
const compacted = (): SessionCompactResult => ({ messages: [KEPT] })
const probe = (args: string): CommandRunInput => ({
  command: 'probe',
  args,
  origin: { kind: 'sdk' },
  presentation: { isFullscreen: false, columns: 80 },
})

// The engine beneath the probe: an in-memory file system and fixed session facts.
function world(on: On) {
  mock.store(on)
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => (files.set(e.path, e.text), { value: undefined }))
  on('session.id', () => ({ value: 's1' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 10, window: 100, percent: 10 }, rateLimits: [] } }))
  on('session.version', () => ({ value: { version: '2.1.332', base: '2.1.332' } }))
  on('command.register', () => ({ value: { command: 'probe' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.SessionStart', () => ({}))
  on('classic.PreCompact', () => ({}))
  on('classic.PostCompact', () => ({}))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
}

const files = new Map<string, string>()

function events() {
  const text = [...files].find(([path]) => path.endsWith(LOG))?.[1] ?? ''
  files.clear()
  return text.trim().split('\n').map(line => JSON.parse(line) as { event: string; input?: Record<string, unknown> })
}

test('every event Ralph depends on lands in the log, in order', async ($, on) => {
  world(on)
  on('turn.complete', () => ({ text: 'ok' }))
  on('session.compact', compacted)

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'clear' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.session.compact({ trigger: 'manual', instructions: 'x', messages: [KEPT] })
  await $.classic.PreCompact({ trigger: 'manual', custom_instructions: null })
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 's' })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const names = (events()).map(e => e.event)
  expect(names).toEqual([
    'session.start',
    'classic.SessionStart',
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
