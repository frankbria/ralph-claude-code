import assert from 'node:assert/strict'
import { test } from 'node:test'

import { carryGoalAcrossClear, goalFor, onGoalCommand, readEvents, readGoals, type NativeGoal } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const OLD = 'claude-code:old'
const NEW = { key: 'claude-code:new', sessionId: 'new' }
const UNKNOWN: NativeGoal = { state: 'none' }

async function withGoal(condition = 'tests pass') {
  const m = memoryIO()
  await onGoalCommand(m.io, OLD, 'old', condition)
  return m
}

test('an active goal moves to the new session and is returned for re-arming', async () => {
  const { io } = await withGoal()

  const goal = await carryGoalAcrossClear(io, OLD, NEW, { state: 'active', condition: 'tests pass' })

  assert.equal(goal?.condition, 'tests pass')
  assert.equal(goal?.sessionId, 'new')
  assert.equal(goal?.state, 'active')
  assert.deepEqual(Object.keys((await readGoals(io)).goals), [NEW.key])
  assert.deepEqual(await goalFor(io, NEW.key), goal)
  const carried = (await readEvents(io)).at(-1)
  assert.deepEqual({ ...carried, t: undefined }, { t: undefined, event: 'carried', key: NEW.key, from: OLD, condition: 'tests pass', native: 'active' })
})

test('the goal keeps its history across the move', async () => {
  const { io } = await withGoal()
  const before = await goalFor(io, OLD)

  const goal = await carryGoalAcrossClear(io, OLD, NEW, UNKNOWN)

  assert.equal(goal?.createdAt, before?.createdAt)
  assert.equal(goal?.rotations, before?.rotations)
})

test('a goal the transcript shows met is marked met and not re-armed', async () => {
  const { io } = await withGoal()

  assert.equal(await carryGoalAcrossClear(io, OLD, NEW, { state: 'met', condition: 'tests pass' }), undefined)

  assert.equal((await goalFor(io, OLD))?.state, 'met')
  assert.equal(await goalFor(io, NEW.key), undefined)
  assert.deepEqual((await readEvents(io)).at(-1), { t: '2026-12-01T00:00:00.000Z', event: 'met', key: OLD, condition: 'tests pass', via: 'transcript' })
})

test('a goal the transcript shows cleared is marked cleared and not re-armed', async () => {
  const { io } = await withGoal()

  assert.equal(await carryGoalAcrossClear(io, OLD, NEW, { state: 'cleared' }), undefined)

  assert.equal((await goalFor(io, OLD))?.state, 'cleared')
})

test('a verdict about another condition does not end this goal', async () => {
  const { io } = await withGoal('tests pass')

  const goal = await carryGoalAcrossClear(io, OLD, NEW, { state: 'met', condition: 'an older goal' })

  assert.equal(goal?.condition, 'tests pass')
})

test('a goal Ralph already has as cleared or met stays put and is never re-armed', async () => {
  for (const end of ['clear', 'met']) {
    const { io } = await withGoal()
    if (end === 'clear') await onGoalCommand(io, OLD, 'old', 'clear')
    else await carryGoalAcrossClear(io, OLD, { key: OLD, sessionId: 'old' }, { state: 'met' })
    const events = (await readEvents(io)).length

    // Even when the transcript (wrongly) still reads active.
    assert.equal(await carryGoalAcrossClear(io, OLD, NEW, { state: 'active', condition: 'tests pass' }), undefined, end)

    assert.equal(await goalFor(io, NEW.key), undefined)
    assert.equal((await readEvents(io)).length, events)
  }
})

test('no goal for the old session: nothing to carry, nothing written', async () => {
  const { io, files } = memoryIO()

  assert.equal(await carryGoalAcrossClear(io, OLD, NEW, UNKNOWN), undefined)
  assert.equal(files.size, 0)
})

test('a verdict on the same condition spelled with other whitespace still ends the goal', async () => {
  const { io } = await withGoal('tests  pass\nin   ci')

  assert.equal(await carryGoalAcrossClear(io, OLD, NEW, { state: 'met', condition: 'tests pass in ci' }), undefined)
  assert.equal((await goalFor(io, OLD))?.state, 'met')
})

test('a carry whose event cannot be logged still returns the goal for re-arming', async () => {
  const { io } = await withGoal()
  const noLog = { ...io, write: (path: string, t: string, o?: { ifVersion?: number }) => (path.endsWith('events.jsonl') ? Promise.reject(new Error('disk full')) : io.write(path, t, o)) }

  assert.equal((await carryGoalAcrossClear(noLog, OLD, NEW, UNKNOWN))?.condition, 'tests pass')
  assert.equal((await goalFor(io, NEW.key))?.state, 'active')
})

test('the carried event says whether the transcript backed the re-arm', async () => {
  const { io } = await withGoal()

  await carryGoalAcrossClear(io, OLD, NEW, UNKNOWN)

  assert.equal((await readEvents(io)).at(-1)?.native, 'none')
})

test('a goal already set in the new session is never overwritten by the carry', async () => {
  const { io } = await withGoal('old goal')
  await onGoalCommand(io, NEW.key, NEW.sessionId, 'new goal')

  assert.equal(await carryGoalAcrossClear(io, OLD, NEW, UNKNOWN), undefined)
  assert.equal((await goalFor(io, NEW.key))?.condition, 'new goal')
  assert.equal((await goalFor(io, OLD))?.state, 'cleared')
  assert.equal((await readEvents(io)).at(-1)?.via, 'superseded')
})
