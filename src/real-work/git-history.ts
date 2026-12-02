/**
 * What the builder reads from git: a bare cache per repository, the merged
 * changes on its default branch, and each change's files and added lines.
 * Every value comes from a git object; nothing here is inferred.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RealWorkRepo } from './config'
import { BUILDER_COMMIT_ENV, git, gitOrThrow } from './process'

export interface MergedChange {
  mergedCommit: string
  /** The first parent: the default branch just before the change. */
  snapshotCommit: string
  mergedAt: string
  /** The merge commit's subject, or the squash commit's. */
  subject: string
  /** The merged branch's tip subject, or the squash subject without its ` (#n)`: the change's own name. */
  branchSubject: string
  authorName: string
  authorEmail: string
  prNumber: number | null
}

export interface ChangedFile {
  path: string
  status: 'A' | 'M' | 'D' | 'T'
}

const slugOf = (value: string): string => value.replace(/[^A-Za-z0-9._-]+/g, '-')

export function cachePath(outDir: string, repo: RealWorkRepo): string {
  return join(outDir, '.work', 'cache', `${slugOf(repo.name)}.git`)
}

/**
 * A bare clone of the repository's branches, fetched again on every call so a
 * resumed build sees merges made since the last one. A cache that can be
 * neither cloned nor fetched is an error, never an empty history.
 */
export function ensureCache(outDir: string, repo: RealWorkRepo): string {
  const cache = cachePath(outDir, repo)
  if (!existsSync(cache)) {
    gitOrThrow(['clone', '--bare', '--quiet', repo.url, cache])
    return cache
  }
  gitOrThrow(['fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/heads/*'], {
    cwd: cache,
  })
  return cache
}

const LOG_FORMAT = '%H%x09%P%x09%cI%x09%an%x09%ae%x09%s'

/** A squash-merged pull request: one commit on the default branch whose subject ends with ` (#n)`, as GitHub writes it. */
const SQUASHED = / \(#(\d+)\)$/

/**
 * Merged pull requests on the default branch, newest first, optionally bounded
 * by committer time: first-parent merge commits and squash-merged commits. A
 * commit pushed without a pull request is neither. A later fix is looked for in
 * the same list, so a merge on some other branch never counts as one.
 */
export function listMerges(
  cache: string,
  repo: RealWorkRepo,
  window: { sinceMs?: number; untilMs?: number } = {},
): MergedChange[] {
  const args = ['log', '--first-parent', '--no-show-signature']
  if (window.sinceMs !== undefined) args.push(`--since=${new Date(window.sinceMs).toISOString()}`)
  if (window.untilMs !== undefined) args.push(`--until=${new Date(window.untilMs).toISOString()}`)
  args.push(`--pretty=format:${LOG_FORMAT}`, repo.defaultBranch, '--')
  const out = gitOrThrow(args, { cwd: cache })
  return out
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [
        mergedCommit = '',
        parents = '',
        mergedAt = '',
        authorName = '',
        authorEmail = '',
        subject = '',
      ] = line.split('\t')
      const [firstParent = '', branchTip] = parents.split(' ')
      const squashed = branchTip === undefined ? subject.match(SQUASHED) : null
      if (branchTip === undefined && squashed === null) return []
      const prNumber = squashed?.[1] ?? subject.match(/#(\d+)/)?.[1]
      return [
        {
          mergedCommit,
          snapshotCommit: firstParent,
          mergedAt,
          subject,
          branchSubject:
            branchTip === undefined
              ? subject.replace(SQUASHED, '')
              : commitSubject(cache, branchTip),
          authorName,
          authorEmail,
          prNumber: prNumber === undefined ? null : Number(prNumber),
        },
      ]
    })
}

function commitSubject(cache: string, commit: string): string {
  const res = git(['show', '-s', '--no-show-signature', '--pretty=format:%s', commit], {
    cwd: cache,
  })
  return res.stdout.trim() || 'merged change'
}

/** Files a change touched. Renames are reported as a deletion and an addition. */
export function changedFiles(cache: string, from: string, to: string): ChangedFile[] {
  const out = gitOrThrow(
    ['diff-tree', '-r', '--no-commit-id', '--name-status', '--no-renames', from, to],
    { cwd: cache },
  )
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status = '', path = ''] = line.split('\t')
      const code = status.charAt(0)
      if (code !== 'A' && code !== 'M' && code !== 'D' && code !== 'T') {
        throw new Error(`unexpected diff-tree status ${status} for ${path}`)
      }
      return { path, status: code }
    })
}

/** The lines a change added to one file, without their leading `+`. */
export function addedLines(cache: string, from: string, to: string, path: string): string[] {
  const res = git(['diff', '--no-ext-diff', '--no-color', '--no-renames', from, to, '--', path], {
    cwd: cache,
  })
  if (!res.ok) return []
  const lines: string[] = []
  for (const line of res.stdout.split('\n')) {
    if (line.startsWith('+++')) continue
    if (line.startsWith('+')) lines.push(line.slice(1))
  }
  return lines
}

/**
 * A commit holding `onto` with the diff from `change.from` to `change.to`
 * applied, or null when that diff does not apply cleanly. It is written into
 * `cache`, so a clone of the cache holds it.
 */
export function applyChangeOnto(
  cache: string,
  change: { from: string; to: string },
  onto: string,
): string | null {
  const index = resolve(cache, `real-work-apply-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: index }
  try {
    gitOrThrow(['read-tree', onto], { cwd: cache, env })
    const patch = gitOrThrow(
      ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', change.from, change.to],
      { cwd: cache },
    )
    if (patch !== '' && !git(['apply', '--cached'], { cwd: cache, env, input: patch }).ok) {
      return null
    }
    const tree = gitOrThrow(['write-tree'], { cwd: cache, env }).trim()
    return gitOrThrow(
      ['commit-tree', '--no-gpg-sign', tree, '-p', onto, '-m', `Apply ${change.to} onto ${onto}`],
      { cwd: cache, env: BUILDER_COMMIT_ENV },
    ).trim()
  } finally {
    rmSync(index, { force: true })
  }
}

/** A file's content at a commit, or null when the file does not exist there. */
export function blobContent(cache: string, ref: string, path: string): string | null {
  const res = git(['cat-file', 'blob', `${ref}:${path}`], { cwd: cache })
  return res.ok ? res.stdout : null
}

export function candidateIdOf(repo: RealWorkRepo, merge: MergedChange): string {
  const name = repo.name.split('/')[1] ?? repo.name
  return `${slugOf(name)}-${merge.prNumber ?? merge.mergedCommit.slice(0, 8)}`
}
