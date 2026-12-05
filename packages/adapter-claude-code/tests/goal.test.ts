import { expect, test } from 'claude-code/testing'

import { events, files, goals, ralph, ran, session, slash, toasts, world } from './world.ts'

test('/goal X writes goal.json under claude-code:<sessionId> and the native /goal still runs', async ($, on) => {
  world(on)

  await $.command.run(slash('goal', 'all tests in test/auth pass'))

  const goal = goals()['claude-code:s1']
  expect(goal?.condition).toBe('all tests in test/auth pass')
  expect(goal?.state).toBe('active')
  expect(goal?.sessionId).toBe('s1')
  expect(Object.keys(goal ?? {}).sort()).toEqual(['condition', 'createdAt', 'rotations', 'sessionId', 'state', 'updatedAt'])
  expect(events()).toEqual([expect.objectContaining({ event: 'captured', key: 'claude-code:s1' })])
  expect(ran).toEqual(['goal all tests in test/auth pass'])
})

test('/goal clear marks the goal cleared and logs it', async ($, on) => {
  world(on)

  await $.command.run(slash('goal', 'tests pass'))
  await $.command.run(slash('goal', 'clear'))

  expect(goals()['claude-code:s1']?.state).toBe('cleared')
  expect(events().map(e => e.event)).toEqual(['captured', 'cleared'])
  expect(ran).toEqual(['goal tests pass', 'goal clear'])
})

test('/goal Stop (a native alias of clear) marks the goal cleared, not a new goal', async ($, on) => {
  world(on)

  await $.command.run(slash('goal', 'tests pass'))
  await $.command.run(slash('goal', 'Stop'))

  expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ condition: 'tests pass', state: 'cleared' }))
})

test('two sessions in the same repo keep separate goals', async ($, on) => {
  world(on)

  session.id = 's1'
  await $.command.run(slash('goal', 'session one goal'))
  session.id = 's2'
  await $.command.run(slash('goal', 'session two goal'))
  await $.command.run(slash('goal', 'clear'))

  expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ condition: 'session one goal', state: 'active' }))
  expect(goals()['claude-code:s2']).toEqual(expect.objectContaining({ condition: 'session two goal', state: 'cleared' }))
  session.id = 's1'
  expect((await $.command.run(ralph('status'))).text).toContain('condition: session one goal')
})

test('a goal.json Ralph cannot read is left alone, the failure logged, and /goal still runs', async ($, on) => {
  world(on, { '.ralph/goal.json': '{"version":9}' })

  await $.command.run(slash('goal', 'tests pass'))

  expect(files.get('.ralph/goal.json')?.text).toBe('{"version":9}')
  expect(events()).toEqual([expect.objectContaining({ event: 'failed', key: 'claude-code:s1' })])
  expect(toasts[0]).toContain('could not record the goal')
  expect(ran).toEqual(['goal tests pass'])
})

test('when the session id is unavailable the failure is logged and /goal still runs', async ($, on) => {
  world(on)
  session.id = 'unavailable'

  await $.command.run(slash('goal', 'tests pass'))

  expect(events()).toEqual([expect.objectContaining({ event: 'failed', during: 'goal' })])
  expect(ran).toEqual(['goal tests pass'])
})
