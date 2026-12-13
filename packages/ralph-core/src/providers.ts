// The built-in context providers (vision §4.4, M3): what a rotated session
// starts from, in priority order. goal (the condition, verbatim), handoff
// (the latest .ralph/handoff.md), git-state (branch, changed files, staged
// diff stat, recent commits; read-only git only) and docs (files the user
// lists, e.g. the PRD or a former fix_plan.md).
import type { ContextProvider, ContextSection } from '../../context-packet/src/index.ts'
import { estimateTokens } from '../../context-packet/src/index.ts'
import { HANDOFF_FILE } from './handoff.ts'
import { display } from './status.ts'

/** Text as an indented code block: no fence a file name could close, control characters as `?`. */
const block = (text: string): string =>
  text
    .split('\n')
    .map(line => `    ${display(line)}`)
    .join('\n')

const section = (providerId: string, title: string, body: string, freshness?: string): ContextSection => ({
  providerId,
  title,
  body,
  estTokens: estimateTokens(body),
  ...(freshness ? { freshness } : {}),
})

/** The goal's condition, verbatim: first in, so a tight budget never loses it. */
export function goalProvider(): ContextProvider {
  return {
    id: 'goal',
    priority: 0,
    maxTokens: 1_000,
    isAvailable: async () => true,
    collect: async (_io, ctx) => section('goal', 'Goal', `The /goal (${ctx.goal.state}), verbatim:\n\n${block(ctx.goal.condition)}`),
  }
}

/** The latest handoff note (vision §4.3), without its `<!-- ralph-handoff n -->` marker line. */
export function handoffProvider(): ContextProvider {
  return {
    id: 'handoff',
    priority: 10,
    maxTokens: 12_000,
    isAvailable: async io => (await io.read(HANDOFF_FILE)) !== null,
    collect: async io => {
      const file = await io.read(HANDOFF_FILE)
      if (!file) return null
      const n = /^<!-- ralph-handoff (\d+) -->\n/.exec(file.text)
      return section('handoff', 'Handoff', (n ? file.text.slice(n[0].length) : file.text).trimEnd(), n ? `handoff ${n[1]}` : undefined)
    },
  }
}

/** Runs one git command (argv from `git`) where the session runs; the host decides how. */
export type GitRun = (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

/** The only git subcommands git-state runs, all read-only (vision §8). */
export const GIT_READ_ONLY: readonly string[] = ['rev-parse', 'status', 'diff', 'log']

/** Repository state from read-only git: branch, changed files, staged diff stat, recent commits, as of HEAD. */
export function gitStateProvider(run: GitRun): ContextProvider {
  // No optional locks (never contend with the user's git); the repository's own fsmonitor hook off; no external diff,
  // textconv or signature check; no working-tree diff (no clean filter of Ralph's).
  const git = async (...args: string[]) => {
    if (!GIT_READ_ONLY.includes(args[0] as string)) throw new Error(`git ${args[0]} is not read-only`)
    const r = await run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args])
    return r.exitCode === 0 ? r.stdout.trimEnd() : undefined
  }
  // A failed command says so: "none" would tell the model the tree is clean.
  const part = (title: string, out: string | undefined) => (out ? `${title}:\n\n${block(out)}` : `${title}: ${out === undefined ? 'unavailable' : 'none'}`)
  return {
    id: 'git-state',
    priority: 20,
    maxTokens: 2_000,
    isAvailable: async () => (await git('rev-parse', '--is-inside-work-tree')) === 'true',
    collect: async () => {
      const [head, status, staged, log] = await Promise.all([
        git('rev-parse', '--short', 'HEAD'),
        git('status', '--porcelain=v1', '--branch'),
        git('diff', '--cached', '--stat', '--no-ext-diff', '--no-textconv'),
        git('log', '--oneline', '--no-decorate', '--no-show-signature', '-n', '10'),
      ])
      const [branchLine = '', ...changed] = (status ?? '').split('\n')
      const branch = branchLine.startsWith('## ') ? branchLine.slice(3) : 'unknown'
      const body = [
        `Branch: \`${display(branch).replace(/`/g, "'")}\``,
        part('Changed files (`git status --short`)', changed.join('\n')),
        part('Staged (`git diff --cached --stat`)', staged),
        part('Recent commits', head === undefined ? (log ?? '') : log), // no HEAD yet: no commits, not a failure
      ].join('\n\n')
      return section('git-state', 'Repository', body, head)
    },
  }
}

/** A docs list as the user writes it in settings: comma or newline separated. */
export function parseDocsList(value: unknown): string[] {
  return typeof value === 'string'
    ? value
        .split(/[,\n]/)
        .map(p => p.trim())
        .filter(Boolean)
    : []
}

/** A relative path that stays inside the project: no absolute path, no `..`, no control characters. */
const insideProject = (path: string): boolean => !/^(\/|\\|[A-Za-z]:)/.test(path) && !path.split(/[/\\]/).includes('..') && !/[\u0000-\u001f\u007f]/.test(path)

/** The user-listed files (paths relative to the project), each in a fence no line of it can close. */
export function docsProvider(paths: readonly string[]): ContextProvider {
  return {
    id: 'docs',
    priority: 30,
    maxTokens: 8_000,
    isAvailable: async () => paths.length > 0,
    collect: async io => {
      const parts = await Promise.all(
        paths.map(async path => {
          const head = `### ${display(path)}`
          if (!insideProject(path)) return `${head}\n\n(left out: not a path inside the project)`
          const file = await io.read(path).catch(() => null)
          if (!file) return `${head}\n\n(missing)`
          const longest = Math.max(0, ...(file.text.match(/`+/g) ?? []).map(run => run.length))
          const fence = '`'.repeat(Math.max(3, longest + 1))
          return `${head}\n\n${fence}\n${file.text.trimEnd()}\n${fence}`
        }),
      )
      return section('docs', 'Docs', parts.join('\n\n'))
    },
  }
}

/** The packet's whole budget: well under any window a rotation is due in. */
export const PACKET_BUDGET_TOKENS = 24_000

/** Ralph's built-in providers, as a rotation uses them. */
export function builtInProviders(run: GitRun, docs: readonly string[]): ContextProvider[] {
  return [goalProvider(), handoffProvider(), gitStateProvider(run), docsProvider(docs)]
}
