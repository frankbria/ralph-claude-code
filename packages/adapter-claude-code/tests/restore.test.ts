import { expect, test, type Engine } from 'claude-code/testing'

import { engine, events, files, goalStatus, goals, ran, session, slash, toasts, transcriptOf, world } from './world.ts'

const C = 'the file flag.txt exists'

/** A /clear as the engine raises it (M0 U4): the old session ends, then the new one starts. */
async function clear($: Engine, to: string) {
  const from = session.id
  await $.session.end({ reason: 'clear', sessionId: from, resume: { id: from } })
  session.id = to
  await $.classic.SessionStart({ source: 'clear', session_id: to, transcript_path: transcriptOf(to) })
}

const transcript = (id: string, ...lines: string[]) => files.set(transcriptOf(id), { text: `${lines.join('\n')}\n`, version: 1 })

test('a goal set before a manual /clear is re-armed in the new session without user action', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  transcript('s1', goalStatus(C, { met: false, sentinel: true }), goalStatus(C, { met: false }))

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`, `goal ${C}`])
  expect(Object.keys(goals())).toEqual(['claude-code:s2'])
  expect(goals()['claude-code:s2']).toEqual(expect.objectContaining({ condition: C, state: 'active', sessionId: 's2' }))
  expect(events().map(e => e.event)).toEqual(['captured', 'carried', 'rearmed'])
})

test('the re-arm waits for a timer: nothing runs inside the clear signal itself', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))

  await clear($, 's2')

  expect(ran).toEqual([`goal ${C}`])
})

test('a goal the user cleared stays cleared across /clear', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  await $.command.run(slash('goal', 'clear'))

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`, 'goal clear'])
  expect(goals()['claude-code:s1']?.state).toBe('cleared')
  expect(goals()['claude-code:s2']).toBe(undefined)
})

test('a goal the transcript shows met is marked met and not re-armed', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  transcript('s1', goalStatus(C, { met: false, sentinel: true }), goalStatus(C, { met: true }))

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(goals()['claude-code:s1']?.state).toBe('met')
  expect(events().map(e => e.event)).toEqual(['captured', 'met'])
})

test('a goal cleared before Ralph heard of it (transcript) is not re-armed', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  transcript('s1', goalStatus(C, { met: false, sentinel: true }), goalStatus(C, { met: true, sentinel: true }))

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(goals()['claude-code:s1']?.state).toBe('cleared')
})

test('an unreadable transcript falls back to Ralph’s own record: the goal is re-armed', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`, `goal ${C}`])
})

test('/compact keeps the native goal: Ralph re-checks its record and runs nothing', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  await $.classic.SessionStart({ source: 'compact', session_id: 's1', transcript_path: transcriptOf('s1') })
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(goals()['claude-code:s1']?.state).toBe('active')
  expect(events().map(e => e.event)).toEqual(['captured', 'compacted'])
})

test('a /clear with no goal recorded does nothing', async ($, on) => {
  const clock = world(on)

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([])
  expect(files.has('.ralph/goal.json')).toBe(false)
})

test('a start after /clear with no matching end, or a fresh startup, carries nothing', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  session.id = 's2'
  await $.classic.SessionStart({ source: 'clear', session_id: 's2', transcript_path: transcriptOf('s2') })
  await $.classic.SessionStart({ source: 'startup', session_id: 's3', transcript_path: transcriptOf('s3') })
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(Object.keys(goals())).toEqual(['claude-code:s1'])
})

test('a re-arm the engine refuses is toasted and logged as failed', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  engine.refuse = 'goal'

  await clear($, 's2')
  await clock.settle()

  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'failed', during: 'rearm', key: 'claude-code:s2' }))
  expect(toasts[0]).toContain('could not re-arm')
})

test('only the last 1 MiB of a long transcript is read, and its verdict counts', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  const padding = Array.from({ length: 12_000 }, () => '{"type":"assistant","message":"'.padEnd(100, 'x') + '"}')
  transcript('s1', goalStatus(C, { met: true, sentinel: true }), ...padding, goalStatus(C, { met: true }))

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(goals()['claude-code:s1']?.state).toBe('met')
})

test('a clear whose next start is not the clear start carries nothing', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'resume', session_id: 's1', transcript_path: transcriptOf('s1') })
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(Object.keys(goals())).toEqual(['claude-code:s1'])
})

test('a goal met long before the /clear (over 1 MiB of later work) is still not re-armed', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))
  const laterWork = Array.from({ length: 15_000 }, () => '{"type":"assistant","message":"'.padEnd(100, 'x') + '"}')
  transcript('s1', goalStatus(C, { met: false, sentinel: true }), goalStatus(C, { met: true }), ...laterWork)

  await clear($, 's2')
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
  expect(goals()['claude-code:s1']?.state).toBe('met')
})

test('a /goal clear between the clear and the re-arm timer wins: nothing is re-armed', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  await clear($, 's2')
  await $.command.run(slash('goal', 'clear'))
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`, 'goal clear'])
  expect(goals()['claude-code:s2']?.state).toBe('cleared')
})

test('a re-arm timer that finds the session moved on by another /clear runs nothing', async ($, on) => {
  const clock = world(on)
  await $.command.run(slash('goal', C))

  await clear($, 's2')
  session.id = 's3' // the session moved on before the timer ran
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`])
})

test('an unreadable goal.json never breaks a /compact session start', async ($, on) => {
  world(on, { '.ralph/goal.json': '{ not json' })

  const result = await $.classic.SessionStart({ source: 'compact', session_id: 's1', transcript_path: transcriptOf('s1') })

  expect(result).toEqual({})
  expect(files.get('.ralph/goal.json')?.text).toBe('{ not json')
})
