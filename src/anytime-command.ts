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

function summary({ arms, axis, baseline, budget, curves, decision, notShown }: AnytimeAnalysis) {
  const at = budget?.axis === axis ? budget.decideAt : curves.at(-1)?.at
  const score = (value: number | null) => (value === null ? '-' : value.toFixed(3))
  const rows = arms.map(({ arm }) => {
    const step = curves.find((entry) => entry.arm === arm && entry.at === at)
    if (!step) return [arm, '-', '-', '-', '-']
    const { submitted, bestObserved } = step
    return [
      arm,
      score(submitted.mean),
      `${submitted.read} of ${submitted.assigned}`,
      `${score(submitted.bounds.low)} to ${score(submitted.bounds.high)}`,
      `${score(bestObserved.mean)} of ${bestObserved.looks}`,
    ]
  })
  const table = formatReportTable(
    [
      { header: `at ${at ?? 0} ${axis}` },
      { header: 'mean submitted', align: 'right' },
      { header: 'runs read', align: 'right' },
      { header: 'range with missing', align: 'right' },
      { header: 'best seen of looks', align: 'right' },
    ],
    rows,
  )
  const verdicts = decision
    .filter(({ verdict }) => verdict !== 'not-shown')
    .map(({ arm, verdict, why }) => `${arm} is ${verdict} than ${baseline}: ${why}`)
  const open = notShown.map((line) => `not shown: ${line}`)
  return [table, ...verdicts, ...open].join('\n')
}
