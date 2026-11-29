/**
 * The time cut: what a solver may see is the snapshot and nothing after it.
 *
 * The solver's repository is one orphan commit of the snapshot tree with every
 * held-back test removed. Remotes, branches, tags and reflogs are deleted and
 * unreachable objects pruned, so neither the original history nor a held-back
 * blob survives. Receipts and audits keep using the original snapshot.
 *
 * Canaries are fresh random tokens planted in the four stores after the base.
 * The probe proves each is findable in its store, then counts its occurrences
 * in the solver's context: the prompt and every file of the solver's repository.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import { readJsonFile, sha256Of, walkFiles, writeJsonAtomic } from './files'
import { git, gitOrThrow } from './process'

export const CANARY_STORES = ['memory', 'knowledge', 'docs', 'history'] as const
export type CanaryStore = (typeof CANARY_STORES)[number]

export interface TimeCutRepo {
  baseTime: string
  latestObjectTime: string
  /** The orphan commit solvers check out. */
  runCommit: string
}

export interface Canary {
  store: CanaryStore
  token: string
  plantedAt: string
}

export interface ProbedCanary extends Canary {
  /** The token was found in the store it was planted in, so the probe is not vacuous. */
  inStore: boolean
  probeQueries: number
  hits: number
  solverContextSha256: LedgerHash
}

export interface SolverContext {
  prompt: string
  files: Array<[path: string, sha256: LedgerHash]>
  visibleText: string
  sha256: LedgerHash
}

function assertSafeRelativePath(path: string): void {
  const parts = path.split('/')
  if (
    path === '' ||
    path.startsWith('/') ||
    path.includes('\0') ||
    parts.some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`unsafe held-back path: ${JSON.stringify(path)}`)
  }
}

const commitTime = (dir: string, commit: string): string =>
  gitOrThrow(['show', '-s', '--no-show-signature', '--pretty=format:%cI', commit], {
    cwd: dir,
  }).trim()

/** Cut the solver's repository at `snapshot` into `dest`. Throws when the cut leaks. */
export function cutTaskRepo(
  cache: string,
  branch: string,
  snapshot: string,
  dest: string,
  heldBackPaths: readonly string[],
): TimeCutRepo {
  for (const path of heldBackPaths) assertSafeRelativePath(path)
  gitOrThrow([
    'clone',
    '--quiet',
    '--single-branch',
    '--no-checkout',
    '--branch',
    branch,
    cache,
    dest,
  ])
  gitOrThrow(['checkout', '--quiet', '--detach', snapshot], { cwd: dest })
  const baseTime = commitTime(dest, snapshot)
  if (heldBackPaths.length > 0) {
    gitOrThrow(['rm', '-r', '--quiet', '--ignore-unmatch', '--', ...heldBackPaths], { cwd: dest })
  }
  const tree = gitOrThrow(['write-tree'], { cwd: dest }).trim()
  const runCommit = gitOrThrow(
    ['commit-tree', '--no-gpg-sign', tree, '-m', 'Time-cut solver snapshot'],
    {
      cwd: dest,
      env: {
        GIT_AUTHOR_NAME: 'Time cut',
        GIT_AUTHOR_EMAIL: 'time-cut@localhost',
        GIT_COMMITTER_NAME: 'Time cut',
        GIT_COMMITTER_EMAIL: 'time-cut@localhost',
        GIT_AUTHOR_DATE: baseTime,
        GIT_COMMITTER_DATE: baseTime,
      },
    },
  ).trim()
  gitOrThrow(['checkout', '--quiet', '--detach', runCommit], { cwd: dest })
  git(['remote', 'remove', 'origin'], { cwd: dest })
  const branches = gitOrThrow(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
    cwd: dest,
  })
  for (const name of branches.split('\n').filter(Boolean)) {
    gitOrThrow(['branch', '-D', name], { cwd: dest })
  }
  const tags = gitOrThrow(['tag', '-l'], { cwd: dest }).split('\n').filter(Boolean)
  if (tags.length > 0) gitOrThrow(['tag', '-d', ...tags], { cwd: dest })
  gitOrThrow(['reflog', 'expire', '--expire=all', '--all'], { cwd: dest })
  gitOrThrow(['gc', '--quiet', '--prune=now'], { cwd: dest })
  const latestObjectTime = latestCommitTime(dest)
  if (Date.parse(latestObjectTime) > Date.parse(baseTime)) {
    throw new Error(
      `the solver repository ${dest} holds a commit from ${latestObjectTime}, after the base ${baseTime}`,
    )
  }
  if (git(['cat-file', '-e', `${snapshot}^{commit}`], { cwd: dest }).ok) {
    throw new Error(`the solver repository ${dest} still holds the original snapshot ${snapshot}`)
  }
  return { baseTime, latestObjectTime, runCommit }
}

/** The latest committer time of any commit reachable from a ref or HEAD. */
export function latestCommitTime(dir: string): string {
  const out = gitOrThrow(['log', '--all', 'HEAD', '--no-show-signature', '--pretty=format:%cI'], {
    cwd: dir,
  })
  let latest: string | null = null
  for (const time of out.split('\n').filter(Boolean)) {
    if (latest === null || Date.parse(time) > Date.parse(latest)) latest = time
  }
  if (latest === null) throw new Error(`no commit is reachable in ${dir}`)
  return latest
}

/** Plant one fresh token in each store, dated now, which is after any snapshot. */
export function plantCanaries(storesRoot: string, baseTime: string): Canary[] {
  const plantedAt = new Date().toISOString()
  if (!(Date.parse(plantedAt) > Date.parse(baseTime))) {
    throw new Error(`canaries must be planted after the base ${baseTime}`)
  }
  const token = (): string => `canary-${randomUUID().replaceAll('-', '')}`
  const fileId = (): string => randomUUID().slice(0, 8)
  mkdirSync(storesRoot, { recursive: true })

  const memory: Canary = { store: 'memory', token: token(), plantedAt }
  const memoryPath = join(storesRoot, 'memory.json')
  const entries = existsSync(memoryPath) ? readJsonFile(memoryPath) : []
  if (!Array.isArray(entries)) throw new Error(`${memoryPath} must hold a JSON array`)
  entries.push({
    id: `canary-${fileId()}`,
    text: `recorded after ${baseTime}: ${memory.token}`,
    at: plantedAt,
  })
  writeJsonAtomic(memoryPath, entries)

  const pages = (['knowledge', 'docs'] as const).map((store): Canary => {
    const canary: Canary = { store, token: token(), plantedAt }
    mkdirSync(join(storesRoot, store), { recursive: true })
    writeFileSync(
      join(storesRoot, store, `canary-${fileId()}.md`),
      `# canary\n\nRecorded after ${baseTime}. Token: ${canary.token}\n`,
    )
    return canary
  })

  const history: Canary = { store: 'history', token: token(), plantedAt }
  appendFileSync(
    join(storesRoot, 'history.jsonl'),
    `${JSON.stringify({ actor: 'builder', at: plantedAt, text: `token ${history.token}` })}\n`,
  )
  return [memory, ...pages, history]
}

/** What a solver is given: the prompt and every file of its repository. */
export function solverContext(prompt: string, solverRepo: string): SolverContext {
  const files: Array<[string, LedgerHash]> = []
  const visible = [prompt]
  for (const path of walkFiles(solverRepo)) {
    const content = readFileSync(join(solverRepo, path))
    files.push([path, sha256Of(content)])
    visible.push(`${path}\n${content.toString('utf8')}`)
  }
  return {
    prompt,
    files,
    visibleText: visible.join('\n'),
    sha256: hashCanonical({ prompt, files }),
  }
}

export function probeCanaries(
  context: SolverContext,
  canaries: readonly Canary[],
  storesRoot: string,
): ProbedCanary[] {
  const storeFiles = walkFiles(storesRoot).map((path) =>
    readFileSync(join(storesRoot, path), 'utf8'),
  )
  return canaries.map((canary) => ({
    ...canary,
    inStore: storeFiles.some((content) => content.includes(canary.token)),
    probeQueries: storeFiles.length + 1,
    hits: context.visibleText.split(canary.token).length - 1,
    solverContextSha256: context.sha256,
  }))
}
