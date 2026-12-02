import assert from 'node:assert/strict'
import { test } from 'node:test'

import { nativeGoalFromTranscript } from '../src/index.ts'

// Shapes as Claude Code 2.1.333 writes them (live run, 2026-12-02).
const row = (attachment: object) =>
  JSON.stringify({ type: 'attachment', sessionId: 'x', attachment: { type: 'goal_status', condition: 'flag exists', ...attachment } })
const SET = row({ met: false, sentinel: true })
const UNMET = row({ met: false, reason: 'not yet' })
const MET = row({ met: true, reason: 'ls shows it', iterations: 1 })
const CLEARED = row({ met: true, sentinel: true })
const OTHER = '{"type":"user","message":{"content":"mentions \\"goal_status\\" in text"}}'

const read = (...lines: string[]) => nativeGoalFromTranscript(`${lines.join('\n')}\n`)

test('the last goal_status record decides the native goal state', () => {
  assert.deepEqual(read(), { state: 'none' })
  assert.deepEqual(read(OTHER), { state: 'none' })
  assert.deepEqual(read(SET), { state: 'active', condition: 'flag exists' })
  assert.deepEqual(read(SET, UNMET), { state: 'active', condition: 'flag exists' })
  assert.deepEqual(read(SET, UNMET, MET), { state: 'met', condition: 'flag exists' })
  assert.deepEqual(read(SET, CLEARED), { state: 'cleared', condition: 'flag exists' })
  assert.deepEqual(read(SET, MET, OTHER, SET), { state: 'active', condition: 'flag exists' })
})

test('a line cut by a ranged read is skipped, not fatal', () => {
  assert.deepEqual(read(MET.slice(20), SET.slice(0, 40)), { state: 'none' })
  assert.deepEqual(read(MET.slice(20), SET), { state: 'active', condition: 'flag exists' })
})

test('a record without a condition still gives a state', () => {
  assert.deepEqual(read(JSON.stringify({ attachment: { type: 'goal_status', met: true } })), { state: 'met' })
})
