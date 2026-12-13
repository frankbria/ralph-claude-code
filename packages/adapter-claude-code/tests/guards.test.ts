import { expect, test, type Engine } from 'claude-code/testing'

import { compactions, context, engine, events, git, goals, hashCwds, processes, ralph, repo, slash, statusLines, toasts, endTurn, nativeStop, stopEvent, turnEnd, world } from './world.ts'

const C = 'all tests in test/auth pass'
const S1 = 'claude-code:s1'

// One rotation (context past 600K), then `turns` turns under the threshold.
async function rotateThen($: Engine, turns: number) {
  context.tokens = 650_000
  await endTurn($)
  for (let i = 0; i < turns; i++) {
    context.tokens = 43_000
    await endTurn($)
  }
}

const skips = () => events().filter(e => e.event === 'rotation-skipped').map(e => (e as { reason?: string }).reason)

test('a rotation waits minTurnsBetweenRotations turns after the last one (default 3)', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 1)
  repo.head = 'c2'

  context.tokens = 650_000 // due again two turns after the rotation
  await endTurn($)
  expect(compactions).toHaveLength(1)
  expect(skips()).toEqual(['min-turns (2 of 3)'])

  await endTurn($) // the third turn
  expect(compactions).toHaveLength(2)
})

test('the first rotation in a session never waits', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 650_000

  await endTurn($)

  expect(compactions).toHaveLength(1)
})

test('a goal gets at most maxRotations rotations; then Ralph says so once and the goal runs on', { options: { maxRotations: 2, minTurnsBetweenRotations: 0 } }, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  for (const head of ['c1', 'c2', 'c3', 'c4']) {
    repo.head = head
    await rotateThen($, 0)
  }

  expect(compactions).toHaveLength(2)
  expect(goals()[S1]).toEqual(expect.objectContaining({ state: 'active', rotations: 2 }))
  expect(skips()).toEqual(['max-rotations (2)', 'max-rotations (2)'])
  expect(toasts.filter(t => t.includes('maxRotations'))).toEqual(['ralph: this goal reached maxRotations (2): Ralph stops rotating it; Claude Code compacts on its own when the window fills'])
})

test('two rotations in a row with no new commit and no changed file pause the goal with a warning', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 3) // rotation 1: the fingerprint to compare with
  await rotateThen($, 3) // rotation 2: nothing changed (one)
  expect(compactions).toHaveLength(2)

  context.tokens = 650_000 // rotation 3 would be the second in a row: pause instead
  await endTurn($)

  expect(compactions).toHaveLength(2)
  expect(goals()[S1]).toEqual(expect.objectContaining({ state: 'paused', pausedFor: 'no progress', rotations: 2 }))
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'paused', reason: 'no progress' }))
  expect(toasts.at(-1)).toBe('ralph: paused the goal: 2 rotations in a row without a new commit or a changed file. The native /goal keeps running; /ralph resume to rotate again')
  expect(statusLines.at(-1)).toBe('goal paused (no progress) · ctx 650K/1M · rotation 2')
  expect((await $.command.run(ralph('status'))).text).toMatch(/^goal paused \(no progress\)\n/)

  // Resume starts the count over: the next due turn rotates.
  expect((await $.command.run(ralph('resume'))).text).toContain('resumed')
  await endTurn($)
  expect(compactions).toHaveLength(3)
})

test('a commit, or an edit, between rotations is progress', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 3)
  repo.head = 'c2' // a commit
  await rotateThen($, 3)
  await rotateThen($, 3) // unchanged once: still rotates
  repo.diff = 'diff --git a/x b/x\n+1' // an edit
  await rotateThen($, 3)

  expect(compactions).toHaveLength(4)
  expect(goals()[S1]?.state).toBe('active')
})

test('without git (not a repository) the no-progress guard never pauses', async ($, on) => {
  world(on, {}, $)
  git.exitCode = 128
  git.stderr = 'fatal: not a git repository'
  await $.command.run(slash('goal', C))
  for (let i = 0; i < 4; i++) await rotateThen($, 3)

  expect(compactions).toHaveLength(4)
  expect(goals()[S1]?.state).toBe('active')
})

test('in a /goal run, the goal check keeps blocking until minTurnsBetweenRotations responses passed', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  nativeStop.block = `[${C}]: not met yet`
  context.tokens = 650_000
  expect((await $.classic.Stop(stopEvent)).block).toBe(undefined) // the first rotation never waits
  await $.turn.complete(turnEnd)
  repo.head = 'c2'

  context.tokens = 650_000
  const blocks = []
  for (let i = 0; i < 3; i++) blocks.push((await $.classic.Stop(stopEvent)).block)

  expect(blocks).toEqual([`[${C}]: not met yet`, `[${C}]: not met yet`, undefined])
})

test('a new goal in the session starts the guards over: no wait inherited, and its own max-rotations warning', { options: { maxRotations: 1 } }, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 0)
  await rotateThen($, 0) // at the limit: warned once
  expect(toasts.filter(t => t.includes('maxRotations'))).toHaveLength(1)

  await $.command.run(slash('goal', 'the docs build'))
  repo.head = 'c2'
  await rotateThen($, 0) // goal B's first rotation: no min-turns wait inherited from goal A
  await rotateThen($, 0) // goal B at its limit: warned too
  expect(compactions).toHaveLength(2)
  expect(skips().filter(s => s?.startsWith('min-turns'))).toEqual([])
  expect(toasts.filter(t => t.includes('maxRotations'))).toHaveLength(2)
})

test('git diff never runs a configured external diff or textconv helper', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 0)

  const diff = processes.find(p => / diff /.test(p))
  expect(diff).toContain('--no-ext-diff')
  expect(diff).toContain('--no-textconv')
})

test('an edit to a file git does not track yet is progress', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  repo.untracked = { 'src/new.ts': 'v1' }
  await rotateThen($, 3)
  repo.untracked = { 'src/new.ts': 'v2' }
  await rotateThen($, 3)
  repo.untracked = { 'src/new.ts': 'v3' }
  await rotateThen($, 3)

  expect(compactions).toHaveLength(3)
  expect(goals()[S1]?.state).toBe('active')
  expect(processes.find(p => p.includes('hash-object'))).toContain('--no-filters')
})

test('reissuing the same /goal keeps the guards: no early rotation, no second max-rotations warning', { options: { maxRotations: 1 } }, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 0)
  await rotateThen($, 0) // at the limit: warned once
  await $.command.run(slash('goal', C)) // the same goal again: nothing new
  await rotateThen($, 0)

  expect(compactions).toHaveLength(1)
  expect(toasts.filter(t => t.includes('maxRotations'))).toHaveLength(1)
})

test('at the goal check a blocked rotation is logged as rotation-skipped too', { options: { maxRotations: 1, minTurnsBetweenRotations: 0 } }, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 0)
  nativeStop.block = `[${C}]: not met yet`
  context.tokens = 650_000

  expect((await $.classic.Stop(stopEvent)).block).toBe(`[${C}]: not met yet`)
  expect(skips()).toContain('max-rotations (1)')
})

test('an edit to a tracked file is progress, read with no filter: no working-tree diff runs', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  repo.modified = { 'src/auth.ts': 'v1' }
  await rotateThen($, 3)
  repo.modified = { 'src/auth.ts': 'v2' }
  await rotateThen($, 3)
  repo.modified = { 'src/auth.ts': 'v3' }
  await rotateThen($, 3)

  expect(compactions).toHaveLength(3)
  expect(processes.filter(p => / diff /.test(p) && !p.includes('--cached'))).toEqual([])
})

test('a new staged version of a file is progress', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  for (const blob of ['a1', 'b2', 'c3']) {
    repo.diff = `:100644 100644 0000 ${blob} M\0src/auth.ts\0`
    await rotateThen($, 3)
  }
  expect(compactions).toHaveLength(3)
})

test('a repository with no commit yet still pauses when nothing changes', async ($, on) => {
  world(on, {}, $)
  repo.head = ''
  await $.command.run(slash('goal', C))
  await rotateThen($, 3)
  await rotateThen($, 3)
  context.tokens = 650_000
  await endTurn($)

  expect(compactions).toHaveLength(2)
  expect(goals()[S1]).toEqual(expect.objectContaining({ state: 'paused', pausedFor: 'no progress' }))
})

test('files are hashed from the repository root; a dangling symlink or a submodule does not switch the guard off', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  repo.untracked = { 'link-to-nowhere': 'BROKEN' }
  for (const v of ['v1', 'v2', 'v3']) {
    repo.modified = { 'src/auth.ts': v }
    await rotateThen($, 3)
  }
  expect(compactions).toHaveLength(3) // edits seen past the broken entry
  expect(hashCwds.every(c => c === '/r')).toBe(true)

  await rotateThen($, 3) // nothing changes from here: rotation 4, then a pause
  context.tokens = 650_000
  await endTurn($)
  expect(goals()[S1]).toEqual(expect.objectContaining({ state: 'paused', pausedFor: 'no progress' }))
})

test('a submodule moved to a new commit (gitlink not staged) is progress', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  for (const commit of ['aaa', 'bbb', 'ccc']) {
    repo.modified = { vendor: `SUB:${commit}` }
    await rotateThen($, 3)
  }
  expect(compactions).toHaveLength(3)
  expect(goals()[S1]?.state).toBe('active')
})

test('a new goal resets the guards even when its event cannot be logged', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await rotateThen($, 0) // rotation 1: goal A's min-turns wait begins
  engine.readOnlyPath = '.ralph/events.jsonl'
  await $.command.run(slash('goal', 'the docs build')) // saved; its `captured` event fails
  engine.readOnlyPath = undefined
  repo.head = 'c2'
  await rotateThen($, 0) // goal B's first rotation: no wait inherited

  expect(compactions).toHaveLength(2)
})

test('a submodule with edits of its own leaves the fingerprint unknown: never a pause', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  repo.modified = { vendor: 'SUB:aaa:dirty' }
  for (let i = 0; i < 4; i++) await rotateThen($, 3)

  expect(compactions).toHaveLength(4)
  expect(goals()[S1]?.state).toBe('active')
})

// #452: the fingerprint's edge cases left from #418's review.
async function threeEdits($: Engine, set: (v: string) => void) {
  for (const v of ['v1', 'v2', 'v3', 'v4']) {
    set(v)
    await rotateThen($, 3)
  }
}

test('edits to a file whose name has a newline, or starts with a quote, are progress', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await threeEdits($, v => (repo.untracked = { '"quoted.txt': v, 'two\nlines.txt': v }))

  expect(compactions).toHaveLength(4)
  expect(goals()[S1]?.state).toBe('active')
})

test('re-pointing a symlink between byte-identical files is progress: a link counts by where it leads', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  repo.untracked = { a: 'same', b: 'same', c: 'same', d: 'same' }
  await threeEdits($, v => (repo.modified = { link: `LINK:${({ v1: 'a', v2: 'b', v3: 'c', v4: 'd' } as Record<string, string>)[v]}` }))

  expect(compactions).toHaveLength(4)
  expect(goals()[S1]?.state).toBe('active')
})

test('a changed file Ralph cannot read counts by its size: a new size is progress', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  await threeEdits($, v => (repo.modified = { 'secret.bin': `UNREADABLE:${v.length * Number(v.slice(1))}` }))

  expect(compactions).toHaveLength(4)
  expect(goals()[S1]?.state).toBe('active')
})

test('a rotation whose count cannot be written still counts toward maxRotations', { options: { maxRotations: 1, minTurnsBetweenRotations: 0 } }, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  engine.readOnlyPath = '.ralph/goal.json'
  await rotateThen($, 0) // compacted; writing the count fails
  expect(events().some(e => e.event === 'failed' && e.during === 'record-rotation')).toBe(true)
  repo.head = 'c2'

  context.tokens = 650_000
  await endTurn($)

  expect(compactions).toHaveLength(1)
  expect(skips()).toEqual(['max-rotations (1)'])
})

test('rotations whose count was not written add to the written count once writes work again', { options: { maxRotations: 2, minTurnsBetweenRotations: 0 } }, async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  engine.readOnlyPath = '.ralph/goal.json'
  await rotateThen($, 0) // rotation 1: its count is not written
  engine.readOnlyPath = undefined
  repo.head = 'c2'
  await rotateThen($, 0) // rotation 2: written (goal.json says 1)
  repo.head = 'c3'

  context.tokens = 650_000
  await endTurn($)

  expect(goals()[S1]?.rotations).toBe(1)
  expect(compactions).toHaveLength(2)
  expect(skips()).toEqual(['max-rotations (2)'])
})

test('rotations not written move with the goal across a /clear', { options: { maxRotations: 1, minTurnsBetweenRotations: 0 } }, async ($, on) => {
  const clock = world(on, {}, $)
  await $.command.run(slash('goal', C))
  engine.readOnlyPath = '.ralph/goal.json'
  await rotateThen($, 0) // its count is not written
  engine.readOnlyPath = undefined
  await $.command.run(slash('clear'))
  await clock.settle()
  repo.head = 'c2'

  context.tokens = 650_000
  await endTurn($)

  expect(goals()['claude-code:s1~1']?.rotations).toBe(0)
  expect(compactions).toHaveLength(1)
  expect(skips()).toEqual(['max-rotations (1)'])
})

test('past 100 names that must be hashed one by one, Ralph starts no git per file: the guard is off for that rotation', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  repo.untracked = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`"q${i}`, 'x']))
  await rotateThen($, 3)
  await rotateThen($, 3)

  expect(processes.filter(p => p.includes('hash-object --no-filters -- '))).toEqual([])
  expect(compactions).toHaveLength(2)
  expect(goals()[S1]?.state).toBe('active')
})
