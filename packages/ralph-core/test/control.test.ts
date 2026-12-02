import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  carryGoalAcrossClear,
  formatTokens,
  goalFor,
  claimRearm,
  onGoalCommand,
  pauseGoal,
  readEvents,
  releaseRearm,
  resumeGoal,
  settleGoal,
  statusLine,
  statusReport,
} from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const S1 = 'claude-code:s1'

async function active(condition = 'tests pass') {
  const m = memoryIO()
  await onGoalCommand(m.io, S1, 's1', condition)
  return m
}

test('pause marks an active goal paused and logs it; resume makes it active again', async () => {
  const { io } = await active()

  assert.equal((await pauseGoal(io, S1))?.state, 'paused')
  assert.equal((await goalFor(io, S1))?.state, 'paused')
  const resumed = await resumeGoal(io, S1)

  assert.equal(resumed.goal?.state, 'active')
  assert.equal(resumed.rearm, false)
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['captured', 'paused', 'resumed'])
})

test('pause and resume change nothing when there is nothing to pause or resume', async () => {
  const { io } = await active()

  assert.equal((await resumeGoal(io, S1)).goal?.state, 'active')
  await pauseGoal(io, S1)
  assert.equal((await pauseGoal(io, S1))?.state, 'paused')
  assert.equal(await pauseGoal(memoryIO().io, S1), undefined)
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['captured', 'paused'])
})

test('an ended goal can be neither paused nor resumed', async () => {
  const { io } = await active()
  await onGoalCommand(io, S1, 's1', 'clear')

  assert.equal((await pauseGoal(io, S1))?.state, 'cleared')
  assert.equal((await resumeGoal(io, S1)).goal?.state, 'cleared')
})

test('a goal carried across /clear needs a re-arm that exactly one claim takes', async () => {
  const { io } = await active()
  await pauseGoal(io, S1)
  const S2 = 'claude-code:s2'

  const carried = await carryGoalAcrossClear(io, S1, { key: S2, sessionId: 's2' }, { state: 'active', condition: 'tests pass' })
  assert.equal(carried?.state, 'paused')
  assert.equal(carried?.needsRearm, true)

  // Paused: nothing may claim it yet.
  assert.equal(await claimRearm(io, S2, 'tests pass'), false)
  const resumed = await resumeGoal(io, S2)
  assert.equal(resumed.rearm, true)
  assert.equal(resumed.goal?.state, 'active')
  // Still flagged until a claim, so a refused re-arm can be retried.
  assert.equal((await resumeGoal(io, S2)).rearm, true)

  assert.equal(await claimRearm(io, S2, 'another condition'), false)
  const [a, b] = await Promise.all([claimRearm(io, S2, 'tests pass'), claimRearm(io, S2, 'tests pass')])
  assert.equal(Number(a) + Number(b), 1)
  assert.equal((await goalFor(io, S2))?.needsRearm, undefined)
  assert.equal((await resumeGoal(io, S2)).rearm, false)

  await releaseRearm(io, S2, 'tests pass') // the engine refused it
  assert.equal((await resumeGoal(io, S2)).rearm, true)
  const stamped = (await goalFor(io, S2))?.updatedAt
  const events = (await readEvents(io)).length
  await releaseRearm(io, S2, 'tests pass') // a second release changes nothing
  assert.equal((await goalFor(io, S2))?.updatedAt, stamped)
  assert.equal((await readEvents(io)).length, events)
})

test('a refusal never flags a newer goal; a /goal typed by hand clears the flag', async () => {
  const { io } = await active()
  const S2 = 'claude-code:s2'
  await carryGoalAcrossClear(io, S1, { key: S2, sessionId: 's2' }, { state: 'none' })
  assert.equal(await claimRearm(io, S2, 'tests pass'), true)

  await onGoalCommand(io, S2, 's2', 'a newer goal') // set while the old re-arm was pending
  await releaseRearm(io, S2, 'tests pass') // the old re-arm was refused
  assert.equal((await goalFor(io, S2))?.needsRearm, undefined)

  await pauseGoal(io, S2)
  await carryGoalAcrossClear(io, S2, { key: 'claude-code:s3', sessionId: 's3' }, { state: 'none' })
  await onGoalCommand(io, 'claude-code:s3', 's3', 'a newer goal') // re-armed by hand
  const goal = await goalFor(io, 'claude-code:s3')
  assert.equal(goal?.needsRearm, undefined)
  assert.equal(goal?.state, 'paused')
  assert.equal((await readEvents(io)).at(-1)?.via, 'user')
})

test('a resume whose event cannot be logged still reports the re-arm', async () => {
  const { io } = await active()
  await pauseGoal(io, S1)
  await carryGoalAcrossClear(io, S1, { key: 'claude-code:s2', sessionId: 's2' }, { state: 'none' })
  const noLog = { ...io, write: (path: string, t: string, o?: { ifVersion?: number }) => (path.endsWith('events.jsonl') ? Promise.reject(new Error('disk full')) : io.write(path, t, o)) }

  assert.equal((await resumeGoal(noLog, 'claude-code:s2')).rearm, true)
})

test('settleGoal marks a goal the transcript shows met or cleared; anything else is left alone', async () => {
  for (const [native, expected] of [
    [{ state: 'met', condition: 'tests pass' }, 'met'],
    [{ state: 'cleared' }, 'cleared'],
    [{ state: 'met', condition: 'another goal' }, 'active'],
    [{ state: 'active', condition: 'tests pass' }, 'active'],
    [{ state: 'none' }, 'active'],
  ] as const) {
    const { io } = await active()
    assert.equal((await settleGoal(io, S1, native))?.state, expected, JSON.stringify(native))
  }
  const { io } = await active()
  await pauseGoal(io, S1)
  assert.equal((await settleGoal(io, S1, { state: 'met' }))?.state, 'met')
  assert.equal((await readEvents(io)).at(-1)?.via, 'transcript')
})

test('token counts read as K and M', () => {
  assert.deepEqual([0, 999, 1000, 212_400, 999_999, 1_000_000, 1_250_000].map(formatTokens), ['0', '999', '1K', '212K', '1M', '1M', '1.3M'])
})

test('the status line shows state, context and rotations; nothing without a goal', () => {
  const goal = { sessionId: 's1', condition: 'c', state: 'active' as const, createdAt: '', updatedAt: '', rotations: 3 }
  assert.equal(statusLine(goal, { tokens: 212_000, window: 1_000_000 }), 'goal active · ctx 212K/1M · rotation 3')
  assert.equal(statusLine({ ...goal, state: 'paused' }, { window: 200_000 }), 'goal paused · ctx ?/200K · rotation 3')
  assert.equal(statusLine(goal, undefined), 'goal active · rotation 3')
  assert.equal(statusLine(undefined, { tokens: 1, window: 2 }), undefined)
})

test('/ralph status prints the goal, its state, context usage and rotation count', () => {
  const goal = { sessionId: 's1', condition: 'tests pass', state: 'active' as const, createdAt: '', updatedAt: '', rotations: 2 }
  assert.equal(statusReport(goal, { tokens: 212_000, window: 1_000_000 }), 'goal active\ncondition: tests pass\ncontext: 212K/1M tokens\nrotations: 2')
  assert.equal(statusReport(goal), 'goal active\ncondition: tests pass\nrotations: 2')
})
