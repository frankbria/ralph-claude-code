import assert from 'node:assert/strict'
import { test } from 'node:test'

import { appendEvent, EVENTS_ARCHIVE, EVENTS_FILE, EVENTS_MAX_CHARS, GOAL_FILE, goalFor, MAX_ENDED_GOALS, MAX_RUNNING_GOALS, onGoalCommand, readEvents, readGoals, updateGoals } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const S1 = 'claude-code:s1'
const S2 = 'claude-code:s2'

test('/goal X records an active goal under the session key and logs it', async () => {
  const { io } = memoryIO()

  const goal = await onGoalCommand(io, S1, 's1', '  all tests in test/auth pass ')

  const expected = {
    sessionId: 's1',
    condition: 'all tests in test/auth pass',
    state: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    rotations: 0,
  }
  assert.deepEqual(goal, expected)
  assert.deepEqual(await goalFor(io, S1), expected)
  assert.deepEqual(await readEvents(io), [
    { t: '2026-12-01T00:00:00.000Z', event: 'captured', key: S1, condition: 'all tests in test/auth pass' },
  ])
})

test('/goal clear marks the goal cleared; a cleared goal is not cleared twice', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.equal((await onGoalCommand(io, S1, 's1', 'clear'))?.state, 'cleared')
  await onGoalCommand(io, S1, 's1', 'clear')

  assert.equal((await goalFor(io, S1))?.state, 'cleared')
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['captured', 'cleared'])
})

test('the native clear aliases, in any case, clear the goal; a longer condition starting with one does not', async () => {
  // As 2.1.333 and 2.1.336 answer them (`claude -p "/goal Clear"` → "No goal set").
  for (const word of ['clear', 'Clear', 'STOP', 'off', ' reset ', 'none', 'Cancel']) {
    const { io } = memoryIO()
    await onGoalCommand(io, S1, 's1', 'tests pass')
    assert.equal((await onGoalCommand(io, S1, 's1', word))?.state, 'cleared', word)
  }
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')
  assert.deepEqual(await onGoalCommand(io, S1, 's1', 'clear the cache dir exists'), await goalFor(io, S1))
  assert.equal((await goalFor(io, S1))?.condition, 'clear the cache dir exists')
})

test('/goal clear leaves a met goal met', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')
  await updateGoals(io, file => ((file.goals[S1] = { ...file.goals[S1]!, state: 'met' }), true))

  assert.equal((await onGoalCommand(io, S1, 's1', 'clear'))?.state, 'met')
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['captured'])
})

test('/goal clear with no goal recorded changes nothing', async () => {
  const { io, files } = memoryIO()

  assert.equal(await onGoalCommand(io, S1, 's1', 'clear'), undefined)
  assert.equal(files.size, 0)
})

test('a bare /goal (show the goal) changes nothing', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.equal((await onGoalCommand(io, S1, 's1', '   '))?.condition, 'tests pass')
  assert.equal((await readEvents(io)).length, 1)
})

test('the same condition again keeps the goal; a new one replaces it with a fresh record', async () => {
  let now = 0
  const { io } = memoryIO({}, () => `2026-12-01T00:00:0${now++}.000Z`)
  await onGoalCommand(io, S1, 's1', 'tests pass')
  await onGoalCommand(io, S1, 's1', 'tests pass')
  assert.equal((await goalFor(io, S1))?.createdAt, '2026-12-01T00:00:00.000Z')

  await onGoalCommand(io, S1, 's1', 'docs build')

  const goal = await goalFor(io, S1)
  assert.equal(goal?.condition, 'docs build')
  assert.equal(goal?.state, 'active')
  assert.notEqual(goal?.createdAt, '2026-12-01T00:00:00.000Z')
  const events = await readEvents(io)
  assert.deepEqual(events.map(e => e.event), ['captured', 'captured'])
  assert.equal(events[1]?.replaced, 'tests pass')
})

test('a cleared goal set again becomes active', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')
  await onGoalCommand(io, S1, 's1', 'clear')

  assert.equal((await onGoalCommand(io, S1, 's1', 'tests pass'))?.state, 'active')
})

test('two concurrent sessions in one repo keep separate goals (no lost update)', async () => {
  const { io } = memoryIO()

  // Both read goal.json before either writes; the loser's write misses and retries.
  await Promise.all([onGoalCommand(io, S1, 's1', 'session one goal'), onGoalCommand(io, S2, 's2', 'session two goal')])
  await Promise.all([onGoalCommand(io, S1, 's1', 'clear'), onGoalCommand(io, S2, 's2', 'session two, revised')])

  assert.equal((await goalFor(io, S1))?.state, 'cleared')
  assert.equal((await goalFor(io, S1))?.condition, 'session one goal')
  assert.equal((await goalFor(io, S2))?.condition, 'session two, revised')
  assert.equal((await readEvents(io)).length, 4)
})

test('an unreadable goal.json is never overwritten', async () => {
  const { io, text } = memoryIO({ [GOAL_FILE]: '{"version":2,"goals":{}}' })

  await assert.rejects(onGoalCommand(io, S1, 's1', 'tests pass'), /goal\.json.*not overwriting/)
  assert.equal(text(GOAL_FILE), '{"version":2,"goals":{}}')
})

test('a write that keeps missing gives up instead of looping', async () => {
  const { io } = memoryIO()
  const stubborn = { ...io, write: async () => false }

  await assert.rejects(onGoalCommand(stubborn, S1, 's1', 'tests pass'), /kept changing/)
})

test('events.jsonl is appended, never rewritten, and a damaged line is skipped on read', async () => {
  const { io, text } = memoryIO({ [EVENTS_FILE]: '{"t":"x","event":"old"}\nnot json\n' })

  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.match(text(EVENTS_FILE) ?? '', /^\{"t":"x","event":"old"\}\nnot json\n\{.*"captured".*\}\n$/)
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['old', 'captured'])
})

test('another session entry Ralph cannot read survives every write', async () => {
  const odd = { condition: 'hand edited', state: 'active', rotations: null }
  const { io, text } = memoryIO({ [GOAL_FILE]: JSON.stringify({ version: 1, goals: { 'claude-code:other': odd } }) })

  await onGoalCommand(io, S1, 's1', 'tests pass')
  await onGoalCommand(io, S1, 's1', 'clear')

  const goals = JSON.parse(text(GOAL_FILE) ?? '').goals
  assert.deepEqual(goals['claude-code:other'], odd)
  assert.equal(goals[S1].state, 'cleared')
})

test('a goal moved out of its key is removed, not resurrected from the raw file', async () => {
  const { io, text } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')

  await updateGoals(io, file => (delete file.goals[S1], true))

  assert.deepEqual(JSON.parse(text(GOAL_FILE) ?? '').goals, {})
})

test('a full events.jsonl moves to events.1.jsonl and the log starts again', async () => {
  const full = `${'{"t":"x","event":"old"}\n'.repeat(Math.ceil(EVENTS_MAX_CHARS / 24))}`
  const { io, text } = memoryIO({ [EVENTS_FILE]: full })

  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.equal(text(EVENTS_ARCHIVE), full)
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['captured'])
})

test('a goal recorded whose event cannot be logged says exactly that', async () => {
  const { io, text } = memoryIO()
  const noLog = { ...io, write: (path: string, t: string, o?: { ifVersion?: number }) => (path === EVENTS_FILE ? Promise.reject(new Error('disk full')) : io.write(path, t, o)) }

  await assert.rejects(onGoalCommand(noLog, S1, 's1', 'tests pass'), /goal was recorded, but its captured event was not logged: Error: disk full/)
  assert.equal(JSON.parse(text(GOAL_FILE) ?? '').goals[S1].condition, 'tests pass')
})

test('two writers racing at the archive boundary keep every line between archive and log', async () => {
  const full = `${'{"t":"x","event":"old"}\n'.repeat(Math.ceil(EVENTS_MAX_CHARS / 24))}`
  const { io, text } = memoryIO({ [EVENTS_FILE]: full })

  // Both read the full log; one archives and restarts it, the other misses and appends.
  await Promise.all([onGoalCommand(io, S1, 's1', 'one'), onGoalCommand(io, 'claude-code:s2', 's2', 'two')])

  // The loser may repeat the full log in the archive; nothing is dropped.
  assert.ok(text(EVENTS_ARCHIVE)?.endsWith(full))
  assert.deepEqual((await readEvents(io)).map(e => e.key).sort(), [S1, 'claude-code:s2'])
})

test('a writer holding a stale full log cannot drop an event from the archive (three-writer race)', async () => {
  // Sized so B's line still fits and C's then rotates.
  const full = `${'{"t":"x","event":"old"}\n'.repeat(Math.floor((EVENTS_MAX_CHARS - 80) / 24))}`
  const { io, text } = memoryIO({ [EVENTS_FILE]: full })
  // A reads the log, then stalls before archiving.
  let release!: () => void
  const stalled = new Promise<void>(r => (release = r))
  let firstRead = true
  const slowA = {
    ...io,
    read: async (path: string) => {
      const r = await io.read(path)
      if (path === EVENTS_FILE && firstRead) {
        firstRead = false
        await stalled
      }
      return r
    },
  }
  const a = appendEvent(slowA, { event: 'A', pad: 'x'.repeat(100) }) // will rotate from its stale read
  await appendEvent(io, { event: 'B', pad: 'x'.repeat(10) }) // still fits
  assert.equal(text(EVENTS_ARCHIVE), undefined)
  await appendEvent(io, { event: 'C', pad: 'x'.repeat(100) }) // rotates, B goes to the archive
  assert.match(text(EVENTS_ARCHIVE) ?? '', /"event":"B"/)
  release()
  await a

  const all = `${text(EVENTS_ARCHIVE)}${text(EVENTS_FILE)}`
  for (const event of ['A', 'B', 'C']) assert.match(all, new RegExp(`"event":"${event}"`), event)
})

test('the archive keeps the newest whole lines within twice the log size', async () => {
  const full = `${'{"t":"x","event":"old"}\n'.repeat(Math.ceil(EVENTS_MAX_CHARS / 24))}`
  const { io, text } = memoryIO({ [EVENTS_FILE]: full, [EVENTS_ARCHIVE]: full.replaceAll('old', 'older') })

  await appendEvent(io, { event: 'new' })

  const archive = text(EVENTS_ARCHIVE) ?? ''
  assert.ok(archive.length <= 2 * EVENTS_MAX_CHARS)
  assert.ok(archive.endsWith(full))
  assert.match(archive, /^\{"t":"x","event":"older"\}\n/)
})

test('goal.json keeps only the newest ended goals; running ones are never pruned', async () => {
  let n = 0
  const { io, text } = memoryIO({}, () => `2026-12-01T00:00:${String(n++).padStart(6, '0')}Z`)
  await onGoalCommand(io, 'claude-code:running', 'running', 'still going')
  for (let i = 0; i < MAX_ENDED_GOALS + 5; i++) {
    await onGoalCommand(io, `claude-code:e${i}`, `e${i}`, 'done')
    await onGoalCommand(io, `claude-code:e${i}`, `e${i}`, 'clear')
  }

  const goals = JSON.parse(text(GOAL_FILE) ?? '').goals
  assert.equal(Object.keys(goals).length, MAX_ENDED_GOALS + 1)
  assert.equal(goals['claude-code:running'].state, 'active')
  assert.equal(goals['claude-code:e0'], undefined)
  assert.equal(goals[`claude-code:e${MAX_ENDED_GOALS + 4}`].state, 'cleared')
})

test('an event appended to a log cut mid-line gets a line of its own', async () => {
  const { io, text } = memoryIO({ [EVENTS_FILE]: '{"t":"x","event":"old"}\n{"t":"x","ev' })

  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.deepEqual((await readEvents(io)).map(e => e.event), ['old', 'captured'])
  assert.match(text(EVENTS_FILE) ?? '', /"ev\n\{/)
})

test('readEvents skips lines that parse but are not events', async () => {
  const { io } = memoryIO({ [EVENTS_FILE]: 'null\n42\n"x"\n{"t":"x"}\n{"t":"x","event":"ok"}\n' })
  assert.deepEqual((await readEvents(io)).map(e => e.event), ['ok'])
})

test('goal.json keeps only the newest running goals of sessions long gone', async () => {
  let n = 0
  const { io, text } = memoryIO({}, () => `2026-12-01T00:00:${String(n++).padStart(6, '0')}Z`)
  for (let i = 0; i < MAX_RUNNING_GOALS + 3; i++) await onGoalCommand(io, `claude-code:r${i}`, `r${i}`, 'going')

  const goals = JSON.parse(text(GOAL_FILE) ?? '').goals
  assert.equal(Object.keys(goals).length, MAX_RUNNING_GOALS)
  assert.equal(goals['claude-code:r0'], undefined)
  assert.equal(goals[`claude-code:r${MAX_RUNNING_GOALS + 2}`].state, 'active')
})

test('pruning survives an updatedAt that is not a string', async () => {
  const odd = { sessionId: 'x', condition: 'c', state: 'cleared', createdAt: '', updatedAt: { toString: null }, rotations: 0 }
  const { io } = memoryIO({ [GOAL_FILE]: JSON.stringify({ version: 1, goals: { 'claude-code:x': odd, 'claude-code:y': { ...odd, updatedAt: '2026' } } }) })

  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.equal((await goalFor(io, S1))?.state, 'active')
})

test('a goal just captured is never pruned, even when its stamp ties at the cap', async () => {
  const now = '2026-12-01T00:00:00.000Z'
  const goals = Object.fromEntries(
    Array.from({ length: MAX_RUNNING_GOALS }, (_, i) => [`claude-code:r${i}`, { sessionId: `r${i}`, condition: 'c', state: 'active', createdAt: now, updatedAt: now, rotations: 0 }]),
  )
  const { io } = memoryIO({ [GOAL_FILE]: JSON.stringify({ version: 1, goals }) }, () => now)

  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.equal((await goalFor(io, S1))?.state, 'active')
  assert.equal(Object.keys((await readGoals(io)).goals).length, MAX_RUNNING_GOALS)
})
