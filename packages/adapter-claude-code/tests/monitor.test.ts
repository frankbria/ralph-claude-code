import { expect, test, type Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { agents, context, events, files, fork, git, processes, ralph, slash, turnEnd, world } from './world.ts'

const C = 'all tests in test/auth pass'
const handoff = () => files.get('.ralph/handoff.md')?.text

// The default threshold is 60% of the 1M window: 600K.
async function overThreshold($: Engine, on: On) {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 640_000
}

test('below the threshold nothing happens: no handoff, no git', async ($, on) => {
  world(on, {}, $)
  await $.command.run(slash('goal', C))
  context.tokens = 599_999

  await $.turn.complete(turnEnd)

  expect(handoff()).toBe(undefined)
  expect(processes).toEqual([])
})

test('at a clean boundary over the threshold the handoff is written and records git status', async ($, on) => {
  await overThreshold($, on)
  git.stdout = '## main...origin/main [ahead 1]\n M src/auth.ts\n?? notes.md\n'

  await $.turn.complete(turnEnd)

  // Then the progress fingerprint's (#418); no untracked files here, so nothing to hash.
  expect(processes).toEqual([
    'git --no-optional-locks -c core.fsmonitor=false status --porcelain=v1 --branch',
    'git --no-optional-locks -c core.fsmonitor=false rev-parse --verify --quiet HEAD',
    'git --no-optional-locks -c core.fsmonitor=false diff --cached --raw -z --no-ext-diff --no-textconv -- :/ :(top,exclude,glob)**/.ralph/**',
    'git --no-optional-locks -c core.fsmonitor=false status --porcelain=v1 -z --untracked-files=all -- :/ :(top,exclude,glob)**/.ralph/**',
    // Then the git-state provider's, for the packet (#420): read-only.
    'git --no-optional-locks -c core.fsmonitor=false rev-parse --is-inside-work-tree',
    'git --no-optional-locks -c core.fsmonitor=false rev-parse --short HEAD',
    'git --no-optional-locks -c core.fsmonitor=false status --porcelain=v1 --branch',
    'git --no-optional-locks -c core.fsmonitor=false diff --cached --stat --no-ext-diff --no-textconv',
    'git --no-optional-locks -c core.fsmonitor=false log --oneline --no-decorate --no-show-signature -n 10',
  ])
  expect(handoff()).toContain(`## 1. Goal\n\n    ${C}`)
  expect(handoff()).toContain('## Repository state\n\n`git status --porcelain=v1 --branch`:\n\n    ## main...origin/main [ahead 1]\n     M src/auth.ts\n    ?? notes.md\n')
  expect(events().find(e => e.event === 'handoff')).toEqual(expect.objectContaining({ event: 'handoff', key: 'claude-code:s1', tokens: 640_000 }))
})

test('an interrupted turn is not a boundary', async ($, on) => {
  await overThreshold($, on)

  await $.turn.complete({ ...turnEnd, isAborted: true, reason: 'aborted' })

  expect(handoff()).toBe(undefined)
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'rotation-skipped', reason: 'aborted' }))
})

test('a turn that ended on an error or a refusal is not a boundary', async ($, on) => {
  await overThreshold($, on)

  await $.turn.complete({ ...turnEnd, reason: 'error' })
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'rotation-skipped', reason: 'turn-error' }))
  await $.turn.complete({ ...turnEnd, reason: 'refusal', refusal: { category: null, explanation: null } })
  expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'rotation-skipped', reason: 'turn-refusal' }))

  expect(handoff()).toBe(undefined)
})

test('no boundary while a subagent is pending, running or waiting; finished ones do not count', async ($, on) => {
  await overThreshold($, on)

  for (const status of ['pending', 'running', 'waiting']) {
    agents.splice(0, agents.length, { id: 'a1', status }, { id: 'a2', status: 'completed' })
    await $.turn.complete(turnEnd)
    expect(events().at(-1)).toEqual(expect.objectContaining({ event: 'rotation-skipped', reason: 'subagents-running (1)' }))
  }
  expect(handoff()).toBe(undefined)

  agents.splice(0, agents.length, { id: 'a1', status: 'completed' }, { id: 'a2', status: 'idle' }, { id: 'a3', status: 'killed' })
  await $.turn.complete(turnEnd)
  expect(handoff()).toContain('## Repository state')
})

test('a subagent turn ending is never a boundary; it changes nothing', async ($, on) => {
  await overThreshold($, on)
  const logged = events().length

  await $.turn.complete({ ...turnEnd, agentId: 'a1' })

  expect(events().length).toBe(logged)
  expect(handoff()).toBe(undefined)
})

test('a paused goal is not rotated', async ($, on) => {
  await overThreshold($, on)
  await $.command.run(ralph('pause'))

  await $.turn.complete(turnEnd)

  expect(handoff()).toBe(undefined)
})

test('outside a git repository the handoff says why there is no status', async ($, on) => {
  await overThreshold($, on)
  Object.assign(git, { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' })

  await $.turn.complete(turnEnd)

  expect(handoff()).toContain('`git status` failed: fatal: not a git repository (or any of the parent directories): .git')
})

test('a refused process still writes the handoff', async ($, on) => {
  await overThreshold($, on)
  git.throws = 'process.run: git not found'

  await $.turn.complete(turnEnd)

  // A throwing engine hook is skipped, so the call fails with the engine's own error.
  expect(handoff()).toMatch(/`git status` failed: HooksError: /)
})

test('rotation off: no handoff', { options: { rotate: false } }, async ($, on) => {
  await overThreshold($, on)

  await $.turn.complete(turnEnd)

  expect(handoff()).toBe(undefined)
  expect(processes).toEqual([])
})

test('the handoff writer forks the session model with the template; the note has all seven sections', async ($, on) => {
  await overThreshold($, on)
  fork.text = '## 2. Done so far\n12 of 14 pass\n## 3. Evidence to re-surface\nnpm test\n## 4. In flight\nrefresh\n## 5. Next steps\n1. fix\n## 6. Dead ends\n- mocking the clock (real time)\n## 7. Pointers\nsrc/auth.ts'

  await $.turn.complete(turnEnd)

  expect(fork.prompts).toHaveLength(1)
  expect(fork.prompts[0]).toContain(`The goal (verbatim): ${C}`)
  const text = handoff() ?? ''
  expect(text.split('\n').filter(l => /^## \d\. /.test(l))).toEqual(['## 1. Goal', '## 2. Done so far', '## 3. Evidence to re-surface', '## 4. In flight', '## 5. Next steps', '## 6. Dead ends', '## 7. Pointers'])
  expect(text).toContain('## 6. Dead ends\n\n- mocking the clock (real time)\n')
  expect(text.startsWith('<!-- ralph-handoff 1 -->\n# Ralph handoff')).toBe(true)
  expect(events().find(e => e.event === 'handoff')).toEqual(expect.objectContaining({ event: 'handoff', n: 1 }))
})

test('a fork that cannot answer still writes all seven sections and logs why', async ($, on) => {
  await overThreshold($, on)
  fork.reason = 'api-error'

  await $.turn.complete(turnEnd)

  expect(handoff()).toContain('## 4. In flight\n\n(not written: the handoff writer failed: api-error)')
  expect(events().find(e => e.event === 'handoff')).toEqual(expect.objectContaining({ event: 'handoff', writer: 'api-error' }))
})

test('the earlier handoff is archived under .ralph/handoffs/', { options: { minTurnsBetweenRotations: 0 } }, async ($, on) => {
  await overThreshold($, on)

  await $.turn.complete(turnEnd)
  context.tokens = 640_000 // grown past the threshold again
  await $.turn.complete(turnEnd)

  expect(files.get('.ralph/handoffs/01.md')?.text).toContain('<!-- ralph-handoff 1 -->')
  expect(handoff()).toContain('<!-- ralph-handoff 2 -->')
})
