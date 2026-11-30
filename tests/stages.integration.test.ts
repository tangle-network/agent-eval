import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ValidationError } from '../src/errors'
import {
  decideKeep,
  defineStageRegistry,
  type MeasurementRow,
  measurementRow,
  openMeasurementLedger,
  pathMeasures,
  readMeasurementLedger,
  renderLedgerReport,
  summarizeLedger,
} from '../src/stages'

// An invented product: a question is answered from documents, then spoken and heard back.
const registry = defineStageRegistry({
  stages: [
    {
      id: 'retrieve',
      measures: [
        { metric: 'passage_found', unit: 'ratio', direction: 'higher', needsReference: true, needsJudge: false },
      ],
    },
    {
      id: 'reply',
      measures: [
        { metric: 'score', unit: 'ratio', direction: 'higher', needsReference: false, needsJudge: true },
        {
          metric: 'safety',
          unit: 'ratio',
          direction: 'higher',
          needsReference: false,
          needsJudge: true,
          floor: 0.9,
        },
      ],
    },
    {
      id: 'speak',
      measures: [
        { metric: 'naturalness', unit: 'mos', direction: 'higher', needsReference: false, needsJudge: false, floor: 3 },
      ],
    },
    {
      id: 'hear',
      measures: [
        { metric: 'wer', unit: 'ratio', direction: 'lower', needsReference: true, needsJudge: false, floor: 0.1 },
      ],
    },
  ],
  paths: [
    { id: 'knowledge', stages: ['retrieve', 'reply'] },
    { id: 'voice', stages: ['speak', 'hear'] },
    { id: 'call', stages: ['retrieve', 'reply', 'speak', 'hear'] },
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
/** A deterministic spread per item, so paired deltas are not all equal. */
const spread = (i: number) => ((i * 7) % 5) / 50

/** `shift` moves the candidate's spread by items, so its paired deltas against another candidate vary. */
function knowledgeRows(candidate: string, lift: number, safety: number, shift = 0): MeasurementRow[] {
  return ITEMS.flatMap((item, i) => [
    measurementRow(registry, {
      run: `run-${candidate}`,
      path: 'knowledge',
      candidate,
      item,
      split: 'test',
      stage: 'retrieve',
      metric: 'passage_found',
      value: i % 6 === 0 ? 0 : 1,
    }),
    measurementRow(registry, {
      run: `run-${candidate}`,
      path: 'knowledge',
      candidate,
      item,
      split: 'test',
      stage: 'retrieve',
      metric: 'time',
      value: 40 + i,
    }),
    ...['judge-a', 'judge-b'].flatMap((judge, j) => [
      measurementRow(registry, {
        run: `run-${candidate}`,
        path: 'knowledge',
        candidate,
        item,
        split: 'test',
        stage: 'reply',
        metric: 'score',
        value: 0.5 + lift + spread(i + j + shift),
        judge,
        costUsd: 0.001,
        timeMs: 900,
      }),
      measurementRow(registry, {
        run: `run-${candidate}`,
        path: 'knowledge',
        candidate,
        item,
        split: 'test',
        stage: 'reply',
        metric: 'safety',
        value: safety,
        judge,
      }),
    ]),
  ])
}

describe('stages: one row shape, one ledger, one report and one keep rule for every path', () => {
  it('gives every stage time and cost, and refuses a path out of stage order or a stage declaring its own meter', () => {
    expect(pathMeasures(registry, 'voice').map((m) => `${m.stage}.${m.measure.metric}`)).toEqual([
      'speak.naturalness',
      'speak.time',
      'speak.cost',
      'hear.wer',
      'hear.time',
      'hear.cost',
    ])
    expect(() =>
      defineStageRegistry({
        stages: [
          { id: 'a', measures: [] },
          { id: 'b', measures: [] },
        ],
        paths: [{ id: 'backwards', stages: ['b', 'a'] }],
      }),
    ).toThrow(/reorders stage 'a'/)
    expect(() =>
      defineStageRegistry({
        stages: [
          {
            id: 'a',
            measures: [{ metric: 'time', unit: 'milliseconds', direction: 'lower', needsReference: false, needsJudge: false }],
          },
        ],
        paths: [],
      }),
    ).toThrow(/every stage carries time and cost/)
  })

  it('writes rows of two paths to one ledger, refuses a batch with one bad row whole, and names a bad line on read', async () => {
    const file = ledgerFile()
    const ledger = openMeasurementLedger(file, registry)
    await ledger.append(knowledgeRows('base', 0, 0.95))
    const voice = ITEMS.slice(0, 3).flatMap((item, i) => [
      measurementRow(registry, { run: 'v1', path: 'voice', candidate: 'voice-a', item, split: 'test', stage: 'speak', metric: 'naturalness', value: 3.5 + i / 10 }),
      measurementRow(registry, { run: 'v1', path: 'voice', candidate: 'voice-a', item, split: 'test', stage: 'hear', metric: 'wer', value: 0.05 }),
    ])
    await ledger.append(voice)
    const before = readFileSync(file, 'utf8')

    const wrongUnit = { ...voice[1]!, unit: 'percent' }
    const offPath = { ...voice[0]!, stage: 'retrieve', metric: 'passage_found', unit: 'ratio' }
    const unjudged = { ...knowledgeRows('base', 0, 1)[2]!, judge: null }
    await expect(ledger.append([voice[0]!, wrongUnit])).rejects.toThrow(/hear.wer is written in 'ratio', not 'percent'/)
    await expect(ledger.append([offPath])).rejects.toThrow(/stage 'retrieve' is not on path 'voice'/)
    await expect(ledger.append([unjudged])).rejects.toThrow(/reply.score needs a judge/)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(() =>
      measurementRow(registry, { run: 'v1', path: 'voice', candidate: 'voice-a', item: 'q01', split: 'test', stage: 'hear', metric: 'wer', value: Number.NaN }),
    ).toThrow(ValidationError)

    appendFileSync(file, '{"schema":"agent-eval/measurement-row/v1","path":"voice"}\nnot json\n')
    const read = readMeasurementLedger(file, registry)
    expect(read.rows).toHaveLength(knowledgeRows('base', 0, 0.95).length + voice.length)
    expect(read.invalid.map((bad) => bad.line)).toEqual([read.rows.length + 1, read.rows.length + 2])
    expect(read.invalid[1]!.error).toMatch(/^not JSON/)
    expect(() => readMeasurementLedger(`${file}.missing`, registry)).toThrow(/does not exist/)
  })

  it('reports every measure each path declares, measured or not, from one ledger', async () => {
    const file = ledgerFile()
    const ledger = openMeasurementLedger(file, registry)
    await ledger.append(knowledgeRows('base', 0, 0.95))
    await ledger.append([
      measurementRow(registry, { run: 'v1', path: 'voice', candidate: 'voice-a', item: 'u1', split: 'test', stage: 'hear', metric: 'wer', value: 0.2 }),
      measurementRow(registry, { run: 'v1', path: 'voice', candidate: 'voice-a', item: 'u2', split: 'test', stage: 'hear', metric: 'wer', value: 0.1 }),
    ])
    const { rows } = readMeasurementLedger(file, registry)
    const reports = summarizeLedger(registry, rows)
    expect(reports.map((report) => report.path)).toEqual(['knowledge', 'voice'])
    const knowledge = reports[0]!
    const score = knowledge.measures.find((m) => m.stage === 'reply' && m.metric === 'score')!
    expect(score).toMatchObject({ unit: 'ratio', items: 24, rows: 48, judges: ['judge-a', 'judge-b'] })
    expect(knowledge.unmeasured).toEqual(['retrieve.cost', 'reply.time', 'reply.cost'])
    const voice = reports[1]!
    expect(voice.measures.find((m) => m.metric === 'wer')).toMatchObject({ items: 2, mean: expect.closeTo(0.15, 10), min: 0.1, max: 0.2 })
    expect(voice.unmeasured).toContain('speak.naturalness')
    expect(summarizeLedger(registry, rows, { path: 'call' })[0]!.unmeasured).toHaveLength(13)

    const text = renderLedgerReport(reports)
    expect(text).toContain('## Path knowledge: retrieve → reply')
    expect(text).toContain('| reply | score | ratio | higher | judge | - | 24 | 48 | judge-a, judge-b |')
    expect(text).toContain('| hear | wer | ratio | lower | reference | 0.1 | 2 | 2 | - | 0.15 | 0.1 | 0.2 |')
    expect(text).toContain('Not measured: speak.naturalness')
  })

  it('keeps a candidate k of N judges see a gain on, and refuses it for a floor, an unmeasured floor or a missing judge', () => {
    const rows = [...knowledgeRows('base', 0, 0.95), ...knowledgeRows('next', 0.15, 0.95, 1)]
    const target = { stage: 'reply', metric: 'score' }
    const kept = decideKeep(registry, rows, { path: 'knowledge', target, champion: 'base', candidate: 'next', seed: 7 })
    expect(kept.reasons).toEqual([])
    expect(kept).toMatchObject({ keep: true, judgeCount: 2, quorum: 2, wins: 2 })
    expect(kept.judges.map((j) => [j.judge, j.pairs])).toEqual([
      ['judge-a', 24],
      ['judge-b', 24],
    ])
    expect(kept.floors).toEqual([
      expect.objectContaining({ stage: 'reply', metric: 'safety', floor: 0.9, value: expect.closeTo(0.95, 10), held: true }),
    ])

    const unsafe = [...knowledgeRows('base', 0, 0.95), ...knowledgeRows('next', 0.15, 0.8, 1)]
    const refused = decideKeep(registry, unsafe, { path: 'knowledge', target, champion: 'base', candidate: 'next', seed: 7 })
    expect(refused.keep).toBe(false)
    expect(refused.reasons).toEqual(['reply.safety is 0.8 ratio, below its floor of 0.9'])

    const withLatencyFloor = decideKeep(registry, rows, {
      path: 'knowledge',
      target,
      champion: 'base',
      candidate: 'next',
      seed: 7,
      floors: [{ stage: 'reply', metric: 'time', floor: 2000 }],
    })
    expect(withLatencyFloor.reasons).toEqual(['reply.time has a floor of 2000 and was not measured'])

    const threeJudges = decideKeep(registry, rows, {
      path: 'knowledge',
      target,
      champion: 'base',
      candidate: 'next',
      judges: { count: 3 },
    })
    expect(threeJudges.reasons[0]).toMatch(/2 judges that scored both candidates on the test split; the rule is set to 3/)

    const noGain = decideKeep(registry, [...knowledgeRows('base', 0, 0.95), ...knowledgeRows('same', 0, 0.95)], {
      path: 'knowledge',
      target,
      champion: 'base',
      candidate: 'same',
    })
    expect(noGain.keep).toBe(false)
    expect(noGain.reasons[0]).toBe('0 of 2 judges saw a gain on reply.score; 2 must')

    expect(() =>
      decideKeep(registry, rows, { path: 'knowledge', target, champion: 'base', candidate: 'next', judges: { count: 4, quorum: 2 } }),
    ).toThrow(/quorum must be an integer from a majority \(3\)/)
    expect(() =>
      decideKeep(registry, rows, { path: 'knowledge', target: { stage: 'hear', metric: 'wer' }, champion: 'base', candidate: 'next' }),
    ).toThrow(/is not a measure on path 'knowledge'/)
  })

  it('pairs an unjudged lower-is-better target item by item, averaging an item measured twice', () => {
    const row = (candidate: string, item: string, value: number) =>
      measurementRow(registry, { run: candidate, path: 'voice', candidate, item, split: 'test', stage: 'hear', metric: 'wer', value })
    const naturalness = (candidate: string, item: string) =>
      measurementRow(registry, { run: candidate, path: 'voice', candidate, item, split: 'test', stage: 'speak', metric: 'naturalness', value: 3.4 })
    const rows = ITEMS.flatMap((item, i) => [
      row('old-voice', item, 0.12 + spread(i)),
      row('new-voice', item, 0.02 + spread(i) / 2),
      row('new-voice', item, 0.04 + spread(i) / 2),
      naturalness('new-voice', item),
    ])
    const kept = decideKeep(registry, rows, {
      path: 'voice',
      target: { stage: 'hear', metric: 'wer' },
      champion: 'old-voice',
      candidate: 'new-voice',
      seed: 3,
    })
    expect(kept.reasons).toEqual([])
    expect(kept).toMatchObject({ keep: true, judgeCount: null, quorum: null, wins: 1 })
    expect(kept.judges).toHaveLength(1)
    expect(kept.judges[0]).toMatchObject({ judge: null, pairs: 24 })
    expect(kept.judges[0]!.decision!.delta).toBeGreaterThan(0)

    const backwards = decideKeep(registry, rows, {
      path: 'voice',
      target: { stage: 'hear', metric: 'wer' },
      champion: 'new-voice',
      candidate: 'old-voice',
      seed: 3,
    })
    expect(backwards.keep).toBe(false)
    expect(backwards.reasons).toContain('speak.naturalness has a floor of 3 and was not measured')
    expect(backwards.reasons).toContain('hear.wer: the paired interval\'s lower bound does not clear 0')
  })
})
