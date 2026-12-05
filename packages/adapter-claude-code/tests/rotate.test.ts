import { expect, test } from 'claude-code/testing'

import { compactions, context, engine, events, fork, goals, ralph, ran, slash, statusLines, toasts, turnEnd, version, world } from './world.ts'

const C = 'all tests in test/auth pass'
const DEAD_END = '- mocking the clock: the suite uses real time (abandoned)'

test('a long goal runs past three rotations: each compacts with the packet, the goal stays active, context drops', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  fork.text = `## 2. Done so far\nsome\n## 3. Evidence to re-surface\nnpm test\n## 6. Dead ends\n${DEAD_END}`

  for (let i = 1; i <= 4; i++) {
    context.tokens = 650_000 // grew past 600K again
    await $.turn.complete(turnEnd)
    expect(context.tokens).toBe(undefined) // compacted; unknown until the next request
    context.tokens = 43_000 // the first reading after a compaction (M0 U7: ~43K)
    await $.turn.complete(turnEnd) // under the threshold: nothing happens
    expect(compactions).toHaveLength(i)
    expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ state: 'active', rotations: i }))
  }

  // The native goal was never re-armed: compaction keeps it (ADR 0003 H1).
  expect(ran).toEqual([`goal ${C}`, 'compact', 'compact', 'compact', 'compact'])
  expect(events().filter(e => e.event === 'rotated').map(e => (e as { rotation?: number }).rotation)).toEqual([1, 2, 3, 4])
  expect(statusLines.at(-1)).toBe('goal active · ctx 43K/1M · rotation 4')
})

test('the compaction answers with the packet: re-surface evidence first, never retry a dead end, then the handoff', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  fork.text = `## 3. Evidence to re-surface\nnpm test -- test/auth\n## 6. Dead ends\n${DEAD_END}`
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  const [compaction] = compactions
  expect(compaction?.messages).toHaveLength(1)
  const packet = compaction?.messages[0]?.text ?? ''
  expect(packet).not.toContain('core summary')
  expect(packet).toMatch(/^Ralph rotated this session's context \(rotation 1\)/)
  expect(packet).toContain('First, rerun the commands under "3. Evidence to re-surface"')
  expect(packet).toContain('Do not retry anything under "6. Dead ends"')
  expect(packet).toContain(`## 6. Dead ends\n\n${DEAD_END}`)
  expect(packet).toContain(`## 1. Goal\n\n    ${C}`)
})

test('the handoff is on disk before the compaction starts', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(compactions[0]?.handoffBefore).toContain('<!-- ralph-handoff 1 -->')
  const order = events().map(e => e.event)
  expect(order.indexOf('handoff')).toBeLessThan(order.indexOf('rotated'))
})

test('a compaction Ralph did not start keeps core summary', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))

  await $.command.run(slash('compact'))

  expect(compactions[0]?.messages[0]?.text).toBe('core summary')
  expect(goals()['claude-code:s1']?.rotations).toBe(0)
})

test('a refused /compact counts no rotation and says why', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  engine.refuse = 'compact'
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(goals()['claude-code:s1']?.rotations).toBe(0)
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'failed', during: 'rotate' }))
  expect(toasts.at(-1)).toContain('ralph: could not rotate the context')

  // The packet is gone: a later /compact the person runs keeps core's summary.
  engine.refuse = undefined
  await $.command.run(slash('compact'))
  expect(compactions.at(-1)?.messages[0]?.text).toBe('core summary')
})

test('a Claude Code older than 2.1.332 is never rotated', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  Object.assign(version, { version: '2.1.300 (Claude Code)', base: '2.1.300' })
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(0)
  expect(fork.prompts).toHaveLength(0)
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'rotation-skipped', reason: 'claude-code 2.1.300 (Claude Code) is older than 2.1.332' }))
})

test('/ralph status counts the rotations', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000
  await $.turn.complete(turnEnd)

  expect((await $.command.run(ralph('status'))).text).toContain('rotations: 1')
})
