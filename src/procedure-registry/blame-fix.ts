/**
 * A blame-confirmed fix. A later merged pull request in the same repository
 * within {@link HOTFIX_WINDOW_DAYS} deletes or replaces a line this change
 * added: git blame, on the later merge's parent, attributes that removed line
 * to a commit this change introduced. The later text also cites this change,
 * uses a fix word, or reverts this merge. Anything else is not a fix.
 *
 * The git directory is a real repository. Blame, the diff and ancestry are
 * git's, read from that directory.
 */

import { spawnSync } from 'node:child_process'

/** The words that mark a later change as a fix, matched as whole words. */
const FIX_WORD = /\b(?:fix|fixes|hotfix|regression|revert|broken|bug)\b/i
const DAY_MS = 86_400_000

export const BLAME_CONFIRMED_METHOD = 'blame-confirmed' as const

export interface BlameFixChange {
  /** `owner/repo#123`. The number is what a later citation names. */
  ref: string
  /** This change's merge commit. */
  merge: string
  /** The merge's first parent: the branch before this change. */
  parent: string
  mergedAt: string
  /** Title, body and merge message. Citation, fix words and reverts are read here. */
  text: string
  /**
   * Paths the merge touched. When both sides list them, a later merge that
   * shares none cannot have deleted a line, so blame is not asked. Omit the
   * list when it might be incomplete.
   */
  paths?: readonly string[]
}

export interface BlameConfirmedRow {
  ref: string
  merged: true
  gateGreenFirstTry: null
  hotfixed: boolean | null
  hotfixWindowDays: number
  hotfixMethod: typeof BLAME_CONFIRMED_METHOD
}

export interface BlameConfirmedPair {
  earlier: string
  later: string
}

interface DiffLine {
  path: string
  /** Line number on the `from` side for a deletion, on the `to` side for an addition. */
  line: number
  text: string
  sign: '+' | '-'
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = (result.stderr || '').trim().slice(-400)
    throw new Error(`git ${args[0]} failed${detail === '' ? '' : `: ${detail}`}`)
  }
  return result.stdout
}

function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
  cache: Map<string, boolean>,
): boolean {
  const key = `${ancestor} ${descendant}`
  const known = cache.get(key)
  if (known !== undefined) return known
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd,
    encoding: 'utf8',
  })
  const ok = result.status === 0
  cache.set(key, ok)
  return ok
}

function introducedBy(
  cwd: string,
  blamed: string,
  change: BlameFixChange,
  cache: Map<string, boolean>,
): boolean {
  if (blamed === change.merge) return true
  return (
    isAncestor(cwd, blamed, change.merge, cache) && !isAncestor(cwd, blamed, change.parent, cache)
  )
}

function repoOf(ref: string): string {
  const at = ref.lastIndexOf('#')
  if (at <= 0 || !/^\d+$/.test(ref.slice(at + 1))) {
    throw new Error(`a blame-confirmed fix needs a pull request ref, got ${ref}`)
  }
  return ref.slice(0, at)
}

function numberOf(ref: string): string {
  return ref.slice(ref.lastIndexOf('#') + 1)
}

function cites(text: string, number: string, sha: string): boolean {
  if (new RegExp(`(?<![A-Za-z0-9_])#${number}(?!\\d)`).test(text)) return true
  if (new RegExp(`pull/${number}(?!\\d)`).test(text)) return true
  if (sha !== '' && text.toLowerCase().includes(sha.toLowerCase())) return true
  if (sha === '') return false
  for (const token of text.match(/(?<![0-9a-fA-F])[0-9a-fA-F]{12,40}(?![0-9a-fA-F])/g) ?? []) {
    if (sha.toLowerCase().startsWith(token.toLowerCase())) return true
  }
  return false
}

/** A revert of this merge. A short sha is enough here; a citation asks for more. */
function revertsThis(text: string, sha: string): boolean {
  const token = /This reverts commit ([0-9a-fA-F]{7,40})/i.exec(text)?.[1]
  return token !== undefined && sha.toLowerCase().startsWith(token.toLowerCase())
}

function marksFix(later: BlameFixChange, earlier: BlameFixChange): boolean {
  return (
    cites(later.text, numberOf(earlier.ref), earlier.merge) ||
    FIX_WORD.test(later.text) ||
    revertsThis(later.text, earlier.merge)
  )
}

function diffLines(cwd: string, from: string, to: string): DiffLine[] {
  const out = git(cwd, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', from, to])
  const lines: DiffLine[] = []
  let path = ''
  let oldLine = 0
  let newLine = 0
  let tracking = false
  for (const raw of out.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const at = raw.lastIndexOf(' b/')
      path = at === -1 ? '' : raw.slice(at + 3)
      tracking = false
      continue
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (hunk) {
      oldLine = hunk[2] === '0' ? 0 : Number(hunk[1])
      newLine = hunk[4] === '0' ? 0 : Number(hunk[3])
      tracking = path !== ''
      continue
    }
    if (!tracking) continue
    if (raw.startsWith('-') && !raw.startsWith('---')) {
      const text = raw.slice(1)
      if (oldLine > 0 && text.trim() !== '') lines.push({ path, line: oldLine, text, sign: '-' })
      if (oldLine > 0) oldLine += 1
      continue
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      const text = raw.slice(1)
      if (newLine > 0 && text.trim() !== '') lines.push({ path, line: newLine, text, sign: '+' })
      if (newLine > 0) newLine += 1
    }
  }
  return lines
}

function blameRemoved(
  cwd: string,
  rev: string,
  path: string,
  lineNumbers: number[],
): Map<number, string> {
  const map = new Map<number, string>()
  const unique = [...new Set(lineNumbers)].sort((left, right) => left - right)
  for (let start = 0; start < unique.length; start += 40) {
    const args = ['blame', '--porcelain', rev]
    for (const line of unique.slice(start, start + 40)) args.push('-L', `${line},${line}`)
    args.push('--', path)
    for (const raw of git(cwd, args).split('\n')) {
      const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(raw)
      const blamed = header?.[1]
      const lineNo = header?.[2]
      if (blamed !== undefined && lineNo !== undefined) map.set(Number(lineNo), blamed)
    }
  }
  return map
}

function deletesAttributedLine(
  cwd: string,
  earlier: BlameFixChange,
  later: BlameFixChange,
  diffs: Map<string, DiffLine[]>,
  ancestors: Map<string, boolean>,
): boolean {
  const key = (change: BlameFixChange) => `${change.parent} ${change.merge}`
  const earlierDiff = diffs.get(key(earlier)) ?? diffLines(cwd, earlier.parent, earlier.merge)
  const laterDiff = diffs.get(key(later)) ?? diffLines(cwd, later.parent, later.merge)
  diffs.set(key(earlier), earlierDiff)
  diffs.set(key(later), laterDiff)
  const added = new Map<string, Set<string>>()
  for (const line of earlierDiff) {
    if (line.sign !== '+') continue
    const texts = added.get(line.path) ?? new Set<string>()
    texts.add(line.text)
    added.set(line.path, texts)
  }
  const removedByPath = new Map<string, DiffLine[]>()
  for (const line of laterDiff) {
    if (line.sign !== '-') continue
    if (!added.get(line.path)?.has(line.text)) continue
    const list = removedByPath.get(line.path) ?? []
    list.push(line)
    removedByPath.set(line.path, list)
  }
  for (const [path, lines] of removedByPath) {
    const blamed = blameRemoved(
      cwd,
      later.parent,
      path,
      lines.map((line) => line.line),
    )
    for (const line of lines) {
      const sha = blamed.get(line.line)
      if (sha !== undefined && introducedBy(cwd, sha, earlier, ancestors)) return true
    }
  }
  return false
}

/**
 * One outcome per change. `hotfixed` is true when a later change in `changes`
 * is a blame-confirmed fix. It is false when the window through `observedAt`
 * is closed and none is. It is null when that window is still open.
 */
export function confirmFixesByBlame(
  gitDir: string,
  changes: readonly BlameFixChange[],
  options: { observedAt: string },
  windowDays: number,
): { outcomes: BlameConfirmedRow[]; pairs: BlameConfirmedPair[] } {
  const observedAt = Date.parse(options.observedAt)
  if (Number.isNaN(observedAt)) throw new Error('observedAt is not a time')
  const byRepo = new Map<string, BlameFixChange[]>()
  for (const change of changes) {
    const repo = repoOf(change.ref)
    const list = byRepo.get(repo) ?? []
    list.push(change)
    byRepo.set(repo, list)
  }
  const diffs = new Map<string, DiffLine[]>()
  const ancestors = new Map<string, boolean>()
  const pathSets = new Map<string, Set<string> | null>(
    changes.map((change) => [
      change.ref,
      change.paths === undefined ? null : new Set(change.paths),
    ]),
  )
  const sharesPath = (earlier: BlameFixChange, later: BlameFixChange): boolean => {
    const left = pathSets.get(earlier.ref)
    const right = pathSets.get(later.ref)
    if (left === null || right === null || left === undefined || right === undefined) return true
    const [small, big] = left.size <= right.size ? [left, right] : [right, left]
    for (const path of small) if (big.has(path)) return true
    return false
  }
  const pairs: BlameConfirmedPair[] = []
  const outcomes = changes.map((change): BlameConfirmedRow => {
    const mergedAt = Date.parse(change.mergedAt)
    if (Number.isNaN(mergedAt)) throw new Error(`mergedAt is not a time for ${change.ref}`)
    const windowEnd = mergedAt + windowDays * DAY_MS
    const laters = (byRepo.get(repoOf(change.ref)) ?? [])
      .filter((later) => later.ref !== change.ref)
      .sort(
        (left, right) =>
          left.mergedAt.localeCompare(right.mergedAt) || left.ref.localeCompare(right.ref),
      )
    let fixed = false
    for (const later of laters) {
      const at = Date.parse(later.mergedAt)
      if (!(at > mergedAt && at <= windowEnd)) continue
      if (!sharesPath(change, later)) continue
      if (!marksFix(later, change)) continue
      if (!deletesAttributedLine(gitDir, change, later, diffs, ancestors)) continue
      fixed = true
      pairs.push({ earlier: change.ref, later: later.ref })
    }
    return {
      ref: change.ref,
      merged: true,
      gateGreenFirstTry: null,
      hotfixed: fixed ? true : windowEnd <= observedAt ? false : null,
      hotfixWindowDays: windowDays,
      hotfixMethod: BLAME_CONFIRMED_METHOD,
    }
  })
  return { outcomes, pairs }
}
