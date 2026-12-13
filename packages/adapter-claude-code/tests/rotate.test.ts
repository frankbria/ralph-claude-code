import { expect, test } from 'claude-code/testing'

import { compactions, context, engine, events, fork, goals, nativeStop, ralph, ran, slash, statusLines, stopEvent, submitted, toasts, turnEnd, version, world, repo } from './world.ts'

const C = 'all tests in test/auth pass'
const DEAD_END = '- mocking the clock: the suite uses real time (abandoned)'

test('a long goal runs past three rotations: each compacts with the packet, the goal stays active, context drops', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  fork.text = `## 2. Done so far\nsome\n## 3. Evidence to re-surface\nnpm test\n## 6. Dead ends\n${DEAD_END}`

  // One /goal run, as the engine raises it: a goal check (Stop) per response, turn.complete only when Ralph ends the turn.
  nativeStop.block = `[${C}]: not met yet`
  for (let i = 1; i <= 4; i++) {
    repo.head = `c${i}` // a commit each time: progress (#418)
    context.tokens = 650_000 // grew past 600K again
    expect((await $.classic.Stop(stopEvent)).block).toBe(undefined) // Ralph ends the turn at the check
    await $.turn.complete(turnEnd)
    expect(context.tokens).toBe(undefined) // compacted; unknown until the next request
    expect(submitted).toHaveLength(i) // and the run goes on with the verdict
    for (let t = 0; t < 3; t++) {
      context.tokens = 43_000 // the first reading after a compaction (M0 U7: ~43K)
      // Under the threshold the goal keeps blocking; minTurnsBetweenRotations (3) pass.
      expect((await $.classic.Stop(stopEvent)).block).toBe(`[${C}]: not met yet`)
    }
    expect(compactions).toHaveLength(i)
    expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ state: 'active', rotations: i }))
  }

  // The native goal was never re-armed: compaction keeps it (ADR 0003 H1).
  expect(ran).toEqual([`goal ${C}`, 'compact', 'compact', 'compact', 'compact'])
  expect(events().filter(e => e.event === 'rotated').map(e => (e as { rotation?: number }).rotation)).toEqual([1, 2, 3, 4])
  // Last drawn right after the 4th compaction (redrawn at turn.complete, not at a goal check).
  expect(statusLines.at(-1)).toBe('goal active · ctx ?/1M · rotation 4')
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
  expect(packet).toContain('First, rerun these commands from "3. Evidence to re-surface"')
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

// A /goal run is one turn: the native goal blocks each Stop until it is met,
// so turn.complete comes only at the end (live, 2.1.336). Ralph ends the turn
// at a blocked Stop when a rotation is due, rotates, and hands the goal's
// verdict back as the next prompt.
const UNMET = `[${C}]: count.txt holds 1, not 3`

test('in a goal run, a due rotation ends the turn at the goal check, compacts, and resumes with the check\'s verdict', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000

  const stop = await $.classic.Stop(stopEvent)
  expect(stop.block).toBe(undefined)
  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(1)
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toContain(UNMET)
  expect(submitted[0]).toMatch(/^Continue toward the \/goal/)
  expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ state: 'active', rotations: 1 }))
})

test('under the threshold, or with the goal paused, the goal check blocks as it would without Ralph', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET

  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
  context.tokens = 650_000
  await $.command.run(ralph('pause'))
  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
  expect(submitted).toEqual([])
})

test('a block from another Stop hook (not the goal\'s verdict) is never dropped', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = 'a safety hook: run the linter before stopping'
  context.tokens = 650_000

  expect((await $.classic.Stop(stopEvent)).block).toBe('a safety hook: run the linter before stopping')
  expect(submitted).toEqual([])
})

test('a Stop the goal does not block (met, or no goal) is left alone', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  expect(await $.classic.Stop(stopEvent)).toEqual({})
})

test('a rotation that fails after the turn was ended still resumes the goal', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  engine.refuse = 'compact'

  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(0)
  expect(submitted).toHaveLength(1)
  expect(events().some(e => e.event === 'failed' && e.during === 'rotate')).toBe(true)
})

test('after a failed rotation, later goal checks keep blocking: no end-and-resume at every check', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  engine.refuse = 'compact'
  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  context.tokens = 650_000
  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
  expect(submitted).toHaveLength(1)
})

test('on a Claude Code older than 2.1.332 the goal check keeps blocking', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  Object.assign(version, { version: '2.1.300 (Claude Code)', base: '2.1.300' })

  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET)
})

test('a handoff writer that cannot answer does not rotate: the conversation is never replaced by placeholders', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  fork.reason = 'api-error'

  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(0)
  expect(goals()['claude-code:s1']).toEqual(expect.objectContaining({ rotations: 0 }))
  expect(events().find(e => e.event === 'rotation-skipped')).toEqual(expect.objectContaining({ reason: 'the handoff writer failed: api-error' }))
  expect(submitted).toHaveLength(1) // the goal Ralph ended still goes on
  expect((await $.classic.Stop(stopEvent)).block).toBe(UNMET) // and later checks block, as after any failed rotation
})

test('an interrupted turn is not resumed: the goal Ralph ended waits for the user', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000

  await $.classic.Stop(stopEvent)
  await $.turn.complete({ ...turnEnd, isAborted: true, reason: 'aborted' })

  expect(compactions).toHaveLength(0)
  expect(submitted).toEqual([])
})

test('a handoff writer that answers without the numbered sections does not rotate either', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  fork.text = 'We fixed most of the auth tests and should look at refresh next.'

  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(0)
  expect(events().find(e => e.event === 'rotation-skipped')).toEqual(expect.objectContaining({ reason: 'the handoff writer failed: the reply had none of the numbered sections' }))
})

test('a block that only looks like the verdict without its `: ` (another hook\'s) is never dropped', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = `[${C}] run the integration suite before stopping`
  context.tokens = 650_000

  expect((await $.classic.Stop(stopEvent)).block).toBe(`[${C}] run the integration suite before stopping`)
})

test('a handoff reply whose sections are all empty does not rotate', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = UNMET
  context.tokens = 650_000
  fork.text = '## 2. Done so far\n\n## 5. Next steps\n'

  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(0)
})

// #420: the packet is built from the built-in providers.
test('the packet carries the goal, the handoff, the repository state and the docs the user listed', { options: { docs: 'docs/PRD.md, missing.md' } }, async ($, on) => {
  world(on, { 'docs/PRD.md': '# PRD\nship the auth fix' }, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  const packet = compactions[0]?.messages[0]?.text ?? ''
  const order = ['## Goal', '## Handoff', '## Repository', '## Docs'].map(h => packet.indexOf(`\n${h}\n`))
  expect(order.every(i => i > 0)).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(packet).toContain(`The /goal (active), verbatim:\n\n    ${C}`)
  expect(packet).toContain('Recent commits:\n\n    c0ffee the last commit')
  expect(packet).toContain('### docs/PRD.md\n\n```\n# PRD\nship the auth fix\n```')
  expect(packet).toContain('### missing.md\n\n(missing)')
})

test("the packet carries this rotation's own handoff, even when another session's write is what the shared file shows now", async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  engine.handoffSeenAs = '<!-- ralph-handoff 99 -->\nANOTHER SESSION'
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  const packet = compactions[0]?.messages[0]?.text ?? ''
  expect(packet).not.toContain('ANOTHER SESSION')
  expect(packet).toContain('_As of handoff 1._')
})

test('a docs file that resolves outside the project (a planted symlink) is left out of the packet', { options: { docs: 'docs/PRD.md' } }, async ($, on) => {
  world(on, { 'docs/PRD.md': 'OUTSIDE:/home/someone/.ssh/id_rsa' }, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  const packet = compactions[0]?.messages[0]?.text ?? ''
  expect(packet).toContain('### docs/PRD.md\n\n(left out: it leads outside the project)')
  expect(packet).not.toContain('OUTSIDE:')
})

test('a docs file over 1 MiB is left out of the packet unread', { options: { docs: 'huge.md' } }, async ($, on) => {
  world(on, { 'huge.md': 'x'.repeat(1024 * 1024 + 1) }, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(compactions[0]?.messages[0]?.text ?? '').toContain('### huge.md\n\n(left out: it is over 1 MiB)')
})

test('a docs file that exists but cannot be resolved is left out unread, never read unchecked', { options: { docs: 'loop.md' } }, async ($, on) => {
  world(on, { 'loop.md': 'UNRESOLVABLE secret' }, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  const packet = compactions[0]?.messages[0]?.text ?? ''
  expect(packet).toContain('### loop.md\n\n(left out: it could not be checked)')
  expect(packet).not.toContain('secret')
})

test('a handoff too big for its share of the packet is not cut and rotated: the rotation is skipped and the conversation kept', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  fork.text = `## 2. Done so far\n${'step done\n'.repeat(6000)}## 6. Dead ends\nsed -i on count.txt`
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  expect(compactions).toHaveLength(0)
  expect(events().find(e => e.event === 'rotation-skipped')).toEqual(expect.objectContaining({ reason: 'the handoff is over its share of the packet (12K tokens) and would be cut' }))
})

// #421: the rehydration prompt leads with the evidence commands from the handoff.
test('the packet opens by quoting the evidence commands from the handoff, before the handoff itself', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  fork.text = '## 3. Evidence to re-surface\n- `npm test -- test/auth`\n- `git log --oneline -3`\n## 6. Dead ends\nnone'
  context.tokens = 650_000

  await $.turn.complete(turnEnd)

  const packet = compactions[0]?.messages[0]?.text ?? ''
  const first = packet.indexOf('First, rerun these commands from "3. Evidence to re-surface"')
  expect(first).toBeGreaterThan(0)
  expect(packet.indexOf('- `npm test -- test/auth`\n- `git log --oneline -3`')).toBeGreaterThan(first)
  expect(packet.indexOf('- `npm test -- test/auth`')).toBeLessThan(packet.indexOf('## Handoff'))
})
