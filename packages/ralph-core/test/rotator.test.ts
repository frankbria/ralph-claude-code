import assert from 'node:assert/strict'
import { test } from 'node:test'

import { evidenceOf, goalFor, MAX_EVIDENCE_CHARS, MIN_CLAUDE_CODE, onGoalCommand, readEvents, recordRotation, rotationPacket, versionAtLeast } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const S1 = 'claude-code:s1'

test('the version gate: 2.1.332 or newer, a dev build counts by its release, anything unreadable does not', () => {
  assert.equal(MIN_CLAUDE_CODE, '2.1.332')
  for (const [base, ok] of [['2.1.332', true], ['2.1.336', true], ['2.2.0', true], ['3.0.0', true], ['2.1.331', false], ['2.0.999', false], ['2.1.340-dev', true], ['', false], [undefined, false], ['abc', false]] as const) {
    assert.equal(versionAtLeast(base, MIN_CLAUDE_CODE), ok, String(base))
  }
})

test('the packet asks to re-surface evidence first and not to retry dead ends, then carries the handoff', () => {
  const packet = rotationPacket('# Ralph handoff\n...', 3)
  assert.match(packet, /^Ralph rotated this session's context \(rotation 3\)/)
  assert.match(packet, /First, rerun the commands under "3\. Evidence to re-surface"/)
  assert.match(packet, /Do not retry anything under "6\. Dead ends"/)
  assert.ok(packet.endsWith('\n# Ralph handoff\n...'))
})

test('a rotation is counted on the goal and logged; another goal is never counted', async () => {
  const { io } = memoryIO()
  await onGoalCommand(io, S1, 's1', 'tests pass')

  assert.equal((await recordRotation(io, S1, 'tests pass', { tokensBefore: 650_000 }))?.rotations, 1)
  assert.equal((await recordRotation(io, S1, 'tests pass'))?.rotations, 2)
  assert.deepEqual((await readEvents(io)).filter(e => e.event === 'rotated').map(e => [e.rotation, e.tokensBefore]), [[1, 650_000], [2, undefined]])

  await onGoalCommand(io, S1, 's1', 'a newer goal') // set while the rotation ran
  await recordRotation(io, S1, 'tests pass')
  assert.equal((await goalFor(io, S1))?.rotations, 0)
})

test('an H3 packet says the session was cleared and the goal re-armed, and carries the last verdict', () => {
  const packet = rotationPacket('# Ralph handoff', 2, { via: 'clear', verdict: '[tests pass]: 3 failing' })
  assert.match(packet, /^Ralph rotated this session's context \(rotation 2\) by clearing it/)
  assert.match(packet, /re-armed/)
  assert.match(packet, /The goal's last check said: \[tests pass\]: 3 failing/)
  assert.match(packet, /First, rerun the commands under "3\. Evidence to re-surface"/)
  assert.ok(packet.endsWith('\n# Ralph handoff'))
  assert.doesNotMatch(rotationPacket('h', 1), /last check/)
})

// #421: the preamble names the evidence commands themselves, not only their section.
test('the preamble quotes the evidence to re-surface from the handoff, before anything else to do', () => {
  const packet = rotationPacket('## Goal\n...', 1, { evidence: '- `npm test -- test/auth`\n- `cat count.txt`' })
  const lines = packet.split('\n')
  assert.match(lines[2] ?? '', /^First, rerun these commands from "3\. Evidence to re-surface" and show their output/)
  assert.ok(packet.indexOf('- `npm test -- test/auth`\n- `cat count.txt`') < packet.indexOf('Then continue from "4. In flight"'))
  assert.ok(packet.indexOf('Then continue from') < packet.indexOf('## Goal'))
})

test('evidenceOf: section 3 of the fork reply, cleaned and with a fence left open closed; none when absent or "none"', () => {
  assert.equal(evidenceOf({ text: '## 3. Evidence to re-surface\n`npm test`\u0007\n## 4. In flight\ny' }), '`npm test`?')
  assert.equal(evidenceOf({ text: '## 3. Evidence to re-surface\n```sh\nnpm test\n' }), '```sh\nnpm test\n```')
  assert.equal(evidenceOf({ text: '## 3. Evidence to re-surface\nNone.\n## 4. In flight\ny' }), undefined)
  assert.equal(evidenceOf({ text: '## 2. Done so far\nx' }), undefined)
  assert.equal(evidenceOf({ error: 'no fork' }), undefined)
  assert.equal(evidenceOf({ text: '## 3. Evidence to re-surface\n(not written: the handoff writer left this section out)' }), undefined)
})

test('evidenceOf: a first line longer than the cap is never cut into a broken command: it points at the handoff', () => {
  const ev = evidenceOf({ text: `## 3. Evidence to re-surface\nnpm test -- '${'x'.repeat(5000)}'\n- git status` })
  assert.equal(ev, '(too long to quote here: rerun the commands under "3. Evidence to re-surface" in the Handoff section below)')
})

test('evidenceOf: a runaway section is cut at a line between commands and points at the Handoff section, not the shared file', () => {
  const ev = evidenceOf({ text: `## 3. Evidence to re-surface\n${'- npm test\n'.repeat(1000)}` }) ?? ''
  assert.ok(ev.length < MAX_EVIDENCE_CHARS + 100, String(ev.length))
  assert.match(ev, /^(- npm test\n)+… \(cut; the rest is under "3\. Evidence to re-surface" in the Handoff section below\)$/)
  assert.doesNotMatch(ev, /\.ralph\/handoff\.md/)
})

test('evidenceOf: never cuts inside a fenced block or a heredoc, or after a continued line', () => {
  const block = "```sh\npython3 - <<'PY'\n" + 'assert True\n'.repeat(500) + 'PY\n```'
  assert.equal(evidenceOf({ text: `## 3. Evidence to re-surface\n- git status\n${block}` }), '- git status\n… (cut; the rest is under "3. Evidence to re-surface" in the Handoff section below)')
  const continued = `- git status\nnpm test -- \\\n${'  --flag \\\n'.repeat(500)}  --last`
  assert.equal(evidenceOf({ text: `## 3. Evidence to re-surface\n${continued}` }), '- git status\n… (cut; the rest is under "3. Evidence to re-surface" in the Handoff section below)')
  const heredoc = `- git status\npython3 - <<'PY'\n${'assert True\n'.repeat(500)}PY`
  assert.equal(evidenceOf({ text: `## 3. Evidence to re-surface\n${heredoc}` }), '- git status\n… (cut; the rest is under "3. Evidence to re-surface" in the Handoff section below)')
  const piped = `- git status\n${'grep -c x file |\n'.repeat(500)}wc -l`
  assert.equal(evidenceOf({ text: `## 3. Evidence to re-surface\n${piped}` }), '- git status\n… (cut; the rest is under "3. Evidence to re-surface" in the Handoff section below)')
})
