import assert from 'node:assert/strict'
import { test } from 'node:test'

import { boundarySkip, gitStatusSection } from '../src/index.ts'

const answered = { isAborted: false, reason: 'answer' }

test('a clean boundary: answered, not aborted, no subagent still working', () => {
  assert.equal(boundarySkip(answered, []), undefined)
  assert.equal(boundarySkip(answered, [{ status: 'completed' }, { status: 'failed' }, { status: 'killed' }, { status: 'idle' }]), undefined)
})

test('each skip condition names itself', () => {
  assert.equal(boundarySkip({ isAborted: true, reason: 'aborted' }, []), 'aborted')
  assert.equal(boundarySkip({ isAborted: false, reason: 'error' }, []), 'turn-error')
  assert.equal(boundarySkip({ isAborted: false, reason: 'refusal' }, []), 'turn-refusal')
  assert.equal(boundarySkip(answered, [{ status: 'running' }, { status: 'pending' }, { status: 'waiting' }, { status: 'completed' }]), 'subagents-running (3)')
})

test('the handoff records git status as an indented block, control characters as ?', () => {
  assert.equal(gitStatusSection({ output: '## main\n M a`b```.ts\n' }), '## Repository state\n\n`git status --porcelain=v1 --branch`:\n\n    ## main\n     M a`b```.ts\n')
  assert.equal(gitStatusSection({ output: '' }), '## Repository state\n\n`git status --porcelain=v1 --branch`:\n\n    (no output)\n')
  assert.equal(gitStatusSection({ error: 'fatal:\u001b[2J x' }), '## Repository state\n\n`git status` failed: fatal:?[2J x\n')
})
