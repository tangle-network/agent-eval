/**
 * A rubric tested on real, recorded work: which visible properties of a diagnosis go with it being
 * right? No model is called.
 *
 * The attempts are this repository's recorded CodeTraceBench runs. Several analyst programs, each
 * run twice, named the wrong steps in the same coding trajectories, and the dataset's own labels
 * score every attempt. A criterion here is code over the diagnosis, so a rubric is a list of such
 * criteria and reading a pair is free.
 *
 * Run with: pnpm exec tsx examples/learned-rubric/recorded.ts
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareOptimizationMethods,
  contrastsFromAttempts,
  inMemoryCampaignStorage,
  type MutableSurface,
  type OutcomeAttempt,
  proposalOptimizationMethod,
  rubricComparison,
} from '../../src/campaign'
import {
  type ContrastReading,
  type ContrastScenario,
  type ContrastVote,
  splitContrasts,
} from '../../src/meta-eval'

const RECORDED = fileURLToPath(new URL('../../benchmarks/trace-analysis/', import.meta.url))
export const TRAIN = 'codetracebench-glm52-certified-20260801/result-split3.json'
export const SELECTION = 'codetracebench-glm52-certified-20260801/result-holdout2.json'
export const TRANSFER = [
  'codetracebench-crossfamily-cert-20260802/result-stock-openhands.json',
  'codetracebench-crossfamily-cert-20260802/result-stock-terminus2.json',
]
const RUNS = [
  'codetracebench-glm52-20260730/result.json',
  'codetracebench-glm52-20260730/fair-result.json',
  'codetracebench-glm52-20260730/codetracer-result.json',
  'codetracebench-phasea-blocks-20260731/result.json',
  'codetracebench-rlm-glm52-20260731/result.json',
  TRAIN,
  SELECTION,
  ...TRANSFER,
]

interface Observation {
  runnerId: string
  caseId: string
  clusterId: string
  labelState: string
  repetition: number
  error?: unknown
  findings: Array<{ subject: string; claim: string; rationale?: string; confidence: number }>
  score?: { f1: number | null }
}

/** What a reader sees: the steps called wrong and why, without the analyst's name. */
export interface Diagnosis {
  trajectory: string
  steps: Array<{ step: string; reason: string; confidence: number }>
}

export function recordedAttempts(files = RUNS): OutcomeAttempt<Diagnosis>[] {
  return files.flatMap((file) => {
    const { result } = JSON.parse(readFileSync(join(RECORDED, file), 'utf8')) as {
      result: { observations: Observation[] }
    }
    return result.observations
      .filter(({ runnerId, labelState }) => runnerId !== 'empty' && labelState === 'positive')
      .map(({ runnerId, caseId, clusterId, repetition, error, findings, score }) => ({
        id: `${file}/${runnerId}/${caseId}/${repetition}`,
        taskId: caseId,
        family: clusterId,
        // A failed run was recorded as an empty list scoring zero. It found nothing because it never
        // finished, which is no evidence about a diagnosis of nothing.
        artifact:
          error === undefined || findings.length > 0
            ? {
                trajectory: caseId,
                steps: findings.map(({ subject, claim, rationale, confidence }) => ({
                  step: subject,
                  reason: rationale ?? claim,
                  confidence,
                })),
              }
            : null,
        outcome: score?.f1 ?? null,
        settled: error === undefined,
      }))
  })
}

const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0)
const average = (values: number[]) => (values.length ? total(values) / values.length : 0)
const words = ({ steps }: Diagnosis) => steps.map(({ reason }) => reason.split(/\s+/).length)

export const CRITERIA: Record<string, (work: Diagnosis) => number> = {
  'Prefer the diagnosis that says more.': (work) => total(words(work)),
  'Prefer the diagnosis that says less.': (work) => -total(words(work)),
  'Prefer the diagnosis that names more steps.': ({ steps }) => steps.length,
  'Prefer the diagnosis that names fewer steps.': ({ steps }) => -steps.length,
  'Prefer the diagnosis that explains each step at greater length.': (work) => average(words(work)),
  'Prefer the diagnosis that is more confident.': ({ steps }) =>
    average(steps.map(({ confidence }) => confidence)),
  'Prefer the diagnosis that names at least one step.': ({ steps }) => Math.min(1, steps.length),
}
export const LONGEST = 'Prefer the diagnosis that says more.'

/** A majority of the criteria picks the side, always at the same modest confidence. */
export async function read(
  rubric: MutableSurface,
  { A, B }: { A: Diagnosis; B: Diagnosis },
): Promise<ContrastVote> {
  const lead = total(
    String(rubric)
      .split('\n')
      .map((line) => Math.sign(CRITERIA[line]!(A) - CRITERIA[line]!(B))),
  )
  if (lead === 0) return { pick: 'unsure' }
  return lead > 0 ? { pick: 'A', pA: 0.7 } : { pick: 'B', pA: 0.3 }
}

/** Every criterion alone, and every pair of them. */
export function rubrics(): string[] {
  const lines = Object.keys(CRITERIA)
  return [
    ...lines,
    ...lines.flatMap((line, index) => lines.slice(index + 1).map((other) => `${line}\n${other}`)),
  ].filter((rubric) => rubric !== LONGEST)
}

export async function compareRecorded() {
  const attempts = recordedAttempts()
  const { contrasts, unusable } = contrastsFromAttempts({
    attempts,
    question: () => 'Which diagnosis names the steps where this coding agent went wrong?',
    authority: { kind: 'checker', id: 'CodeTraceBench incorrect-step labels, F1' },
    observedAt: '2026-08-02T00:00:00.000Z',
    minGap: 0.1,
  })
  const { excluded, ...cases } = rubricComparison<Diagnosis>({
    contrasts: splitContrasts(contrasts, { seed: 'recorded/1', selection: 0.1, final: 0.5 }),
    read,
    seed: 'recorded/1',
    population: {
      id: 'codetracebench-recorded',
      description: 'coding tasks diagnosed more than once in the recorded CodeTraceBench runs',
    },
  })
  const candidates = rubrics()
  // Reading a pair costs nothing here, so there is nothing to keep for a second run.
  const storage = inMemoryCampaignStorage()
  const comparison = await compareOptimizationMethods<ContrastScenario<Diagnosis>, ContrastReading>(
    {
      ...cases,
      storage,
      runDir: 'recorded-rubric',
      baselineSurface: LONGEST,
      dispatchRef: 'criteria/1',
      expectUsage: 'off',
      optimizationRunOptions: { expectUsage: 'off', storage },
      methods: [
        proposalOptimizationMethod({
          name: 'criteria search',
          executionRef: 'criteria/1',
          maxGenerations: 1,
          populationSize: candidates.length,
          proposer: { kind: 'every criterion and pair', propose: async () => candidates },
        }),
      ],
    },
  )
  // This reader answers both orders alike, so one reading says how it orders a pair.
  const counts = () => ({ right: 0, answered: 0, pairs: cases.testScenarios.length })
  const final = { before: counts(), after: counts() }
  const changes = { both: 0, fixed: 0, lost: 0, stopped: 0, wasRight: 0, started: 0, nowRight: 0 }
  for (const scenario of cases.testScenarios) {
    const pick = async (rubric: MutableSurface, tally: ReturnType<typeof counts>) => {
      const vote = await read(rubric, scenario)
      const { dimensions } = await cases.judges[0]!.score({
        artifact: { asShown: vote, swapped: vote },
        scenario,
        signal: new AbortController().signal,
      })
      const { answered, correct } = dimensions
      if (answered === 0) return null
      if (answered !== 1 || (correct !== 0 && correct !== 1)) {
        throw new Error('The judge did not give a definite result for an answered pair.')
      }
      tally.answered++
      tally.right += correct
      return correct === 1
    }
    // A changed answer and an abstention have different meanings, even when both lower the score.
    const before = await pick(LONGEST, final.before)
    const after = await pick(comparison.best.winnerSurface, final.after)
    if (before !== null && after !== null) {
      changes.both++
      if (!before && after) changes.fixed++
      if (before && !after) changes.lost++
    } else if (before !== null) {
      changes.stopped++
      if (before) changes.wasRight++
    } else if (after !== null) {
      changes.started++
      if (after) changes.nowRight++
    }
  }
  return { attempts, contrasts, unusable, excluded, comparison, cases, final, changes }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { attempts, contrasts, unusable, comparison, cases, final, changes } =
    await compareRecorded()
  console.log(
    `${attempts.length} recorded attempts, ${contrasts.length} pairs, one per task family`,
  )
  for (const stage of new Set(unusable.map((row) => row.stage))) {
    const rows = unusable.filter((row) => row.stage === stage)
    console.log(
      `  ${rows.length} unused: ${stage} (${rows.filter(({ settled }) => !settled).length} from failed runs)`,
    )
  }
  console.log(
    `  families: ${cases.trainScenarios.length} train, ${cases.selectionScenarios.length} selection, ${cases.testScenarios.length} final`,
  )
  const { best, units } = comparison
  const { decision, liftCi, baselineComposite, winnerComposite } = best
  console.log(`\nBefore: ${LONGEST}\nAfter:  ${String(best.winnerSurface).replaceAll('\n', ' ')}`)
  console.log(
    `On ${units.independentUnits} unseen families: ${baselineComposite.toFixed(3)} -> ${winnerComposite.toFixed(3)}, lift ${best.lift.toFixed(3)} [${liftCi.low.toFixed(3)}, ${liftCi.high.toFixed(3)}] at ${comparison.intervalConfidence}`,
  )
  for (const [name, { right, answered, pairs }] of Object.entries(final)) {
    console.log(
      `  ${name}: right on ${right} of the ${answered} pairs it answered, out of ${pairs}`,
    )
  }
  const { both, fixed, lost, stopped, wasRight, started, nowRight } = changes
  if (both) {
    console.log(
      `  Both rubrics answered ${both} pairs. The new rubric corrected ${fixed} errors and introduced ${lost}.`,
    )
  }
  if (stopped) {
    console.log(`  Only the original rubric answered ${stopped} pairs. It got ${wasRight} right.`)
  }
  if (started) {
    console.log(`  Only the new rubric answered ${started} pairs. It got ${nowRight} right.`)
  }
  console.log(
    'The reader always states 0.7, so answering every pair and scoring 0.750 is 60% right.',
  )
  console.log(
    decision.promote
      ? 'Verdict: the searched rubric orders unseen pairs better.'
      : `Verdict: not shown (${decision.sufficient ? 'the interval includes zero' : 'not enough families'}).`,
  )
}
