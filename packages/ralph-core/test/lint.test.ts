import assert from 'node:assert/strict'
import { test } from 'node:test'

import { lintGoal, packetPreview } from '../src/index.ts'

const phrases = (condition: string) => lintGoal(condition).map(w => w.phrase)

test('lint-goal: a condition that depends on history is flagged, with the phrase', () => {
  assert.deepEqual(phrases('after migrating all 40 call sites, the build passes'), ['after migrating'])
  assert.deepEqual(phrases('the tests pass again'), ['again'])
  assert.deepEqual(phrases('fix the remaining lint errors'), ['remaining'])
  assert.deepEqual(phrases('keep going until I say stop'), ['keep going', 'until I say'])
  assert.deepEqual(phrases('once you have finished the refactor, docs are updated'), ['once you have finished'])
  assert.deepEqual(phrases('the bug you fixed earlier stays fixed'), ['you fixed', 'earlier'])
  assert.deepEqual(phrases('no test is skipped anymore, as before'), ['anymore', 'as before'])
  assert.deepEqual(phrases('when you finished the refactor, docs build'), ['when you finished'])
})

test('lint-goal: overlapping phrases are reported once, the longest', () => {
  assert.deepEqual(phrases('after you fixed the parser, its tests pass'), ['after you fixed'])
})

test('lint-goal: a checkable end state passes', () => {
  for (const ok of ['all 40 call sites use the new API and npm run build exits 0', 'every test in test/auth passes', 'count.txt holds the number 3', 'README documents the --sandbox flag', 'the app starts when loading the config fails', 'exit 0 when building in release mode']) {
    assert.deepEqual(lintGoal(ok), [], ok)
  }
})

test('lint-goal: each warning says why it hurts after a rotation', () => {
  const [w] = lintGoal('after migrating everything, CI is green')
  assert.match(w?.why ?? '', /evaluator/)
  assert.match(w?.why ?? '', /state the end/i)
})

test('packet preview: the token count per section, what was left out, then the exact text', () => {
  const preview = packetPreview(
    'LEAD\n\n## Goal\n\nx',
    {
      text: '## Goal\n\nx',
      sections: [
        { providerId: 'goal', title: 'Goal', body: 'x', estTokens: 3 },
        { providerId: 'git-state', title: 'Repository', body: 'y', estTokens: 1200, freshness: 'c0ffee' },
      ],
      skipped: [{ providerId: 'docs', reason: 'unavailable' }],
    },
    24_000,
  )
  assert.equal(
    preview,
    [
      'packet: ~4 tokens in all (sections: ~1K of a 24K budget)',
      '  goal       Goal        3',
      '  git-state  Repository  1K  (as of c0ffee)',
      '  left out: docs (unavailable)',
      '',
      '--- what Ralph would inject ---',
      'LEAD\n\n## Goal\n\nx',
    ].join('\n'),
  )
})
