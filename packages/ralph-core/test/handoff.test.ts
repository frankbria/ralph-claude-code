import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HANDOFF_ARCHIVE_MAX, HANDOFF_FILE, HANDOFF_SECTIONS, handoffPrompt, parseHandoff, renderHandoff, saveHandoff } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const goal = { sessionId: 's1', condition: 'tests pass\n# not a heading', state: 'active' as const, createdAt: '', updatedAt: '', rotations: 2 }
const FORK = `## 2. Done so far
- src/auth.ts fixed; 12 of 14 auth tests pass

## 3. Evidence to re-surface
npm test -- test/auth

### 4) In flight
token refresh: the clock skew hypothesis

## 5. Next steps
1. fix refresh

## 6. Dead ends
- mocking the clock: the suite uses real time (abandoned)

## 7. Pointers
src/auth.ts`

test('the prompt names the goal and the six headings the fork writes', () => {
  const prompt = handoffPrompt('tests pass')
  assert.match(prompt, /The goal \(verbatim\): tests pass/)
  for (const [i, title] of HANDOFF_SECTIONS.entries()) if (i > 0) assert.match(prompt, new RegExp(`## ${i + 1}\\. ${title}`))
})

test('sections are read by number, whatever the heading level or words', () => {
  const sections = parseHandoff(`preamble\n${FORK}`)
  assert.deepEqual([...sections.keys()], [2, 3, 4, 5, 6, 7])
  assert.equal(sections.get(4), 'token refresh: the clock skew hypothesis')
  assert.equal(parseHandoff('## 1. Goal\nmine\n## 9. x').size, 0)
})

test('the handoff has all seven sections: the goal verbatim from Ralph, the rest from the fork, then git status', () => {
  const text = renderHandoff(goal, 'claude-code:s1', 'T', { output: '## main\n' }, { text: FORK })
  const headings = text.split('\n').filter(l => l.startsWith('## '))
  assert.deepEqual(headings, [...HANDOFF_SECTIONS.map((t, i) => `## ${i + 1}. ${t}`), '## Repository state'])
  assert.match(text, /^# Ralph handoff\n\nSession claude-code:s1, T, before rotation 3\.\n\n## 1\. Goal\n\n    tests pass\n    # not a heading\n/)
  assert.match(text, /## 6\. Dead ends\n\n- mocking the clock: the suite uses real time \(abandoned\)\n/)
  assert.match(text, /## Repository state\n\n`git status --porcelain=v1 --branch`:\n\n    ## main\n$/)
})

test('a section the fork left out, or a failed fork, still leaves all seven headings', () => {
  const partial = renderHandoff(goal, 'k', 'T', { output: '' }, { text: '## 2. Done so far\nx\n## 3. Evidence to re-surface\n' })
  assert.match(partial, /## 3\. Evidence to re-surface\n\n\(not written: the handoff writer left this section out\)/)
  assert.match(partial, /## 7\. Pointers\n\n\(not written: the handoff writer left this section out\)/)
  const failed = renderHandoff(goal, 'k', 'T', { error: 'fatal: not a git repository' }, { error: 'nothing-to-fork' })
  assert.equal(failed.split('\n').filter(l => /^## \d\. /.test(l)).length, 7)
  assert.match(failed, /## 2\. Done so far\n\n\(not written: the handoff writer failed: nothing-to-fork\)/)
})

test('control characters in the fork text become ?, newlines stay', () => {
  const text = renderHandoff(goal, 'k', 'T', { output: '' }, { text: '## 2. Done so far\na\u001b[2Jb\nc‮d' })
  assert.match(text, /## 2\. Done so far\n\na\?\[2Jb\nc\?d\n/)
})

test('each new handoff archives the one before it, numbered, in a ring of 20', async () => {
  const { io, text } = memoryIO()
  assert.equal(await saveHandoff(io, 'first\n'), 1)
  assert.equal(text(HANDOFF_FILE), '<!-- ralph-handoff 1 -->\nfirst\n')
  assert.equal(await saveHandoff(io, 'second\n'), 2)
  assert.equal(text('.ralph/handoffs/01.md'), '<!-- ralph-handoff 1 -->\nfirst\n')
  for (let i = 3; i <= HANDOFF_ARCHIVE_MAX + 3; i++) await saveHandoff(io, `h${i}\n`)
  // Handoff 23 is current; 22 back to 3 fill the 20 slots, 1 and 2 were overwritten.
  assert.equal(text(HANDOFF_FILE), '<!-- ralph-handoff 23 -->\nh23\n')
  assert.equal(text('.ralph/handoffs/02.md'), '<!-- ralph-handoff 22 -->\nh22\n')
  assert.equal(text('.ralph/handoffs/03.md'), '<!-- ralph-handoff 3 -->\nh3\n')
  assert.equal(text('.ralph/handoffs/20.md'), undefined)
})

test('a handoff from before numbering is archived as 00', async () => {
  const { io, text } = memoryIO({ [HANDOFF_FILE]: 'old\n' })
  assert.equal(await saveHandoff(io, 'new\n'), 1)
  assert.equal(text('.ralph/handoffs/00.md'), 'old\n')
})

test('a header number past the safe integers counts as none: archived as 00, the next is 1', async () => {
  const { io, text } = memoryIO({ [HANDOFF_FILE]: `<!-- ralph-handoff ${'9'.repeat(400)} -->\nold\n` })
  assert.equal(await saveHandoff(io, 'new\n'), 1)
  assert.match(text('.ralph/handoffs/00.md') ?? '', /old/)
})

test('a numbered comment inside a fenced block is not a heading', () => {
  const sections = parseHandoff('## 3. Evidence to re-surface\n```sh\n# 5. Run migrations\nnpm run migrate\n```\n## 5. Next steps\nship it')
  assert.equal(sections.get(3), '```sh\n# 5. Run migrations\nnpm run migrate\n```')
  assert.equal(sections.get(5), 'ship it')
})

test('fences close only on the same character, as long, with nothing after; CRLF reads as LF', () => {
  const nested = parseHandoff('## 3. Evidence to re-surface\n````md\n```sh\n# 5. Run migrations\n```\n````\n## 5. Next steps\nship it')
  assert.equal(nested.get(5), 'ship it')
  const crlf = parseHandoff('## 3. Evidence\r\n```sh\r\nnpm test\r\n```\r\n## 5. Next steps\r\nship it')
  assert.equal(crlf.get(3), '```sh\nnpm test\n```')
  assert.equal(crlf.get(5), 'ship it')
})

test('a section keeps the indent of its first line (an indented code block stays one)', () => {
  assert.equal(parseHandoff('## 3. Evidence to re-surface\n\n    npm test\n    npm run lint\n\n## 4. In flight\nx').get(3), '    npm test\n    npm run lint')
})

test('a stale writer never replaces a newer handoff in its archive slot', async () => {
  // Slot 01 already holds handoff 21; a writer still holding handoff 1 archives it there.
  const { io, text } = memoryIO({ [HANDOFF_FILE]: '<!-- ralph-handoff 1 -->\nold\n', '.ralph/handoffs/01.md': '<!-- ralph-handoff 21 -->\nnewer\n' })
  await saveHandoff(io, 'next\n')
  assert.match(text('.ralph/handoffs/01.md') ?? '', /ralph-handoff 21/)
})

test('a fence the fork leaves open is closed in its section, so later sections stay outside it', () => {
  const goal = { sessionId: 's1', condition: 'c', state: 'active' as const, createdAt: '', updatedAt: '', rotations: 0 }
  const note = renderHandoff(goal, 'k', 't', { output: '' }, { text: '## 7. Pointers\n````sh\nnpm test' })
  assert.match(note, /## 7\. Pointers\n\n````sh\nnpm test\n````\n/)
})

test('a backtick line whose info string holds a backtick is text, not a fence', () => {
  assert.equal(parseHandoff('## 3. Evidence\n```x`y\n## 5. Next steps\nship it').get(5), 'ship it')
})

test('a heading indented by up to three spaces is still a heading', () => {
  assert.equal(parseHandoff('## 4. In flight\nx\n   ## 5. Next steps\nship it').get(5), 'ship it')
})

test('a fence never closed does not swallow the headings after it', () => {
  const sections = parseHandoff('## 3. Evidence\n```sh\nnpm test\n## 4. In flight\nfixing auth')
  assert.equal(sections.get(4), 'fixing auth')
})

test('an unclosed fence later on does not undo a closed fence before it', () => {
  const sections = parseHandoff('## 3. Evidence\n```sh\n# 5. Run migrations\n```\n## 5. Next steps\nship it\n## 7. Pointers\n```\nsrc/')
  assert.equal(sections.get(5), 'ship it')
  assert.equal(sections.get(7), '```\nsrc/')
})

test('a decimal subsection heading (### 2.1) stays inside its section', () => {
  assert.equal(parseHandoff('## 2. Done so far\nlogin\n### 2.1 Auth changes\ntokens').get(2), 'login\n### 2.1 Auth changes\ntokens')
})

test('a fence inside a list item (indented 4) hides a `# 5.` comment in it', () => {
  const text = '## 3. Evidence\n1. migrate:\n    ```sh\n  # 5. Run migrations\n    npm run migrate\n    ```\n## 5. Next steps\nship'
  const parsed = parseHandoff(text)
  assert.match(parsed.get(3) ?? '', /# 5\. Run migrations/)
  assert.equal(parsed.get(5), 'ship')
})

test('a numbered subheading (### 5.) inside section 2 does not take section 5', () => {
  const parsed = parseHandoff('## 2. Done so far\n### 5. Migration results\nok\n## 5. Next steps\nship')
  assert.match(parsed.get(2) ?? '', /### 5\. Migration results/)
  assert.equal(parsed.get(5), 'ship')
})
