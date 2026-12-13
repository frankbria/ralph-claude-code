// The built-in context providers (vision §4.4, M3): what a rotated session
// starts from, in priority order. goal (the condition, verbatim), handoff
// (the latest .ralph/handoff.md), git-state (branch, changed files, staged
// diff stat, recent commits; read-only git only) and docs (files the user
// lists, e.g. the PRD or a former fix_plan.md).
import type { ContextProvider, ContextSection, IO } from '../../context-packet/src/index.ts'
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

/** A handoff a rotation just saved: its text (no marker line) and number. */
export interface SavedHandoff {
  text: string
  /** Its number; absent for a handoff written before numbering (no freshness then, as when read from disk). */
  n?: number
}

/**
 * The handoff note (vision §4.3): `saved`, the one this rotation just wrote, when given (never re-read: another
 * session's rotation may have replaced the shared file since); else the latest on disk, without its marker line.
 */
export function handoffProvider(saved?: SavedHandoff): ContextProvider {
  return {
    id: 'handoff',
    priority: 10,
    maxTokens: 12_000,
    isAvailable: async io => saved !== undefined || (await io.read(HANDOFF_FILE)) !== null,
    collect: async io => {
      if (saved) return section('handoff', 'Handoff', saved.text.trimEnd(), saved.n === undefined ? undefined : `handoff ${saved.n}`)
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
        part('Changed files (`git status --short`)', status === undefined ? undefined : changed.join('\n')),
        part('Staged (`git diff --cached --stat`)', staged),
        part('Recent commits', head === undefined && branchLine.startsWith('## No commits yet') ? (log ?? '') : log), // an unborn branch: none, not a failure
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

/**
 * Why a docs file must be left out (it resolves outside the project, it is too big to read), or undefined when it
 * may be read. The host answers: it can resolve links and stat sizes, which IO can't.
 */
export type DocCheck = (path: string) => Promise<string | undefined>

/** The Docs section's cap. */
const DOCS_MAX_TOKENS = 8_000

/** The longest run of backticks in `text` (a loop: a spread of every run can pass the engine's argument limit). */
function longestBacktickRun(text: string): number {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  return longest
}

/**
 * The user-listed files (paths relative to the project), each in a fence no line of it can close. With `check`,
 * a file it refuses (a symlink the repository planted, a huge file) is left out: checked before the read, so it is
 * never read, and again after, so a link swapped during the read is caught too.
 */
export function docsProvider(paths: readonly string[], check?: DocCheck): ContextProvider {
  return {
    id: 'docs',
    priority: 30,
    maxTokens: DOCS_MAX_TOKENS,
    isAvailable: async () => paths.length > 0,
    collect: async io => {
      // One at a time, each path once, and none read once the section is full: the cap is 8K tokens, so at most
      // about that much (plus one file) is ever held, however many paths are listed.
      const room = DOCS_MAX_TOKENS * 4
      let used = 0
      const parts: string[] = []
      for (const path of [...new Set(paths)]) {
        const head = `### ${display(path)}`
        if (used >= room) {
          parts.push(`${head}\n\n(left out: the Docs section is full)`)
          continue
        }
        const part = await docPart(io, path, head, check)
        used += part.length
        parts.push(part)
      }
      return section('docs', 'Docs', parts.join('\n\n'))
    },
  }
}

/** One docs file as its part of the section, or why it is left out. */
async function docPart(io: IO, path: string, head: string, check: DocCheck | undefined): Promise<string> {
  if (!insideProject(path)) return `${head}\n\n(left out: not a path inside the project)`
  const refused = async () => (check ? await check(path).catch(() => 'it could not be checked') : undefined)
  const before = await refused()
  if (before) return `${head}\n\n(left out: ${before})`
  const file = await io.read(path).catch(() => null)
  if (!file) return `${head}\n\n(missing)`
  const after = await refused()
  if (after) return `${head}\n\n(left out: ${after})`
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(file.text) + 1))
  return `${head}\n\n${fence}\n${file.text.trimEnd()}\n${fence}`
}

/** The packet's whole budget: well under any window a rotation is due in. */
export const PACKET_BUDGET_TOKENS = 24_000

/** Ralph's built-in providers, as a rotation uses them (`handoff`: the one it just saved). */
export function builtInProviders(run: GitRun, docs: readonly string[], options: { handoff?: SavedHandoff; checkDoc?: DocCheck } = {}): ContextProvider[] {
  return [goalProvider(), handoffProvider(options.handoff), gitStateProvider(run), docsProvider(docs, options.checkDoc)]
}
