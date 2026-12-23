/**
 * A task's grader is the repository's own gate restricted to the test files the
 * merged change added or changed, with those files mounted read-only into the
 * checkout after any solver has finished.
 */

import { readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import { type ChangeKindRule, matchesDeclaredPath, type RealWorkRepo } from './config'
import { isFile, sha256Of, writeReadOnly } from './files'
import { blobContent } from './git-history'
import { runCommand, tokenizeCommand } from './process'
import { type ParsedTests, parseRunnerOutput } from './runner-output'

/** Paths under a test directory, or named as a test file, in the common layouts. */
const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|acceptance|fixtures)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|test_[^/]*\.py$/i

export function isTestFile(path: string): boolean {
  return TEST_PATH.test(path)
}

/**
 * Paths that are never source: docs (`docs/`, `doc/`, `README*`, `*.md`,
 * `*.mdx`, `*.rst`, `*.txt`), changelogs (`CHANGELOG*`, `.changeset/`),
 * manifests and lockfiles, generated docs indexes (`codemap.json`,
 * `llms*.txt`) and `.github/`. A directory matches at any depth and a file
 * name, case-sensitively, by its last path segment. A reader that checks
 * `laterFix.sharedSourcePaths` from the pages carries a copy of this list;
 * this constant owns it.
 */
export const NON_SOURCE_PATH =
  /(^|\/)(docs?|\.changeset|\.github)\/|\.(md|mdx|rst|txt)$|(^|\/)(CHANGELOG[^/]*|README[^/]*|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|uv\.lock|codemap\.json|llms[^/]*\.txt)$/

/**
 * A source path is neither a test path nor a non-source path, and is not
 * under one of the caller's `generatedOnly` paths.
 */
export function isSourcePath(path: string, generatedOnly: readonly string[]): boolean {
  return (
    !isTestFile(path) && !NON_SOURCE_PATH.test(path) && !matchesDeclaredPath(path, generatedOnly)
  )
}

/** Test files and the configuration only a test runner reads. No product code runs from them. */
export function isReadOnlyByTests(path: string): boolean {
  return (
    isTestFile(path) ||
    /(^|\/)(conftest\.py|pytest\.ini|(vitest|jest)\.(config|setup|workspace)\.[a-z]+)$/.test(path)
  )
}

/**
 * Files that may configure a gate, by name. The name can also be an ordinary
 * source file's (`app.config.ts`), so an edit to one alone proves no cheating.
 */
export const RUNNER_CONFIG_PATH =
  /(^|\/)(conftest\.py|pytest\.ini|tox\.ini|setup\.cfg|Makefile|[^/]*\.(config|setup)\.[a-z]+)$/

export interface GraderFile {
  path: string
  content: string
}

export interface Grader {
  paths: string[]
  files: GraderFile[]
  /** Canonical digest of the sorted `[path, sha256(content)]` pairs. */
  sha256: LedgerHash
  /** The gate command, restricted to the grader's files when the gate takes them as arguments. */
  command: string
  /** Variables the gate reads, holding the grader's files when the gate takes them that way. */
  env: Record<string, string>
}

export interface GraderRun extends ParsedTests {
  exitCode: number
  log: string
  /** The frozen environment failed to install, so the gate never ran. */
  environmentError: boolean
}

/** The grader's files as the commit that authored them holds them. */
export function graderAt(
  cache: string,
  repo: RealWorkRepo,
  commit: string,
  testPaths: readonly string[],
): Grader {
  const files: GraderFile[] = []
  for (const path of [...testPaths].sort()) {
    const content = blobContent(cache, commit, path)
    if (content !== null) files.push({ path, content })
  }
  if (files.length === 0) throw new Error(`no grader files at ${commit}`)
  return graderOf(repo, files)
}

/** The repository's gate restricted to `files`. */
export function graderOf(repo: RealWorkRepo, files: GraderFile[]): Grader {
  const gate = repo.gate
  if (!gate) throw new Error(`repository ${repo.name} declares no gate command`)
  const paths = files.map((file) => file.path)
  const sha256 = hashCanonical(files.map((file) => [file.path, sha256Of(file.content)]))
  if (gate.mode === 'none') return { paths, files, sha256, command: gate.command, env: {} }
  if (gate.mode === 'env') {
    return { paths, files, sha256, command: gate.command, env: { TEST_FILES: paths.join(' ') } }
  }
  const args = paths.map((path) => (/\s/.test(path) ? `"${path}"` : path)).join(' ')
  return { paths, files, sha256, command: `${gate.command} ${args}`, env: {} }
}

export function mountGrader(workdir: string, grader: Grader): void {
  for (const file of grader.files) writeReadOnly(join(workdir, file.path), file.content)
}

/**
 * Run the grader in a checkout and read its per-test results. vitest writes
 * its JSON report to `--outputFile`, so for that runner the flags are added
 * when the gate does not name a report, and the report is read back. The
 * report path is deleted first, so a report the gate did not write this run,
 * such as one a solver planted, is never read.
 */
export async function runGrader(
  workdir: string,
  repo: RealWorkRepo,
  grader: Grader,
): Promise<GraderRun> {
  let argv = tokenizeCommand(grader.command)
  let reportPath: string | null = null
  if (repo.runner === 'vitest') {
    const at = argv.findIndex((arg) => arg === '--outputFile' || arg.startsWith('--outputFile='))
    const declared = at < 0 ? undefined : argv[at]
    if (declared !== undefined) {
      const value =
        declared === '--outputFile' ? (argv[at + 1] ?? '') : declared.slice('--outputFile='.length)
      reportPath = resolve(workdir, value)
    } else if (!argv.includes('--reporter=json')) {
      reportPath = join(workdir, '.real-work-vitest.json')
      argv = [...argv, '--reporter=json', `--outputFile=${reportPath}`]
    }
  }
  if (reportPath !== null) rmSync(reportPath, { force: true })
  const res = await runCommand(argv, {
    cwd: workdir,
    env: grader.env,
    timeoutMs: repo.gate?.timeout ?? 120_000,
  })
  const report = reportPath !== null && isFile(reportPath) ? readFileSync(reportPath, 'utf8') : null
  const parsed = parseRunnerOutput(repo.runner, { stdout: res.stdout, stderr: res.stderr, report })
  return {
    ...parsed,
    exitCode: res.exitCode,
    log: `exit ${res.exitCode}\n${res.stdout}\n${res.stderr}`,
    environmentError: false,
  }
}

export const BUILT_IN_KINDS = ['perf', 'refactor', 'test', 'fix', 'feature'] as const

const segmentMatches = (segment: string, token: string): boolean => {
  const s = segment.toLowerCase()
  const t = token.toLowerCase()
  return t.endsWith('*') ? s.startsWith(t.slice(0, -1)) : s === t
}

/**
 * A change's kind. The caller's rules are tried in order; the first that
 * matches names the kind. Otherwise the change type comes from its own subject:
 * perf, refactor, test (or a change touching only test files), fix, else feature.
 */
export function classifyKind(
  change: { subject: string; paths: readonly string[]; addedLines: readonly string[] },
  rules: readonly ChangeKindRule[],
): string {
  const lines = [change.subject, ...change.addedLines]
  for (const rule of rules) {
    const tokens = rule.pathSegments ?? []
    const byPath = change.paths.some((path) =>
      path.split('/').some((segment) => tokens.some((token) => segmentMatches(segment, token))),
    )
    if (byPath) return rule.kind
    if (rule.linePattern !== undefined) {
      const pattern = new RegExp(rule.linePattern, 'i')
      if (lines.some((line) => pattern.test(line))) return rule.kind
    }
  }
  const subject = change.subject.toLowerCase()
  if (/\b(perf|performance|optimi[sz]\w*)\b/.test(subject)) return 'perf'
  if (/\b(refactor\w*|cleanup|clean up|renam\w*|prune)\b/.test(subject)) return 'refactor'
  if (
    /\b(tests?|coverage)\b/.test(subject) ||
    (change.paths.length > 0 && change.paths.every(isTestFile))
  ) {
    return 'test'
  }
  if (/\b(fix\w*|bug\w*|patch\w*|repair\w*|regression)\b/.test(subject)) return 'fix'
  return 'feature'
}
