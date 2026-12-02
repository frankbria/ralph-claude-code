import assert from 'node:assert/strict'
import { test } from 'node:test'

import { GOAL_FILE, goalFor, parseGoals, sessionKey, statusReport, type GoalRecord } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const record: GoalRecord = {
  sessionId: 's1',
  condition: 'all tests in test/auth pass',
  state: 'active',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  rotations: 2,
}

test('a session key carries the agent and the session id', () => {
  assert.equal(sessionKey('claude-code', 's1'), 'claude-code:s1')
})

test('missing, corrupt or wrong-shaped goal.json reads as no goals', () => {
  for (const text of [undefined, '', '{', 'null', '[]', '{"goals":[]}', '{"goals":"x"}']) {
    assert.deepEqual(parseGoals(text), { version: 1, goals: {} }, String(text))
  }
})

test('goalFor reads a session goal through IO', async () => {
  const { io } = memoryIO({ [GOAL_FILE]: JSON.stringify({ version: 1, goals: { 'claude-code:s1': record } }) })
  assert.deepEqual(await goalFor(io, 'claude-code:s1'), record)
  assert.equal(await goalFor(io, 'claude-code:s2'), undefined)
  assert.equal(await goalFor(memoryIO().io, 'claude-code:s1'), undefined)
})

test('status reports the goal, its state and rotations, or that there is none', () => {
  assert.equal(statusReport(undefined), 'no goal recorded for this session')
  assert.equal(statusReport(record), 'goal active\ncondition: all tests in test/auth pass\nrotations: 2')
})
