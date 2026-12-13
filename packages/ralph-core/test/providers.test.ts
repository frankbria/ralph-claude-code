import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildPacket, type PacketContext } from '../../context-packet/src/index.ts'
import { docsProvider, GIT_READ_ONLY, gitStateProvider, goalProvider, handoffProvider, parseDocsList, type GitRun } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const ctx: PacketContext = { goal: { condition: 'all tests in test/auth pass', state: 'active' }, sessionId: 's1', repoRoot: '/r', totalBudgetTokens: 10_000 }

test('goal: the condition verbatim (an indented block), with its state', async () => {
  const { io } = memoryIO()
  const p = goalProvider()
  assert.equal(await p.isAvailable(io), true)
  const s = await p.collect(io, ctx)
  assert.equal(s?.title, 'Goal')
  assert.equal(s?.body, 'The /goal (active), verbatim:\n\n    all tests in test/auth pass')
})

test('handoff: the latest .ralph/handoff.md without its marker line, fresh as of its number; unavailable without one', async () => {
  const p = handoffProvider()
  assert.equal(await p.isAvailable(memoryIO().io), false)
  const { io } = memoryIO({ '.ralph/handoff.md': '<!-- ralph-handoff 7 -->\n# Ralph handoff\n\n## 1. Goal\n\n    x\n' })
  assert.equal(await p.isAvailable(io), true)
  const s = await p.collect(io, ctx)
  assert.equal(s?.body, '# Ralph handoff\n\n## 1. Goal\n\n    x')
  assert.equal(s?.freshness, 'handoff 7')
})

test('handoff: a saved one without a number (written before numbering) has no freshness, as when read from disk', async () => {
  const s = await handoffProvider({ text: 'old note' }).collect(memoryIO().io, ctx)
  assert.equal(s?.body, 'old note')
  assert.equal(s?.freshness, undefined)
})

/** A fake git: answers by subcommand, records every argv. */
const GIT_PREFIX = ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false']

function fakeGit(answers: Record<string, { exitCode?: number; stdout: string }>) {
  const ran: string[][] = []
  const run: GitRun = async argv => {
    ran.push(argv)
    const sub = argv.slice(GIT_PREFIX.length).join(' ')
    const hit = Object.entries(answers).find(([k]) => sub.startsWith(k))
    return { exitCode: hit?.[1].exitCode ?? (hit ? 0 : 1), stdout: hit?.[1].stdout ?? '', stderr: '' }
  }
  return { run, ran }
}

const REPO = {
  'rev-parse --is-inside-work-tree': { stdout: 'true\n' },
  'rev-parse --short HEAD': { stdout: 'c0ffee1\n' },
  'status --porcelain=v1 --branch': { stdout: '## main...origin/main [ahead 2]\n M src/auth.ts\n?? notes.md\n' },
  'diff --cached --stat': { stdout: ' src/a.ts | 2 +-\n 1 file changed\n' },
  'log --oneline': { stdout: 'c0ffee1 fix auth\nbadf00d add tests\n' },
}

test('git-state: branch, changed files, staged diff stat and recent commits, fresh as of HEAD', async () => {
  const { run } = fakeGit(REPO)
  const p = gitStateProvider(run)
  const { io } = memoryIO()
  assert.equal(await p.isAvailable(io), true)
  const s = await p.collect(io, ctx)
  assert.equal(s?.freshness, 'c0ffee1')
  assert.equal(
    s?.body,
    [
      'Branch: `main...origin/main [ahead 2]`',
      '',
      'Changed files (`git status --short`):',
      '',
      '     M src/auth.ts',
      '    ?? notes.md',
      '',
      'Staged (`git diff --cached --stat`):',
      '',
      '     src/a.ts | 2 +-',
      '     1 file changed',
      '',
      'Recent commits:',
      '',
      '    c0ffee1 fix auth',
      '    badf00d add tests',
    ].join('\n'),
  )
})

test('git-state runs only read-only git commands, taking no optional locks, with the repository fsmonitor hook off', async () => {
  const { run, ran } = fakeGit(REPO)
  const p = gitStateProvider(run)
  await p.isAvailable(memoryIO().io)
  await p.collect(memoryIO().io, ctx)
  assert.ok(ran.length >= 5)
  for (const argv of ran) {
    assert.deepEqual(argv.slice(0, GIT_PREFIX.length), GIT_PREFIX)
    assert.ok(GIT_READ_ONLY.includes(argv[GIT_PREFIX.length] as string), argv.join(' '))
    assert.ok(!argv.some(a => /^--(output|exec|ext-diff)/.test(a)), argv.join(' '))
  }
  assert.deepEqual([...GIT_READ_ONLY].sort(), ['diff', 'log', 'rev-parse', 'status'])
})

test('git-state: unavailable outside a repository; an empty repository and a clean tree say so', async () => {
  assert.equal(await gitStateProvider(fakeGit({}).run).isAvailable(memoryIO().io), false)
  const { run } = fakeGit({ 'rev-parse --is-inside-work-tree': { stdout: 'true\n' }, 'status --porcelain=v1 --branch': { stdout: '## No commits yet on main\n' }, 'diff --cached': { stdout: '' } })
  const s = await gitStateProvider(run).collect(memoryIO().io, ctx)
  assert.equal(s?.freshness, undefined)
  assert.equal(s?.body, 'Branch: `No commits yet on main`\n\nChanged files (`git status --short`): none\n\nStaged (`git diff --cached --stat`): none\n\nRecent commits: none')
})

test('git-state: a git command that fails says unavailable, not none', async () => {
  const { run } = fakeGit({ 'rev-parse --is-inside-work-tree': { stdout: 'true\n' }, 'rev-parse --short HEAD': { stdout: 'c0ffee\n' }, 'status --porcelain=v1 --branch': { stdout: '## main\n' } })
  const s = await gitStateProvider(run).collect(memoryIO().io, ctx)
  assert.equal(s?.body, 'Branch: `main`\n\nChanged files (`git status --short`): none\n\nStaged (`git diff --cached --stat`): unavailable\n\nRecent commits: unavailable')
})

test('docs: the user-listed files, each fenced; a missing one or one outside the project says so', async () => {
  const { io } = memoryIO({ 'docs/PRD.md': '# PRD\nship it', 'fix_plan.md': '- [ ] a\n```\ncode\n```' })
  const p = docsProvider(['docs/PRD.md', 'gone.md', '../secret', '/etc/passwd', 'fix_plan.md'])
  assert.equal(await p.isAvailable(io), true)
  const s = await p.collect(io, ctx)
  assert.equal(
    s?.body,
    [
      '### docs/PRD.md',
      '',
      '```',
      '# PRD',
      'ship it',
      '```',
      '',
      '### gone.md',
      '',
      '(missing)',
      '',
      '### ../secret',
      '',
      '(left out: not a path inside the project)',
      '',
      '### /etc/passwd',
      '',
      '(left out: not a path inside the project)',
      '',
      '### fix_plan.md',
      '',
      '````',
      '- [ ] a',
      '```',
      'code',
      '```',
      '````',
    ].join('\n'),
  )
  assert.equal(await docsProvider([]).isAvailable(io), false)
})

test('parseDocsList: comma or newline separated, trimmed, empties dropped', () => {
  assert.deepEqual(parseDocsList(' docs/PRD.md, fix_plan.md\n\nnotes/a b.md ,'), ['docs/PRD.md', 'fix_plan.md', 'notes/a b.md'])
  assert.deepEqual(parseDocsList(''), [])
  assert.deepEqual(parseDocsList(undefined), [])
})

test('the four together build one packet, goal first', async () => {
  const { io } = memoryIO({ '.ralph/handoff.md': '<!-- ralph-handoff 1 -->\n# Ralph handoff', 'PRD.md': 'prd' })
  const packet = await buildPacket(io, [docsProvider(['PRD.md']), gitStateProvider(fakeGit(REPO).run), handoffProvider(), goalProvider()], ctx)
  assert.deepEqual(packet.sections.map(s => s.providerId), ['goal', 'handoff', 'git-state', 'docs'])
})

test('git-state: a failed git status says the changed files are unavailable, not none', async () => {
  const { run } = fakeGit({ 'rev-parse --is-inside-work-tree': { stdout: 'true\n' }, 'rev-parse --short HEAD': { stdout: 'c0ffee\n' }, 'diff --cached': { stdout: '' }, log: { stdout: 'c0ffee one\n' } })
  const s = await gitStateProvider(run).collect(memoryIO().io, ctx)
  assert.match(s?.body ?? '', /Changed files \(`git status --short`\): unavailable/)
})

test('handoff: the one a rotation just saved is used as given, whatever the shared file holds now', async () => {
  const { io } = memoryIO({ '.ralph/handoff.md': '<!-- ralph-handoff 8 -->\nanother session' })
  const s = await handoffProvider({ text: 'mine\n', n: 7 }).collect(io, ctx)
  assert.equal(s?.body, 'mine')
  assert.equal(s?.freshness, 'handoff 7')
})

test('handoff: a saved one without a number (written before numbering) has no freshness, as when read from disk', async () => {
  const s = await handoffProvider({ text: 'old note' }).collect(memoryIO().io, ctx)
  assert.equal(s?.body, 'old note')
  assert.equal(s?.freshness, undefined)
})

test('docs: a file that resolves outside the project (a planted symlink) is left out; a huge backtick count is fine', async () => {
  const { io } = memoryIO({ 'docs/PRD.md': 'secret', 'notes.md': '`a` '.repeat(200_000) })
  const checked: string[] = []
  const p = docsProvider(['docs/PRD.md', 'notes.md'], async path => (checked.push(path), path === 'docs/PRD.md' ? 'it leads outside the project' : undefined))
  const s = await p.collect(io, ctx)
  assert.match(s?.body ?? '', /### docs\/PRD\.md\n\n\(left out: it leads outside the project\)/)
  assert.doesNotMatch(s?.body ?? '', /secret/)
  assert.match(s?.body ?? '', /### notes\.md\n\n```\n`a`/)
  assert.deepEqual(checked.sort(), ['docs/PRD.md', 'notes.md', 'notes.md'])
})

test('docs: a refused file is never read; one refused after the read (a link swapped meanwhile) is still left out', async () => {
  const { io } = memoryIO({ 'big.md': 'x', 'swapped.md': 'secret' })
  const reads: string[] = []
  const counting = { ...io, read: async (path: string) => (reads.push(path), io.read(path)) }
  let calls = 0
  const s = await docsProvider(['big.md', 'swapped.md'], async path => (path === 'big.md' ? 'it is over 1 MiB' : calls++ === 0 ? undefined : 'it leads outside the project')).collect(counting, ctx)
  assert.deepEqual(reads, ['swapped.md'])
  assert.equal(s?.body, '### big.md\n\n(left out: it is over 1 MiB)\n\n### swapped.md\n\n(left out: it leads outside the project)')
})

test('git-state: a failing HEAD and log on a branch that has commits read unavailable, not none', async () => {
  const { run } = fakeGit({ 'rev-parse --is-inside-work-tree': { stdout: 'true\n' }, 'status --porcelain=v1 --branch': { stdout: '## main\n' }, 'diff --cached': { stdout: '' } })
  const s = await gitStateProvider(run).collect(memoryIO().io, ctx)
  assert.match(s?.body ?? '', /Recent commits: unavailable$/)
})

test('docs: each path is read once, one at a time, and none once the section is full', async () => {
  const big = 'y'.repeat(20_000)
  const { io } = memoryIO({ 'a.md': big, 'b.md': big, 'c.md': big, 'd.md': big })
  const reads: string[] = []
  const counting = { ...io, read: async (path: string) => (reads.push(path), io.read(path)) }
  const s = await docsProvider([...Array(1000).fill('a.md'), 'b.md', 'c.md', 'd.md']).collect(counting, ctx)
  assert.deepEqual(reads, ['a.md', 'b.md'])
  assert.match(s?.body ?? '', /### c\.md\n\n\(left out: the Docs section is full\)\n\n### d\.md\n\n\(left out: the Docs section is full\)$/)
})
