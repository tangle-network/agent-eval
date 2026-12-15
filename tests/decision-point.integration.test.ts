import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openFindingsLedger, parseAnalystFinding } from '../src/analyst/index'
import {
  type DecisionInvocation,
  type DecisionQuestionPolicy,
  decisionPoint,
  decisionQuestionDigest,
} from '../src/systemone'

const PROVIDER_HOLD_TIMEOUT_MS = 30_000

// The only fake is the provider process. Real HTTP, metering, schema and file ledger execute.
const provider = `
import { createServer } from 'node:http'
let calls = 0
let releaseHeld
const server = createServer(async (req, res) => {
  // Close each fixture response so later decisions get a fresh connection.
  res.setHeader('connection', 'close')
  if (req.url === '/calls') return res.end(String(calls))
  if (req.url === '/release-held') { releaseHeld?.(); return res.end('released') }
  calls++
  let body = ''
  for await (const chunk of req) body += chunk
  const request = JSON.parse(body)
  if (request.state.hold) await new Promise(resolve => {
    const fallback = setTimeout(resolve, ${PROVIDER_HOLD_TIMEOUT_MS})
    releaseHeld = () => { clearTimeout(fallback); resolve() }
    console.log('held')
  })
  if (request.state.fail) { res.statusCode = 503; return res.end('unavailable') }
  if (request.state.denied || request.state.throttled || request.state.timeout) {
    res.statusCode = request.state.denied ? 403 : request.state.throttled ? 429 : 504
    return res.end('rate limit reached')
  }
  if (request.state.malformed) { res.statusCode = 200; return res.end('{') }
  const p = request.state.tie ? .5 : request.state.nearTie ? .49996 : .9
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({
    model: request.state.whitespaceModel ? ' ' + request.model + ' ' : request.state.mismatch ? 'other-model' : request.model,
    answers: Object.fromEntries(Object.keys(request.questions).map(name => [name, {
      type: 'choice', choice: 'inspect', confidence: p,
      probabilities: { inspect: p, record: 1 - p },
    }])),
    usage: { input_tokens: 30, output_tokens: 2 },
  }))
})
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
`

let child: ChildProcess
let baseUrl: string
let directory: string
const questions = {
  route: {
    type: 'choice',
    instructions: 'Which reversible triage route?',
    criteria: { inspect: 'Inspect the evidence', record: 'Record only' },
  },
} as const
const identity = { id: 'triage', version: '1', model: 'decision-provider' }
const calibrated: DecisionQuestionPolicy = {
  minimumProbability: 0.8,
  minimumMargin: 0.2,
  options: { inspect: { action: 'act', route: 'inspect' }, record: { action: 'record' } },
  calibration: {
    servedModel: identity.model,
    gold_n: 20,
    agreement: 0.95,
    kappa: 0.9,
    questionDigest: decisionQuestionDigest({
      ...identity,
      servedModel: identity.model,
      name: 'route',
      question: questions.route,
    }),
    evidenceRefs: [{ kind: 'artifact', uri: 'artifact://integration-only/independent-labels' }],
  },
}

function invocation(id: string, state: Record<string, boolean> = {}): DecisionInvocation {
  return {
    runId: 'run',
    invocationId: id,
    consumer: 'integration',
    layer: 'event',
    state,
    at: '2026-10-23T00:00:00Z',
    evidenceRefs: [{ kind: 'event', uri: `event://${id}` }],
    scope: {
      population: [id],
      n: 1,
      window: { from: '2026-10-23T00:00:00Z', to: '2026-10-23T00:00:00Z' },
    },
  }
}

function point(path: string, policy = calibrated, ancillary?: DecisionQuestionPolicy) {
  return decisionPoint({
    ...identity,
    layers: ['event', 'turn'],
    questions: (ancillary ? { ...questions, evidence: questions.route } : questions) as Record<
      string,
      typeof questions.route
    >,
    policy: ancillary ? { route: policy, evidence: ancillary } : { route: policy },
    ledger: openFindingsLedger({ path }),
    evaluator: {
      evaluate: async (request, context) => {
        const response = await fetch(baseUrl, {
          method: 'POST',
          body: JSON.stringify(request),
          signal: context.signal,
        })
        if (!response.ok) {
          const cause = Object.assign(new Error(await response.text()), { status: response.status })
          throw new Error('Provider request failed', { cause })
        }
        return response.json()
      },
      pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
    },
  })
}

function ok<T>(
  result: { succeeded: true; value: T } | { succeeded: false; error: { message: string } },
): T {
  if (!result.succeeded) throw new Error(result.error.message)
  return result.value
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'decision-point-'))
  child = spawn(process.execPath, ['--input-type=module', '-e', provider], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout! })
  const port = await new Promise<string>((resolve, reject) => {
    lines.once('line', resolve)
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`Provider exited ${code}`)))
  })
  baseUrl = `http://127.0.0.1:${port}`
  lines.close()
})
afterAll(async () => {
  child?.kill()
  if (directory) await rm(directory, { recursive: true, force: true })
})

describe('decisionPoint public SDK with HTTP provider and durable findings', () => {
  it.each([
    ['denied', 'evaluation-failed'],
    ['throttled', 'rate-limited'],
    ['timeout', 'timeout'],
    ['malformed', 'unparseable'],
  ])('persists and replays the %s provider outcome', async (failure, expected) => {
    const path = join(directory, `provider-${failure}.jsonl`)
    const input = invocation(failure, { [failure]: true })
    const before = Number(await (await fetch(`${baseUrl}/calls`)).text())
    const first = ok(await point(path).decide(input))
    expect(first.record).toMatchObject({ action: 'escalate', error: expected })
    const replay = ok(await point(path).decide(input))
    expect(replay.replayed).toBe(true)
    expect(replay.record).toEqual(first.record)
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text()) - before).toBe(1)
  })

  it('reserves before inference and replays across restart without spending twice', async () => {
    const path = join(directory, 'replay.jsonl')
    const run = point(path)
    const before = Number(await (await fetch(`${baseUrl}/calls`)).text())
    const values = await Promise.all([
      run.decide(invocation('one')),
      point(path).decide(invocation('one')),
    ])
    const first = values.map(ok).find((value) => value.record !== null)!
    expect(first.record?.action).toBe('act')
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text()) - before).toBe(1)
    expect(parseAnalystFinding(first.finding).succeeded).toBe(true)
    const replay = ok(await point(path).decide(invocation('one')))
    expect(replay.replayed).toBe(true)
    expect(replay.record).toEqual(first.record)
    expect(parseAnalystFinding(replay.finding).succeeded).toBe(true)
    expect(replay.finding).toEqual(first.finding)
    const stopped = new AbortController()
    stopped.abort()
    expect((await run.decide(invocation('one'), { signal: stopped.signal })).succeeded).toBe(false)
    expect((await run.decide(invocation('one', { changed: true }))).succeeded).toBe(false)

    const heldInput = invocation('held', { hold: true })
    const reader = point(path)
    const beforeHeld = Number(await (await fetch(`${baseUrl}/calls`)).text())
    const control = createInterface({ input: child.stdout! })
    const observed = once(control, 'line', {
      signal: AbortSignal.timeout(PROVIDER_HOLD_TIMEOUT_MS),
    })
    const completing = run.decide(heldInput)
    try {
      const [line] = await observed
      expect(line).toBe('held')
      const pending = (
        await Promise.all([reader.decide(heldInput), point(path).decide(heldInput)])
      ).map(ok)
      expect(
        pending.every(
          (value) => value.record === null && value.action === 'escalate' && value.replayed,
        ),
      ).toBe(true)
      expect(pending.every((value) => parseAnalystFinding(value.finding).succeeded)).toBe(true)
      expect(pending[0]!.finding).toEqual(pending[1]!.finding)
      const ledger = ok(await openFindingsLedger({ path }).read())
      expect(
        ledger.findings.find((finding) => finding.finding_id === pending[0]!.finding.finding_id),
      ).toMatchObject({
        run_id: 'run',
        sequence: expect.any(Number),
        entryHash: expect.any(String),
      })
      expect(Number(await (await fetch(`${baseUrl}/calls`)).text()) - beforeHeld).toBe(1)
    } finally {
      try {
        await fetch(`${baseUrl}/release-held`, {
          signal: AbortSignal.timeout(PROVIDER_HOLD_TIMEOUT_MS),
        })
      } finally {
        control.close()
      }
    }
    const completed = ok(await completing)
    const heldReplay = ok(await reader.decide(heldInput))
    expect(parseAnalystFinding(completed.finding).succeeded).toBe(true)
    expect(parseAnalystFinding(heldReplay.finding).succeeded).toBe(true)
    expect(heldReplay.replayed).toBe(true)
    expect(heldReplay.record).toEqual(completed.record)
    expect(heldReplay.finding).toEqual(completed.finding)
    await rm(`${path}.head`)
    expect(await reader.decide(heldInput)).toMatchObject({
      succeeded: false,
      error: { kind: 'unavailable' },
    })
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text()) - beforeHeld).toBe(1)
  })

  it('binds indexed findings to the locked journal and returns independent rows', async () => {
    const path = join(directory, 'indexed.jsonl')
    const moved = path + '.moved'
    const item = ok(await point(path).decide(invocation('indexed')))
    const reader = openFindingsLedger({ path: moved })
    const copy = reader.read()
    for (const ext of ['', '.head']) renameSync(path + ext, moved + ext)
    const result = ok(await copy)
    expect(result.findings).toHaveLength(2)
    const id = item.finding.finding_id
    const [kind, ...tail] = id.split(':')
    expect(ok(await reader.findFirst!('run:' + kind, [tail.join(':')]))).toBeUndefined()
    const row = ok(await reader.findFirst!('run', [id]))!
    row.metadata = {}
    result.findings[1]!.metadata = {}
    expect(ok(await reader.findFirst!('run', [id]))?.metadata).toEqual(item.finding.metadata)
    for (const ext of ['', '.head']) renameSync(moved + ext, path + ext)
    expect(ok(await reader.read()).findings).toHaveLength(0)

    const writer = point(path)
    const input = invocation('indexed')
    const replay = ok(await writer.decide(input))
    expect(replay.replayed).toBe(true)
    const answer = replay.record!.answers.route!
    answer.choice = 'edited'
    answer.probabilities.inspect = 0
    Object.assign(answer.recommendation, { route: 'edited' })
    replay.record!.action = 'record'
    replay.finding.metadata = {}
    expect(ok(await writer.decide(input)).record).toEqual(item.record)
    input.state = { changed: true }
    expect(await writer.decide(input)).toMatchObject({
      succeeded: false,
      error: { kind: 'invalid' },
    })
    input.state = {}
    expect(ok(await writer.decide(input)).record).toEqual(item.record)

    // A valid journal entry can contain metadata that is invalid as a decision.
    const foreign = structuredClone(item.finding)
    foreign.metadata = { decision_point: { ...item.record, answers: { route: answer } } }
    ok(await reader.append('run', [foreign]))
    expect(ok(await reader.read()).findings).toHaveLength(1)
    expect(await point(moved).decide(input)).toMatchObject({
      succeeded: false,
      error: { kind: 'invalid' },
    })

    const bytes = readFileSync(path, 'utf8')
    const changed = bytes.replace('indexed', 'altered')
    expect(changed.indexOf('altered')).toBeGreaterThanOrEqual(0)
    expect(changed.indexOf('altered')).toBeLessThan(bytes.indexOf('\n'))
    writeFileSync(path, changed)
    utimesSync(path, 1, 1)
    expect((await writer.decide(invocation('indexed'))).succeeded).toBe(false)
  })

  it('captures record-only choices without changing routing or requiring auxiliary truth labels', async () => {
    const capture: DecisionQuestionPolicy = {
      recordOnly: true,
      minimumProbability: 1,
      minimumMargin: 1,
      options: { inspect: { action: 'record' }, record: { action: 'record' } },
    }
    const before = Number(await (await fetch(`${baseUrl}/calls`)).text())
    for (const forbidden of [
      { ...capture, calibration: calibrated.calibration },
      {
        ...capture,
        options: {
          inspect: { action: 'act' as const, route: 'inspect' },
          record: { action: 'record' as const },
        },
      },
      {
        ...capture,
        options: {
          inspect: { action: 'escalate' as const },
          record: { action: 'record' as const },
        },
      },
    ])
      expect(() => point(join(directory, 'invalid-capture.jsonl'), calibrated, forbidden)).toThrow(
        /Record-only/,
      )
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text())).toBe(before)
    const run = point(join(directory, 'capture.jsonl'), calibrated, capture)
    const result = ok(await run.decide(invocation('one')))
    expect(result.action).toBe('act')
    expect(result.record!.answers.evidence).toMatchObject({
      reason: 'record-only',
      recommendation: { action: 'record' },
    })
    ok(
      await run.observe({
        runId: 'run',
        invocationId: 'one',
        labels: { route: 'inspect' },
        at: '2026-10-23T01:00:00Z',
        evidenceRefs: [{ kind: 'artifact', uri: 'artifact://integration-only/labels' }],
      }),
    )
    const report = ok(await run.reliability())
    expect(report).toMatchObject({
      decisions: 1,
      labeled: 1,
      missingOutcomes: 0,
      recordOnlyQuestions: ['evidence'],
    })
    expect(Object.keys(report.questions)).toEqual(['route'])
    expect(ok(await run.decide(invocation('failed', { fail: true }))).record).toMatchObject({
      action: 'escalate',
      error: 'evaluation-failed',
    })
    const captureOnly = point(join(directory, 'capture-only.jsonl'), capture)
    expect(ok(await captureOnly.decide(invocation('only'))).action).toBe('record')
    expect(ok(await captureOnly.reliability())).toMatchObject({
      labeled: 0,
      missingOutcomes: 1,
      questions: {},
      recordOnlyQuestions: ['route'],
    })
  })

  it('joins observed outcomes once and reports reliability with missing labels', async () => {
    const run = point(join(directory, 'outcomes.jsonl'))
    ok(await run.decide(invocation('one')))
    const observation = {
      runId: 'run',
      invocationId: 'one',
      labels: { route: 'inspect' },
      at: '2026-10-23T01:00:00Z',
      evidenceRefs: [{ kind: 'artifact' as const, uri: 'artifact://human/one' }],
    }
    expect(ok(await run.observe(observation))).toEqual({ appended: 1, replayed: 0 })
    expect(ok(await run.observe(observation))).toEqual({ appended: 0, replayed: 1 })
    expect((await run.observe({ ...observation, labels: { route: 'record' } })).succeeded).toBe(
      false,
    )
    ok(await run.decide({ ...invocation('two'), layer: 'turn', consumer: 'second-consumer' }))
    const report = ok(await run.reliability())
    expect(report).toMatchObject({ decisions: 2, labeled: 1, missingOutcomes: 1 })
    expect(report.questions.route).toMatchObject({ n: 1, curve: null })
    ok(await run.observe({ ...observation, invocationId: 'two', labels: { route: 'record' } }))
    const curve = ok(await run.reliability()).questions.route!
    expect(curve.n).toBe(2)
    expect(curve.curve?.bins[0]).toMatchObject({ n: 2, evalMean: 0.9, outcomeMean: 0.5 })
  })

  it('records uncalibrated, ambiguous, served-model mismatch and unavailable answers as escalation', async () => {
    for (const [id, state, policy, reason] of [
      ['uncalibrated', {}, { ...calibrated, calibration: undefined }, 'uncalibrated'],
      [
        'changed-labels',
        {},
        { ...calibrated, calibration: { ...calibrated.calibration!, questionDigest: 'stale' } },
        'uncalibrated',
      ],
      ['tie', { tie: true }, calibrated, 'uncertain'],
      ['near-tie', { nearTie: true }, calibrated, 'uncertain'],
      ['mismatch', { mismatch: true }, calibrated, 'model-mismatch'],
    ] as const) {
      const result = ok(
        await point(join(directory, `${id}.jsonl`), policy).decide(invocation(id, state)),
      )
      expect(result.record?.error, JSON.stringify({ id, record: result.record })).toBe(null)
      expect(result.action).toBe('escalate')
      expect(result.record?.answers.route?.reason).toBe(reason)
      const replay = ok(
        await point(join(directory, `${id}.jsonl`), policy).decide(invocation(id, state)),
      )
      expect(replay.record).toEqual(result.record)
    }
    const failed = point(join(directory, 'failure.jsonl'))
    const result = ok(await failed.decide(invocation('failure', { fail: true })))
    expect(result.record).toMatchObject({
      action: 'escalate',
      servedModel: null,
      answers: {},
      error: 'evaluation-failed',
    })
    expect(ok(await failed.reliability())).toMatchObject({
      decisions: 1,
      labeled: 0,
      missingOutcomes: 1,
    })
    expect(
      (
        await failed.observe({
          runId: 'run',
          invocationId: 'failure',
          labels: { route: 'inspect' },
          at: '2026-10-23T01:00:00Z',
          evidenceRefs: [{ kind: 'artifact', uri: 'artifact://label' }],
        })
      ).succeeded,
    ).toBe(false)
  })
})

describe('decisionPoint validation and durable evidence boundaries', () => {
  it('refuses malformed calibration data before a paid provider call', async () => {
    const before = Number(await (await fetch(`${baseUrl}/calls`)).text())
    const valid = calibrated.calibration!
    for (const calibration of [
      null,
      { ...valid, evidenceRefs: { length: 1 } },
      { ...valid, evidenceRefs: [null] },
      { ...valid, evidenceRefs: [] },
      { ...valid, evidenceRefs: undefined },
      { ...valid, evidenceRefs: [{ kind: 'other', uri: 'artifact://label' }] },
      { ...valid, evidenceRefs: [{ kind: 'artifact', uri: '' }] },
      { ...valid, evidenceRefs: [{ kind: 'artifact', uri: 'artifact://label', extra: true }] },
      { ...valid, gold_n: 0 },
      { ...valid, kappa: Number.POSITIVE_INFINITY },
      { ...valid, agreement: Number.NaN },
      { ...valid, servedModel: ' model ' },
      { ...valid, questionDigest: '' },
    ]) {
      expect(() =>
        point(join(directory, 'invalid-calibration.jsonl'), {
          ...calibrated,
          calibration: calibration as NonNullable<DecisionQuestionPolicy['calibration']>,
        }),
      ).toThrow()
    }
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text())).toBe(before)
  })

  it('returns typed invalid outcomes for uncloneable and noncanonical observations', async () => {
    const run = point(join(directory, 'observation-boundary.jsonl'))
    ok(await run.decide(invocation('observation-boundary')))
    const input = {
      runId: 'run',
      invocationId: 'observation-boundary',
      labels: { route: 'inspect' },
      at: '2026-10-23T01:00:00Z',
      evidenceRefs: [{ kind: 'artifact' as const, uri: 'artifact://human/label' }],
    }
    const before = ok(await run.reliability()).ledgerRoot
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    for (const observation of [
      { ...input, labels: { route: () => 'inspect' } },
      { ...input, evidenceRefs: [{ kind: 'artifact', uri: () => 'artifact://label' }] },
      { ...input, labels: { route: 1n } },
      { ...input, labels: { route: Number.NaN } },
      { ...input, labels: cycle },
      { ...input, labels: null },
      { ...input, evidenceRefs: [null] },
    ]) {
      await expect(run.observe(observation as typeof input)).resolves.toMatchObject({
        succeeded: false,
        error: { kind: 'invalid' },
      })
    }
    expect(ok(await run.reliability()).ledgerRoot).toBe(before)
    expect(ok(await run.observe(input))).toEqual({ appended: 1, replayed: 0 })
  })

  it('persists a replayable failed decision for a noncanonical served-model identity', async () => {
    const path = join(directory, 'served-model-boundary.jsonl')
    const run = point(path)
    const input = invocation('served-model-boundary', { whitespaceModel: true })
    const before = Number(await (await fetch(`${baseUrl}/calls`)).text())
    const first = ok(await run.decide(input))
    expect(first.record).toMatchObject({
      servedModel: null,
      error: 'evaluation-failed',
      action: 'escalate',
      answers: {},
    })
    const replay = ok(await point(path).decide(input))
    expect(replay.replayed).toBe(true)
    expect(replay.record).toEqual(first.record)
    expect(ok(await point(path).reliability())).toMatchObject({
      attempts: 1,
      decisions: 1,
      failed: 1,
      unresolved: 0,
    })
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text()) - before).toBe(1)
  })

  it('withholds inference/action when the ledger cannot persist an intent', async () => {
    const run = point(join(directory, 'missing', 'ledger.jsonl'))
    // Opening under a regular file is a real filesystem refusal.
    const impossible = point(join(directory, 'replay.jsonl', 'ledger.jsonl'))
    const before = Number(await (await fetch(`${baseUrl}/calls`)).text())
    expect((await impossible.decide(invocation('unwritable'))).succeeded).toBe(false)
    expect(Number(await (await fetch(`${baseUrl}/calls`)).text())).toBe(before)
    expect(run.id).toBe('triage')
  })

  it('joins multiple question labels independently and preserves unknown denominators', async () => {
    const twoQuestions = { first: questions.route, second: questions.route }
    const definition = {
      ...identity,
      layers: ['event' as const],
      questions: twoQuestions,
      ledger: openFindingsLedger({ path: join(directory, 'multi-question.jsonl') }),
      evaluator: {
        evaluate: async (request: unknown) =>
          (await fetch(baseUrl, { method: 'POST', body: JSON.stringify(request) })).json(),
        pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      },
      policy: Object.fromEntries(
        Object.entries(twoQuestions).map(([name, question]) => [
          name,
          {
            ...calibrated,
            calibration: {
              ...calibrated.calibration!,
              questionDigest: decisionQuestionDigest({
                ...identity,
                servedModel: identity.model,
                name,
                question,
              }),
            },
          },
        ]),
      ) as { first: DecisionQuestionPolicy; second: DecisionQuestionPolicy },
    }
    const run = decisionPoint(definition)
    ok(await run.decide(invocation('two-questions')))
    const observation = {
      runId: 'run',
      invocationId: 'two-questions',
      at: '2026-10-23T02:00:00Z',
      evidenceRefs: [{ kind: 'artifact' as const, uri: 'artifact://labels' }],
    }
    ok(await run.observe({ ...observation, labels: { first: 'inspect' } }))
    const partial = ok(await run.reliability())
    expect(partial).toMatchObject({ labeled: 0, missingOutcomes: 1 })
    expect(partial.questions.second).toMatchObject({
      n: 0,
      predictions: 1,
      missingLabels: 1,
      curve: null,
    })
    ok(await run.observe({ ...observation, labels: { second: 'record' } }))
    expect(ok(await run.reliability())).toMatchObject({ labeled: 1, missingOutcomes: 0 })
    const extraRoute = { action: 'record' as const, extra: true }
    expect(() =>
      decisionPoint({
        ...definition,
        policy: {
          ...definition.policy,
          first: { ...calibrated, options: { inspect: extraRoute, record: { action: 'record' } } },
        },
      }),
    ).toThrow('Invalid decision route')
  })
})
