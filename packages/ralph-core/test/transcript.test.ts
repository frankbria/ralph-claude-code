import assert from 'node:assert/strict'
import { test } from 'node:test'

import { nativeGoalFromTranscript, scanNativeGoal, TRANSCRIPT_CHUNK, TRANSCRIPT_SCAN_MAX } from '../src/index.ts'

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

test('a goal_status record without a boolean met is skipped, not read as active', () => {
  assert.deepEqual(read(SET, MET, row({ met: 'yes' }), row({ reason: 'no verdict field' })), { state: 'met', condition: 'flag exists' })
})

test('the scan reads back from the end until a step holds a goal record', async () => {
  const pad = (n: number) => `${'{"type":"assistant"}'.padEnd(99, ' ')}\n`.repeat(n)
  // A verdict, then 2.5 MiB of later work.
  const text = `${SET}\n${MET}\n${pad(26_000)}`
  const reads: number[] = []
  const native = await scanNativeGoal(text.length, async (offset, length) => (reads.push(offset), text.slice(offset, offset + length)))

  assert.deepEqual(native, { state: 'met', condition: 'flag exists' })
  assert.equal(reads.length, 3)
  assert.equal(reads[0], text.length - TRANSCRIPT_CHUNK)
})

test('a record cut by a step boundary is read whole from the overlap', async () => {
  // The first step starts 19 characters before the end of the MET line, so it
  // sees only a cut tail; the second step reads the line whole.
  const text = `${'x'.repeat(100)}\n${MET}\n${'y'.repeat(TRANSCRIPT_CHUNK - 20)}`
  assert.ok(text.length - TRANSCRIPT_CHUNK > 101 && text.length - TRANSCRIPT_CHUNK < 101 + MET.length)
  const native = await scanNativeGoal(text.length, async (offset, length) => text.slice(offset, offset + length))
  assert.equal(native.state, 'met')
})

test('the scan stops at 64 MiB and at the start of the file', async () => {
  let reads = 0
  const none = await scanNativeGoal(TRANSCRIPT_SCAN_MAX * 2, async () => (reads++, 'x'))
  assert.deepEqual(none, { state: 'none' })
  assert.equal(reads, TRANSCRIPT_SCAN_MAX / TRANSCRIPT_CHUNK)
  assert.deepEqual(await scanNativeGoal(0, async () => SET), { state: 'none' })
})

test('the newest record wins even when an older verdict lies further back', async () => {
  const pad = `${'{"type":"assistant"}'.padEnd(99, ' ')}\n`.repeat(15_000)
  const text = `${MET}\n${pad}${SET}\n${pad}`
  assert.deepEqual(await scanNativeGoal(text.length, async (o, l) => text.slice(o, o + l)), { state: 'active', condition: 'flag exists' })
})

test('a record longer than the old 64 KiB overlap is still read whole across a boundary', async () => {
  const longMet = row({ met: true, reason: 'r'.repeat(200_000) })
  // The first step starts inside longMet, 100,000 characters before its end
  // (more than a 64 KiB overlap would re-read).
  const text = `${'x'.repeat(100)}\n${SET}\n${longMet}\n${'y'.repeat(TRANSCRIPT_CHUNK - 100_000)}`
  assert.equal((await scanNativeGoal(text.length, async (o, l) => text.slice(o, o + l))).state, 'met')
})
