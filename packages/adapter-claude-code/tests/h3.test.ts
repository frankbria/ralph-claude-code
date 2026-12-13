// H3 (ADR 0003's fallback, #450): with `rotateBy: clear`, a rotation is
// /clear, then the goal re-armed from Ralph's record, the packet handed to the
// new session at its start. The default stays H1 (compaction).
import { expect, test } from 'claude-code/testing'

import { compactions, context, engine, events, fork, goals, nativeStop, ralph, ran, session, slash, starts, stopEvent, submitted, toasts, turnEnd, world, repo } from './world.ts'

const C = 'all tests in test/auth pass'
const H3 = { options: { rotateBy: 'clear' } }
const UNMET = `[${C}]: 3 tests still fail`

test('the default rotation is compaction (H1): no /clear', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(ran).toEqual([`goal ${C}`, 'compact'])
  expect(starts).toEqual([])
})

test('rotateBy clear: the handoff is written, the session cleared, the goal re-armed in the new one with the packet as its context', H3, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  fork.text = '## 3. Evidence to re-surface\nnpm test -- test/auth\n## 6. Dead ends\n- mocking the clock'
  nativeStop.block = UNMET
  context.tokens = 650_000

  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  // Re-armed inline, right after the clear (no timer): nothing can land between the claim and the run.
  expect(ran).toEqual([`goal ${C}`, 'clear', `goal ${C}`])
  expect(compactions).toEqual([])
  expect(Object.keys(goals())).toEqual(['claude-code:s1~1'])
  const goal = goals()['claude-code:s1~1'] as Record<string, unknown>
  expect(goal).toEqual(expect.objectContaining({ condition: C, state: 'active', rotations: 1, sessionId: 's1~1' }))
  expect(goal.needsRearm).toBe(undefined)
  const [start] = starts
  expect(start?.additionalContext).toHaveLength(1)
  const packet = start?.additionalContext?.[0] ?? ''
  expect(packet).toMatch(/^Ralph rotated this session's context \(rotation 1\) by clearing it/)
  expect(packet).toContain('First, rerun these commands from "3. Evidence to re-surface"')
  expect(packet).toContain('## 6. Dead ends\n\n- mocking the clock')
  expect(events().map(e => e.event)).toEqual(['captured', 'handoff', 'carried', 'rotated', 'rearmed'])
  expect(events().find(e => e.event === 'rotated')).toEqual(expect.objectContaining({ key: 'claude-code:s1~1', via: 'clear', rotation: 1 }))
  expect((await $.command.run(ralph('status'))).text).toContain('by /clear and re-arm')
})

test('a goal survives three H3 rotations inside one /goal run; the re-armed goal starts the next turn, so no resume prompt', H3, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  for (let i = 1; i <= 3; i++) {
    repo.head = `c${i}` // progress each time (#418)
    context.tokens = 650_000
    expect((await $.classic.Stop(stopEvent)).block).toBe(undefined) // Ralph ends the turn at the goal check
    await $.turn.complete(turnEnd)
    expect(starts.at(-1)?.additionalContext?.[0]).toContain(`The goal's last check said: ${UNMET}`)
    expect(goals()[`claude-code:s1~${i}`]).toEqual(expect.objectContaining({ state: 'active', rotations: i }))
    for (let t = 0; t < 3; t++) {
      context.tokens = 40_000
      expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET) // under the threshold the goal blocks as usual
    }
  }
  expect(ran).toEqual([`goal ${C}`, 'clear', `goal ${C}`, 'clear', `goal ${C}`, 'clear', `goal ${C}`])
  expect(submitted).toEqual([])
  expect(Object.keys(goals())).toEqual(['claude-code:s1~3'])
  expect(events().filter(e => e.event === 'rotated').map(e => (e as { rotation?: number }).rotation)).toEqual([1, 2, 3])
})

test('rotateBy clear never rotates at an ordinary turn end: the native goal stopped there on its own, a re-arm would restart it', H3, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(ran).toEqual([`goal ${C}`])
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'rotation-skipped', reason: 'rotateBy clear rotates only at a goal check' }))
})

test('a refused /clear counts no rotation, keeps the goal where it was, and says why', H3, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  engine.refuse = 'clear'
  nativeStop.block = UNMET
  context.tokens = 650_000

  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ state: 'active', rotations: 0 }))
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'failed', during: 'rotate' }))
  expect(toasts.at(-1)).toContain('ralph: could not rotate the context')
})

test('after a failed H3 rotation the next goal checks keep blocking, then it is retried after minTurnsBetweenRotations checks', H3, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  engine.refuse = 'clear'
  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)
  engine.refuse = undefined

  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
  expect((await $.classic.Stop(stopEvent)).block).toBe(undefined) // the 3rd check since the failure
  await $.turn.complete(turnEnd)

  expect(goals()['claude-code:s1~1']).toEqual(expect.objectContaining({ state: 'active', rotations: 1 }))
})

test('a re-arm refused after the clear keeps needsRearm; /ralph resume re-arms it', H3, async ($, on) => {
  const clock = world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  await $.classic.Stop(stopEvent)
  engine.refuse = 'goal'

  await $.turn.complete(turnEnd)

  expect(session.id).toBe('s1~1')
  expect(goals()['claude-code:s1~1']).toEqual(expect.objectContaining({ state: 'active', rotations: 1, needsRearm: true }))
  expect(toasts.at(-1)).toContain('could not re-arm the goal (retry with /ralph resume)')
  expect(submitted).toEqual([]) // no resume prompt into a session without its goal

  engine.refuse = undefined
  expect((await $.command.run(ralph('resume'))).text).toContain('re-arming')
  await clock.settle()
  expect(ran.at(-1)).toBe(`goal ${C}`)
  expect((goals()['claude-code:s1~1'] as Record<string, unknown>).needsRearm).toBe(undefined)
})

test('a /clear the person types still re-arms from a timer and gets no packet', H3, async ($, on) => {
  const clock = world(on, {}, $)
  await $.command.run(slash('goal', C))

  await $.command.run(slash('clear'))
  expect(ran).toEqual([`goal ${C}`, 'clear'])
  await clock.settle()

  expect(ran).toEqual([`goal ${C}`, 'clear', `goal ${C}`])
  expect(starts[0]?.additionalContext ?? []).toEqual([])
  expect(goals()['claude-code:s1~1']?.state).toBe('active')
})
