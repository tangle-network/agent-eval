/** `agent-eval anytime <runDir>`: the anytime view of a run, as text, a page or data. */

import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { type AnytimeAnalysis, analyzeAnytime } from './anytime'
import { renderAnytimePage, shareableAnytime } from './anytime-page'
import { ValidationError } from './errors'
import { formatReportTable } from './reporting'

const AXES = ['elapsedMs', 'tokens', 'usd'] as const

export function runAnytimeCommand(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      axis: { type: 'string' },
      judge: { type: 'string' },
      target: { type: 'string' },
      limit: { type: 'string', multiple: true },
      out: { type: 'string' },
      data: { type: 'string' },
      private: { type: 'boolean', default: false },
    },
  })
  if (positionals.length !== 1) throw new ValidationError('anytime needs one run directory')
  const axis = AXES.find((name) => name === values.axis)
  if (values.axis !== undefined && !axis) {
    throw new ValidationError(`--axis must be ${AXES.join(', ')}; received ${values.axis}`)
  }
  const target = values.target === undefined ? undefined : Number(values.target)
  if (target !== undefined && !Number.isFinite(target)) {
    throw new ValidationError(`--target must be a number; received ${values.target}`)
  }
  const [judge, version] = values.judge?.split('@', 2) ?? []

  const analysis = analyzeAnytime({
    runDir: positionals[0]!,
    ...(axis ? { axis } : {}),
    ...(target === undefined ? {} : { target }),
    ...(values.limit ? { limits: values.limit } : {}),
    ...(judge
      ? {
          value: (scores) => {
            const score = scores[judge]
            return score === undefined || score.failed ? null : score.composite
          },
          ...(version ? { judges: { [judge]: version } } : {}),
        }
      : {}),
  })
  if (judge && analysis.judges[judge] === undefined) {
    throw new ValidationError(
      `no judge '${judge}' scored this run; it has ${Object.keys(analysis.judges).join(', ') || 'no scores'}`,
    )
  }
  if (values.out) {
    writeFileSync(values.out, renderAnytimePage(analysis, { private: values.private }))
  }
  if (values.data) {
    const data = values.private ? analysis : shareableAnytime(analysis)
    writeFileSync(values.data, `${JSON.stringify(data, null, 2)}\n`)
  }
  process.stdout.write(`${summary(analysis)}\n`)
  return 0
}

function summary(analysis: AnytimeAnalysis) {
  const { arms, axis, baseline, budget, curves, decision, notShown, rule, spend } = analysis
  const at = budget?.axis === axis ? budget.decideAt : curves.at(-1)?.at
  const score = (value: number | null) => (value === null ? '-' : value.toFixed(3))
  const rows = arms.map(({ arm }) => {
    const step = curves.find((entry) => entry.arm === arm && entry.at === at)
    if (!step) return [arm, '-', '-', '-', '-', '-', '-']
    const cost = spend.find((entry) => entry.arm === arm)
    const used = (value: number | null | undefined) =>
      value === null || value === undefined ? '-' : String(Number(value.toPrecision(4)))
    const { submitted, bestObserved } = step
    return [
      arm,
      score(submitted.mean),
      `${submitted.read} of ${submitted.assigned}`,
      `${score(submitted.bounds.low)} to ${score(submitted.bounds.high)}`,
      `${score(bestObserved.mean)} of ${bestObserved.looks}`,
      used(cost?.handedIn[axis]),
      used(cost?.inAll[axis]),
    ]
  })
  const table = formatReportTable(
    [
      { header: `at ${at ?? 0} ${axis}` },
      { header: 'mean submitted', align: 'right' },
      { header: 'runs read', align: 'right' },
      { header: 'range with missing', align: 'right' },
      { header: 'best seen of looks', align: 'right' },
      { header: 'that work cost', align: 'right' },
      { header: 'spent in all', align: 'right' },
    ],
    rows,
  )
  const verdicts = decision
    .filter(({ verdict }) => verdict !== 'not-shown')
    .map(
      ({ arm, verdict, why, losses }) =>
        `${arm} is ${verdict} than ${baseline}: ${why}; it lost on ${losses.lost} units, on ${losses.collapsed} by ${losses.collapse} or more`,
    )
  const decided =
    decision.length > 0 && rule.decidedBy.length > 0
      ? [`decided by ${rule.decidedBy.join(' and ')}, margin ${rule.margin}`]
      : []
  const open = notShown.map((line) => `not shown: ${line}`)
  return [table, ...decided, ...verdicts, ...open].join('\n')
}
