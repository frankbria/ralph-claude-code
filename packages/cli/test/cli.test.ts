import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { run } from '../src/main.ts'
import { nodeIO } from '../src/node-io.ts'

const made: string[] = []
after(() => Promise.all(made.map(dir => rm(dir, { recursive: true, force: true }))))

const repo = async (goals?: object) => {
  const dir = await mkdtemp(join(tmpdir(), 'ralph-cli-'))
  made.push(dir)
  if (goals) {
    await mkdir(join(dir, '.ralph'))
    await writeFile(join(dir, '.ralph/goal.json'), JSON.stringify({ version: 1, goals }))
  }
  return dir
}

test('node IO reads null for a missing file and keeps the ifVersion contract', async () => {
  const io = nodeIO(await repo())
  assert.equal(await io.read('.ralph/x.json'), null)
  assert.equal(await io.write('.ralph/x.json', 'a', { ifVersion: 5 }), false)
  assert.equal(await io.write('.ralph/x.json', 'a', { ifVersion: 0 }), true)
  const first = await io.read('.ralph/x.json')
  assert.equal(first?.text, 'a')
  assert.equal(await io.write('.ralph/x.json', 'b', { ifVersion: 0 }), false)
  assert.equal(await io.write('.ralph/x.json', 'b', { ifVersion: first?.version }), true)
  assert.equal((await io.read('.ralph/x.json'))?.text, 'b')
  assert.equal(await io.write('.ralph/x.json', 'c', { ifVersion: first?.version }), false)
})

test('status lists every recorded goal', async () => {
  const root = await repo({
    'claude-code:s1': { sessionId: 's1', condition: 'tests pass', state: 'active', createdAt: '', updatedAt: '', rotations: 1 },
    'claude-code:s2': { sessionId: 's2', condition: 'docs built', state: 'met', createdAt: '', updatedAt: '', rotations: 0 },
  })
  assert.deepEqual(await run(['status', root]), {
    out: 'claude-code:s1  active  rotations 1  tests pass\nclaude-code:s2  met  rotations 0  docs built',
    code: 0,
  })
})

test('status prints goal text with control characters as ?', async () => {
  const root = await repo({
    'claude-code:s1': { sessionId: 's1', condition: 'x\u001b[2Jy', state: 'active', createdAt: '', updatedAt: '', rotations: 0 },
  })
  assert.equal((await run(['status', root])).out, 'claude-code:s1  active  rotations 0  x?[2Jy')
})

test('status with no goal file, and an unknown command', async () => {
  assert.deepEqual(await run(['status', await repo()]), { out: 'ralph: no goals recorded', code: 0 })
  const bad = await run(['frob'])
  assert.equal(bad.code, 2)
  assert.match(bad.out, /unknown command "frob"/)
})

test('runs as a script', async () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [main, 'status', await repo()])
  assert.equal(stdout, 'ralph: no goals recorded\n')
})

test('runs through a symlink', async () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url))
  const link = join(await repo(), 'ralph.ts')
  await symlink(main, link)
  const { stdout } = await promisify(execFile)(process.execPath, [link, 'status', await repo()])
  assert.equal(stdout, 'ralph: no goals recorded\n')
})

test('a goal file that is not a regular file reads as no goals instead of hanging', async () => {
  const root = await repo()
  await mkdir(join(root, '.ralph'))
  await symlink('/dev/zero', join(root, '.ralph/goal.json'))
  assert.deepEqual(await run(['status', root]), { out: 'ralph: no goals recorded', code: 0 })
  await assert.rejects(nodeIO(root).read('.ralph/goal.json'), /not a regular file/)
})

test('importing the CLI from a script whose first argument is not a path works', async () => {
  const main = new URL('../src/main.ts', import.meta.url).href
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(main)}); console.log('imported')`, 'status'])
  assert.equal(stdout, 'imported\n')
})
