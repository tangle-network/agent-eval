import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  openFindingsLedger,
  parseAnalystFinding,
  type FindingsLedger,
} from '../src/analyst/index'
import {
  type DecisionInvocation,
  type DecisionPointResult,
  type DecisionQuestionPolicy,
  decisionPoint,
} from '../src/systemone'

// No provider: the only fake is the evaluator, and the file ledger, journal
// and replay checks execute for real.
let evaluations = 0
const evaluator = {
  evaluate: async () => {
    evaluations += 1
    return {
      model: 'decision-provider',
      answers: {
        route: {
          type: 'choice',
          choice: 'inspect',
          confidence: 0.9,
          probabilities: { inspect: 0.9, record: 0.1 },
        },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    }
  },
  pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
}

const identity = { id: 'triage', version: '1', model: 'decision-provider' }
const questions = {
  route: {
    type: 'choice',
    instructions: 'Which reversible triage route?',
    criteria: { inspect: 'Inspect the evidence', record: 'Record only' },
  },
} as const
const policy: DecisionQuestionPolicy = {
  minimumProbability: 0.8,
  minimumMargin: 0.2,
  options: { inspect: { action: 'act', route: 'inspect' }, record: { action: 'record' } },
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

function point(path: string, ledger: FindingsLedger = openFindingsLedger({ path })) {
  return decisionPoint({
    ...identity,
    layers: ['event', 'turn'],
    questions,
    policy: { route: policy },
    ledger,
    evaluator,
  })
}

/** A caller-supplied ledger with no keyed lookup: the snapshot read must keep working. */
function snapshotLedger(path: string): FindingsLedger {
  const ledger = openFindingsLedger({ path })
  return {
    path: ledger.path,
    append: (runId, findings) => ledger.append(runId, findings),
    read: () => ledger.read(),
  }
}

function ok<T>(
  result: { succeeded: true; value: T } | { succeeded: false; error: { message: string } },
): T {
  if (!result.succeeded) throw new Error(result.error.message)
  return result.value
}

let directory: string

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
})

describe('repeated decisions on one long-lived findings ledger', () => {
  it('records a batch, replays it without re-evaluating, and refuses changed inputs', async () => {
    directory ??= await mkdtemp(join(tmpdir(), 'decision-batch-'))
    const path = join(directory, 'batch.jsonl')
    const before = evaluations
    const count = 40
    const run = point(path)
    const decided: DecisionPointResult[] = []
    for (let index = 0; index < count; index += 1) {
      decided.push(ok(await run.decide(invocation(`decision-${index}`))))
    }
    expect(evaluations - before).toBe(count)
    expect(new Set(decided.map((value) => value.finding.finding_id)).size).toBe(count)
    expect(decided.every((value) => !value.replayed && value.action === 'escalate')).toBe(true)
    expect(parseAnalystFinding(decided[0]!.finding).succeeded).toBe(true)

    const replay = point(path)
    for (let index = 0; index < count; index += 1) {
      const value = ok(await replay.decide(invocation(`decision-${index}`)))
      expect(value.replayed).toBe(true)
      expect(value.record).toEqual(decided[index]!.record)
      expect(value.finding).toEqual(decided[index]!.finding)
    }
    expect(evaluations - before).toBe(count)

    expect((await replay.decide(invocation('decision-7', { changed: true }))).succeeded).toBe(false)
    expect(evaluations - before).toBe(count)
    expect(ok(await replay.reliability())).toMatchObject({
      attempts: count,
      decisions: count,
      unresolved: 0,
    })
  })

  it('keeps the reused read, its root and the keyed lookup correct across appends', async () => {
    directory ??= await mkdtemp(join(tmpdir(), 'decision-batch-'))
    const path = join(directory, 'warm.jsonl')
    const ledger = openFindingsLedger({ path })
    const run = point(path, ledger)
    ok(await run.decide(invocation('one')))
    const afterFirst = ok(await ledger.read())
    // The second decision extends the read this instance already reused.
    ok(await run.decide(invocation('two')))
    const warm = ok(await ledger.read())
    expect(warm.findings.length).toBe(afterFirst.findings.length + 2)
    const fresh = ok(await openFindingsLedger({ path }).read())
    expect(warm.merkleRoot).toBe(fresh.merkleRoot)
    expect(warm.findings).toEqual(fresh.findings)

    expect(ledger.findFirst).toBeTypeOf('function')
    const lookup = ledger.findFirst!
    const id = fresh.findings[1]!.finding_id
    expect(ok(await lookup('run', [id]))).toEqual(fresh.findings[1])
    expect(ok(await lookup('run', ['absent']))).toBeUndefined()
    expect(ok(await lookup('other-run', [id]))).toBeUndefined()
  })

  it('preserves replay for a custom ledger that only offers full snapshots', async () => {
    directory ??= await mkdtemp(join(tmpdir(), 'decision-batch-'))
    const path = join(directory, 'custom.jsonl')
    const before = evaluations
    const run = point(path, snapshotLedger(path))
    const first = ok(await run.decide(invocation('one')))
    expect(first.replayed).toBe(false)

    const replay = point(path, snapshotLedger(path))
    const value = ok(await replay.decide(invocation('one')))
    expect(value.replayed).toBe(true)
    expect(value.record).toEqual(first.record)
    expect(value.finding).toEqual(first.finding)
    expect((await replay.decide(invocation('one', { changed: true }))).succeeded).toBe(false)
    expect(evaluations - before).toBe(1)
  })
})
