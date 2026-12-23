/**
 * Later fixes. A merged change that a later merge fixed is graded by the fix's
 * tests: the snapshot and the shipped change must fail them and the fix must
 * pass them, so an oracle that replays the shipped change scores below 100%
 * there.
 *
 * A fix merges on the default branch within seven days after the change and
 * before the build, touches a source file the change touched (see
 * `isSourcePath`), and brings tests the change does not hold back. Its tests
 * grade the change only when:
 *
 * - the snapshot fails them, over three agreeing runs;
 * - the shipped change fails them on assertions, never because a test file
 *   failed to load or a name is not defined;
 * - the shipped change with the fix's own diff applied passes them. A diff
 *   that does not apply leaves the task ordinary.
 */

import { join } from 'node:path'
import { compareCodeUnits } from '../ledger-core/canonical'
import type { RealWorkRepo } from './config'
import { applyChangeOnto, changedFiles, type MergedChange } from './git-history'
import { type Grader, graderAt, isSourcePath, isTestFile } from './grader'
import { gitOrThrow } from './process'
import {
  type Receipt,
  type ReceiptHost,
  receiptVerdict,
  runsAgree,
  type TakenReceipt,
  takeReceipt,
} from './receipts'

export const LATER_FIX_DAYS = 7
const DAY_MS = 86_400_000

export interface LaterFix {
  fixCommit: string
  fixMergedAt: string
  touchedPaths: string[]
  /** The source paths both the change and the fix touch, sorted. Never empty. */
  sharedSourcePaths: string[]
  hiddenGrader: {
    paths: string[]
    testIds: string[]
    sha256: string
    author: { kind: 'fix-change'; ref: string }
  }
  /**
   * `merged`: the shipped change. `snapshot`: the snapshot alone. `fix`: the
   * shipped change with the fix's own diff applied, so `appliedCommit` is the
   * fix and `appliedOnto` the shipped change.
   */
  receipts: { merged: Receipt; snapshot: Receipt; fix: Receipt }
}

export interface LaterFixCandidate {
  merge: MergedChange
  testPaths: string[]
  touchedPaths: string[]
  sharedSourcePaths: string[]
}

export function findLaterFixes(
  cache: string,
  task: { mergedCommit: string; snapshotCommit: string; mergedAt: string; heldBackPaths: string[] },
  merges: readonly MergedChange[],
  options: { untilMs: number; generatedOnly: readonly string[] },
): LaterFixCandidate[] {
  const sourcePaths = new Set(
    changedFiles(cache, task.snapshotCommit, task.mergedCommit)
      .map((file) => file.path)
      .filter((path) => isSourcePath(path, options.generatedOnly)),
  )
  const mergedAt = Date.parse(task.mergedAt)
  const fixes: LaterFixCandidate[] = []
  for (const merge of merges) {
    if (merge.mergedCommit === task.mergedCommit) continue
    const at = Date.parse(merge.mergedAt)
    const after = at - mergedAt
    if (!(after > 0 && after <= LATER_FIX_DAYS * DAY_MS) || at > options.untilMs) continue
    const touchedPaths = changedFiles(cache, merge.snapshotCommit, merge.mergedCommit).map(
      (file) => file.path,
    )
    const testPaths = touchedPaths.filter(isTestFile)
    if (testPaths.length === 0) continue
    const sharedSourcePaths = touchedPaths
      .filter((path) => sourcePaths.has(path))
      .sort(compareCodeUnits)
    if (sharedSourcePaths.length === 0) continue
    if (testPaths.some((path) => task.heldBackPaths.includes(path))) continue
    fixes.push({ merge, testPaths, touchedPaths, sharedSourcePaths })
  }
  return fixes
}

/**
 * Why the shipped change's failure is not an assertion failure, or null when
 * it is one: a test the fix's run executed never ran on the shipped change (its
 * file failed to load), or a failure reads as a load or binding error.
 */
export function loadOrBindingFailure(merged: TakenReceipt, fixed: TakenReceipt): string | null {
  const executed = new Set([...merged.receipt.passedTests, ...merged.receipt.failedTests])
  const missing = [...fixed.receipt.passedTests, ...fixed.receipt.failedTests].filter(
    (name) => !executed.has(name),
  )
  if (missing.length > 0) return `the shipped change never ran ${missing.join(', ')}`
  if (merged.loadOrBindingErrors.length > 0) {
    return `the shipped change fails to load or bind ${merged.loadOrBindingErrors.join(', ')}`
  }
  return null
}

type ReceiptRequest = Parameters<typeof takeReceipt>[2]
type AppliedChange = Pick<ReceiptRequest, 'applied' | 'appliedOnto'>

/** The receipt when its three runs agree on `verdict` in an installed environment, else null. */
export async function settledReceipt(
  source: string,
  workdir: string,
  run: ReceiptRequest,
  verdict: 'passes' | 'fails',
): Promise<TakenReceipt | null> {
  const taken = await takeReceipt(source, workdir, run)
  const holds =
    !taken.environmentError &&
    runsAgree(taken.receipt.runs) &&
    receiptVerdict(taken.receipt)[verdict]
  return holds ? taken : null
}

/**
 * The receipts by which `grader` tells the `faulty` change from the `right`
 * one, or null when they do not: the faulty change fails it on assertions, the
 * snapshot fails it too, and the right change passes it. Each receipt is three
 * agreeing runs. They show a defect only as far as `grader` tests what the
 * change was meant to do, which its author decides and the receipts do not.
 */
export async function showsDefect(
  source: string,
  workdir: string,
  run: Omit<ReceiptRequest, keyof AppliedChange> & { faulty: AppliedChange; right: AppliedChange },
): Promise<{ faulty: TakenReceipt; snapshot: TakenReceipt; right: TakenReceipt } | null> {
  const { faulty: faultyChange, right: rightChange, ...shared } = run
  const settled = (change: AppliedChange, verdict: 'passes' | 'fails') =>
    settledReceipt(source, workdir, { ...shared, ...change }, verdict)
  const faulty = await settled(faultyChange, 'fails')
  if (faulty === null) return null
  const snapshot = await settled({ applied: null }, 'fails')
  if (snapshot === null) return null
  const right = await settled(rightChange, 'passes')
  if (right === null || loadOrBindingFailure(faulty, right) !== null) return null
  return { faulty, snapshot, right }
}

/**
 * The later-fix record for one candidate fix, or null when its receipts do not
 * show the snapshot and the shipped change failing the fix's tests on
 * assertions and the fix's diff on the shipped change passing them.
 */
export async function buildLaterFix(
  cache: string,
  repo: RealWorkRepo,
  task: { id: string; mergedCommit: string; snapshotCommit: string },
  fix: LaterFixCandidate,
  run: { workRoot: string; machine: Omit<ReceiptHost, 'runId'> },
): Promise<{ laterFix: LaterFix; grader: Grader } | null> {
  const fixOnMerged = applyChangeOnto(
    cache,
    { from: fix.merge.snapshotCommit, to: fix.merge.mergedCommit },
    task.mergedCommit,
  )
  if (fixOnMerged === null) return null
  const grader = graderAt(cache, repo, fix.merge.mergedCommit, fix.testPaths)
  const shown = await showsDefect(cache, join(run.workRoot, `${task.id}-later-fix`), {
    repo,
    snapshot: task.snapshotCommit,
    grader,
    machine: run.machine,
    faulty: { applied: task.mergedCommit },
    right: {
      applied: fix.merge.mergedCommit,
      appliedOnto: { base: task.mergedCommit, result: fixOnMerged },
    },
  })
  if (shown === null) return null
  const { faulty: merged, snapshot, right: fixed } = shown
  const testIds = [
    ...new Set([
      ...fixed.receipt.failedTests,
      ...fixed.receipt.passedTests,
      ...merged.receipt.failedTests,
    ]),
  ]
  return {
    laterFix: {
      fixCommit: fix.merge.mergedCommit,
      fixMergedAt: fix.merge.mergedAt,
      touchedPaths: fix.touchedPaths,
      sharedSourcePaths: fix.sharedSourcePaths,
      hiddenGrader: {
        paths: grader.paths,
        testIds,
        sha256: grader.sha256,
        author: { kind: 'fix-change', ref: fix.merge.authorEmail },
      },
      receipts: { merged: merged.receipt, snapshot: snapshot.receipt, fix: fixed.receipt },
    },
    grader,
  }
}

/**
 * Reading a candidate later fix. A finder (shared source paths here, blame in
 * `procedure-registry/blame-fix`) proposes a pair: an earlier merged change
 * and a later merge that removed lines the earlier change added. A fix word or
 * a citation in the later text does not show that those lines were wrong; most
 * such pairs are follow-ups, redesigns and churn. A pair is confirmed only by
 * a reading that names the defect in one of the removed lines, after the pair
 * survives the churn checks below. The receipts above remain the stronger
 * evidence where the fix carries tests; a reading covers pairs without them.
 */

/** A line the later change removed that the earlier change added. */
export interface LaterFixLine {
  path: string
  text: string
}

export interface LaterFixSide {
  ref: string
  mergedAt: string
  /** Title, body and merge message. */
  text: string
  /** `git diff --shortstat` of the whole change. */
  shortstat: string
  /** The change's unified diff restricted to the paths of `removedLines`, cut at the pair's limit. */
  patch: string
}

export interface LaterFixPair {
  /** `owner/name`, as the reader sees it. */
  repo: string
  earlier: LaterFixSide
  later: LaterFixSide
  removedLines: LaterFixLine[]
}

/** What a reader sees of each side, in characters, and of the removed lines. */
const PAIR_LIMITS = {
  earlier: { text: 2_500, patch: 9_000 },
  later: { text: 3_500, patch: 12_000 },
  lines: 60,
} as const

export function cut(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n[... ${text.length - limit} more characters cut]`
}

function signedLines(
  cache: string,
  from: string,
  to: string,
): { path: string; sign: '+' | '-'; text: string }[] {
  const out = gitOrThrow(['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', from, to], {
    cwd: cache,
  })
  const lines: { path: string; sign: '+' | '-'; text: string }[] = []
  let path = ''
  for (const raw of out.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const at = raw.lastIndexOf(' b/')
      path = at === -1 ? '' : raw.slice(at + 3)
      continue
    }
    if (raw.startsWith('---') || raw.startsWith('+++')) continue
    if (raw.startsWith('-')) lines.push({ path, sign: '-', text: raw.slice(1) })
    else if (raw.startsWith('+')) lines.push({ path, sign: '+', text: raw.slice(1) })
  }
  return lines
}

/**
 * The pair a reader sees, from git: the lines the later merge removed that the
 * earlier merge added (by path and exact text), and both diffs on those paths.
 * `parent` is each merge's first parent.
 */
export interface LaterFixPairChange {
  ref: string
  merge: string
  parent: string
  mergedAt: string
  text: string
}

export function laterFixPair(
  cache: string,
  repo: string,
  earlier: LaterFixPairChange,
  later: LaterFixPairChange,
): LaterFixPair {
  const added = new Map<string, Set<string>>()
  for (const line of signedLines(cache, earlier.parent, earlier.merge)) {
    if (line.sign !== '+' || line.text.trim() === '') continue
    const set = added.get(line.path) ?? new Set<string>()
    set.add(line.text)
    added.set(line.path, set)
  }
  const removedLines = signedLines(cache, later.parent, later.merge)
    .filter(
      (line) =>
        line.sign === '-' && line.text.trim() !== '' && added.get(line.path)?.has(line.text),
    )
    .map(({ path, text }) => ({ path, text }))
  const paths = [...new Set(removedLines.map((line) => line.path))].sort(compareCodeUnits)
  const patch = (change: { parent: string; merge: string }) =>
    paths.length === 0
      ? ''
      : gitOrThrow(
          [
            'diff',
            '-U3',
            '--no-color',
            '--no-ext-diff',
            '--no-renames',
            change.parent,
            change.merge,
            '--',
            ...paths,
          ],
          {
            cwd: cache,
          },
        )
  const side = (
    change: LaterFixPairChange,
    limits: { text: number; patch: number },
  ): LaterFixSide => ({
    ref: change.ref,
    mergedAt: change.mergedAt,
    text: cut(change.text, limits.text),
    shortstat: gitOrThrow(['diff', '--shortstat', change.parent, change.merge], {
      cwd: cache,
    }).trim(),
    patch: cut(patch(change), limits.patch),
  })
  return {
    repo,
    earlier: side(earlier, PAIR_LIMITS.earlier),
    later: side(later, PAIR_LIMITS.later),
    removedLines,
  }
}

export type LaterFixChurn = 'format' | 'rename'

const LITERAL = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g
const SEPARATORS = /[\s;,]+/g

/**
 * Drops whitespace and separators and unifies quote characters outside string
 * literals. A literal's contents are kept as written: a changed string value
 * is a behaviour change, not formatting. Its delimiter is unified only where
 * it cannot change meaning: a template interpolates, and a shell expands `$`
 * and escapes inside double quotes but not single ones, so a template or a
 * literal holding `$` or `\` keeps its delimiter.
 */
function squash(text: string): string {
  const code = (part: string) => part.replace(SEPARATORS, '').replace(/'/g, '"')
  let out = ''
  let position = 0
  for (const match of text.matchAll(LITERAL)) {
    const literal = match[0]
    const body = literal.slice(1, -1)
    out += code(text.slice(position, match.index))
    out += literal.startsWith('`') || /[$\\]/.test(body) ? literal : `"${body}"`
    position = match.index + literal.length
  }
  return out + code(text.slice(position))
}

const TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*|\d+|\S/g
const IDENT = /^[A-Za-z_$]/
/** Words whose substitution changes behaviour (`false` to `true`), never a rename. */
const KEYWORDS = new Set(
  (
    'true false null undefined NaN Infinity this super new return typeof instanceof void delete in of ' +
    'let const var if else for while do switch case break continue throw try catch finally async await ' +
    'yield function class extends import export from as default None True False self and or not is ' +
    'def pass lambda nil'
  ).split(' '),
)

/**
 * Whether `after` is `before` under the mapping extended consistently. A pair
 * joins the mapping only when it looks like a rename: neither side is a
 * keyword, the old name is gone from the later merge's added lines, and the
 * new name appears nowhere in the code the later merge replaced. Swapping a
 * wrong variable for an existing correct one fails the last test.
 */
function renamedTo(
  before: string,
  after: string,
  mapping: Map<string, string>,
  added: ReadonlySet<string>,
  replaced: ReadonlySet<string>,
): boolean {
  const left = before.match(TOKEN) ?? []
  const right = after.match(TOKEN) ?? []
  if (left.length !== right.length) return false
  const trial = new Map(mapping)
  for (let index = 0; index < left.length; index += 1) {
    const from = left[index] as string
    const to = right[index] as string
    if (from === to) continue
    if (!IDENT.test(from) || !IDENT.test(to)) return false
    if (KEYWORDS.has(from) || KEYWORDS.has(to)) return false
    if (added.has(from) || replaced.has(to)) return false
    const known = trial.get(from)
    if (known !== undefined && known !== to) return false
    trial.set(from, to)
  }
  for (const [from, to] of trial) mapping.set(from, to)
  return true
}

const tokensOf = (lines: readonly string[]): Set<string> =>
  new Set(lines.flatMap((line) => line.match(TOKEN) ?? []))

/**
 * Why the pair is churn and no reading is needed, or null. `format`: every
 * removed line reappears among the later patch's added lines once whitespace,
 * separators and quote style outside string literals are ignored. `rename`:
 * every removed line reappears under one consistent mapping of identifiers
 * that were renamed, not swapped for names already in use.
 */
export function churnOnly(pair: LaterFixPair): LaterFixChurn | null {
  const removed = pair.removedLines
  if (removed.length === 0) return null
  const plus: string[] = []
  const before: string[] = []
  for (const raw of pair.later.patch.split('\n')) {
    if (raw.startsWith('+++') || raw.startsWith('---')) continue
    if (raw.startsWith('+')) plus.push(raw.slice(1))
    else if (raw.startsWith('-') || raw.startsWith(' ')) before.push(raw.slice(1))
  }
  if (plus.length === 0) return null
  const squashed = new Set(plus.map(squash))
  if (removed.every((line) => squashed.has(squash(line.text)))) return 'format'
  const added = tokensOf(plus)
  const replaced = tokensOf(before)
  const mapping = new Map<string, string>()
  if (
    removed.every((line) =>
      plus.some((after) => renamedTo(line.text.trim(), after.trim(), mapping, added, replaced)),
    ) &&
    mapping.size > 0
  ) {
    return 'rename'
  }
  return null
}

export const LATER_FIX_CATEGORIES = [
  'defect-fix',
  'revert',
  'feature-change',
  'refactor',
  'follow-up',
  'churn',
  'other-defect',
  'unclear',
] as const

export interface LaterFixReading {
  verdict: 'fix' | 'not-fix'
  category: (typeof LATER_FIX_CATEGORIES)[number]
  /** One removed line, as the reader copied it. */
  earlierLine: string
  /** What was wrong in that line; empty when the verdict is not a fix. */
  defect: string
  /** What the later change put in its place and why that corrects it. */
  correction: string
}

/** The reader's system turn. */
export const LATER_FIX_READING_SYSTEM =
  'You review pairs of code changes and reply with one JSON object only.'

/** The reader's instructions, which open the user turn; the pair follows as JSON. */
export const LATER_FIX_READING_INSTRUCTIONS = `A later merged change deleted or replaced lines that an earlier merged change in the same repository added, within 7 days. Decide whether the later change corrects a defect that those earlier lines introduced.

A defect is something the earlier lines got wrong for their own purpose: wrong behaviour, a crash, a wrong value or condition, a missed case, a security or data-loss hole, a failing test, a broken build, or an outright revert of the earlier change. The later change must replace or remove the earlier lines because they were wrong.

Not a defect fix:
- the earlier lines were correct and the later change extends, redesigns, renames, moves, reformats or deletes them as part of new work;
- a planned next step of the same task;
- version, dependency, generated, changelog or wording churn;
- the later change fixes some other problem and only touches the earlier lines in passing;
- the evidence shown does not establish it.

Read the removed lines, what replaced them, and both descriptions. A fix word in the later title or a citation of the earlier change is not evidence on its own.

Reply with exactly one JSON object and nothing else:
{"verdict": "fix" | "not-fix", "category": "defect-fix" | "revert" | "feature-change" | "refactor" | "follow-up" | "churn" | "other-defect" | "unclear", "earlier_line": "<one line copied exactly from removed_lines_the_earlier_change_added, without the 'path: ' prefix>", "defect": "<for a fix: what was wrong in that line, in one sentence; else empty>", "correction": "<for a fix: what the later change put in its place and why that corrects it; else empty>"}
`

/** The user turn for one pair: the instructions, then the pair. */
export function laterFixReadingInput(pair: LaterFixPair): string {
  const side = (value: LaterFixSide) => ({
    ref: value.ref,
    mergedAt: value.mergedAt,
    text: value.text,
    shortstat: value.shortstat,
    patch_on_shared_files: value.patch,
  })
  return `${LATER_FIX_READING_INSTRUCTIONS}\nPAIR:\n${JSON.stringify({
    repo: pair.repo,
    earlier: side(pair.earlier),
    later: side(pair.later),
    removed_lines_the_earlier_change_added: pair.removedLines
      .slice(0, PAIR_LIMITS.lines)
      .map((line) => `${line.path}: ${line.text}`),
  })}\n`
}

/** The reading in a reply, or null when the reply holds no well-formed reading. */
export function parseLaterFixReading(reply: string): LaterFixReading | null {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  let value: unknown
  try {
    value = JSON.parse(reply.slice(start, end + 1))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const row = value as Record<string, unknown>
  const category = row.category
  if (row.verdict !== 'fix' && row.verdict !== 'not-fix') return null
  if (
    typeof category !== 'string' ||
    !(LATER_FIX_CATEGORIES as readonly string[]).includes(category)
  )
    return null
  const fields = { earlier_line: row.earlier_line, defect: row.defect, correction: row.correction }
  for (const value of Object.values(fields)) {
    if (value !== undefined && value !== null && typeof value !== 'string') return null
  }
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  // A fix without its evidence is no reading at all: the outcome stays unknown, never a measured no.
  if (
    row.verdict === 'fix' &&
    (text(fields.defect).trim() === '' || text(fields.earlier_line).trim() === '')
  )
    return null
  return {
    verdict: row.verdict,
    category: category as LaterFixReading['category'],
    earlierLine: text(fields.earlier_line),
    defect: text(fields.defect),
    correction: text(fields.correction),
  }
}

/**
 * A reading confirms the pair when it is a fix of the `defect-fix` or `revert`
 * category, names a defect, and quotes one of the removed lines, with or
 * without its `path: ` prefix.
 */
export function readingConfirms(reading: LaterFixReading, pair: LaterFixPair): boolean {
  if (reading.verdict !== 'fix') return false
  if (reading.category !== 'defect-fix' && reading.category !== 'revert') return false
  if (reading.defect.trim() === '') return false
  const quoted = reading.earlierLine.trim()
  if (quoted === '') return false
  return pair.removedLines.some(
    (line) => line.text.trim() === quoted || `${line.path}: ${line.text}`.trim() === quoted,
  )
}

/** One model call: the system instructions and the user turn, returning the reply text. */
export type LaterFixReader = (system: string, user: string) => Promise<string>

export type LaterFixConfirmation =
  | { confirmed: false; by: 'churn'; churn: LaterFixChurn }
  | { confirmed: boolean; by: 'reading'; reading: LaterFixReading }
  | { confirmed: null; by: 'unreadable'; reply: string }

/** Churn checks first, then one reading. An unparseable reply is unknown, never a no. */
export async function confirmLaterFix(
  pair: LaterFixPair,
  read: LaterFixReader,
): Promise<LaterFixConfirmation> {
  const churn = churnOnly(pair)
  if (churn !== null) return { confirmed: false, by: 'churn', churn }
  const reply = await read(LATER_FIX_READING_SYSTEM, laterFixReadingInput(pair))
  const reading = parseLaterFixReading(reply)
  if (reading === null) return { confirmed: null, by: 'unreadable', reply: reply.slice(0, 2000) }
  return { confirmed: readingConfirms(reading, pair), by: 'reading', reading }
}
