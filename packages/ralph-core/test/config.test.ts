import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_ROTATION, rotationConfig, rotationDue, rotationSummary, rotationThreshold, statusReport } from '../src/index.ts'

test('no options: the defaults (rotate at 60% of the window)', () => {
  assert.deepEqual(rotationConfig({}), { config: DEFAULT_ROTATION })
  assert.deepEqual(DEFAULT_ROTATION, { rotate: true, atPercent: 60, atTokens: 0, minTurns: 3, maxRotations: 20, by: 'compact' })
})

test('valid thresholds are taken as given', () => {
  assert.deepEqual(rotationConfig({ rotateAtPercent: 0, rotateAtTokens: 600_000 }), { config: { rotate: true, atPercent: 0, atTokens: 600_000, minTurns: 3, maxRotations: 20, by: 'compact' } })
  assert.deepEqual(rotationConfig({ rotate: false, rotateAtPercent: 0, rotateAtTokens: 0 }), { config: { rotate: false, atPercent: 0, atTokens: 0, minTurns: 3, maxRotations: 20, by: 'compact' } })
  assert.deepEqual(rotationConfig({ rotateAtPercent: 95 }), { config: { rotate: true, atPercent: 95, atTokens: 0, minTurns: 3, maxRotations: 20, by: 'compact' } })
})

test('invalid values are rejected with a message naming the field', () => {
  for (const [options, field] of [
    [{ rotateAtPercent: 96 }, /rotateAtPercent must be a whole number from 0 \(off\) to 95, not 96/],
    [{ rotateAtPercent: -1 }, /rotateAtPercent/],
    [{ rotateAtPercent: 50.5 }, /rotateAtPercent/],
    [{ rotateAtPercent: '60' }, /rotateAtPercent .* not "60"/],
    [{ rotateAtTokens: -5 }, /rotateAtTokens must be a whole number, 0 \(off\) or more, not -5/],
    [{ rotateAtTokens: 1.5 }, /rotateAtTokens/],
    [{ rotate: 'yes' }, /rotate must be true or false/],
    [{ rotateAtPercent: 0, rotateAtTokens: 0 }, /both 0/],
    [{ rotateBy: 'reset' }, /rotateBy must be "compact" or "clear", not "reset"/],
    [{ rotateBy: 1 }, /rotateBy/],
  ] as const) {
    const result = rotationConfig(options)
    assert.ok('error' in result, JSON.stringify(options))
    assert.match(result.error, field)
  }
})

test('the threshold is the lower of percent and tokens; none when rotation is off', () => {
  const cfg = (o: Record<string, unknown>) => {
    const r = rotationConfig(o)
    if ('error' in r) throw new Error(r.error)
    return r.config
  }
  assert.equal(rotationThreshold(cfg({}), 1_000_000), 600_000)
  assert.equal(rotationThreshold(cfg({ rotateAtTokens: 400_000 }), 1_000_000), 400_000)
  assert.equal(rotationThreshold(cfg({ rotateAtTokens: 400_000 }), 200_000), 120_000)
  assert.equal(rotationThreshold(cfg({ rotateAtTokens: 400_000 }), undefined), 400_000)
  assert.equal(rotationThreshold(cfg({}), undefined), undefined)
  // 95% of a 201-token window is 190.95: due at 191, never at 190 (Codex review).
  assert.equal(rotationThreshold(cfg({ rotateAtPercent: 95 }), 201), 191)
  assert.equal(rotationThreshold(cfg({ rotate: false }), 1_000_000), undefined)
})

test('a rotation is due at the threshold, never with unknown context', () => {
  const { config } = rotationConfig({}) as { config: typeof DEFAULT_ROTATION }
  assert.equal(rotationDue(config, { tokens: 599_999, window: 1_000_000 }), false)
  assert.equal(rotationDue(config, { tokens: 600_000, window: 1_000_000 }), true)
  assert.equal(rotationDue(config, { window: 1_000_000 }), false) // right after a compaction (M0 U5)
  assert.equal(rotationDue(config, undefined), false)
  assert.equal(rotationDue({ ...config, rotate: false }, { tokens: 900_000, window: 1_000_000 }), false)
})

test('/ralph status describes the rotation settings', () => {
  assert.equal(rotationSummary(rotationConfig({}), 1_000_000), 'at 600K: 60% of the window')
  assert.equal(rotationSummary(rotationConfig({ rotateAtTokens: 400_000 }), 1_000_000), 'at 400K: 60% of the window or 400K tokens, whichever comes first')
  assert.equal(rotationSummary(rotationConfig({}), undefined), 'at 60% of the window')
  assert.equal(rotationSummary(rotationConfig({ rotate: false }), 1_000_000), 'off (rotate is false)')
  assert.match(rotationSummary(rotationConfig({ rotateAtPercent: 99 }), 1_000_000), /^off \(invalid setting: rotateAtPercent/)
  const goal = { sessionId: 's1', condition: 'c', state: 'active' as const, createdAt: '', updatedAt: '', rotations: 0 }
  assert.equal(statusReport(goal, undefined, 'at 600K: 60% of the window'), 'goal active\ncondition: c\nrotations: 0\nrotation: at 600K: 60% of the window')
})

test('an invalid value that JSON cannot show still gives an error, never a throw', () => {
  assert.deepEqual(rotationConfig({ rotateAtTokens: 600_000n }), { error: 'rotateAtTokens must be a whole number, 0 (off) or more, not 600000' })
  assert.deepEqual(rotationConfig({ rotateAtTokens: Object.create(null) }), { error: 'rotateAtTokens must be a whole number, 0 (off) or more, not {}' })
  const bare = Object.create(null)
  bare.toJSON = () => undefined
  assert.deepEqual(rotationConfig({ rotateAtTokens: bare }), { error: 'rotateAtTokens must be a whole number, 0 (off) or more, not a value that cannot be shown' })
})

test('/ralph status shows the rotation settings with no goal too', () => {
  assert.equal(statusReport(undefined, undefined, 'off (invalid setting: x)'), 'no goal recorded for this session\nrotation: off (invalid setting: x)')
})

test('rotateBy: compaction (H1) by default, /clear + re-arm (H3) only when chosen', () => {
  const by = (o: Record<string, unknown>) => {
    const r = rotationConfig(o)
    if ('error' in r) throw new Error(r.error)
    return r.config.by
  }
  assert.equal(by({}), 'compact')
  assert.equal(by({ rotateBy: 'compact' }), 'compact')
  assert.equal(by({ rotateBy: 'clear' }), 'clear')
  assert.equal(rotationSummary(rotationConfig({ rotateBy: 'clear' }), 1_000_000), 'at 600K: 60% of the window, by /clear and re-arm')
  assert.equal(rotationSummary(rotationConfig({}), 1_000_000), 'at 600K: 60% of the window')
})
