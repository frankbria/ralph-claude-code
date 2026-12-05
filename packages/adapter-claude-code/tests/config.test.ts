import { expect, test } from 'claude-code/testing'

import { context, goals, ralph, slash, toasts, world } from './world.ts'

const C = 'all tests in test/auth pass'

test('without settings, /ralph status shows the default threshold: 60% of the window', async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))

  expect((await $.command.run(ralph('status'))).text).toContain('rotation: at 600K: 60% of the window')
})

test('userConfig thresholds are read at load: the lower one counts', { options: { rotateAtPercent: 50, rotateAtTokens: 300_000 } }, async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))

  expect((await $.command.run(ralph('status'))).text).toContain('rotation: at 300K: 50% of the window or 300K tokens, whichever comes first')
  context.window = 200_000
  expect((await $.command.run(ralph('status'))).text).toContain('rotation: at 100K:')
})

test('rotation can be turned off', { options: { rotate: false } }, async ($, on) => {
  world(on)
  await $.command.run(slash('goal', C))

  expect((await $.command.run(ralph('status'))).text).toContain('rotation: off (rotate is false)')
})

test('an invalid value turns rotation off with a clear message; the goal is still kept', { options: { rotateAtPercent: 99 } }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '.', surface: null, isInteractive: false })
  await $.command.run(slash('goal', C))

  expect(toasts).toEqual(['ralph: rotation is off: rotateAtPercent must be a whole number from 0 (off) to 95, not 99'])
  expect((await $.command.run(ralph('status'))).text).toContain('rotation: off (invalid setting: rotateAtPercent must be a whole number from 0 (off) to 95, not 99)')
  expect(goals()['claude-code:s1']?.state).toBe('active')
})

test('both thresholds at 0 with rotation on is rejected', { options: { rotateAtPercent: 0, rotateAtTokens: 0 } }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '.', surface: null, isInteractive: false })

  expect(toasts.at(-1)).toContain('rotateAtPercent and rotateAtTokens are both 0')
})

test('an invalid setting shows in /ralph status before any goal starts', { options: { rotateAtPercent: 99 } }, async ($, on) => {
  world(on)

  expect((await $.command.run(ralph('status'))).text).toBe('no goal recorded for this session\nrotation: off (invalid setting: rotateAtPercent must be a whole number from 0 (off) to 95, not 99)')
})
