import { expect, test } from 'claude-code/testing'

import { ralph, registered, world } from './world.ts'

const GOALS = JSON.stringify({
  version: 1,
  goals: {
    'claude-code:s1': {
      sessionId: 's1',
      condition: 'all tests in test/auth pass',
      state: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      rotations: 0,
    },
  },
})

test('session start registers /ralph', async ($, on) => {
  world(on)

  await $.session.start({ cwd: '.', surface: null, isInteractive: false })

  expect(registered).toEqual(['ralph'])
})

test('/ralph status with no goal file says there is no goal', async ($, on) => {
  world(on)

  const { text } = await $.command.run(ralph('status'))

  expect(text).toBe('no goal recorded for this session\nrotation: at 600K: 60% of the window')
})

test('/ralph status (and bare /ralph) reads this session goal from .ralph/goal.json', async ($, on) => {
  world(on, { '.ralph/goal.json': GOALS })

  for (const args of ['status', '']) {
    const { text } = await $.command.run(ralph(args))
    expect(text).toContain('goal active')
    expect(text).toContain('condition: all tests in test/auth pass')
  }
})

test('/ralph status does not show another session goal', async ($, on) => {
  world(on, { '.ralph/goal.json': GOALS.replace('claude-code:s1', 'claude-code:s2') })

  const { text } = await $.command.run(ralph('status'))

  expect(text).toBe('no goal recorded for this session\nrotation: at 600K: 60% of the window')
})

test('an unknown subcommand prints usage', async ($, on) => {
  world(on)

  const { text } = await $.command.run(ralph('frobnicate'))

  expect(text).toContain('unknown subcommand "frobnicate"')
  expect(text).toContain('usage: /ralph status | pause | resume')
})
