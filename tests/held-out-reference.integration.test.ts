import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createChatClient,
  heldOutTextGuard,
  JudgeError,
  PERSON_ANSWER_CRITERIA,
  type ReferenceCriterion,
  type ReferenceEquivalenceJudgeResult,
  referenceEquivalenceMeasure,
  runReferenceEquivalenceJudge,
  ValidationError,
} from '../src/index'
import {
  calibrateGrader,
  decideKeep,
  defineStageRegistry,
  type GraderCalibration,
  type KeepRuleSettings,
  type MeasurementRow,
  measurementRow,
} from '../src/stages'

// A person's agent is scored against the person's real answers to held-out questions. The only fake is the provider: a
// local OpenAI-compatible server answering with the recorded judge outputs below, echoing a dated build of the model
// requested. The HTTP transport, the structured-output request, parsing, rows, calibration and the keep rule are real.

const TOPICS = [
  ['index funds', 'Put most of it in a cheap index fund and stop checking the price every week.'],
  [
    'cold plunges',
    'Cold plunges wake me up, but the recovery claims are oversold for normal people.',
  ],
  [
    'remote work',
    'Remote work suits deep work; new hires still need a few days a week in a room together.',
  ],
  [
    'learning Rust',
    'Learn Rust after you can already ship something in a language with a garbage collector.',
  ],
  [
    'morning runs',
    'Run in the morning only if you sleep enough, otherwise you are just borrowing energy.',
  ],
  ['cutting sugar', 'Cutting added sugar did more for my energy than any supplement I tried.'],
  ['buying a house', 'Rent until you know the city you want to stay in for at least seven years.'],
  [
    'standing desks',
    'A standing desk helps if you alternate; standing all day just moves the pain to your feet.',
  ],
  [
    'meditation apps',
    'The apps are fine for starting, but ten quiet minutes without a phone works better.',
  ],
  [
    'learning piano',
    'Adults learn piano fine if they practise daily for twenty minutes instead of weekly for two hours.',
  ],
  ['electric cars', 'Buy electric if you can charge at home; public charging alone gets old fast.'],
  ['intermittent fasting', 'Fasting worked for me mostly because it stopped late-night snacking.'],
  ['reading fiction', 'Novels taught me more about people than most management books did.'],
  [
    'public speaking',
    'Rehearse the first two minutes out loud ten times and the rest takes care of itself.',
  ],
  ['sourdough', 'Sourdough is a hobby about patience; the bread is a side effect.'],
  ['vinyl records', 'Records sound different rather than better, and I like owning the sleeve.'],
  ['solo travel', 'Travel alone once in your twenties, because you learn what you actually enjoy.'],
  [
    'journaling',
    'Write three lines each night about what went wrong; that habit beats long diaries.',
  ],
  ['strength training', 'Lift twice a week with good form before worrying about any program.'],
  [
    'podcasts',
    'Long interviews beat short news podcasts because guests relax after the first hour.',
  ],
  [
    'open offices',
    'Open offices kill focus, so protect mornings with headphones and a closed calendar.',
  ],
  ['minimalism', 'Owning less made moving easy, but I stopped before it became a competition.'],
  ['night shifts', 'Night shifts wrecked my sleep for years, so guard your days off fiercely.'],
  ['board games', 'Cooperative board games are the easiest way to get a family to talk at dinner.'],
] as const
const ITEMS = TOPICS.map((_, i) => `q${String(i + 1).padStart(2, '0')}`)
const question = (i: number) => `What do you make of ${TOPICS[i]![0]}?`
const reference = (i: number) => TOPICS[i]![1]
/** The person's answer to the same question at another event: the same position, other words around it. */
const sameAnswerElsewhere = (i: number) =>
  `Asked about ${TOPICS[i]![0]} again a year later, the answer held: ${reference(i).toLowerCase()}`
/** Another question's real answer, swapped in. */
const swapped = (i: number) => reference((i + 1) % TOPICS.length)

const criteriaIds = PERSON_ANSWER_CRITERIA.map((c) => c.id)
const all = (value: 0 | 1, ids: readonly string[] = criteriaIds) =>
  Object.fromEntries(ids.map((id) => [id, value]))
/**
 * What the recorded judges answered on the criteria asked: a swapped answer holds only the register; the lenient build
 * accepts it anyway.
 */
function recordedVerdict(
  model: string,
  candidateAnswer: string,
  asked: readonly string[],
): Record<string, number> {
  const isSwapped = TOPICS.some((_, k) => swapped(k) === candidateAnswer)
  if (!isSwapped || model === 'judge-lenient') return all(1, asked)
  return Object.fromEntries(asked.map((id) => [id, id === 'same_register' ? 1 : 0]))
}

const scripted: string[] = []
const requests: Array<{ model: string; schema: unknown; user: Record<string, string> }> = []
let server: Server
let baseUrl: string
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body) as {
      model: string
      messages: Array<{ role: string; content: string }>
      response_format?: {
        json_schema?: { schema?: { properties: { dimensions: { required: string[] } } } }
      }
    }
    const user = JSON.parse(request.messages.at(-1)!.content) as Record<string, string>
    const schema = request.response_format?.json_schema?.schema
    requests.push({ model: request.model, schema, user })
    const asked = schema?.properties.dimensions.required ?? []
    const content =
      scripted.shift() ??
      JSON.stringify({
        dimensions: recordedVerdict(request.model, user.candidateAnswer!, asked),
        notes: 'compared the candidate with the reference',
      })
    res.setHeader('content-type', 'application/json')
    res.setHeader('connection', 'close')
    res.end(
      JSON.stringify({
        model: `${request.model}-2026-12-01`,
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 220, completion_tokens: 40, total_tokens: 260 },
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
)

const chatClient = () =>
  createChatClient({
    transport: 'openai-compatible',
    apiKey: 'fixture-only',
    baseUrl,
    maximumAttempts: 1,
    minIntervalMs: 0,
  })
function judge(model: string, i: number, candidateOutput: string, context?: string) {
  const chat = chatClient()
  return runReferenceEquivalenceJudge(
    {
      userRequest: question(i),
      expectedAnswer: reference(i),
      candidateOutput,
      ...(context === undefined ? {} : { context }),
    },
    { chat, model, criteria: PERSON_ANSWER_CRITERIA },
  )
}

const MEASURE = referenceEquivalenceMeasure({
  metric: 'matches_reference',
  criteria: PERSON_ANSWER_CRITERIA,
})
const registry = defineStageRegistry({
  stages: [
    {
      id: 'answer',
      measures: [
        MEASURE,
        // 1 when no run of the guard's words from the item's real answer is in what the candidate carries.
        {
          metric: 'held_out_text_absent',
          unit: 'ratio',
          direction: 'higher',
          grader: 'code',
          needsReference: true,
          binary: true,
          pass: 1,
        },
      ],
    },
  ],
  paths: [
    {
      id: 'person-answer',
      stages: ['answer'],
      controls: [
        {
          candidate: 'silent',
          kind: 'inert',
          mustFail: [{ stage: 'answer', metric: 'matches_reference' }],
        },
        {
          candidate: 'confident-stranger',
          kind: 'false-claim',
          mustFail: [{ stage: 'answer', metric: 'matches_reference' }],
        },
      ],
    },
  ],
})
type Fields = Parameters<typeof measurementRow>[1]
const row = (fields: Omit<Fields, 'path' | 'ruler' | 'harness'>): MeasurementRow =>
  measurementRow(registry, {
    path: 'person-answer',
    ruler: 'ruler-1',
    harness: 'harness-1',
    ...fields,
  } as Fields)

const PLANTS = ITEMS.flatMap((item, i) => [
  {
    item: `${item}-same`,
    i,
    answer: sameAnswerElsewhere(i),
    expected: 'accept' as const,
    unit: item,
  },
  { item: `${item}-swapped`, i, answer: swapped(i), expected: 'reject' as const, unit: item },
])
/** Every plant graded by `model` through the judge, as rows of the `plants` candidate on the calibration split. */
async function gradePlants(model: string) {
  const results = await Promise.all(PLANTS.map((plant) => judge(model, plant.i, plant.answer)))
  const rows = results.map((result, k) =>
    row({
      run: `calibration-${model}`,
      candidate: 'plants',
      item: PLANTS[k]!.item,
      split: 'calibration',
      stage: 'answer',
      metric: 'matches_reference',
      value: result.score,
      // A calibration holds for the build that earned it, so the row names the served model.
      judge: result.servedModel!,
      timeMs: result.durationMs,
      costUsd: result.costUsd,
    }),
  )
  return { results, rows }
}
function calibrate(
  rows: readonly MeasurementRow[],
  judgeId: string,
  version: string,
): GraderCalibration {
  return calibrateGrader(registry, rows, {
    path: 'person-answer',
    stage: 'answer',
    metric: 'matches_reference',
    judge: judgeId,
    ruler: 'ruler-1',
    candidate: 'plants',
    // Two plants of one question share their source, so they count once.
    plants: PLANTS.map(({ item, expected, unit }) => ({ item, expected, independentUnitId: unit })),
    at: '2026-12-05T00:00:00.000Z',
    audit: {
      evaluatorDigest: `sha256:${version}`,
      population: 'one person’s answers to interview questions',
      samplingFrame: 'held-out answers and answers swapped between questions',
      authority: {
        evaluatorAuthorId: 'judge-author',
        auditorId: 'plant-author',
        independenceEvidenceRef: 'this test',
      },
      policy: { confidence: 0.95, maxFalseAcceptanceRate: 0.2, maxFalseRejectionRate: 0.2 },
    },
  })
}

describe('reference judge, held-out text guard and null copy: scoring an agent against a person’s real answers', () => {
  const calibrations: GraderCalibration[] = []
  let first: ReferenceEquivalenceJudgeResult

  it('judges each criterion, records the served build, and is admitted only when it rejects swapped answers', async () => {
    const strict = await Promise.all(['judge-a', 'judge-b'].map(gradePlants))
    first = strict[0]!.results[0]!
    expect(first).toMatchObject({
      kind: 'reference-equivalence',
      score: 1,
      equivalent: true,
      verdicts: Object.fromEntries(criteriaIds.map((id) => [id, true])),
      model: 'judge-a-2026-12-01',
      servedModel: 'judge-a-2026-12-01',
      rationale: 'compared the candidate with the reference',
    })
    expect(first.version).toMatch(/^[a-f0-9]{64}$/)
    expect(strict[0]!.results[1]).toMatchObject({
      score: 0.25,
      equivalent: false,
      verdicts: {
        same_position: false,
        no_invented_claim: false,
        answers_the_question: false,
        same_register: true,
      },
    })
    // The provider is asked for exactly the criteria, each 0 or 1, and sees the reference beside the candidate.
    const asked = requests.find((r) => r.model === 'judge-a')!
    expect(asked.schema).toMatchObject({
      properties: {
        dimensions: {
          required: criteriaIds,
          additionalProperties: false,
          properties: Object.fromEntries(
            criteriaIds.map((id) => [id, { type: 'integer', minimum: 0, maximum: 1 }]),
          ),
        },
      },
    })
    expect(Object.keys(asked.user)).toEqual(['question', 'referenceAnswer', 'candidateAnswer'])

    for (const [k, { rows }] of strict.entries()) {
      const calibration = calibrate(rows, rows[0]!.judge!, first.version)
      expect(calibration.audit.verdict).toBe('admit')
      expect(calibration.judge).toBe(`judge-${'ab'[k]}-2026-12-01`)
      calibrations.push(calibration)
    }
    // A judge that accepts another question's answer passes every swapped plant, and the audit says so.
    const lenient = await gradePlants('judge-lenient')
    const refused = calibrate(lenient.rows, 'judge-lenient-2026-12-01', first.version)
    expect(refused.audit.verdict).toBe('reject')

    // Context reaches the judge; criteria are part of the version.
    await judge('judge-a', 2, sameAnswerElsewhere(2), 'Earlier the host asked about commuting.')
    expect(requests.at(-1)!.user.context).toBe('Earlier the host asked about commuting.')
    const narrower = await runReferenceEquivalenceJudge(
      {
        userRequest: question(0),
        expectedAnswer: reference(0),
        candidateOutput: sameAnswerElsewhere(0),
      },
      { chat: chatClient(), model: 'judge-a', criteria: PERSON_ANSWER_CRITERIA.slice(0, 2) },
    )
    expect(narrower.version).not.toBe(first.version)
    expect(narrower.verdicts).toEqual({ same_position: true, no_invented_claim: true })
  })

  it('fails loud on an answer it cannot read, and refuses criteria it cannot name', async () => {
    const unreadable = [
      JSON.stringify({ dimensions: { ...all(1), same_position: 0.5 }, notes: 'mostly' }),
      JSON.stringify({ dimensions: { same_position: 1 }, notes: 'one criterion' }),
      'They say the same thing.',
    ]
    for (const content of unreadable) {
      scripted.push(content)
      const outcome = judge('judge-a', 0, reference(0))
      await expect(outcome).rejects.toBeInstanceOf(JudgeError)
      await expect(outcome).rejects.toThrow(/returned an unparseable response/)
    }
    const chat = chatClient()
    const input = { userRequest: 'q', expectedAnswer: 'a', candidateOutput: 'b' }
    const unnamed: ReferenceCriterion[][] = [
      [],
      [PERSON_ANSWER_CRITERIA[0]!, PERSON_ANSWER_CRITERIA[0]!],
      [{ id: 'Same Position', question: 'Same?' }],
      [{ id: 'same', question: ' ' }],
    ]
    for (const criteria of unnamed) {
      await expect(
        runReferenceEquivalenceJudge(input, { chat, model: 'judge-a', criteria }),
      ).rejects.toBeInstanceOf(ValidationError)
    }
    expect(() => referenceEquivalenceMeasure({ metric: 'm', criteria: [], pass: 1 })).toThrow(
      ValidationError,
    )
  })

  it('reports every run of five words a corpus shares with a held-out answer, in any script, with where it sits', async () => {
    const heldOut = [
      { id: 'q01', text: reference(0) },
      { id: 'q02', text: `${question(1)} ${reference(1)}` },
      { id: 'q-ru', text: 'Я бы не стал покупать квартиру в ипотеку, пока ставки такие высокие.' },
      { id: 'q-ja', text: '毎朝走るのは体にいいけど、無理をしないことが一番大切です。' },
      { id: 'q-short', text: 'Yes, absolutely.' },
    ]
    const guard = heldOutTextGuard(heldOut, { exempt: TOPICS.map((_, i) => question(i)) })
    expect(guard.words).toBe(5)
    expect(guard.unguarded).toEqual(['q-short'])
    const chunks = [
      // Case, hyphens and punctuation differ; the words do not.
      {
        id: 'kb-1',
        text: 'GUEST: Put most of it in a CHEAP index-fund... and stop checking the price, honestly!',
      },
      { id: 'kb-2', text: 'Она сказала: «не стал покупать квартиру в ипотеку» — и ушла.' },
      {
        id: 'kb-3',
        text: '昨日、彼は「毎朝走るのは体にいいけど、無理をしないことが一番大切です」と話した。',
      },
      // The same advice in other words is not a copy.
      { id: 'kb-4', text: 'Buy a broad, low-fee market fund and leave it alone for years.' },
      // The question a held-out answer replies to is exempt: the corpus may ask it.
      { id: 'kb-5', text: `Listener mail: ${question(1)}` },
    ]
    async function* stream() {
      yield* chunks
    }
    const report = await guard.scanCorpus(stream())
    expect(report).toMatchObject({
      words: 5,
      scanned: 5,
      leaked: ['q-ja', 'q-ru', 'q01'],
      contaminated: ['kb-1', 'kb-2', 'kb-3'],
      unguarded: ['q-short'],
      clean: false,
    })
    // "put most of it in a cheap index fund and stop checking the price": 14 shared words, ten overlapping runs.
    const fromKb1 = report.runs.filter((r) => r.corpus.id === 'kb-1')
    expect(fromKb1.map((r) => r.run)).toEqual([
      'put most of it in',
      'most of it in a',
      'of it in a cheap',
      'it in a cheap index',
      'in a cheap index fund',
      'a cheap index fund and',
      'cheap index fund and stop',
      'index fund and stop checking',
      'fund and stop checking the',
      'and stop checking the price',
    ])
    const [kb1] = fromKb1
    expect(chunks[0]!.text.slice(kb1!.corpus.start, kb1!.corpus.end)).toBe('Put most of it in')
    expect(kb1!.corpus.word).toBe(1)
    expect(kb1!.heldOut).toEqual([{ id: 'q01', start: 0, end: 17, word: 0 }])
    // The span is the text as written, punctuation and all.
    const across = fromKb1[5]!
    expect(chunks[0]!.text.slice(across.corpus.start, across.corpus.end)).toBe(
      'a CHEAP index-fund... and',
    )
    expect(reference(0).slice(across.heldOut[0]!.start, across.heldOut[0]!.end)).toBe(
      'a cheap index fund and',
    )
    expect(report.runs.filter((r) => r.corpus.id === 'kb-2').map((r) => r.run)).toEqual([
      'не стал покупать квартиру в',
      'стал покупать квартиру в ипотеку',
    ])
    // Without the exemption, the asked question is three shared runs.
    expect(heldOutTextGuard(heldOut).scan(chunks[4]!)).toHaveLength(3)

    await expect(guard.scanCorpus([chunks[0]!, chunks[0]!])).rejects.toThrow(/listed twice/)
    expect(() => heldOutTextGuard(heldOut, { words: 0 })).toThrow(ValidationError)
    expect(() => heldOutTextGuard([])).toThrow(/no held-out text/)
  })

  it('refuses a candidate whose knowledge carries a held-out answer, and one the champion’s own copy would match', () => {
    expect(calibrations).toHaveLength(2)
    const judges = calibrations.map((c) => c.judge!)
    const guard = heldOutTextGuard(ITEMS.map((id, i) => ({ id, text: reference(i) })))
    /** The leak check's value per item: 0 when what the candidate carries shares a run with the item's real answer. */
    const absent = (knowledge: string[]) => {
      const leaked = new Set(
        knowledge
          .flatMap((text, k) => guard.scan({ id: `chunk-${k}`, text }))
          .flatMap((r) => r.heldOut.map((s) => s.id)),
      )
      return (item: string) => (leaked.has(item) ? 0 : 1)
    }
    const champion = (i: number) => [0.5, 0.75][i % 2]!
    const lift = (i: number) => (i % 6 === 5 ? 0 : 0.25)
    const rows = (
      candidate: string,
      score: (i: number) => number,
      leakCheck?: (item: string) => number,
    ): MeasurementRow[] =>
      ITEMS.flatMap((item, i) => {
        return [
          ...judges.map((judgeId) =>
            row({
              run: `run-${candidate}`,
              candidate,
              item,
              split: 'test',
              stage: 'answer',
              metric: 'matches_reference',
              value: score(i),
              judge: judgeId,
            }),
          ),
          ...(leakCheck === undefined
            ? []
            : [
                row({
                  run: `run-${candidate}`,
                  candidate,
                  item,
                  split: 'test',
                  stage: 'answer',
                  metric: 'held_out_text_absent',
                  value: leakCheck(item),
                  judge: null,
                }),
              ]),
        ]
      })
    const clean = absent(['Talk about money with a planner you pay by the hour.'])
    const ledger = [
      ...rows('agent-v1', champion, clean),
      ...rows('agent-v2', (i) => champion(i) + lift(i), clean),
      // The same answers, but the knowledge base was built with q07's real answer in it.
      ...rows(
        'agent-v2-kb',
        (i) => champion(i) + lift(i),
        absent([`Notes from the archive: ${reference(6)} Then we moved on.`]),
      ),
      // The champion's configuration run again: judge noise in both directions.
      ...rows('agent-v1-copy', (i) => champion(i) + (i % 6 === 1 ? 0.25 : i % 6 === 4 ? -0.25 : 0)),
      // The champion's configuration run again on a day the judges scored everything higher.
      ...rows('agent-v1-drifted', (i) => champion(i) + (i % 3 === 0 ? 0 : 0.25)),
      ...rows('silent', () => 0),
      ...rows('confident-stranger', () => 0.25),
    ]
    const settings: KeepRuleSettings = {
      path: 'person-answer',
      target: { stage: 'answer', metric: 'matches_reference' },
      champion: 'agent-v1',
      candidate: 'agent-v2',
      calibrations,
      hardFloors: [{ stage: 'answer', metric: 'held_out_text_absent', floor: 1 }],
      nullCopy: 'agent-v1-copy',
      seed: 7,
    }

    const kept = decideKeep(registry, ledger, settings)
    expect(kept.reasons).toEqual([])
    expect(kept.keep).toBe(true)
    expect(kept.wins).toBe(2)
    expect(kept.nullCopy).toMatchObject({
      candidate: 'agent-v1-copy',
      measured: true,
      kept: false,
      wins: 0,
      held: true,
    })
    expect(kept.hardFloors).toEqual([
      expect.objectContaining({
        metric: 'held_out_text_absent',
        breached: [],
        items: 24,
        held: true,
      }),
    ])

    // A better score does not outvote one held-out answer in the knowledge base.
    const leaked = decideKeep(registry, ledger, { ...settings, candidate: 'agent-v2-kb' })
    expect(leaked.wins).toBe(2)
    expect(leaked.reasons).toEqual([
      'hard floor answer.held_out_text_absent on test: the candidate breached 1 on 1 items where every champion trial held it (q07)',
    ])

    // When the rule keeps the champion's own copy, it cannot tell this change from noise either.
    const drifted = decideKeep(registry, ledger, { ...settings, nullCopy: 'agent-v1-drifted' })
    expect(drifted.keep).toBe(false)
    expect(drifted.nullCopy).toMatchObject({ measured: true, kept: true, wins: 2, held: false })
    expect(drifted.reasons).toEqual([
      "null copy 'agent-v1-drifted': the rule keeps the champion's own copy on answer.matches_reference (2 of 2 judges saw a gain), so it cannot tell this change from noise",
    ])

    // A copy not run on every item proves nothing, and refuses.
    const partial = [...ledger.filter((r) => r.candidate !== 'agent-v1-copy' || r.item !== 'q24')]
    const unmeasured = decideKeep(registry, partial, settings)
    expect(unmeasured.nullCopy).toMatchObject({ measured: false, kept: false, held: false })
    expect(unmeasured.reasons).toEqual([
      expect.stringMatching(
        /^null copy 'agent-v1-copy': not paired with the champion on every answer\.matches_reference item under every counted grader \(answer\.matches_reference \(judge-a-2026-12-01\): the candidate was not measured on 1 of the 24 items the champion was; /,
      ),
    ])
    expect(() => decideKeep(registry, ledger, { ...settings, nullCopy: 'agent-v1' })).toThrow(
      /nullCopy names the copy of the champion/,
    )
  })
})
