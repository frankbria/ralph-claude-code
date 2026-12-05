import { expect, test, type Engine } from 'claude-code/testing'

import { context, engine, events, files, goalStatus, goals, ralph, ran, session, slash, statusLines, transcriptOf, turnEnd, world } from './world.ts'

const C = 'all tests in test/auth pass'

async function clear($: Engine, to: string) {
  const from = session.id
  await $.session.end({ reason: 'clear', sessionId: from, resume: { id: from } })
  session.id = to
  await $.classic.SessionStart({ source: 'clear', session_id: to, transcript_path: transcriptOf(to) })
}

test('/ralph status prints the goal, its state, context usage and the rotation count', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))

  const { text } = await $.command.run(ralph('status'))

  expect(text).toBe(`goal active\ncondition: ${C}\ncontext: 212K/1M tokens\nrotations: 0\nrotation: at 600K: 60% of the window`)
})

test('/ralph status reports a goal the native evaluator judged met as met', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))
  files.set(transcriptOf('s1'), { text: `${goalStatus(C, { met: true })}\n`, version: 1 })

  expect((await $.command.run(ralph('status'))).text).toContain('goal met')
  expect(goals()['claude-code:s1']?.state).toBe('met')
})

test('pause stops Ralph without touching the native goal; resume reverses it', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  const paused = await $.command.run(ralph('pause'))
  expect(paused.text).toContain('the native /goal keeps running')
  expect(goals()['claude-code:s1']?.state).toBe('paused')
  const resumed = await $.command.run(ralph('resume'))
  expect(resumed.text).toBe('resumed')
  expect(goals()['claude-code:s1']?.state).toBe('active')
  await clock.settle()

  // Only the user's /goal reached the engine: pause and resume ran no command.
  expect(ran).toEqual([`goal ${C}`])
  expect(events().map(e => e.event)).toEqual(['captured', 'paused', 'resumed'])
})

test('pause and resume say why when there is nothing to do', async ($, on) => {
  world(on)
  expect((await $.command.run(ralph('pause'))).text).toBe('no goal recorded for this session')
  await $.command.run(slash('goal', C))
  expect((await $.command.run(ralph('resume'))).text).toBe('goal active: nothing to resume')
  await $.command.run(slash('goal', 'clear'))
  expect((await $.command.run(ralph('pause'))).text).toBe('goal cleared: nothing to pause')
})

test('a paused goal is not re-armed after /clear; resume re-arms it', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  await $.command.run(ralph('pause'))

  await clear($, 's2')
  await clock.settle()
  expect(ran).toEqual([`goal ${C}`])
  expect(goals()['claude-code:s2']?.state).toBe('paused')

  expect((await $.command.run(ralph('resume'))).text).toContain('re-arming')
  await clock.settle()
  expect(ran).toEqual([`goal ${C}`, `goal ${C}`])
  expect(goals()['claude-code:s2']?.state).toBe('active')
})

test('the status line shows goal state, context and rotations, and follows changes', async ($, on) => {
  world(on)

  await $.command.run(slash('goal', C))
  expect(statusLines.at(-1)).toBe('goal active · ctx 212K/1M · rotation 0')
  await $.command.run(ralph('pause'))
  expect(statusLines.at(-1)).toBe('goal paused · ctx 212K/1M · rotation 0')

  context.tokens = undefined // absent right after a compaction (M0 U5)
  await $.turn.complete(turnEnd)
  expect(statusLines.at(-1)).toBe('goal paused · ctx ?/1M · rotation 0')
})

test('a turn whose verdict is met marks the goal met on the status line', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))
  files.set(transcriptOf('s1'), { text: `${goalStatus(C, { met: false, sentinel: true })}\n${goalStatus(C, { met: true })}\n`, version: 1 })

  await $.turn.complete(turnEnd)

  expect(goals()['claude-code:s1']?.state).toBe('met')
  expect(statusLines.at(-1)).toBe('goal met · ctx 212K/1M · rotation 0')
})

test('a subagent turn changes nothing; no goal means no status line', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))
  files.set(transcriptOf('s1'), { text: `${goalStatus(C, { met: true })}\n`, version: 1 })
  const drawn = statusLines.length

  await $.turn.complete({ ...turnEnd, agentId: 'a1' })
  expect(statusLines.length).toBe(drawn)
  expect(goals()['claude-code:s1']?.state).toBe('active')

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  session.id = 's9'
  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  expect(statusLines.at(-1)).toBe(undefined)
})

test('each turn reads only the last 1 MiB of the transcript', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))
  const laterWork = Array.from({ length: 15_000 }, () => '{"type":"assistant","message":"'.padEnd(100, 'x') + '"}')
  files.set(transcriptOf('s1'), { text: `${[goalStatus(C, { met: true }), ...laterWork].join('\n')}\n`, version: 1 })

  await $.turn.complete(turnEnd)
  expect(goals()['claude-code:s1']?.state).toBe('active')

  // /ralph status looks further back.
  expect((await $.command.run(ralph('status'))).text).toContain('goal met')
})

test('a goal the evaluator already judged met cannot be paused', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))
  files.set(transcriptOf('s1'), { text: `${goalStatus(C, { met: true })}\n`, version: 1 })

  expect((await $.command.run(ralph('pause'))).text).toBe('goal met: nothing to pause')
})

test('a resume whose re-arm the engine refused can be retried with /ralph resume', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  await $.command.run(ralph('pause'))
  await clear($, 's2')

  engine.refuse = 'goal'
  await $.command.run(ralph('resume'))
  await clock.settle()
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'failed', during: 'rearm' }))

  engine.refuse = undefined
  expect((await $.command.run(ralph('resume'))).text).toContain('re-arming')
  await clock.settle()
  expect(ran).toEqual([`goal ${C}`, `goal ${C}`])
  expect((await $.command.run(ralph('resume'))).text).toBe('goal active: nothing to resume')
})

test('a goal paused after /clear but before the re-arm timer ran is re-armed on resume', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  await clear($, 's2')
  // Before the timer: the native goal ended at /clear and is not re-armed yet.
  expect((await $.command.run(ralph('pause'))).text).toContain('the native /goal is not running')
  await clock.settle()
  expect(ran).toEqual([`goal ${C}`])

  expect((await $.command.run(ralph('resume'))).text).toContain('re-arming')
  await clock.settle()
  expect(ran).toEqual([`goal ${C}`, `goal ${C}`])
})

test('two quick resumes re-arm the native goal once', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  await $.command.run(ralph('pause'))
  await clear($, 's2')

  await $.command.run(ralph('resume'))
  await $.command.run(ralph('resume'))
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`, `goal ${C}`])
})

test('/ralph status still reports when the settle cannot be written', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))
  files.set(transcriptOf('s1'), { text: `${goalStatus(C, { met: true })}\n`, version: 1 })
  engine.readOnly = true

  expect((await $.command.run(ralph('status'))).text).toContain(`condition: ${C}`)
})
