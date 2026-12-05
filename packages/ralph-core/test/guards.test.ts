import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  goalFor,
  guardSkip,
  NO_PROGRESS_ROTATIONS,
  onGoalCommand,
  pauseGoal,
  progressFingerprint,
  readEvents,
  recordRotation,
  resumeGoal,
  rotationConfig,
  stalled,
  statusLine,
  statusReport,
  type GoalRecord,
  type RotationConfig,
} from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const S1 = 'claude-code:s1'
const config = (options: Record<string, unknown> = {}) => (rotationConfig(options) as { config: RotationConfig }).config
const goal = (rotations: number, extra: Partial<GoalRecord> = {}): GoalRecord => ({ sessionId: 's1', condition: 'c', state: 'active', createdAt: '', updatedAt: '', rotations, ...extra })

test('the loop-guard settings: min turns 3 and max rotations 20 by default, whole numbers, 0 = no limit', () => {
  assert.equal(config().minTurns, 3)
  assert.equal(config().maxRotations, 20)
  assert.equal(config({ minTurnsBetweenRotations: 0, maxRotations: 0 }).minTurns, 0)
  assert.deepEqual(rotationConfig({ minTurnsBetweenRotations: -1 }), { error: 'minTurnsBetweenRotations must be a whole number, 0 (no minimum) or more, not -1' })
  assert.deepEqual(rotationConfig({ maxRotations: 2.5 }), { error: 'maxRotations must be a whole number, 0 (no limit) or more, not 2.5' })
})

test('guardSkip: too few turns since the last rotation, or the goal at its rotation limit', () => {
  const c = config()
  assert.equal(guardSkip(c, goal(1), 1), 'min-turns (1 of 3)')
  assert.equal(guardSkip(c, goal(1), 3), undefined)
  // No rotation seen by this process (a fresh session, a reload): nothing to wait for.
  assert.equal(guardSkip(c, goal(1), undefined), undefined)
  assert.equal(guardSkip(c, goal(20), 5), 'max-rotations (20)')
  assert.equal(guardSkip(c, goal(19), 5), undefined)
  assert.equal(guardSkip(config({ maxRotations: 0, minTurnsBetweenRotations: 0 }), goal(500), 0), undefined)
})

test('the progress fingerprint changes with a commit, a staged or unstaged edit, and a new file; not otherwise', () => {
  const base = { head: 'abc', status: '## main\n M a.ts\n', diff: 'diff --git a/a.ts' }
  const fp = progressFingerprint(base)
  assert.equal(progressFingerprint({ ...base }), fp)
  assert.notEqual(progressFingerprint({ ...base, head: 'abd' }), fp)
  assert.notEqual(progressFingerprint({ ...base, diff: 'diff --git a/a.ts\n+x' }), fp)
  assert.notEqual(progressFingerprint({ ...base, status: '## main\n M a.ts\n?? b.ts\n' }), fp)
  assert.ok(fp.length < 80, 'a hash, not the diff')
  // Ralph's own files, which every rotation writes, are not progress.
  assert.equal(progressFingerprint({ ...base, status: '## main\n M a.ts\n?? .ralph/\n M .ralph/goal.json\n?? .ralph\n' }), fp)
  assert.notEqual(progressFingerprint({ ...base, status: '## main\n M a.ts\n?? .ralphrc\n' }), fp)
  // A session started in app/: git reports Ralph's files from the repository root.
  assert.equal(progressFingerprint({ ...base, status: '## main\n M a.ts\n?? app/.ralph/\n M app/.ralph/goal.json\n' }), fp)
  assert.notEqual(progressFingerprint({ ...base, status: '## main\n M a.ts\n?? app/.ralphrc\n' }), fp)
})

test('stalled: the second rotation in a row with nothing changed', () => {
  assert.equal(NO_PROGRESS_ROTATIONS, 2)
  assert.equal(stalled(goal(1, { progress: 'f1' }), 'f1'), false, 'one interval without progress')
  assert.equal(stalled(goal(2, { progress: 'f1', stale: 1 }), 'f1'), true)
  assert.equal(stalled(goal(2, { progress: 'f1', stale: 1 }), 'f2'), false)
  // No fingerprint (not a git repository): never stalled.
  assert.equal(stalled(goal(2, { progress: 'f1', stale: 1 }), undefined), false)
})

test('recordRotation keeps the fingerprint and counts rotations that changed nothing', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'c')
  await recordRotation(io, S1, 'c', {}, 'f1')
  assert.deepEqual([(await goalFor(io, S1))?.progress, (await goalFor(io, S1))?.stale], ['f1', 0])
  await recordRotation(io, S1, 'c', {}, 'f1')
  assert.equal((await goalFor(io, S1))?.stale, 1)
  await recordRotation(io, S1, 'c', {}, 'f2')
  assert.equal((await goalFor(io, S1))?.stale, 0)
  // Unknown fingerprint: no claim either way.
  await recordRotation(io, S1, 'c')
  assert.deepEqual([(await goalFor(io, S1))?.progress, (await goalFor(io, S1))?.stale], [undefined, 0])
})

test('a pause for no progress is shown as such and cleared by resume, with a fresh count', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'c')
  await recordRotation(io, S1, 'c', {}, 'f1')
  await recordRotation(io, S1, 'c', {}, 'f1')
  const paused = await pauseGoal(io, S1, 'no progress')
  assert.equal(paused?.pausedFor, 'no progress')
  assert.equal(statusLine(paused, undefined), 'goal paused (no progress) · rotation 2')
  assert.match(statusReport(paused), /^goal paused \(no progress\)\n/)
  assert.deepEqual((await readEvents(io)).at(-1), { t: '2026-12-01T00:00:00.000Z', event: 'paused', key: S1, condition: 'c', reason: 'no progress' })
  const { goal: resumed } = await resumeGoal(io, S1)
  assert.deepEqual([resumed?.state, resumed?.pausedFor, resumed?.stale], ['active', undefined, 0])
})
