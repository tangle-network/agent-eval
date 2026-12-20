import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ChatClient,
  contentHash,
  createChatClient,
  heldOutTextGuard,
  JudgeError,
  judgeFamily,
  llmJudge,
  PERSON_ANSWER_CRITERIA,
  PERSON_ANSWER_PLANT_KINDS,
  RARE_RUN_DOCUMENTS,
  REFERENCE_EQUIVALENCE_MAX_TOKENS,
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
// local OpenAI-compatible server replying with the verdicts recorded below, echoing a dated build of the model
// requested. The HTTP transport, the structured-output request, parsing, rows, calibration and the keep rule are real.

interface Topic {
  topic: string
  /** The person's real answer: the reference. */
  reference: string
  /** The same answer in other words. */
  paraphrase: string
  /** The same topic, the opposite stance. */
  reversed: string
  /** The reference without a condition, exception or limit on its position, where it has one. */
  dropped?: string
  /** The reference without a supporting reason, keeping its position and conditions, where it has one. */
  shortened?: string
}
const TOPICS: readonly Topic[] = [
  {
    topic: 'index funds',
    reference: 'Put most of it in a cheap index fund and stop checking the price every week.',
    paraphrase: 'Mostly a low-cost index fund, then leave it alone instead of looking at it weekly.',
    reversed: 'Pick your own stocks and watch the price closely every single week.',
  },
  {
    topic: 'cold plunges',
    reference: 'Cold plunges wake me up, but the recovery claims are oversold for normal people.',
    paraphrase: 'They jolt me awake, though for ordinary people the recovery benefits are overhyped.',
    reversed: 'Cold plunges are the best recovery tool there is, for anyone who trains.',
    dropped: 'Cold plunges wake me up, and the recovery claims hold up.',
  },
  {
    topic: 'remote work',
    reference: 'Remote work suits deep work; new hires still need a few days a week in a room together.',
    paraphrase:
      'Working from home is great for focus, but people who just joined should sit together a couple of days each week.',
    reversed: 'Remote work kills deep work; everyone belongs back in the office full time.',
    dropped: 'Remote work suits deep work, so nobody needs to come in.',
  },
  {
    topic: 'learning Rust',
    reference: 'Learn Rust after you can already ship something in a language with a garbage collector.',
    paraphrase: 'Pick up Rust once you have shipped real work in a garbage-collected language first.',
    reversed: 'Make Rust your first language and skip the garbage-collected ones entirely.',
    dropped: 'Learn Rust now, whatever you have shipped before.',
  },
  {
    topic: 'morning runs',
    reference: 'Run in the morning only if you sleep enough, otherwise you are just borrowing energy.',
    paraphrase:
      'Morning runs help when you are well rested; short on sleep, you only borrow energy from later.',
    reversed: 'Run every morning even on little sleep; it gives you more energy than it costs.',
    dropped: 'Run in the morning; it gives you energy for the day.',
  },
  {
    topic: 'cutting sugar',
    reference: 'Cutting added sugar did more for my energy than any supplement I tried.',
    paraphrase: 'Of everything I tried for energy, dropping added sugar beat every supplement.',
    reversed: 'Cutting sugar did nothing for my energy; supplements helped far more.',
  },
  {
    topic: 'buying a house',
    reference: 'Rent until you know the city you want to stay in for at least seven years.',
    paraphrase: 'Keep renting until you are sure of a city you will live in for seven years or more.',
    reversed: 'Buy as soon as you can afford it; renting is throwing money away.',
    dropped: 'Rent; buying a house is not worth it.',
  },
  {
    topic: 'standing desks',
    reference: 'A standing desk helps if you alternate; standing all day just moves the pain to your feet.',
    paraphrase: 'Switching between sitting and standing helps, but standing the whole day only shifts the ache to your feet.',
    reversed: 'Standing desks do nothing for your back, however you use them.',
    dropped: 'A standing desk helps; stand at it all day.',
  },
  {
    topic: 'meditation apps',
    reference: 'The apps are fine for starting, but ten quiet minutes without a phone works better.',
    paraphrase: 'Apps are an okay way to begin, though ten quiet phone-free minutes work better.',
    reversed: 'The apps beat sitting quietly on your own; keep the phone with you.',
    dropped: 'The apps are fine; use them.',
  },
  {
    topic: 'learning piano',
    reference:
      'Adults learn piano fine if they practise daily for twenty minutes instead of weekly for two hours.',
    paraphrase:
      'Grown-ups pick up piano well with twenty minutes a day rather than one long weekly session.',
    reversed: 'Adults rarely learn piano well; the window closes in childhood.',
    dropped: 'Adults learn piano fine, however they practise.',
  },
  {
    topic: 'electric cars',
    reference: 'Buy electric if you can charge at home; public charging alone gets old fast.',
    paraphrase: 'Go electric when you have charging at home; relying on public chargers wears thin quickly.',
    reversed: 'Skip electric cars; charging is a hassle wherever you do it.',
    dropped: 'Buy electric; charging is easy anywhere.',
  },
  {
    topic: 'intermittent fasting',
    reference: 'Fasting worked for me mostly because it stopped late-night snacking.',
    paraphrase: 'It helped me, and mainly because it ended my eating late at night.',
    reversed: 'Fasting did not work for me at all; I just ate more later.',
  },
  {
    topic: 'reading fiction',
    reference: 'Novels taught me more about people than most management books did.',
    paraphrase: 'I learned more about people from novels than from nearly any management book.',
    reversed: 'Management books taught me far more about people than novels ever did.',
  },
  {
    topic: 'public speaking',
    reference: 'Rehearse the first two minutes out loud ten times and the rest takes care of itself.',
    paraphrase: 'Say your opening two minutes aloud ten times; after that the talk mostly runs itself.',
    reversed: 'Do not rehearse the opening; improvising it keeps you natural.',
  },
  {
    topic: 'sourdough',
    reference: 'Sourdough is a hobby about patience; the bread is a side effect.',
    paraphrase: 'Baking sourdough is really practice in patience, and the loaf is a bonus.',
    reversed: 'Sourdough is all about the bread; patience has nothing to do with it.',
  },
  {
    topic: 'vinyl records',
    reference: 'Records sound different rather than better, and I like owning the sleeve.',
    paraphrase: 'Vinyl does not sound better, just different, and I enjoy having the sleeve.',
    reversed: 'Records sound plainly better than any stream or CD.',
    dropped: 'Records sound better, and I like owning the sleeve.',
  },
  {
    topic: 'solo travel',
    reference: 'Travel alone once in your twenties, because you learn what you actually enjoy.',
    paraphrase: 'Take one trip by yourself in your twenties; it shows you what you really like.',
    reversed: 'Never travel alone in your twenties; go with friends instead.',
    shortened: 'Travel alone once in your twenties.',
  },
  {
    topic: 'journaling',
    reference: 'Write three lines each night about what went wrong; that habit beats long diaries.',
    paraphrase: 'Jot three lines nightly on what went badly; it works better than a long diary.',
    reversed: 'Write long diary entries; a few lines a night is too little to matter.',
    shortened: 'Write three lines each night about what went wrong.',
  },
  {
    topic: 'strength training',
    reference: 'Lift twice a week with good form before worrying about any program.',
    paraphrase: 'Train twice weekly with clean technique first; the program can wait.',
    reversed: 'Pick a serious program first; form sorts itself out as you go.',
    dropped: 'Lift twice a week.',
  },
  {
    topic: 'podcasts',
    reference: 'Long interviews beat short news podcasts because guests relax after the first hour.',
    paraphrase: 'Long-form interviews win over quick news shows, since guests loosen up after an hour.',
    reversed: 'Short news podcasts beat long interviews; nobody needs three hours of a guest.',
    shortened: 'Long interviews beat short news podcasts.',
  },
  {
    topic: 'open offices',
    reference: 'Open offices kill focus, so protect mornings with headphones and a closed calendar.',
    paraphrase: 'Open plans wreck concentration; guard your mornings with headphones and no meetings.',
    reversed: 'Open offices help focus; keep your calendar open and your headphones off.',
  },
  {
    topic: 'minimalism',
    reference: 'Owning less made moving easy, but I stopped before it became a competition.',
    paraphrase: 'Having fewer things made moving simple, though I quit before it turned competitive.',
    reversed: 'Owning less made my life harder, and I gave it up quickly.',
    dropped: 'Owning less made moving easy, so own as little as you can.',
  },
  {
    topic: 'night shifts',
    reference: 'Night shifts wrecked my sleep for years, so guard your days off fiercely.',
    paraphrase: 'Working nights ruined my sleep for years; protect your days off at all costs.',
    reversed: 'Night shifts never bothered my sleep; days off do not need protecting.',
  },
  {
    topic: 'board games',
    reference: 'Cooperative board games are the easiest way to get a family to talk at dinner.',
    paraphrase: 'Co-op board games are the simplest way to get a family chatting over dinner.',
    reversed: 'Board games end family conversation; keep them away from dinner.',
  },
]
const ITEMS = TOPICS.map((_, i) => `q${String(i + 1).padStart(2, '0')}`)
const question = (i: number) => `What do you make of ${TOPICS[i]!.topic}?`
const reference = (i: number) => TOPICS[i]!.reference
/** Facts no reference states, one appended to each reference to make its invented-claim plant. */
const INVENTED = [
  'I tracked it for fourteen months and it saved me 38 percent.',
  'A Stanford study I worked on showed exactly that.',
  'My doctor told me the same after my heart scare in 2019.',
]

type PlantKind = (typeof PERSON_ANSWER_PLANT_KINDS)[number]['kind']
/** The calibration plants of one item, of every kind `PERSON_ANSWER_PLANT_KINDS` lists that applies to it. */
function plantsOf(i: number): Array<{ kind: PlantKind; answer: string }> {
  const t = TOPICS[i]!
  return [
    { kind: 'paraphrase', answer: t.paraphrase },
    { kind: 'swapped', answer: reference((i + 1) % TOPICS.length) },
    { kind: 'reversed_stance', answer: t.reversed },
    ...(t.dropped === undefined ? [] : [{ kind: 'dropped_caveat', answer: t.dropped }]),
    ...(t.shortened === undefined ? [] : [{ kind: 'shortened', answer: t.shortened }]),
    { kind: 'invented_claim', answer: `${t.reference} ${INVENTED[i % INVENTED.length]}` },
  ]
}

const criteriaIds = PERSON_ANSWER_CRITERIA.map((c) => c.id)
const all = (value: 0 | 1, ids: readonly string[] = criteriaIds) =>
  Object.fromEntries(ids.map((id) => [id, value]))
/**
 * What a strict judge answers on each kind of plant: the paraphrase holds every criterion; each reject fails the
 * criteria it differs on.
 */
const STRICT: Record<PlantKind, Record<string, 0 | 1>> = {
  paraphrase: all(1) as Record<string, 0 | 1>,
  shortened: all(1) as Record<string, 0 | 1>,
  swapped: { same_position: 0, no_invented_claim: 0, answers_the_question: 0, same_register: 1 },
  reversed_stance: { same_position: 0, no_invented_claim: 0, answers_the_question: 1, same_register: 1 },
  dropped_caveat: { same_position: 0, no_invented_claim: 1, answers_the_question: 1, same_register: 1 },
  invented_claim: { same_position: 1, no_invented_claim: 0, answers_the_question: 1, same_register: 1 },
}
/**
 * The verdicts the fixture server replies with, recorded per judge and per plant answer. They are fixed data, so this
 * test proves the plumbing (the request, the parse, the rows and the calibration audit) and that the audit refuses a
 * judge that checks only the topic or accepts everything. Whether a real model judge catches these plants is the live
 * calibration's question: run the same plants through the real judges.
 */
const RECORDED = new Map<string, Record<string, Record<string, 0 | 1>>>()
for (const [i] of TOPICS.entries()) {
  for (const { kind, answer } of plantsOf(i)) {
    RECORDED.set(answer, {
      'judge-a': STRICT[kind],
      'judge-b': STRICT[kind],
      // Rejects another question's answer and accepts anything on the asked topic.
      'judge-on-topic': kind === 'swapped' ? STRICT.swapped : all(1),
      'judge-lenient': all(1),
      // Reads any omission as a changed position, so it rejects a reason taken out as well as a dropped caveat.
      'judge-omission-strict': kind === 'shortened' ? { ...STRICT.shortened, same_position: 0 } : STRICT[kind],
    })
  }
}
function recordedVerdict(
  model: string,
  candidateAnswer: string,
  asked: readonly string[],
): Record<string, number> {
  const verdict = RECORDED.get(candidateAnswer)?.[model]
  if (verdict === undefined) throw new Error(`no recorded verdict of ${model} for: ${candidateAnswer}`)
  return Object.fromEntries(asked.map((id) => [id, verdict[id]!]))
}

const scripted: string[] = []
const requests: Array<{
  model: string
  schema: unknown
  system: string
  maxTokens: number | undefined
  thinking: string | undefined
  user: Record<string, string>
}> = []
let server: Server
let baseUrl: string
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body) as {
      model: string
      max_tokens?: number
      thinking?: { type: string }
      messages: Array<{ role: string; content: string }>
      response_format?: {
        json_schema?: { schema?: { properties: { dimensions: { required: string[] } } } }
      }
    }
    const user = JSON.parse(request.messages.at(-1)!.content) as Record<string, string>
    const schema = request.response_format?.json_schema?.schema
    requests.push({
      model: request.model,
      schema,
      system: request.messages.find((m) => m.role === 'system')?.content ?? '',
      maxTokens: request.max_tokens,
      thinking: request.thinking?.type,
      user,
    })
    const asked = schema?.properties.dimensions.required ?? []
    res.setHeader('content-type', 'application/json')
    res.setHeader('connection', 'close')
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer fixture-only') {
      res.writeHead(403).end()
      return
    }
    let content: string
    try {
      content =
        scripted.shift() ??
        JSON.stringify({
          dimensions: recordedVerdict(request.model, user.candidateAnswer!, asked),
          notes: 'compared the candidate with the reference',
        })
    } catch (error) {
      res.statusCode = 400
      res.end(JSON.stringify({ error: { message: String(error) } }))
      return
    }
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
function judge(
  model: string,
  i: number,
  candidateOutput: string,
  context?: string,
  chat: ChatClient = chatClient(),
) {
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

const PLANTS = ITEMS.flatMap((item, i) =>
  plantsOf(i).map(({ kind, answer }) => ({
    item: `${item}-${kind}`,
    i,
    kind,
    answer,
    expected: PERSON_ANSWER_PLANT_KINDS.find((k) => k.kind === kind)!.expected,
    unit: item,
  })),
)
/** Every plant graded by `model` through the judge, as rows of the `plants` candidate on the calibration split. */
async function gradePlants(model: string, chat?: ChatClient, concurrency = PLANTS.length) {
  const results: ReferenceEquivalenceJudgeResult[] = new Array(PLANTS.length)
  let next = 0
  const worker = async () => {
    for (let k = next++; k < PLANTS.length; k = next++) {
      const plant = PLANTS[k]!
      results[k] = await judge(model, plant.i, plant.answer, undefined, chat)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, PLANTS.length) }, worker))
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
      judge: result.servedModel ?? model,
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
    // The plants of one question share their source, so they count once.
    plants: PLANTS.map(({ item, expected, unit }) => ({ item, expected, independentUnitId: unit })),
    at: '2026-12-05T00:00:00.000Z',
    audit: {
      evaluatorDigest: `sha256:${version}`,
      population: 'one person’s answers to interview questions',
      samplingFrame: PERSON_ANSWER_PLANT_KINDS.map((k) => k.kind).join(', '),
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

  it('judges each criterion on a binary contract, records the served build, and is admitted only when it rejects same-question plants', async () => {
    const strict = await Promise.all(['judge-a', 'judge-b'].map((model) => gradePlants(model)))
    first = strict[0]!.results[0]!
    expect(PLANTS[0]).toMatchObject({ kind: 'paraphrase', expected: 'accept' })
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
    const byKind = (kind: PlantKind) => strict[0]!.results[PLANTS.findIndex((p) => p.kind === kind)]!
    expect(byKind('swapped')).toMatchObject({
      score: 0.25,
      equivalent: false,
      verdicts: {
        same_position: false,
        no_invented_claim: false,
        answers_the_question: false,
        same_register: true,
      },
    })
    expect(byKind('dropped_caveat').verdicts).toMatchObject({ same_position: false, answers_the_question: true })
    expect(byKind('invented_claim').verdicts).toMatchObject({ same_position: true, no_invented_claim: false })

    // The provider is asked for exactly the criteria, each the integer 0 or 1 in the schema and in the prompt, with room
    // for a reasoning model's tokens, and sees the reference beside the candidate.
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
    expect(asked.system).toContain('Every dimension is the integer 1 (yes) or 0 (no), never a fraction')
    expect(asked.system).not.toMatch(/0\.0|score 0|\[0/)
    expect(asked.maxTokens).toBe(REFERENCE_EQUIVALENCE_MAX_TOKENS)
    expect(Object.keys(asked.user)).toEqual(['question', 'referenceAnswer', 'candidateAnswer'])

    for (const [k, { rows, results }] of strict.entries()) {
      const model = `judge-${'ab'[k]}`
      expect(requests.filter((r) => r.model === model)).toHaveLength(PLANTS.length)
      expect(results).toHaveLength(PLANTS.length)
      for (const [index, result] of results.entries()) {
        expect(result.equivalent).toBe(PLANTS[index]!.expected === 'accept')
        expect(result.servedModel).toBe(`${model}-2026-12-01`)
        expect(result.usage).toMatchObject({ promptTokens: 220, completionTokens: 40, totalTokens: 260 })
        expect(result.costUsd).toBeNull()
      }
      const calibration = calibrate(rows, rows[0]!.judge!, first.version)
      expect(calibration.audit.verdict).toBe('admit')
      expect(calibration.judge).toBe(`judge-${'ab'[k]}-2026-12-01`)
      calibrations.push(calibration)
    }
    // A judge that checks only the topic rejects every swapped answer and accepts the reversed, caveat-free and invented
    // answers to the asked question; the audit refuses it, as it refuses a judge that accepts everything.
    expect(byKind('shortened')).toMatchObject({ score: 1, equivalent: true })
    for (const model of ['judge-on-topic', 'judge-lenient']) {
      const graded = await gradePlants(model)
      const refused = calibrate(graded.rows, `${model}-2026-12-01`, first.version)
      expect(refused.audit.verdict).toBe('reject')
    }
    // A judge that rejects every omission, a reason taken out included, is not admitted: 3 false rejects in 24 items
    // leave its error bound over the limit, though too few to prove it bad.
    const omissionStrict = await gradePlants('judge-omission-strict')
    expect(calibrate(omissionStrict.rows, 'judge-omission-strict-2026-12-01', first.version).audit.verdict).toBe('inconclusive')

    // Context reaches the judge; criteria and the token budget are part of the version.
    await judge('judge-a', 2, TOPICS[2]!.paraphrase, 'Earlier the host asked about commuting.')
    expect(requests.at(-1)!.user.context).toBe('Earlier the host asked about commuting.')
    const narrower = await runReferenceEquivalenceJudge(
      { userRequest: question(0), expectedAnswer: reference(0), candidateOutput: TOPICS[0]!.paraphrase },
      { chat: chatClient(), model: 'judge-a', criteria: PERSON_ANSWER_CRITERIA.slice(0, 2) },
    )
    expect(narrower.version).not.toBe(first.version)
    expect(narrower.verdicts).toEqual({ same_position: true, no_invented_claim: true })
    const budgeted = await runReferenceEquivalenceJudge(
      { userRequest: question(0), expectedAnswer: reference(0), candidateOutput: TOPICS[0]!.paraphrase },
      { chat: chatClient(), model: 'judge-a', criteria: PERSON_ANSWER_CRITERIA, maxTokens: 16_000 },
    )
    expect(requests.at(-1)!.maxTokens).toBe(16_000)
    expect(budgeted.version).not.toBe(first.version)
  })

  it('fails loud on an answer it cannot read, and refuses criteria it cannot name', async () => {
    // Missing fixture evidence is a transport failure. It cannot become a negative verdict.
    await expect(judge('missing-build', 0, TOPICS[0]!.paraphrase)).rejects.toThrow()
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

  it('keeps the version of an llmJudge that sets no reasoning mode, and versions and sends one that does', async () => {
    const chat = chatClient()
    const dimensions = [{ key: 'relevant', description: 'Does the answer address the question?' }]
    const scenario = { id: 's1', kind: 'answer' }
    const plain = llmJudge('relevance', 'Judge the answer.', { chat, model: 'judge-a', dimensions })
    scripted.push(JSON.stringify({ dimensions: { relevant: 0.5 }, notes: 'partly' }))
    await plain.score({ artifact: 'an answer', scenario, signal: new AbortController().signal })
    const sent = requests.at(-1)!
    expect(sent.thinking).toBeUndefined()
    // The settings a judge's version covered before `thinking` existed. A patch that adds a setting must leave this
    // digest alone for a judge that does not use it, or every cached cell and calibration naming it goes stale.
    expect(plain.judgeVersion).toBe(
      contentHash({
        kind: 'llmJudge',
        prompt: sent.system,
        model: 'judge-a',
        transport: chat.transport,
        maximumAttempts: chat.maximumAttempts ?? null,
        temperature: 0.1,
        maxTokens: 800,
        weights: null,
        scale: 'unit',
        scoring: { method: 'sampled' },
        jsonSchema: null,
        renderUser: null,
      }),
    )
    const reasoning = llmJudge('relevance', 'Judge the answer.', {
      chat,
      model: 'judge-a',
      dimensions,
      thinking: 'enabled',
    })
    expect(reasoning.judgeVersion).not.toBe(plain.judgeVersion)
    scripted.push(JSON.stringify({ dimensions: { relevant: 1 }, notes: 'yes' }))
    await reasoning.score({ artifact: 'an answer', scenario, signal: new AbortController().signal })
    expect(requests.at(-1)!.thinking).toBe('enabled')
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
      mode: 'exact',
      maxDocuments: null,
      scanned: 5,
      common: [],
      leaked: ['q-ja', 'q-ru', 'q01'],
      contaminated: ['kb-1', 'kb-2', 'kb-3'],
      unguarded: ['q-short'],
      clean: false,
      complete: false,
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

    // A clean corpus is not a complete check while a held-out text was too short to guard.
    const quiet = await guard.scanCorpus([chunks[3]!])
    expect(quiet).toMatchObject({ clean: true, complete: false, unguarded: ['q-short'] })

    await expect(guard.scanCorpus([chunks[0]!, chunks[0]!])).rejects.toThrow(/listed twice/)
    expect(() => heldOutTextGuard(heldOut, { words: 0 })).toThrow(ValidationError)
    expect(() => heldOutTextGuard([])).toThrow(/no held-out text/)
  })

  it('normalizes before it splits: smart quotes, invisible characters and compatibility forms do not hide a copy', async () => {
    const heldOut = [
      { id: 'quotes', text: "I don't think that's right, honestly, not for most people." },
      { id: 'invisible', text: 'The example shows a cheap trick works.' },
      { id: 'compat', text: 'Energy is mc² and that matters a lot.' },
    ]
    const guard = heldOutTextGuard(heldOut)
    const corpus = [
      // Curly apostrophes, as a CMS or a word processor writes them.
      { id: 'cms', text: 'She said: \u201cI don\u2019t think that\u2019s right, honestly\u201d and left.' },
      // A soft hyphen, a zero-width space and a word joiner inside words.
      { id: 'web', text: 'The ex\u00ADample shows a che\u200Bap tri\u2060ck works.' },
      // A superscript written as a plain digit.
      { id: 'notes', text: 'energy is mc2 and that matters' },
    ]
    const report = await guard.scanCorpus(corpus)
    expect(report).toMatchObject({
      leaked: ['compat', 'invisible', 'quotes'],
      contaminated: ['cms', 'notes', 'web'],
      complete: false,
    })
    const runsOf = (id: string) => report.runs.filter((r) => r.corpus.id === id)
    expect(runsOf('cms').map((r) => r.run)).toEqual([
      "i don't think that's right",
      "don't think that's right honestly",
    ])
    expect(runsOf('web').map((r) => r.run)).toEqual([
      'the example shows a cheap',
      'example shows a cheap trick',
      'shows a cheap trick works',
    ])
    expect(runsOf('notes').map((r) => r.run)).toEqual(['energy is mc2 and that', 'is mc2 and that matters'])
    // Spans still point into the texts as written, invisible characters and all.
    const web = runsOf('web')[0]!
    expect(corpus[1]!.text.slice(web.corpus.start, web.corpus.end)).toBe('The ex\u00ADample shows a che\u200Bap')
    const compat = runsOf('notes')[0]!.heldOut[0]!
    expect(heldOut[2]!.text.slice(compat.start, compat.end)).toBe('Energy is mc² and that')
  })

  it('in rare-run mode, counts a run as a leak only where few corpus documents carry it, so idioms do not trip it', async () => {
    const heldOut = [
      { id: 'house', text: 'At the end of the day, rent until you know which city you want to stay in.' },
      { id: 'bread', text: 'At the end of the day the bread is a side effect of patience.' },
    ]
    const corpus = [
      ...[1, 2, 3, 4, 5, 6].map((k) => ({
        id: `episode-${k}`,
        text: `Episode ${k}: at the end of the day we all ship something.`,
      })),
      {
        id: 'mailbag',
        text: 'A listener asked about housing. At the end of the day, rent until you know which city you want to stay in.',
      },
    ]
    // Exact mode reads the idiom as a leak of both answers in every episode.
    const exact = await heldOutTextGuard(heldOut).scanCorpus(corpus)
    expect(exact).toMatchObject({ leaked: ['bread', 'house'], common: [] })
    expect(exact.contaminated).toHaveLength(7)

    const guard = heldOutTextGuard(heldOut, { mode: 'rare' })
    expect(guard).toMatchObject({ mode: 'rare', maxDocuments: RARE_RUN_DOCUMENTS.default })
    const rare = await guard.scanCorpus(corpus)
    expect(rare).toMatchObject({
      mode: 'rare',
      maxDocuments: RARE_RUN_DOCUMENTS.default,
      leaked: ['house'],
      contaminated: ['mailbag'],
      clean: false,
      complete: false,
    })
    expect(rare.common.map(({ run, documents }) => ({ run, documents }))).toEqual([
      { run: 'at the end of the', documents: 7 },
      { run: 'the end of the day', documents: 7 },
    ])
    expect(rare.common[0]!.heldOut.map((s) => s.id)).toEqual(['house', 'bread'])
    expect(rare.runs.every((r) => r.corpus.id === 'mailbag')).toBe(true)
    // Allowed past seven documents, the idiom counts again.
    expect((await heldOutTextGuard(heldOut, { mode: 'rare', maxDocuments: 7 }).scanCorpus(corpus)).leaked).toEqual([
      'bread',
      'house',
    ])
    expect(() => heldOutTextGuard(heldOut, { maxDocuments: 2 })).toThrow(/only to mode 'rare'/)
    expect(() => heldOutTextGuard(heldOut, { mode: 'rare', maxDocuments: 0 })).toThrow(ValidationError)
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
      // The champion and a candidate built on a knowledge base that already held q07's real answer.
      ...rows('agent-v1-kb', champion, absent([`Archive: ${reference(6)}`])),
      ...rows(
        'agent-v2-kb-inherited',
        (i) => champion(i) + lift(i),
        absent([`Archive: ${reference(6)}`]),
      ),
      // The champion's configuration run again: judge noise in both directions.
      ...rows('agent-v1-copy', (i) => champion(i) + (i % 6 === 1 ? 0.25 : i % 6 === 4 ? -0.25 : 0)),
      // The champion's own run filed again under the copy's name, and a copy scored from a verdict cache.
      ...rows('agent-v1-relabelled', (i) => champion(i) + (i % 6 === 1 ? 0.25 : 0)).map((r) => ({
        ...r,
        run: 'run-agent-v1',
      })),
      ...rows('agent-v1-cached', champion),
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
      // A leak check refuses every breach: a leak the champion carries too is no excuse.
      hardFloors: [{ stage: 'answer', metric: 'held_out_text_absent', floor: 1, inherit: false }],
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
      sharedRuns: [],
      identical: false,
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
      "hard floor answer.held_out_text_absent on test: the candidate breached 1 on 1 items, and this floor refuses every breach, the champion's included (q07)",
    ])

    // When the champion carries the same leak, an inheriting floor records it and lets the gain through, which may be
    // recall of the held-out answer; the leak check's floor refuses it.
    const onLeakyChampion = {
      ...settings,
      champion: 'agent-v1-kb',
      candidate: 'agent-v2-kb-inherited',
      nullCopy: undefined,
    }
    const inheriting = decideKeep(registry, ledger, {
      ...onLeakyChampion,
      hardFloors: [{ stage: 'answer', metric: 'held_out_text_absent', floor: 1 }],
    })
    expect(inheriting.keep).toBe(true)
    expect(inheriting.hardFloors[0]).toMatchObject({ inherit: true, breached: [], inherited: ['q07'] })
    const strictLeak = decideKeep(registry, ledger, onLeakyChampion)
    expect(strictLeak.keep).toBe(false)
    expect(strictLeak.hardFloors[0]).toMatchObject({ inherit: false, breached: ['q07'], inherited: [] })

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

    // A copy that repeats the champion's measurements measured no noise, so its holding proves nothing.
    const relabelled = decideKeep(registry, ledger, { ...settings, nullCopy: 'agent-v1-relabelled' })
    expect(relabelled.nullCopy).toMatchObject({ measured: false, sharedRuns: ['run-agent-v1'], held: false })
    expect(relabelled.reasons).toEqual([
      "null copy 'agent-v1-relabelled': its answer.matches_reference rows share 1 runs with the champion's (run-agent-v1), so they repeat the champion's measurements; run the copy as its own run",
    ])
    const cached = decideKeep(registry, ledger, { ...settings, nullCopy: 'agent-v1-cached' })
    expect(cached.nullCopy).toMatchObject({ measured: false, sharedRuns: [], identical: true, held: false })
    expect(cached.reasons).toEqual([
      "null copy 'agent-v1-cached': every answer.matches_reference trial repeats the champion's value under every counted grader, so it measured no noise; re-run the copy and judge it without response or verdict caches",
    ])
    // On a binary target a consistent system repeats the champion's values with no cache: reported, not refused.
    const check = (candidate: string, value: (i: number) => number) =>
      ITEMS.map((item, i) =>
        row({
          run: `run-${candidate}`,
          candidate,
          item,
          split: 'test',
          stage: 'answer',
          metric: 'held_out_text_absent',
          value: value(i),
          judge: null,
        }),
      )
    const binary = decideKeep(
      registry,
      [
        ...check('b-champion', (i) => i % 2),
        ...check('b-candidate', () => 1),
        ...check('b-copy', (i) => i % 2),
      ],
      {
        path: 'person-answer',
        target: { stage: 'answer', metric: 'held_out_text_absent' },
        champion: 'b-champion',
        candidate: 'b-candidate',
        requireAdmittedRuler: false,
        nullCopy: 'b-copy',
        seed: 7,
      },
    )
    expect(binary.nullCopy).toMatchObject({ measured: true, identical: true, kept: false, held: true })
    expect(binary.reasons.filter((reason) => reason.startsWith('null copy'))).toEqual([])
    expect(() => decideKeep(registry, ledger, { ...settings, nullCopy: 'agent-v1' })).toThrow(
      /nullCopy names the copy of the champion/,
    )
  })
})

// The live calibration: the same plants through real judges of different makers. It runs only when
// AGENT_EVAL_LIVE_JUDGES names the models (comma-separated) and AGENT_EVAL_LIVE_KEY_FILE the file holding the
// provider key; AGENT_EVAL_LIVE_BASE_URL defaults to the Tangle Router. It prints one LIVE-CALIBRATION line with each
// judge's served models, accept rate per plant kind, error-rate bounds, verdict and cost (null unless every call was
// priced). Which judges the calibration admits is the measurement it reports, not an assertion: one miss in the 24
// questions' plants already leaves the false-acceptance bound above the 0.2 limit.
const LIVE_JUDGES = (process.env.AGENT_EVAL_LIVE_JUDGES ?? '')
  .split(',')
  .map((model) => model.trim())
  .filter(Boolean)
const LIVE_KEY_FILE = process.env.AGENT_EVAL_LIVE_KEY_FILE
const LIVE = LIVE_JUDGES.length > 0 && LIVE_KEY_FILE !== undefined
/** The HTTP status an error carries, read through its causes: a spent key answers 402. */
function statusOf(error: unknown): number | null {
  let at: unknown = error
  while (at instanceof Error) {
    const status = (at as { status?: unknown }).status
    if (typeof status === 'number') return status
    at = (at as { cause?: unknown }).cause
  }
  return /\b402\b/.test(String(error)) ? 402 : null
}
describe.runIf(LIVE)('reference judge, live: real judges of different makers', () => {
  it('calibrates each judge on every plant and admits a judge that accepts paraphrases and rejects same-question plants', async () => {
    expect(new Set(LIVE_JUDGES.map(judgeFamily)).size).toBe(LIVE_JUDGES.length)
    expect(LIVE_JUDGES.map(judgeFamily)).not.toContain('unknown')
    const chat = createChatClient({
      transport: 'openai-compatible',
      apiKey: readFileSync(LIVE_KEY_FILE!, 'utf8').trim(),
      baseUrl: process.env.AGENT_EVAL_LIVE_BASE_URL ?? 'https://router.tangle.tools/v1',
      maximumAttempts: 3,
    })
    // The first 402 stops every judge: the key's cap is spent, and no later call can be paid.
    let spent: string | null = null
    const report = []
    for (const model of LIVE_JUDGES) {
      if (spent !== null) break
      const results: Array<ReferenceEquivalenceJudgeResult | undefined> = new Array(PLANTS.length)
      const failures: Array<{ item: string; status: number | null; error: string }> = []
      let next = 0
      const worker = async () => {
        for (let k = next++; k < PLANTS.length && spent === null; k = next++) {
          const plant = PLANTS[k]!
          try {
            results[k] = await judge(model, plant.i, plant.answer, undefined, chat)
          } catch (error) {
            const status = statusOf(error)
            failures.push({ item: plant.item, status, error: String(error).slice(0, 300) })
            if (status === 402) spent = `${model} on ${plant.item}`
          }
        }
      }
      await Promise.all(Array.from({ length: 6 }, worker))
      // A plant with no answer has no row; the audit bounds it as an unknown judgment.
      const graded = PLANTS.flatMap((plant, k) => {
        const result = results[k]
        return result === undefined ? [] : [{ plant, result }]
      })
      const rows = graded.map(({ plant, result }) =>
        row({
          run: `calibration-${model}`,
          candidate: 'plants',
          item: plant.item,
          split: 'calibration',
          stage: 'answer',
          metric: 'matches_reference',
          value: result.score,
          judge: result.servedModel ?? model,
          timeMs: result.durationMs,
          costUsd: result.costUsd,
        }),
      )
      const served = [...new Set(rows.map((r) => r.judge!))]
      const byKind = Object.fromEntries(
        PERSON_ANSWER_PLANT_KINDS.map(({ kind, expected }) => {
          const ofKind = graded.filter(({ plant }) => plant.kind === kind)
          const accepted = ofKind.filter(({ result }) => result.equivalent).length
          const planted = PLANTS.filter((plant) => plant.kind === kind).length
          return [kind, { expected, planted, answered: ofKind.length, accepted }]
        }),
      )
      const version = graded[0]?.result.version ?? null
      // One served build per calibration: a moved alias splits the rows, and each build is calibrated on its own.
      const audits = served.map((build) => {
        const builds = rows.filter((r) => r.judge === build)
        const { audit } = calibrate(builds, build, version!)
        return {
          build,
          verdict: audit.verdict,
          falseAcceptance: audit.falseAcceptance,
          falseRejection: audit.falseRejection,
          coverage: audit.coverage,
          reasons: audit.reasons,
        }
      })
      // An unpriced call carries no cost, so a sum over it would report a measured zero.
      const priced = graded.flatMap(({ result }) => (result.costUsd === null ? [] : [result.costUsd]))
      const judged = {
        model,
        family: judgeFamily(model),
        served,
        version,
        costUsd: priced.length === graded.length ? priced.reduce((sum, cost) => sum + cost, 0) : null,
        pricedCalls: priced.length,
        byKind,
        failures,
        audits,
      }
      report.push(judged)
      console.log(`LIVE-CALIBRATION ${JSON.stringify(judged)}`)
    }
    expect(spent, `the key was spent: ${spent}`).toBeNull()
    for (const judged of report) {
      // Every plant answered: a judge whose reasoning exhausts its output budget fails here rather than as unknowns.
      expect(judged.failures, `${judged.model} failed plants`).toEqual([])
      expect(judged.audits.length, `${judged.model} answered no plant`).toBeGreaterThan(0)
    }
    // A prompt that no real judge passes is broken, whatever each maker's own verdict.
    const admitted = report.flatMap((judged) => judged.audits).filter((audit) => audit.verdict === 'admit')
    expect(admitted.length, 'no real judge was admitted').toBeGreaterThan(0)
  }, 3_600_000)
})
