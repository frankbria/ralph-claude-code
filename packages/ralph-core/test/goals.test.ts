import assert from 'node:assert/strict'
import { test } from 'node:test'

import { display, GOAL_FILE, goalFor, parseGoals, sessionKey, statusReport, type GoalRecord } from '../src/index.ts'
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
  for (const text of [undefined, '', '{', 'null', '[]', '{"version":1,"goals":[]}', '{"version":1,"goals":"x"}', '{"goals":{}}']) {
    assert.deepEqual(parseGoals(text), { version: 1, goals: {} }, String(text))
  }
})

test('another schema version reads as no goals; a malformed entry is dropped', () => {
  const goals = { 'claude-code:s1': record, 'claude-code:s2': { condition: 'x' }, 'claude-code:s3': null }
  assert.deepEqual(parseGoals(JSON.stringify({ version: 2, goals })).goals, {})
  assert.deepEqual(parseGoals(JSON.stringify({ version: 1, goals })).goals, { 'claude-code:s1': record })
})

test('goalFor reads a session goal through IO', async () => {
  const { io } = memoryIO({ [GOAL_FILE]: JSON.stringify({ version: 1, goals: { 'claude-code:s1': record } }) })
  assert.deepEqual(await goalFor(io, 'claude-code:s1'), record)
  assert.equal(await goalFor(io, 'claude-code:s2'), undefined)
  assert.equal(await goalFor(memoryIO().io, 'claude-code:s1'), undefined)
  for (const key of ['constructor', '__proto__', 'toString']) assert.equal(await goalFor(io, key), undefined, key)
})

test('status reports the goal, its state and rotations, or that there is none', () => {
  assert.equal(statusReport(undefined), 'no goal recorded for this session')
  assert.equal(statusReport(record), 'goal active\ncondition: all tests in test/auth pass\nrotations: 2')
})

test('an entry without a known state or a whole rotations count is dropped', () => {
  assert.deepEqual(parseGoals(JSON.stringify({ version: 1, goals: { s: { ...record, state: 'done' } } })).goals, {})
  for (const rotations of [undefined, '1', 1.5, -1, { toString: null }]) {
    const goals = { 'claude-code:s1': { ...record, rotations } }
    assert.deepEqual(parseGoals(JSON.stringify({ version: 1, goals })).goals, {}, JSON.stringify(rotations) ?? "undefined")
  }
})

test('a goal file that cannot be read (e.g. permissions) reads as no goals', async () => {
  const { io } = memoryIO()
  const denied = { ...io, read: () => Promise.reject(new Error('EACCES')) }
  assert.deepEqual(await goalFor(denied, 'claude-code:s1'), undefined)
})

test('status turns control characters from goal.json into ?', () => {
  assert.equal(display('a\u001b[2Jb\u0007c\u009bd'), 'a?[2Jb?c?d')
  assert.equal(display('x\u202ey\u2066z\u2028w\u2029v'), 'x?y?z?w?v')
  const report = statusReport({ ...record, condition: 'x\u001b[2Jy', state: 'active\r' as GoalRecord['state'] })
  assert.equal(report, 'goal active?\ncondition: x?[2Jy\nrotations: 2')
})
