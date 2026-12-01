/**
 * Per-test results read from a test runner's own output. A parser reports only
 * what the output names; output it cannot read yields no tests, which the
 * pipeline rejects as `no-tests` rather than guessing a verdict.
 */

import { extractJsonPayload, isRecord } from '../llm-client/json'
import type { RunnerKind } from './config'

export interface ParsedTests {
  passed: number
  failed: number
  passedTests: string[]
  failedTests: string[]
  /**
   * Failed tests, and test files that failed before any test ran, whose
   * failure is a load or binding error rather than an assertion: a module that
   * cannot be found or imported, or a name that is not defined. Only runners
   * whose output carries the failure say so; the others report none.
   */
  loadOrBindingErrors: string[]
}

const unique = (names: readonly string[]): string[] => [...new Set(names)]

const result = (
  passedTests: string[],
  failedTests: string[],
  loadOrBindingErrors: string[] = [],
): ParsedTests => ({
  passed: passedTests.length,
  failed: failedTests.length,
  passedTests: unique(passedTests),
  failedTests: unique(failedTests),
  loadOrBindingErrors: unique(loadOrBindingErrors),
})

/** A failure message that names a load or binding error rather than a failed assertion. */
const LOAD_OR_BINDING_ERROR =
  /\b(SyntaxError|ReferenceError)\b|is not a function|is not a constructor|is not defined|does not provide an export named|Cannot find module|Cannot find package|Failed to load|Failed to resolve import|ERR_MODULE_NOT_FOUND/

const messagesOf = (value: unknown): string =>
  Array.isArray(value) ? value.map(String).join('\n') : typeof value === 'string' ? value : ''

function parseJsonReport(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(extractJsonPayload(text))
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/**
 * jest `--json` and vitest `--reporter=json`: `testResults[].assertionResults[]`.
 * A suite that failed with no assertion results is a file that failed to load.
 */
function parseJestShape(text: string): ParsedTests {
  const report = parseJsonReport(text)
  const passedTests: string[] = []
  const failedTests: string[] = []
  const loadOrBindingErrors: string[] = []
  const suites: unknown[] =
    report !== null && Array.isArray(report.testResults) ? report.testResults : []
  for (const suite of suites) {
    if (!isRecord(suite)) continue
    const assertions: unknown[] = Array.isArray(suite.assertionResults)
      ? suite.assertionResults
      : []
    if (assertions.length === 0 && suite.status === 'failed') {
      loadOrBindingErrors.push(String(suite.name))
    }
    for (const assertion of assertions) {
      if (!isRecord(assertion)) continue
      const name = String(assertion.fullName ?? assertion.title ?? suite.name)
      if (assertion.status === 'passed') passedTests.push(name)
      else if (assertion.status === 'failed') {
        failedTests.push(name)
        if (LOAD_OR_BINDING_ERROR.test(messagesOf(assertion.failureMessages))) {
          loadOrBindingErrors.push(name)
        }
      }
    }
  }
  return result(passedTests, failedTests, loadOrBindingErrors)
}

/** TAP: `ok N - name` / `not ok N - name`; a `# SKIP` or `# TODO` failure is not a failure. */
function parseTap(text: string): ParsedTests {
  const passedTests: string[] = []
  const failedTests: string[] = []
  for (const line of text.split('\n')) {
    const match = line.match(/^(not )?ok(?:\s+\d+)?\s+-\s+(.+?)\s*(#\s*(SKIP|TODO)\b.*|#.*)?$/i)
    if (!match?.[2]) continue
    const name = match[2].trim()
    if (match[4] !== undefined) continue
    if (match[1]) failedTests.push(name)
    else passedTests.push(name)
  }
  return result(passedTests, failedTests)
}

/** cargo test: `test <path> ... ok|FAILED`. */
function parseCargo(text: string): ParsedTests {
  const passedTests: string[] = []
  const failedTests: string[] = []
  for (const line of text.split('\n')) {
    const match = line.match(/^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED)\b/)
    if (!match?.[1]) continue
    if (match[2] === 'ok') passedTests.push(match[1])
    else failedTests.push(match[1])
  }
  return result(passedTests, failedTests)
}

/**
 * pytest -v (`path::name PASSED`), falling back to the short summary
 * (`FAILED path::name`). An ERROR is a failure outside the test body, in its
 * collection or setup, so it is a load or binding error.
 */
function parsePytest(text: string): ParsedTests {
  const passedTests: string[] = []
  const failedTests: string[] = []
  const loadOrBindingErrors: string[] = []
  for (const line of text.split('\n')) {
    const match = line.match(
      /^(\S+::\S+?)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)(?:\s*\[[^\]]*\])?\s*$/,
    )
    if (!match?.[1]) continue
    if (match[2] === 'PASSED' || match[2] === 'XPASS') passedTests.push(match[1])
    else if (match[2] === 'FAILED' || match[2] === 'ERROR') failedTests.push(match[1])
    if (match[2] === 'ERROR') loadOrBindingErrors.push(match[1])
  }
  if (passedTests.length === 0 && failedTests.length === 0) {
    for (const line of text.split('\n')) {
      const match = line.match(/^(FAILED|PASSED)\s+(\S+::\S+?)(?:\s+-.*)?$/)
      if (!match?.[2]) continue
      if (match[1] === 'FAILED') failedTests.push(match[2])
      else passedTests.push(match[2])
    }
  }
  return result(passedTests, failedTests, loadOrBindingErrors)
}

/** go test -v: `--- PASS: TestName (0.00s)` / `--- FAIL: ...`, subtests included. */
function parseGo(text: string): ParsedTests {
  const passedTests: string[] = []
  const failedTests: string[] = []
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*---\s+(PASS|FAIL):\s+(\S+)/)
    if (!match?.[2]) continue
    if (match[1] === 'PASS') passedTests.push(match[2])
    else failedTests.push(match[2])
  }
  return result(passedTests, failedTests)
}

const PARSERS: Record<RunnerKind, (text: string) => ParsedTests> = {
  jest: parseJestShape,
  vitest: parseJestShape,
  tap: parseTap,
  cargo: parseCargo,
  pytest: parsePytest,
  go: parseGo,
}

/**
 * Read the tests a run reported. A JSON runner is read from its report file
 * when it wrote one, else from stdout alone: stderr carries code frames whose
 * braces would corrupt the payload. Line runners read stdout and stderr.
 */
export function parseRunnerOutput(
  runner: RunnerKind,
  output: { stdout: string; stderr: string; report: string | null },
): ParsedTests {
  if (runner === 'jest' || runner === 'vitest') {
    return PARSERS[runner](output.report ?? output.stdout)
  }
  return PARSERS[runner](`${output.stdout}\n${output.stderr}`)
}
