import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const revision = '1448ced602870ff2470080203aa5680cbbfebed7'
const [checkout, solution, evidence, problem, casesArg] = process.argv.slice(2)
const expectedCases = Number(casesArg)
if (!checkout || !solution || !evidence || !/^\d+$/.test(problem ?? '') || !Number.isSafeInteger(expectedCases) || expectedCases < 1) {
  throw new Error('Usage: node grade.mjs <pinned Frontier-CS checkout> <solution.cpp> <new evidence directory> <problem id> <case count>')
}
function git(...args) {
  return execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim()
}
if (git('rev-parse', 'HEAD') !== revision) throw new Error('Unexpected Frontier-CS revision')
const verified = ['algorithmic/problems/' + problem, 'algorithmic/judge', 'algorithmic/package-lock.json']
if (git('status', '--porcelain', '--untracked-files=all', '--', ...verified)) {
  throw new Error('The upstream checker, implementation or test assets changed')
}
const root = resolve(checkout, 'algorithmic')
const { JudgeEngine } = await import(pathToFileURL(join(root, 'judge/src/judge_engine.js')))
const { SubmissionManager } = await import(pathToFileURL(join(root, 'judge/src/utils.js')))
const dir = await mkdtemp(join(tmpdir(), 'frontier-grade-'))
const data = join(dir, 'data')
const submissions = join(dir, 'submissions')
await Promise.all([mkdir(data), mkdir(submissions), mkdir(evidence)])
const submissionsStore = new SubmissionManager(data, submissions, 100)
const engine = new JudgeEngine({
  problemsRoot: join(root, 'problems'),
  submissionManager: submissionsStore,
  gjAddr: 'http://127.0.0.1:5050',
  workers: 1,
  testlibPath: '/testlib',
})

// Upstream rewrites every non-perfect case as Wrong Answer after grading.
// Reject executor and checker failures while their original status is observable.
const runOne = engine.goJudge.runOne.bind(engine.goJudge)
const observations = []
const candidateStatuses = new Set([
  'Accepted', 'Time Limit Exceeded', 'Memory Limit Exceeded',
  'Output Limit Exceeded', 'Signalled', 'Nonzero Exit Status',
])
// A testlib checker or interactor ends Accepted, or Nonzero Exit Status with a verdict code (WA 1, PE 2, points 7).
const verdictRun = (r) =>
  (r.status === 'Accepted' || r.status === 'Nonzero Exit Status') && [0, 1, 2, 7].includes(r.exitStatus)
function observe(program, result, valid) {
  if (!valid || result.fileError?.length) {
    throw new Error(`Verifier infrastructure failure in ${program}: ${result.status} (${result.exitStatus})`)
  }
  observations.push({ program, status: result.status, exit: result.exitStatus })
}
engine.goJudge.runOne = async (cmd) => {
  const result = await runOne(cmd)
  const program = cmd.args[0]
  observe(program, result, program === 'chk' ? verdictRun(result) : candidateStatuses.has(result.status))
  return result
}
// Interactive cases run the candidate and the interactor together through run().
const run = engine.goJudge.run.bind(engine.goJudge)
engine.goJudge.run = async (request) => {
  const results = await run(request)
  if (request.cmd?.length === 2 && request.cmd[1].args?.[0] === 'interactor') {
    observe('candidate', results[0], candidateStatuses.has(results[0].status))
    // An interactor killed by its own limits after the candidate misbehaved is still a verdict on the candidate.
    observe('interactor', results[1], verdictRun(results[1]) ||
      (results[0].status !== 'Accepted' && candidateStatuses.has(results[1].status)))
  }
  return results
}

const code = await readFile(solution, 'utf8')
if (!code.trim()) throw new Error('Missing candidate artifact')
const id = await engine.submit(problem, 'cpp', code)
const nativePath = join(submissionsStore.submissionPaths(id).subDir, 'result.json')
// The judge writes result.json in place, so a read can see a partial file: frontier-cs-22's result passed 20 KiB
// and three paid turns failed on JSON cut at byte 20480 (16 Dec). Poll until the whole file parses.
let raw
let native
const deadline = Date.now() + Number(process.env.GRADE_POLL_MS ?? 180_000)
while (Date.now() < deadline) {
  try {
    raw = await readFile(nativePath)
    if (raw.length) {
      native = JSON.parse(raw)
      break
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  await new Promise((done) => setTimeout(done, 100))
}
if (native === undefined) throw new Error('Timed out waiting for a complete result from the independent verifier')
await writeFile(join(evidence, 'judge-result.json'), raw)
await writeFile(join(evidence, 'go-judge-operations.json'), JSON.stringify(observations))
const compiler = observations[0]
const compilationFailure = native.status === 'error' && native.error?.startsWith('Error: compile failed:') &&
  compiler?.program === '/usr/bin/g++' && compiler.status === 'Nonzero Exit Status' && compiler.exit === 1
if (!compilationFailure && (native.status !== 'done' || native.cases?.length !== expectedCases ||
  !Number.isFinite(native.score) || native.score < 0 || native.score > 100 ||
  native.cases.some((c) => !Number.isFinite(c.scoreRatio) || c.scoreRatio < 0 || c.scoreRatio > 1))) {
  throw new Error('Official judge did not return a complete task grade; retain evidence and retry')
}
const digest = (data) => createHash('sha256').update(data).digest('hex')
const score = compilationFailure ? 0 : native.score
const receipt = {
  suite: 'frontier-cs-algorithmic', problemId: Number(problem), revision,
  submissionId: id, completedCases: compilationFailure ? 0 : native.cases.length,
  disposition: compilationFailure ? 'compilation-error' : 'graded',
  score, reward: score / 100,
  candidateSha256: digest(code), judgeResultSha256: digest(raw),
  executionEvidenceSha256: digest(JSON.stringify(observations)),
}
await writeFile(join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2))
console.log(JSON.stringify(receipt))
// JudgeEngine's worker loop has no shutdown method.
process.exit(0)
