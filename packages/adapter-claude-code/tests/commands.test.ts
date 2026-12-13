// /ralph packet and /ralph lint-goal (#422).
import { expect, test } from 'claude-code/testing'

import { context, events, fork, ralph, reads, slash, turnEnd, world, compactions } from './world.ts'

const C = 'all tests in test/auth pass'

test('/ralph packet prints exactly what a rotation would inject, with a token count per section', { options: { docs: 'PRD.md' } }, async ($, on) => {
  world(on, { 'PRD.md': '# PRD' }, $)
  await $.command.run(slash('goal', C))
  fork.text = '## 3. Evidence to re-surface\n- `npm test`'
  context.tokens = 650_000
  await $.turn.complete(turnEnd) // rotation 1 writes the handoff the preview reads
  context.tokens = 43_000

  const text = (await $.command.run(ralph('packet'))).text ?? ''

  const [table, injected] = text.split('\n--- what Ralph would inject ---\n')
  expect(table).toMatch(/^packet: ~\d+ tokens in all \(sections: ~\d+ of a 24K budget\)/)
  for (const row of [/\n {2}goal +Goal +\d+/, /\n {2}handoff +Handoff +\d+ +\(as of handoff 1\)/, /\n {2}git-state +Repository +\d+ +\(as of c0ffee\)/, /\n {2}docs +Docs +\d+/]) expect(table).toMatch(row)
  expect(injected).toMatch(/^Ralph rotated this session's context \(rotation 2\)/)
  expect(injected).toContain('First, rerun these commands from "3. Evidence to re-surface"')
  expect(injected).toContain('### PRD.md\n\n```\n# PRD\n```')
  // Exactly what a rotation injects: the compaction's packet has the same shape.
  expect(compactions[0]?.messages[0]?.text.split('\n')[0]).toMatch(/^Ralph rotated this session's context \(rotation 1\)/)
  expect(events().some(e => e.event === 'provider-failed')).toBe(false)
})

test('/ralph packet before any handoff leaves the handoff out and says so; without a goal it says there is none', async ($, on) => {
  world(on, {}, $)
  expect((await $.command.run(ralph('packet'))).text).toBe('no goal recorded for this session')
  await $.command.run(slash('goal', C))

  const text = (await $.command.run(ralph('packet'))).text ?? ''

  expect(text).toContain('left out: handoff (unavailable), docs (unavailable)')
  expect(text).toContain('First, rerun the commands under "3. Evidence to re-surface"')
})

test('/ralph lint-goal warns on a condition that depends on history, and passes a checkable one', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', 'after migrating all 40 call sites, the build passes again'))

  const warned = (await $.command.run(ralph('lint-goal'))).text ?? ''
  expect(warned).toMatch(/^lint-goal: 2 warnings\n- "after migrating" refers to an action in the past/)
  expect(warned).toContain('- "again" compares with an earlier state')

  expect((await $.command.run(ralph('lint-goal all 40 call sites use the new API and the build passes'))).text).toBe(
    'lint-goal: no phrase that depends on history; the evaluator can check this condition after a rotation',
  )
})

test('/ralph lint-goal without a goal or a condition says how to use it', async ($, on) => {
  world(on, {}, $)
  expect((await $.command.run(ralph('lint-goal'))).text).toContain('/ralph lint-goal <condition>')
})

test('/ralph packet reads the handoff once: its section and its evidence come from the same copy', async ($, on) => {
  world(on, { '.ralph/handoff.md': '<!-- ralph-handoff 4 -->\n# Ralph handoff\n\n## 3. Evidence to re-surface\n\n- `cat count.txt`\n' }, $)
  await $.command.run(slash('goal', C))
  reads.length = 0

  const text = (await $.command.run(ralph('packet'))).text ?? ''

  expect(reads.filter(p => p === '.ralph/handoff.md')).toHaveLength(1)
  expect(text).toContain('(as of handoff 4)')
  expect(text).toContain('- `cat count.txt`')
})

test('/ralph packet with a handoff written before numbering shows no handoff number', async ($, on) => {
  world(on, { '.ralph/handoff.md': '# Ralph handoff\n\nold note\n' }, $)
  await $.command.run(slash('goal', C))

  const text = (await $.command.run(ralph('packet'))).text ?? ''

  expect(text).toContain('old note')
  expect(text).not.toContain('handoff 0')
})
