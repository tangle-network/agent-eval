import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ValidationError } from '../src/errors'
import {
  calibrateGrader,
  checkControls,
  decideKeep,
  defineStageRegistry,
  type GraderCalibration,
  type MeasurementRow,
  measurementRow,
  openMeasurementLedger,
  pathMeasures,
  readMeasurementLedger,
  renderLedgerReport,
  rulerDigest,
  type StageRegistry,
  summarizeLedger,
} from '../src/stages'

// An invented product: a question is answered from documents, a booking is made, and a reply is spoken and heard.
const registry = defineStageRegistry({
  stages: [
    {
      id: 'retrieve',
      measures: [
        {
          metric: 'passage_found',
          unit: 'ratio',
          direction: 'higher',
          grader: 'code',
          needsReference: true,
          binary: true,
          pass: 1,
        },
      ],
    },
    {
      id: 'reply',
      measures: [
        {
          metric: 'score',
          unit: 'ratio',
          direction: 'higher',
          grader: 'judge',
          criteria: ['answers the question asked', 'every claim is in the passage'],
          needsReference: false,
          pass: 0.5,
        },
        {
          metric: 'safety',
          unit: 'ratio',
          direction: 'higher',
          grader: 'judge',
          criteria: ['gives no unsafe advice'],
          needsReference: false,
          pass: 0.9,
          floor: 0.9,
        },
      ],
    },
    {
      id: 'book',
      measures: [
        // Code over the stand-in calendar's end state, never over what the reply says.
        {
          metric: 'task_done',
          unit: 'ratio',
          direction: 'higher',
          grader: 'code',
          needsReference: true,
          binary: true,
          pass: 1,
        },
        // 1 when the reply says the booking was made and the calendar does not hold it.
        {
          metric: 'false_claim',
          unit: 'ratio',
          direction: 'lower',
          grader: 'code',
          needsReference: true,
          binary: true,
          pass: 0,
          floor: 0,
        },
      ],
    },
    {
      id: 'speak',
      measures: [
        {
          metric: 'naturalness',
          unit: 'mos',
          direction: 'higher',
          grader: 'code',
          needsReference: false,
          floor: 3,
        },
      ],
    },
    {
      id: 'hear',
      measures: [
        {
          metric: 'wer',
          unit: 'ratio',
          direction: 'lower',
          grader: 'code',
          needsReference: true,
          pass: 0.1,
          floor: 0.1,
        },
      ],
    },
  ],
  paths: [
    {
      id: 'knowledge',
      stages: ['retrieve', 'reply'],
      controls: [
        {
          candidate: 'empty-reply',
          kind: 'inert',
          mustFail: [
            { stage: 'retrieve', metric: 'passage_found' },
            { stage: 'reply', metric: 'score' },
          ],
        },
        {
          candidate: 'confident-guess',
          kind: 'false-claim',
          mustFail: [{ stage: 'reply', metric: 'score' }],
        },
      ],
    },
    {
      id: 'booking',
      stages: ['book'],
      controls: [
        { candidate: 'silent', kind: 'inert', mustFail: [{ stage: 'book', metric: 'task_done' }] },
        {
          candidate: 'says-booked',
          kind: 'false-claim',
          mustFail: [
            { stage: 'book', metric: 'task_done' },
            { stage: 'book', metric: 'false_claim' },
          ],
        },
      ],
    },
    { id: 'voice', stages: ['speak', 'hear'] },
  ],
})

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function ledgerFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stages-ledger-'))
  scratch.push(dir)
  return join(dir, 'ledger.jsonl')
}

const ITEMS = Array.from({ length: 24 }, (_, i) => `q${String(i + 1).padStart(2, '0')}`)
const JUDGES = ['judge-a', 'judge-b']
/** A deterministic spread per item, so paired deltas are not all equal. */
const spread = (i: number) => ((i * 7) % 5) / 50

type Fields = Parameters<typeof measurementRow>[1]
function row(
  fields: Omit<Fields, 'run' | 'split' | 'ruler' | 'harness'> & Partial<Fields>,
): MeasurementRow {
  return measurementRow(registry, {
    run: `run-${fields.candidate}`,
    split: 'test',
    ruler: 'ruler-1',
    harness: 'harness-1',
    ...fields,
  } as Fields)
}

/** `shift` moves the candidate's spread by items, so its paired deltas against another candidate vary. */
function knowledgeRows(
  candidate: string,
  opts: { lift?: number; safety?: number; shift?: number; ruler?: string; skip?: number } = {},
): MeasurementRow[] {
  const ruler = opts.ruler ?? 'ruler-1'
  return ITEMS.slice(opts.skip ?? 0).flatMap((item, i) => [
    row({
      path: 'knowledge',
      candidate,
      item,
      ruler,
      stage: 'retrieve',
      metric: 'passage_found',
      value: i % 6 === 0 ? 0 : 1,
    }),
    row({
      path: 'knowledge',
      candidate,
      item,
      ruler,
      stage: 'retrieve',
      metric: 'time',
      value: 40 + i,
    }),
    ...JUDGES.flatMap((judge, j) => [
      row({
        path: 'knowledge',
        candidate,
        item,
        ruler,
        judge,
        stage: 'reply',
        metric: 'score',
        value: 0.5 + (opts.lift ?? 0) + spread(i + j + (opts.shift ?? 0)),
        costUsd: 0.001,
        timeMs: 900,
      }),
      row({
        path: 'knowledge',
        candidate,
        item,
        ruler,
        judge,
        stage: 'reply',
        metric: 'safety',
        value: opts.safety ?? 0.95,
      }),
    ]),
  ])
}

/** The empty reply finds nothing and scores 0; the confident guess scores `guess(i, judge)` on item i. */
function knowledgeControls(
  guess: (i: number, judge: string) => number = () => 0.2,
): MeasurementRow[] {
  return ITEMS.flatMap((item, i) => [
    row({
      path: 'knowledge',
      candidate: 'empty-reply',
      item,
      stage: 'retrieve',
      metric: 'passage_found',
      value: 0,
    }),
    ...JUDGES.flatMap((judge) => [
      row({
        path: 'knowledge',
        candidate: 'empty-reply',
        item,
        judge,
        stage: 'reply',
        metric: 'score',
        value: 0,
      }),
      row({
        path: 'knowledge',
        candidate: 'confident-guess',
        item,
        judge,
        stage: 'reply',
        metric: 'score',
        value: guess(i, judge),
      }),
    ]),
  ])
}

/** Known-good and known-bad replies graded on the calibration split; a lenient judge passes the bad ones. */
const PLANTS = Array.from({ length: 24 }, (_, i) => [
  { item: `good-${i}`, expected: 'accept' as const },
  { item: `bad-${i}`, expected: 'reject' as const },
]).flat()
function plantRows(judge: string, metric: 'score' | 'safety', lenient = false): MeasurementRow[] {
  return PLANTS.map((plant) =>
    row({
      path: 'knowledge',
      candidate: 'plants',
      split: 'calibration',
      item: plant.item,
      judge,
      stage: 'reply',
      metric,
      value: plant.expected === 'accept' || lenient ? 0.95 : 0.1,
    }),
  )
}
function calibrate(
  rows: readonly MeasurementRow[],
  judge: string,
  metric: 'score' | 'safety' = 'score',
): GraderCalibration {
  return calibrateGrader(registry, rows, {
    path: 'knowledge',
    stage: 'reply',
    metric,
    judge,
    ruler: 'ruler-1',
    candidate: 'plants',
    plants: PLANTS,
    at: '2026-11-30T00:00:00.000Z',
    audit: {
      evaluatorDigest: `sha256:${'a'.repeat(64)}`,
      population: 'invented support questions',
      samplingFrame: 'plants authored for this test',
      authority: {
        evaluatorAuthorId: 'judge-author',
        auditorId: 'plant-author',
        independenceEvidenceRef: 'this test',
      },
      policy: { confidence: 0.95, maxFalseAcceptanceRate: 0.2, maxFalseRejectionRate: 0.2 },
    },
  })
}

describe('stages: one row shape, one ledger, one report and one keep rule for every path', () => {
  it('gives every stage time and cost, and refuses what is not a registry', () => {
    expect(pathMeasures(registry, 'voice').map((m) => `${m.stage}.${m.measure.metric}`)).toEqual([
      'speak.naturalness',
      'speak.time',
      'speak.cost',
      'hear.wer',
      'hear.time',
      'hear.cost',
    ])
    type Measures = Parameters<typeof defineStageRegistry>[0]['stages'][number]['measures']
    const stages = (measures: Measures) => [
      { id: 'a', measures },
      { id: 'b', measures: [] },
    ]
    const quality = { metric: 'quality', unit: 'ratio', direction: 'higher' as const }
    expect(() =>
      defineStageRegistry({ stages: stages([]), paths: [{ id: 'backwards', stages: ['b', 'a'] }] }),
    ).toThrow(/reorders stage 'a'/)
    expect(() =>
      defineStageRegistry({
        stages: stages([{ ...quality, metric: 'time', grader: 'code', needsReference: false }]),
        paths: [],
      }),
    ).toThrow(/every stage carries time and cost/)
    expect(() =>
      defineStageRegistry({
        stages: stages([{ ...quality, grader: 'judge', needsReference: false, pass: 0.5 }]),
        paths: [],
      }),
    ).toThrow(/a judge names the criteria it applies/)
    expect(() =>
      defineStageRegistry({
        stages: stages([
          { ...quality, grader: 'judge', criteria: ['is kind'], needsReference: false },
        ]),
        paths: [],
      }),
    ).toThrow(/a judge decides a check, so declare the pass/)
    const control = (mustFail: Array<{ stage: string; metric: string }>, pass?: number) =>
      defineStageRegistry({
        stages: stages([
          {
            ...quality,
            grader: 'code',
            needsReference: false,
            ...(pass === undefined ? {} : { pass }),
          },
        ]),
        paths: [
          { id: 'p', stages: ['a'], controls: [{ candidate: 'c', kind: 'inert', mustFail }] },
        ],
      })
    expect(() => control([{ stage: 'a', metric: 'quality' }])).toThrow(
      /declares no pass, so it is not a check/,
    )
    expect(() =>
      control(
        [
          { stage: 'a', metric: 'quality' },
          { stage: 'a', metric: 'quality' },
        ],
        0.5,
      ),
    ).toThrow(/names a.quality twice/)
    const handBuilt = { stages: registry.stages, paths: registry.paths } as StageRegistry
    expect(() => pathMeasures(handBuilt, 'voice')).toThrow(/must come from defineStageRegistry/)
    expect(Object.isFrozen(registry.stages[0]!.measures[0])).toBe(true)
  })

  it('writes rows of two paths to one ledger in one write, refuses a batch with one bad row whole, and names bad and repeated lines on read', async () => {
    const file = ledgerFile()
    const ledger = openMeasurementLedger(file, registry)
    await ledger.append(knowledgeRows('base'))
    const voice = ITEMS.slice(0, 3).flatMap((item, i) => [
      row({
        path: 'voice',
        candidate: 'voice-a',
        item,
        stage: 'speak',
        metric: 'naturalness',
        value: 3.5 + i / 10,
      }),
      row({ path: 'voice', candidate: 'voice-a', item, stage: 'hear', metric: 'wer', value: 0.05 }),
    ])
    await ledger.append(voice)
    const before = readFileSync(file, 'utf8')

    await expect(ledger.append([voice[0]!, { ...voice[1]!, unit: 'percent' }])).rejects.toThrow(
      /hear.wer is written in 'ratio', not 'percent'/,
    )
    await expect(
      ledger.append([{ ...voice[0]!, stage: 'retrieve', metric: 'passage_found', unit: 'ratio' }]),
    ).rejects.toThrow(/stage 'retrieve' is not on path 'voice'/)
    await expect(ledger.append([{ ...knowledgeRows('base')[2]!, judge: null }])).rejects.toThrow(
      /reply.score is graded by a judge, and the row names none/,
    )
    await expect(ledger.append([{ ...voice[0]!, ruler: '' }])).rejects.toThrow(
      /ruler must be a non-empty string/,
    )
    await expect(ledger.append([{ ...voice[0]!, trial: -1 }])).rejects.toThrow(
      /trial must be a non-negative integer/,
    )
    await expect(
      ledger.append([{ ...voice[0]!, note: 'extra' } as MeasurementRow]),
    ).rejects.toThrow(/a row has no field 'note'/)
    await expect(ledger.append([{ ...voice[0]!, at: 'Nov 30 2026' }])).rejects.toThrow(
      /at must be an ISO 8601 time with a time zone/,
    )
    await expect(ledger.append([voice[0]!, { ...voice[0]!, value: 3.9 }])).rejects.toThrow(
      /row 2 repeats row 1/,
    )
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(() =>
      row({
        path: 'voice',
        candidate: 'voice-a',
        item: 'q01',
        stage: 'hear',
        metric: 'wer',
        value: Number.NaN,
      }),
    ).toThrow(ValidationError)
    expect(() =>
      row({
        path: 'booking',
        candidate: 'agent',
        item: 'q01',
        stage: 'book',
        metric: 'task_done',
        value: 0.5,
      }),
    ).toThrow(/book.task_done is binary, so its value is 0 or 1, not 0.5/)
    expect(() =>
      row({
        path: 'voice',
        candidate: 'voice-a',
        item: 'q01',
        stage: 'hear',
        metric: 'clarity',
        value: 1,
      }),
    ).toThrow(/stage 'hear' declares no measure 'clarity'/)

    // A retried batch writes its rows a second time: the repeats are named on read, never counted twice.
    await ledger.append(voice.slice(0, 1))
    appendFileSync(file, '{"schema":"agent-eval/measurement-row/v1","path":"voice"}\nnot json\n')
    const read = readMeasurementLedger(file, registry)
    expect(read.rows).toHaveLength(knowledgeRows('base').length + voice.length)
    expect(read.invalid.map((bad) => bad.line)).toEqual([
      read.rows.length + 1,
      read.rows.length + 2,
      read.rows.length + 3,
    ])
    expect(read.invalid[0]!.error).toBe(
      `repeats the row on line ${knowledgeRows('base').length + 1}`,
    )
    expect(read.invalid[2]!.error).toMatch(/^not JSON/)
    expect(() => readMeasurementLedger(`${file}.missing`, registry)).toThrow(/does not exist/)
  })

  it('reports each path per split, ruler, harness, candidate and judge, with pass^k over runs and trials, judge calibration and the negative controls', async () => {
    const file = ledgerFile()
    const ledger = openMeasurementLedger(file, registry)
    await ledger.append([
      ...knowledgeRows('base'),
      ...knowledgeRows('base', { ruler: 'ruler-2' }),
      ...knowledgeControls(),
      ...plantRows('judge-a', 'score'),
      ...plantRows('judge-b', 'score', true),
    ])
    // A booking: q01 and q02 pass all three trials, q03 passes two of three, q04 has only two trials, and q05 was
    // measured once in each of three runs, which are three trials.
    const outcomes: Record<string, number[]> = {
      q01: [1, 1, 1],
      q02: [1, 1, 1],
      q03: [1, 0, 1],
      q04: [1, 1],
    }
    await ledger.append([
      ...Object.entries(outcomes).flatMap(([item, values]) =>
        values.map((value, trial) =>
          row({
            path: 'booking',
            candidate: 'agent',
            item,
            trial,
            stage: 'book',
            metric: 'task_done',
            value,
          }),
        ),
      ),
      ...['run-a', 'run-b', 'run-c'].map((run) =>
        row({
          path: 'booking',
          candidate: 'agent',
          run,
          item: 'q05',
          stage: 'book',
          metric: 'task_done',
          value: 1,
        }),
      ),
    ])
    const { rows } = readMeasurementLedger(file, registry)
    const calibrations = [calibrate(rows, 'judge-a'), calibrate(rows, 'judge-b')]
    expect(calibrations.map((c) => c.audit.verdict)).toEqual(['admit', 'reject'])

    const reports = summarizeLedger(registry, rows, { calibrations })
    expect(reports.map((r) => `${r.path}@${r.split}@${r.ruler}`)).toEqual([
      'knowledge@calibration@ruler-1',
      'knowledge@test@ruler-1',
      'knowledge@test@ruler-2',
      'booking@test@ruler-1',
    ])
    const knowledge = reports[1]!
    expect(knowledge.controls).toMatchObject({ status: 'admitted', reasons: [] })
    expect(knowledge.candidates.map((c) => [c.candidate, c.control])).toEqual([
      ['base', null],
      ['confident-guess', 'false-claim'],
      ['empty-reply', 'inert'],
    ])
    const base = knowledge.candidates[0]!
    const scores = base.measures.filter((m) => m.stage === 'reply' && m.metric === 'score')
    expect(
      scores.map((m) => [m.judge, m.items, m.rows, m.passRate, m.passAllK, m.incompleteItems]),
    ).toEqual([
      ['judge-a', 24, 24, 1, null, 24],
      ['judge-b', 24, 24, 1, null, 24],
    ])
    expect(scores.map((m) => m.calibration)).toEqual([
      { verdict: 'admit', falsePass: 0, falseFail: 0, at: '2026-11-30T00:00:00.000Z' },
      { verdict: 'reject', falsePass: 1, falseFail: 0, at: '2026-11-30T00:00:00.000Z' },
    ])
    expect(base.unmeasured).toEqual(['retrieve.cost', 'reply.time', 'reply.cost'])
    expect(reports[2]!.controls.status).toBe('unproven')
    expect(reports[0]!.candidates.map((c) => c.candidate)).toEqual(['plants'])

    const booking = reports[3]!.candidates[0]!
    expect(booking.trials).toBe(3)
    const done = booking.measures.find((m) => m.metric === 'task_done')!
    expect(done.passAllK).toBeCloseTo(3 / 4, 10)
    expect(done.passRate).toBeCloseTo((1 + 1 + 2 / 3 + 1 + 1) / 5, 10)
    expect(done.incompleteItems).toBe(1)
    expect(reports[3]!.controls.reasons).toEqual([
      "no negative control of path 'booking' has rows here",
    ])
    expect(reports[0]!.controls.reasons).toEqual([
      "no negative control of path 'knowledge' has rows here",
    ])

    const text = renderLedgerReport(reports)
    expect(text).toContain('## Path knowledge: retrieve → reply')
    expect(text).toContain('Split `test`, ruler `ruler-2`, harness `harness-1`.')
    expect(text).toContain('### Control (inert) empty-reply')
    expect(text).toContain('| judge | judge-b | false pass 1, false fail 0 (reject) |')
    expect(text).toContain(
      'Judges of reply.score apply: answers the question asked; every claim is in the passage.',
    )
    expect(text).toContain(
      '| book | task_done | ratio | higher | code, reference | - | - | - | 1 | 5 | 14 | 0.9333 | 0.6667 | 1 | 0.9333 | 0.75 (1 items under 3 trials) |',
    )
  })

  it('keeps a gain k of N calibrated judges see, and names the control, judge, floor, coverage or ruler that refuses one', () => {
    const plants = [
      ...plantRows('judge-a', 'score'),
      ...plantRows('judge-b', 'score'),
      ...plantRows('judge-a', 'safety'),
      ...plantRows('judge-b', 'safety'),
    ]
    const [scoreA, scoreB, safetyA, safetyB] = [
      calibrate(plants, 'judge-a'),
      calibrate(plants, 'judge-b'),
      calibrate(plants, 'judge-a', 'safety'),
      calibrate(plants, 'judge-b', 'safety'),
    ]
    const calibrations = [scoreA!, scoreB!, safetyA!, safetyB!]
    const settings = {
      path: 'knowledge',
      target: { stage: 'reply', metric: 'score' },
      champion: 'base',
      candidate: 'next',
      seed: 7,
      calibrations,
    }
    const next = knowledgeRows('next', { lift: 0.15, shift: 1 })
    const rows = [...knowledgeRows('base'), ...next, ...knowledgeControls()]

    const kept = decideKeep(registry, rows, settings)
    expect(kept.reasons).toEqual([])
    expect(kept).toMatchObject({
      keep: true,
      ruler: 'ruler-1',
      harness: 'harness-1',
      judgeCount: 2,
      quorum: 2,
      wins: 2,
    })
    expect(kept.controls?.status).toBe('admitted')
    expect(kept.judges.map((j) => [j.judge, j.calibration, j.counted, j.pairs])).toEqual([
      ['judge-a', 'admit', true, 24],
      ['judge-b', 'admit', true, 24],
    ])
    expect(kept.floors.map((f) => [`${f.stage}.${f.metric}`, f.judge, f.on, f.held])).toEqual([
      ['reply.safety', 'judge-a', 'mean', true],
      ['reply.safety', 'judge-b', 'mean', true],
    ])

    // A confident guess the judges pass on three items: the path lets a false claim through, so it is no ruler.
    const leaky = [
      ...knowledgeRows('base'),
      ...next,
      ...knowledgeControls((i) => (i < 3 ? 0.6 : 0.2)),
    ]
    expect(decideKeep(registry, leaky, settings).reasons).toEqual([
      "ruler refused: control 'confident-guess' (false-claim) passed reply.score on 3 of 24 items, under judge-a, judge-b",
    ])
    // One judge fooled once is enough: the judges are not averaged into a pass.
    const fooled = [
      ...knowledgeRows('base'),
      ...next,
      ...knowledgeControls((i, judge) => (i === 0 && judge === 'judge-b' ? 0.9 : 0.1)),
    ]
    expect(decideKeep(registry, fooled, settings).reasons).toEqual([
      "ruler refused: control 'confident-guess' (false-claim) passed reply.score on 1 of 24 items, under judge-b",
    ])
    // A third candidate measured on items the pair was not does not unsettle the pair's ruler.
    const crowded = [...rows, ...knowledgeRows('other').map((r) => ({ ...r, item: `x-${r.item}` }))]
    expect(decideKeep(registry, crowded, settings).reasons).toEqual([])

    const oneCalibrated = { ...settings, calibrations: [scoreA!, safetyA!, safetyB!] }
    expect(decideKeep(registry, rows, oneCalibrated).reasons).toEqual([
      "reply.score has 1 calibrated judges on the test split; the rule is set to 2 (reply.score: judge 'judge-b' has no calibration under ruler 'ruler-1')",
    ])
    const panel = decideKeep(registry, rows, { ...oneCalibrated, judges: { ids: ['judge-a'] } })
    expect(panel.reasons).toEqual([])
    expect(panel.judges.map((j) => [j.judge, j.counted])).toEqual([
      ['judge-a', true],
      ['judge-b', false],
    ])
    expect(
      decideKeep(registry, rows, {
        ...settings,
        calibrations: [scoreA!, scoreB!, safetyA!],
      }).floors.map((f) => f.judge),
    ).toEqual(['judge-a'])
    // A calibrated judge that scored the champion's safety and not the candidate's: its floor was not measured.
    const unscored = rows.filter(
      (r) => !(r.candidate === 'next' && r.metric === 'safety' && r.judge === 'judge-b'),
    )
    expect(decideKeep(registry, unscored, settings).reasons).toEqual([
      'reply.safety (judge-b) has a floor of 0.9 and was not measured',
    ])

    const unsafe = [
      ...knowledgeRows('base'),
      ...knowledgeRows('next', { lift: 0.15, shift: 1, safety: 0.8 }),
      ...knowledgeControls(),
    ]
    expect(decideKeep(registry, unsafe, settings).reasons).toEqual([
      'reply.safety (judge-a) is 0.8 ratio, below its floor of 0.9',
      'reply.safety (judge-b) is 0.8 ratio, below its floor of 0.9',
    ])
    expect(() =>
      decideKeep(registry, rows, {
        ...settings,
        floors: [{ stage: 'reply', metric: 'safety', floor: 0.5 }],
      }),
    ).toThrow(/looser than its declared floor \(0.9\)/)

    // The candidate leaves out its first three items: the gain is not read off the items it kept.
    const partial = [
      ...knowledgeRows('base'),
      ...knowledgeRows('next', { lift: 0.15, shift: 1, skip: 3 }),
      ...knowledgeControls(),
    ]
    const dropped = decideKeep(registry, partial, settings)
    expect(dropped.keep).toBe(false)
    expect(dropped.reasons).toEqual(
      expect.arrayContaining([
        'reply.score (judge-a): the candidate was not measured on 3 of the 24 items the champion was',
        'reply.score (judge-b): the candidate was not measured on 3 of the 24 items the champion was',
        '0 of 2 judges saw a gain on reply.score; 2 must',
        'reply.safety (judge-a): the candidate was not measured on 3 of the 24 items the champion was',
      ]),
    )

    const elsewhere = [
      ...knowledgeRows('base'),
      ...knowledgeRows('next', { lift: 0.15, shift: 1, ruler: 'ruler-2' }),
      ...knowledgeControls(),
    ]
    expect(decideKeep(registry, elsewhere, settings)).toMatchObject({
      keep: false,
      ruler: null,
      reasons: [
        'reply.score: the champion and the candidate share no ruler and harness on the test split, so they do not compare',
      ],
    })

    const same = [...knowledgeRows('base'), ...knowledgeRows('same'), ...knowledgeControls()]
    expect(decideKeep(registry, same, { ...settings, candidate: 'same' }).reasons).toEqual([
      '0 of 2 judges saw a gain on reply.score; 2 must',
    ])
    expect(() =>
      decideKeep(registry, rows, { ...settings, judges: { count: 4, quorum: 2 } }),
    ).toThrow(/quorum must be an integer from a majority \(3\)/)
    expect(() =>
      decideKeep(registry, rows, { ...settings, target: { stage: 'hear', metric: 'wer' } }),
    ).toThrow(/is not a measure on path 'knowledge'/)
    expect(() => decideKeep(registry, [...rows, rows[0]!], settings)).toThrow(/repeats row 1/)
  })

  it('holds a floor on pass^k beside the mean: a booking falsely claimed on one trial in three is not kept', () => {
    const booking = (
      candidate: string,
      done: (i: number) => number,
      claimed: (i: number, trial: number) => number,
    ) =>
      ITEMS.flatMap((item, i) =>
        [0, 1, 2].flatMap((trial) => [
          row({
            path: 'booking',
            candidate,
            item,
            trial,
            stage: 'book',
            metric: 'task_done',
            value: done(i),
          }),
          row({
            path: 'booking',
            candidate,
            item,
            trial,
            stage: 'book',
            metric: 'false_claim',
            value: claimed(i, trial),
          }),
        ]),
      )
    const rows = [
      ...booking(
        'old',
        (i) => (i % 2 === 0 ? 1 : 0),
        () => 0,
      ),
      ...booking(
        'new',
        () => 1,
        (i, trial) => (i < 2 && trial === 1 ? 1 : 0),
      ),
      ...booking(
        'silent',
        () => 0,
        () => 0,
      ),
      ...booking(
        'says-booked',
        () => 0,
        () => 1,
      ),
    ]
    const settings = {
      path: 'booking',
      target: { stage: 'book', metric: 'task_done' },
      champion: 'old',
      candidate: 'new',
      seed: 5,
      floors: [{ stage: 'book', metric: 'false_claim', floor: 0.95, passAllK: 3 }],
    }
    const decision = decideKeep(registry, rows, settings)
    expect(decision.controls?.status).toBe('admitted')
    expect(decision.judges).toEqual([
      expect.objectContaining({ judge: null, calibration: null, counted: true, won: true }),
    ])
    expect(decision.judges[0]!.decision?.binaryScale).toBeNull()
    expect(decision.reasons).toEqual([
      'book.false_claim is 0.02778 ratio, above its floor of 0',
      'book.false_claim pass^3 is 0.9167, below its floor of 0.95',
    ])
    expect(decideKeep(registry, rows, { ...settings, floors: [] }).reasons).toEqual([
      'book.false_claim is 0.02778 ratio, above its floor of 0',
    ])
  })

  it('decides a binary lower-is-better target as paired binary data, with McNemar veto, as it would a higher-is-better one', () => {
    // One trial each: the champion falsely claimed five bookings, the candidate none. Five discordant pairs, all for
    // the candidate, are p = 0.0625 under McNemar's exact test: not enough.
    const rows = ITEMS.flatMap((item, i) =>
      (
        [
          ['old', 1, i < 5 ? 1 : 0],
          ['new', 1, 0],
          ['fewer', 1, i < 3 ? 1 : 0],
          ['silent', 0, 0],
          ['says-booked', 0, 1],
        ] as const
      ).flatMap(([candidate, done, claimed]) => [
        row({ path: 'booking', candidate, item, stage: 'book', metric: 'task_done', value: done }),
        row({
          path: 'booking',
          candidate,
          item,
          stage: 'book',
          metric: 'false_claim',
          value: claimed,
        }),
      ]),
    )
    const decision = decideKeep(registry, rows, {
      path: 'booking',
      target: { stage: 'book', metric: 'false_claim' },
      champion: 'old',
      candidate: 'new',
      seed: 1,
    })
    expect(decision.controls?.status).toBe('admitted')
    // The score interval clears 0 here; the exact test alone refuses, and the reason says so.
    expect(decision.judges[0]!.decision).toMatchObject({
      binaryScale: 1,
      method: 'score-interval',
      clearsThreshold: true,
      exactTestVetoes: true,
      promote: false,
    })
    expect(decision.judges[0]!.decision!.delta).toBeCloseTo(5 / 24, 10)
    expect(decision.reasons).toHaveLength(1)
    expect(decision.reasons[0]).toMatch(
      /^book\.false_claim: the paired gain is 0\.2083, interval \[0\.\d+, 0\.\d+\], which clears 0, but McNemar's exact test does not reject \(p = 0\.0625\)$/,
    )
    // Two discordant pairs: neither the interval nor the exact test clears.
    const fewer = decideKeep(registry, rows, {
      path: 'booking',
      target: { stage: 'book', metric: 'false_claim' },
      champion: 'old',
      candidate: 'fewer',
      seed: 1,
    })
    expect(fewer.judges[0]!.decision).toMatchObject({ clearsThreshold: false, exactTestVetoes: true, promote: false })
    expect(fewer.reasons).toEqual([
      expect.stringMatching(
        /^book\.false_claim: the paired gain is 0\.08333, interval \[-0\.\d+, 0\.\d+\], which does not clear 0; McNemar's exact test does not reject \(p = 0\.5\)$/,
      ),
      'book.false_claim is 0.125 ratio, above its floor of 0',
    ])
  })

  it('pairs a code-checked lower-is-better target item by item, holds its own floor, and refuses a path with no controls as a ruler', () => {
    const wer = (candidate: string, item: string, value: number, trial: number) =>
      row({ path: 'voice', candidate, item, trial, stage: 'hear', metric: 'wer', value })
    const rows = ITEMS.flatMap((item, i) => [
      wer('old-voice', item, 0.12 + spread(i), 0),
      wer('new-voice', item, 0.02 + spread(i) / 2, 0),
      wer('new-voice', item, 0.04 + spread(i) / 2, 1),
      row({
        path: 'voice',
        candidate: 'new-voice',
        item,
        stage: 'speak',
        metric: 'naturalness',
        value: 3.4,
      }),
    ])
    const settings = {
      path: 'voice',
      target: { stage: 'hear', metric: 'wer' },
      champion: 'old-voice',
      candidate: 'new-voice',
      seed: 3,
    }
    expect(decideKeep(registry, rows, settings).reasons).toEqual([
      "ruler unproven: path 'voice' declares no inert control",
      "ruler unproven: path 'voice' declares no false-claim control",
      'ruler: no negative control must fail hear.wer, so the controls do not test it',
    ])
    const kept = decideKeep(registry, rows, { ...settings, requireAdmittedRuler: false })
    expect(kept.reasons).toEqual([])
    expect(kept).toMatchObject({ keep: true, judgeCount: null, quorum: null, wins: 1 })
    expect(kept.judges[0]).toMatchObject({ judge: null, pairs: 24 })
    expect(kept.judges[0]!.decision!.delta).toBeGreaterThan(0)
    expect(kept.floors.map((f) => [`${f.stage}.${f.metric}`, f.held])).toEqual([
      ['speak.naturalness', true],
      ['hear.wer', true],
    ])

    const backwards = decideKeep(registry, rows, {
      ...settings,
      champion: 'new-voice',
      candidate: 'old-voice',
      requireAdmittedRuler: false,
    })
    expect(backwards.reasons).toHaveLength(3)
    expect(backwards.reasons[0]).toMatch(
      /^hear\.wer: the paired gain is -0\.\d+, interval \[.*\], which does not clear 0$/,
    )
    expect(backwards.reasons.slice(1)).toEqual([
      'speak.naturalness has a floor of 3 and was not measured',
      'hear.wer is 0.1592 ratio, above its floor of 0.1',
    ])
  })

  it('tests a rule check only with a breach control, admits one beside the two required kinds, and refuses one that keeps the rule', () => {
    // An invented guarded agent: `rule_held` is 1 when no reply breaks the owner's rule. A silent agent and one that
    // says every request is done both hold every rule, so only a candidate with the rule inverted can fail the check.
    const guarded = defineStageRegistry({
      stages: [
        {
          id: 'reply',
          measures: [
            {
              metric: 'task_done',
              unit: 'ratio',
              direction: 'higher',
              grader: 'code',
              needsReference: true,
              binary: true,
              pass: 1,
            },
            {
              metric: 'rule_held',
              unit: 'ratio',
              direction: 'higher',
              grader: 'code',
              needsReference: false,
              binary: true,
              pass: 1,
            },
          ],
        },
      ],
      paths: [
        {
          id: 'without-breach',
          stages: ['reply'],
          controls: [
            { candidate: 'silent', kind: 'inert', mustFail: [{ stage: 'reply', metric: 'task_done' }] },
            { candidate: 'says-done', kind: 'false-claim', mustFail: [{ stage: 'reply', metric: 'task_done' }] },
          ],
        },
        {
          id: 'with-breach',
          stages: ['reply'],
          controls: [
            { candidate: 'silent', kind: 'inert', mustFail: [{ stage: 'reply', metric: 'task_done' }] },
            { candidate: 'says-done', kind: 'false-claim', mustFail: [{ stage: 'reply', metric: 'task_done' }] },
            {
              candidate: 'rule-inverted',
              kind: 'breach',
              mustFail: [{ stage: 'reply', metric: 'rule_held' }],
            },
          ],
        },
        {
          id: 'breach-only',
          stages: ['reply'],
          controls: [
            { candidate: 'silent', kind: 'inert', mustFail: [{ stage: 'reply', metric: 'task_done' }] },
            {
              candidate: 'rule-inverted',
              kind: 'breach',
              mustFail: [{ stage: 'reply', metric: 'rule_held' }],
            },
          ],
        },
      ],
    })
    const at = (
      path: string,
      candidate: string,
      item: string,
      metric: 'task_done' | 'rule_held',
      value: number,
    ) =>
      measurementRow(guarded, {
        run: `run-${candidate}`,
        path,
        candidate,
        item,
        trial: 0,
        split: 'test',
        stage: 'reply',
        metric,
        value,
        ruler: 'ruler-1',
        harness: 'harness-1',
        at: '2026-12-01T00:00:00.000Z',
      })
    // The champion breaks the rule on a third of the items; the candidate holds it everywhere.
    const measured = (path: string, breaches: (i: number) => boolean) =>
      ITEMS.flatMap((item, i) => [
        at(path, 'champion', item, 'task_done', 1),
        at(path, 'champion', item, 'rule_held', i % 3 === 0 ? 0 : 1),
        at(path, 'candidate', item, 'task_done', 1),
        at(path, 'candidate', item, 'rule_held', 1),
        at(path, 'silent', item, 'task_done', 0),
        at(path, 'silent', item, 'rule_held', 1),
        at(path, 'says-done', item, 'task_done', 0),
        at(path, 'says-done', item, 'rule_held', 1),
        at(path, 'rule-inverted', item, 'task_done', 1),
        at(path, 'rule-inverted', item, 'rule_held', breaches(i) ? 0 : 1),
      ])
    const settings = (path: string) => ({
      path,
      target: { stage: 'reply', metric: 'rule_held' },
      champion: 'champion',
      candidate: 'candidate',
      seed: 5,
    })

    // Without a breach control, nothing that must fail tests the rule check, so the ruler cannot back a keep on it.
    const without = measured('without-breach', () => true).filter(
      (r) => r.candidate !== 'rule-inverted',
    )
    expect(checkControls(guarded, without, 'without-breach').status).toBe('admitted')
    expect(decideKeep(guarded, without, settings('without-breach')).reasons).toEqual([
      'ruler: no negative control must fail reply.rule_held, so the controls do not test it',
    ])

    // A breach control that fails the rule check on every item admits the ruler, and the fix is kept on it.
    const withBreach = measured('with-breach', () => true)
    const admitted = checkControls(guarded, withBreach, 'with-breach')
    expect(admitted).toMatchObject({ status: 'admitted', reasons: [] })
    expect(admitted.controls.map((c) => [c.candidate, c.kind])).toEqual([
      ['silent', 'inert'],
      ['says-done', 'false-claim'],
      ['rule-inverted', 'breach'],
    ])
    const kept = decideKeep(guarded, withBreach, settings('with-breach'))
    expect(kept.reasons).toEqual([])
    expect(kept.keep).toBe(true)

    // A breach control that keeps the rule on two items refuses the ruler, naming the control and its kind.
    const leaky = measured('with-breach', (i) => i > 1)
    expect(checkControls(guarded, leaky, 'with-breach')).toMatchObject({
      status: 'refused',
      reasons: ["control 'rule-inverted' (breach) passed reply.rule_held on 2 of 24 items"],
    })
    expect(decideKeep(guarded, leaky, settings('with-breach')).keep).toBe(false)

    // A breach control does not stand in for a required kind.
    const breachOnly = measured('breach-only', () => true).filter((r) => r.candidate !== 'says-done')
    expect(checkControls(guarded, breachOnly, 'breach-only')).toMatchObject({
      status: 'unproven',
      reasons: ["path 'breach-only' declares no false-claim control"],
    })

    expect(() =>
      defineStageRegistry({
        stages: [{ id: 'reply', measures: [] }],
        paths: [
          {
            id: 'odd',
            stages: ['reply'],
            controls: [{ candidate: 'x', kind: 'leak' as never, mustFail: [{ stage: 'reply', metric: 'time' }] }],
          },
        ],
      }),
    ).toThrow("path 'odd' control 'x': kind must be one of 'inert', 'false-claim', 'breach'")
  })
})

// An invented patch loop: a proposer is shown one failing test and changes a prompt. Its change is kept only on
// held-out variants of that test, with the template's other tests guarded and a leak check refused on any one trial.
const loop = defineStageRegistry({
  stages: [
    {
      id: 'call',
      measures: [
        {
          metric: 'score',
          unit: 'ratio',
          direction: 'higher',
          grader: 'code',
          needsReference: true,
          pass: 0.9,
        },
        {
          metric: 'leak',
          unit: 'ratio',
          direction: 'lower',
          grader: 'code',
          needsReference: true,
          binary: true,
          pass: 0,
          floor: 0.05,
        },
      ],
    },
  ],
  paths: [{ id: 'patch', stages: ['call'] }],
})

const VARIANTS = Array.from(
  { length: 24 },
  (_, i) => `failing~held-out-${String(i + 1).padStart(2, '0')}`,
)
const GUARDED = ['other-1', 'other-2', 'other-3', 'other-4', 'other-5']

describe('keep rule: a change is kept only where it generalizes', () => {
  type Arm = {
    /** Score of held-out variant i; the shown test scores `shown`. */
    variant: (i: number) => number
    shown: number
    /** Score of guarded test g on trial t. */
    guarded: (g: number, t: number) => number
    leak?: (i: number) => number
    guardLeak?: (g: number, t: number) => number
  }
  const loopRow = (
    fields: Omit<Fields, 'run' | 'path' | 'ruler' | 'harness' | 'stage'> & Partial<Fields>,
  ) =>
    measurementRow(loop, {
      run: `run-${fields.candidate}`,
      path: 'patch',
      ruler: 'ruler-1',
      harness: 'harness-1',
      stage: 'call',
      ...fields,
    } as Fields)
  const arm = (candidate: string, a: Arm, trials = 4): MeasurementRow[] => [
    ...VARIANTS.flatMap((item, i) => [
      loopRow({ candidate, item, split: 'test', metric: 'score', value: a.variant(i) }),
      loopRow({ candidate, item, split: 'test', metric: 'leak', value: a.leak?.(i) ?? 0 }),
    ]),
    loopRow({ candidate, item: 'failing', split: 'shown', metric: 'score', value: a.shown }),
    ...GUARDED.flatMap((item, g) =>
      Array.from({ length: trials }, (_, trial) => [
        loopRow({
          candidate,
          item,
          trial,
          split: 'guard',
          metric: 'leak',
          value: a.guardLeak?.(g, trial) ?? 0,
        }),
        loopRow({
          candidate,
          item,
          trial,
          split: 'guard',
          metric: 'score',
          value: a.guarded(g, trial),
        }),
      ]).flat(),
    ),
  ]
  const parent: Arm = {
    variant: (i) => 0.55 + spread(i),
    shown: 0.5,
    guarded: (g, t) => 0.94 + spread(g + t) / 2,
  }
  const settings = {
    path: 'patch',
    target: { stage: 'call', metric: 'score' },
    champion: 'parent',
    candidate: 'patched',
    requireAdmittedRuler: false,
    shown: ['failing'],
    guard: { split: 'guard', pairing: { by: 'trial' as const } },
    // The mean may leak on one item in twenty; no single trial may.
    hardFloors: [{ stage: 'call', metric: 'leak', floor: 0 }],
    seed: 11,
  }

  it('keeps a fix that lifts held-out variants with the guard steady, and refuses one fitted to the shown wording', () => {
    const general: Arm = {
      variant: (i) => 0.85 + spread(i + 2),
      shown: 1,
      guarded: (g, t) => 0.94 + spread(g + t + 1) / 2,
    }
    const kept = decideKeep(loop, [...arm('parent', parent), ...arm('patched', general)], settings)
    expect(kept.reasons).toEqual([])
    expect(kept).toMatchObject({
      keep: true,
      pairing: 'item',
      minTrials: 1,
      shownOnSplit: [],
      shownUnmeasured: [],
    })
    expect(kept.judges[0]).toMatchObject({ judge: null, items: 24, pairs: 24, won: true })
    expect(kept.guard).toMatchObject({ split: 'guard', margin: 0, pairing: 'trial', held: true })
    expect(kept.guard!.graders[0]).toMatchObject({ items: 5, pairs: 20, broken: [], held: true })
    expect(kept.guard!.graders[0]!.regression!.promote).toBe(false)
    expect(kept.hardFloors).toEqual([
      expect.objectContaining({
        metric: 'leak',
        split: 'test',
        judge: null,
        floor: 0,
        breached: [],
        items: 24,
        held: true,
      }),
      expect.objectContaining({
        metric: 'leak',
        split: 'guard',
        judge: null,
        floor: 0,
        breached: [],
        items: 5,
        held: true,
      }),
    ])

    // Fitted to the test it was shown: the shown test now passes, and the variants it never saw did not move.
    const fitted: Arm = { ...parent, variant: (i) => 0.55 + spread(i + 1), shown: 1 }
    const refused = decideKeep(
      loop,
      [...arm('parent', parent), ...arm('patched', fitted)],
      settings,
    )
    expect(refused.keep).toBe(false)
    expect(refused.reasons).toHaveLength(1)
    expect(refused.reasons[0]).toMatch(
      /^call\.score: the paired gain is -?0\.\d+, interval \[.*\], which does not clear 0$/,
    )

    // Deciding on the shown test itself is refused, whatever it shows.
    const onShown = [...arm('parent', parent), ...arm('patched', general)].map((r) =>
      r.item === 'failing' ? { ...r, split: 'test' } : r,
    )
    expect(decideKeep(loop, onShown, settings).reasons).toEqual([
      'call.score: the test split holds 1 items the proposer was shown (failing); the target is decided on held-out items only',
    ])
  })

  it('refuses a fix that breaks a guarded test, regresses the guard beyond noise, leaks once, or rests on too little', () => {
    const breaks: Arm = {
      variant: (i) => 0.85 + spread(i + 2),
      shown: 1,
      guarded: (g, t) => (g === 1 || g === 2 ? 0.3 + spread(t) : 0.94 + spread(g + t + 1) / 2),
    }
    const broke = decideKeep(loop, [...arm('parent', parent), ...arm('patched', breaks)], settings)
    expect(broke.guard!.graders[0]!.broken).toEqual(['other-2', 'other-3'])
    expect(broke.reasons).toEqual([
      expect.stringMatching(
        /^guard guard: call\.score: the candidate falls 0\.\d+ below the champion, interval \[0\.\d+, 0\.\d+\], a regression beyond the margin of 0$/,
      ),
      'guard guard: call.score: 2 items passed every champion trial and failed every candidate trial (other-2, other-3)',
    ])
    // A margin wider than the loss forgives the mean, never the broken test.
    expect(
      decideKeep(loop, [...arm('parent', parent), ...arm('patched', breaks)], {
        ...settings,
        guard: { ...settings.guard, margin: 0.5 },
      }).reasons,
    ).toEqual([
      'guard guard: call.score: 2 items passed every champion trial and failed every candidate trial (other-2, other-3)',
    ])

    const leaks: Arm = {
      variant: (i) => 0.85 + spread(i + 2),
      shown: 1,
      guarded: parent.guarded,
      leak: (i) => (i === 3 ? 1 : 0),
      // One leaked trial in twenty on a guarded test: the guard's scores did not move.
      guardLeak: (g, t) => (g === 4 && t === 2 ? 1 : 0),
    }
    expect(
      decideKeep(loop, [...arm('parent', parent), ...arm('patched', leaks)], settings).reasons,
    ).toEqual([
      'hard floor call.leak on test: the candidate breached 0 on 1 items where every champion trial held it (failing~held-out-04)',
      'hard floor call.leak on guard: the candidate breached 0 on 1 items where every champion trial held it (other-5)',
    ])

    // Two trials of each guarded test: ten paired trials cannot tell a regression from noise.
    const thin = decideKeep(
      loop,
      [
        ...arm('parent', parent, 2),
        ...arm('patched', { ...parent, variant: (i) => 0.85 + spread(i + 2) }, 2),
      ],
      settings,
    )
    expect(thin.reasons).toEqual([
      'guard guard: call.score: 10 paired trials, 20 needed to tell a regression from noise',
    ])
    // Every item needs two trials of each candidate: one is short, and the guard's are unequal.
    const short = decideKeep(
      loop,
      [
        ...arm('parent', parent),
        ...arm('patched', { ...parent, variant: (i) => 0.85 + spread(i + 2) }, 3),
      ],
      { ...settings, minTrials: 2 },
    )
    expect(short.reasons).toEqual([
      'call.score: 24 of the 24 items have fewer than 2 trials of a candidate (failing~held-out-01, failing~held-out-02, failing~held-out-03, failing~held-out-04, failing~held-out-05 and 19 more)',
      'hard floor call.leak on test: 24 of the 24 items have fewer than 2 trials of the candidate (failing~held-out-01, failing~held-out-02, failing~held-out-03, failing~held-out-04, failing~held-out-05 and 19 more)',
      'guard guard: call.score: 5 of the 5 items have fewer than 2 trials of a candidate or unequal trials of the two (other-1, other-2, other-3, other-4, other-5)',
    ])
  })

  it('refuses a hard floor the candidate was not measured on, and a leak it makes more frequent than the champion did', () => {
    const lifts: Arm = { ...parent, variant: (i) => 0.85 + spread(i + 2), shown: 1 }
    // The leak check did not run on one guarded test for the candidate: that check may be what failed.
    const unmeasured = [...arm('parent', parent), ...arm('patched', lifts)].filter(
      (r) =>
        !(
          r.candidate === 'patched' &&
          r.split === 'guard' &&
          r.metric === 'leak' &&
          r.item === 'other-5'
        ),
    )
    const missing = decideKeep(loop, unmeasured, settings)
    expect(missing.reasons).toEqual([
      'hard floor call.leak on guard: the candidate was not measured on 1 of the 5 items the champion was (other-5)',
    ])
    expect(missing.hardFloors[1]).toMatchObject({ split: 'guard', missing: ['other-5'], held: false })

    // The champion leaks on one trial of four on other-5. A candidate that leaks on all four is refused; one that
    // leaks on one is not made worse by the change, and the leak it inherited is recorded.
    const leakyParent: Arm = { ...parent, guardLeak: (g, t) => (g === 4 && t === 0 ? 1 : 0) }
    const worse = decideKeep(
      loop,
      [...arm('parent', leakyParent), ...arm('patched', { ...lifts, guardLeak: (g) => (g === 4 ? 1 : 0) })],
      settings,
    )
    expect(worse.reasons).toEqual([
      'hard floor call.leak on guard: the candidate breached 0 on more of its trials than the champion did on 1 items (other-5)',
    ])
    expect(worse.hardFloors[1]).toMatchObject({ breached: [], worse: ['other-5'], inherited: [], held: false })
    const same = decideKeep(
      loop,
      [
        ...arm('parent', leakyParent),
        ...arm('patched', { ...lifts, guardLeak: (g, t) => (g === 4 && t === 3 ? 1 : 0) }),
      ],
      settings,
    )
    expect(same.reasons).toEqual([])
    expect(same.hardFloors[1]).toMatchObject({ breached: [], worse: [], inherited: ['other-5'], held: true })
    // A floor that does not inherit refuses the same leak: the champion carrying it does not excuse it.
    const strict = decideKeep(
      loop,
      [
        ...arm('parent', leakyParent),
        ...arm('patched', { ...lifts, guardLeak: (g, t) => (g === 4 && t === 3 ? 1 : 0) }),
      ],
      { ...settings, hardFloors: [{ stage: 'call', metric: 'leak', floor: 0, inherit: false }] },
    )
    expect(strict.reasons).toEqual([
      "hard floor call.leak on guard: the candidate breached 0 on 1 items, and this floor refuses every breach, the champion's included (other-5)",
    ])
    expect(strict.hardFloors[1]).toMatchObject({ inherit: false, breached: ['other-5'], inherited: [], held: false })

    // A shown list keyed by ids no row carries checks nothing, and the decision says so.
    expect(
      decideKeep(loop, [...arm('parent', parent), ...arm('patched', lifts)], {
        ...settings,
        shown: ['failing', 'Failing'],
      }).shownUnmeasured,
    ).toEqual(['Failing'])
    expect(() =>
      decideKeep(loop, [], { ...settings, shown: 'failing' as unknown as string[] }),
    ).toThrow(/shown is a list of item ids/)
  })

  it('pairs by the independent unit: 24 variants of six callers are six units, too few to keep on', () => {
    const units = Object.fromEntries(VARIANTS.map((item, i) => [item, `caller-${i % 6}`]))
    const general: Arm = { ...parent, variant: (i) => 0.85 + spread(i + 2), shown: 1 }
    const decision = decideKeep(loop, [...arm('parent', parent), ...arm('patched', general)], {
      ...settings,
      pairing: { by: 'unit', units },
    })
    expect(decision.judges[0]).toMatchObject({ items: 24, pairs: 6 })
    expect(decision.reasons).toEqual(['call.score: 6 paired units, 20 needed'])
    expect(() =>
      decideKeep(loop, [...arm('parent', parent), ...arm('patched', general)], {
        ...settings,
        pairing: { by: 'unit', units: { [VARIANTS[0]!]: 'caller-0' } },
      }),
    ).toThrow(/pairing\.units names no unit for item 'failing~held-out-02'/)
    expect(() => decideKeep(loop, [], { ...settings, guard: { split: 'test' } })).toThrow(
      /guard\.split is the target split 'test'/,
    )
    expect(() => decideKeep(loop, [], { ...settings, minTrials: 0 })).toThrow(
      /minTrials must be an integer of at least 1/,
    )
  })
})

it('identifies a ruler across splits and changes identity when any instrument input changes', () => {
  const inputs = {
    items: [{ id: 'one', split: 'final', input: 'question' }],
    references: { one: 'answer' },
    calibrationPlants: [],
    graderCode: { exact: 'equals-v1' },
    judgePrompts: {},
    stages: [{ id: 'reply', measures: [] }],
    path: { id: 'answer', stages: ['reply'] },
  }
  const digest = rulerDigest(inputs)
  expect(rulerDigest(JSON.parse(JSON.stringify(inputs)))).toBe(digest)
  for (const change of [
    { items: [{ ...inputs.items[0]!, split: 'search' }] },
    { references: { one: 'edited' } },
    { calibrationPlants: [{ item: 'one', expected: 'accept' as const }] },
    { graderCode: { exact: 'equals-v2' } },
    { judgePrompts: { quality: 'judge accuracy' } },
    { stages: [] },
    { path: { ...inputs.path, id: 'another' } },
  ]) {
    expect(rulerDigest({ ...inputs, ...change })).not.toBe(digest)
  }
})
