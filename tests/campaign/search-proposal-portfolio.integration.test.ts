import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  incumbent,
  openSearchLedger,
  runSearch,
  type SearchArtifactCodec,
  type SearchAttemptAccounting,
  type SearchExecutor,
  type SearchProposalBlob,
  type SearchProposerPort,
  SearchRecorder,
  searchProposalPortfolio,
  searchProposerView,
  surfaceNode,
  uniform,
} from '../../src/campaign'
import { developmentClaim } from '../../src/campaign/search-ledger-recording'
import { hashCanonical } from '../../src/ledger-core/canonical'

const source = (name: string) => ({ uri: `fixture:${name}`, revision: hashCanonical(name) })
const identity = {
  model: { provider: 'fixture', alias: 'no-model', unknown: 'deterministic scoring' },
  agent: source('agent'),
  benchmark: source('benchmark'),
}
const accounting = (usd: number): SearchAttemptAccounting => ({
  cost: { status: 'known', usd, source: 'pricing-table' },
  tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
})
const codec: SearchArtifactCodec<string> = {
  node: (recorder, artifact) => surfaceNode(recorder, artifact),
  diff: () => ({ unknown: 'the candidates are scores' }),
  load: (recorder, node) => (recorder.readBlob(node.artifact) as { surface: string }).surface,
}
const executor: SearchExecutor<string> = {
  lanes: () => [{ name: 'in-process', capacity: 2, costCap: 'hard', cellUsd: 0.2 }],
  place: () => 'in-process',
  adopt: async () => null,
  async run(work) {
    work.signal.throwIfAborted()
    const score = Number(work.artifact)
    return {
      outcome: { status: 'passed', score, metrics: { score } },
      accounting: accounting(0.2),
      identity,
      placement: { lane: work.lane, boxId: null },
    }
  },
}

async function open(path: string, portfolio: ReturnType<typeof source>) {
  return SearchRecorder.open(
    { ledger: openSearchLedger({ path, searchId: 'portfolio' }) },
    {
      subject: 'portfolio',
      process: { name: 'portfolio experiment', executionRef: portfolio },
      artifactKind: 'prompt',
      objective: {
        metric: 'score',
        direction: 'maximize',
        judge: source('judge'),
        claim: developmentClaim('portfolio'),
      },
      splits: {
        train: ['t1', 't2'].map((id) => ({ taskId: id, unitId: id, source: source(id) })),
        selection: [],
        test: [],
        heldOutUnits: true,
      },
      policy: { expansion: 'incumbent', allocation: 'uniform', seed: 1 },
      budget: {
        maxNodes: 10,
        maxCells: 20,
        maxUsd: 10,
        deadline: null,
        maxConcurrency: 2,
        reservedClaimUsd: 0,
      },
      containment: null,
      derivedFrom: null,
      identity,
    },
  )
}

function port(
  name: string,
  candidates: readonly string[],
  prior: number,
  onCall: () => void,
): SearchProposerPort<string> {
  return {
    name,
    kind: 'optimizer',
    source: source(name),
    execution: { kind: 'deterministic', source: source(name) },
    childrenPerProposal: candidates.length,
    reservationUsd: prior,
    async propose() {
      onCall()
      return {
        children: candidates.map((artifact) => ({ artifact, label: artifact, rationale: name })),
        accounting: accounting(prior / 2),
      }
    },
  }
}

it('runs selected methods together and reopens their exact accounting, children and identities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-portfolio-parallel-'))
  try {
    const path = join(dir, 'ledger.jsonl')
    const portfolio = source('parallel-repair-and-merge')
    const recorder = await open(path, portfolio)
    const started: string[] = []
    const ready = Promise.withResolvers<void>()
    const repair = port('repair', ['0.4', '0.5'], 0.4, () => undefined)
    const merge = port('merge', ['0.8'], 0.8, () => undefined)
    const modelAccounting = {
      ...accounting(0.4),
      cost: { status: 'known', source: 'provider', usd: 0.4 },
    } as const
    const modelExecution = { kind: 'model', model: identity.model, source: merge.source } as const
    const proposer = searchProposalPortfolio({
      source: portfolio,
      methods: [
        {
          ...repair,
          async propose(request) {
            started.push(request.operationId)
            await ready.promise
            return repair.propose(request)
          },
        },
        {
          ...merge,
          execution: modelExecution,
          async propose(request) {
            started.push(request.operationId)
            ready.resolve()
            return { ...(await merge.propose(request)), accounting: modelAccounting }
          },
        },
      ],
      parallel: { maxMethods: 2, selectMethods: () => ['repair', 'merge'] },
    })
    expect(proposer.childrenPerProposal).toBe(3)
    const options = {
      root: '0.1',
      codec,
      policy: incumbent(),
      allocation: uniform(),
      proposer,
      executor,
      maxExpansions: 1,
    }
    const result = await runSearch({ recorder, ...options })
    const reopened = await open(path, portfolio)
    await runSearch({ recorder: reopened, ...options })
    expect(started).toEqual(['expand-0--method-0', 'expand-0--method-1'])
    const operation = result.state.operation('expand-0')!
    expect(operation).toMatchObject({
      reservation: { usd: 1.2 },
      execution: { kind: 'compound', source: portfolio },
      outcome: 'completed',
      spentUsd: 0.6,
    })
    const proposal = reopened.readBlob(
      operation.artifacts.find(({ role }) => role === 'proposal')!,
    ) as SearchProposalBlob
    expect(proposal.dispatch).toMatchObject([
      {
        method: { name: 'repair' },
        settlement: {
          operationId: started[0],
          execution: repair.execution,
          accounting: accounting(0.2),
        },
      },
      {
        method: { name: 'merge' },
        settlement: {
          operationId: started[1],
          execution: modelExecution,
          accounting: modelAccounting,
        },
      },
    ])
    expect(proposal.children.map(({ method }) => method?.name)).toEqual([
      'repair',
      'repair',
      'merge',
    ])
    expect(
      result.state
        .edges()
        .filter(({ proposer }) => proposer)
        .map(({ methodCostUsd }) => methodCostUsd),
    ).toEqual([0.1, 0.1, 0.4])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('joins cancelled methods and resumes the successful part without retrying it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-portfolio-parallel-abort-'))
  try {
    const path = join(dir, 'ledger.jsonl')
    const portfolio = source('parallel-with-cancellation')
    const controller = new AbortController()
    const waiting = Promise.withResolvers<void>()
    const interruption = new Error('pause while one method is running')
    const ran: string[] = []
    const proposer = searchProposalPortfolio({
      source: portfolio,
      methods: [
        port('ready', ['0.9'], 0.4, () => ran.push('ready')),
        {
          ...port('waiting', [], 0.6, () => undefined),
          async propose({ signal }) {
            ran.push('waiting')
            const cancelled = new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
            waiting.resolve()
            await cancelled
            ran.push('joined')
            signal.throwIfAborted()
            throw new Error('expected cancellation')
          },
        },
      ],
      parallel: { maxMethods: 2, selectMethods: () => ['ready', 'waiting'] },
    })
    const options = {
      root: '0.1',
      codec,
      policy: incumbent(),
      allocation: uniform(),
      proposer,
      executor,
      maxExpansions: 1,
    }
    const interrupted = runSearch({
      ...options,
      recorder: await open(path, portfolio),
      signal: controller.signal,
    })
    const rejected = expect(interrupted).rejects.toThrow(interruption.message)
    await waiting.promise
    controller.abort(interruption)
    await rejected
    expect(ran).toEqual(['ready', 'waiting', 'joined'])

    const recorder = await open(path, portfolio)
    const resumed = await runSearch({ ...options, recorder })
    expect(ran).toEqual(['ready', 'waiting', 'joined'])
    const operation = resumed.state.operation('expand-0')!
    expect(operation).toMatchObject({ outcome: 'partial', spentUsd: 0.2, costKnown: false })
    const proposal = recorder.readBlob(
      operation.artifacts.find(({ role }) => role === 'proposal')!,
    ) as SearchProposalBlob
    expect(proposal.dispatch?.map(({ settlement }) => settlement?.outcome.status)).toEqual([
      'completed',
      'failed',
    ])
    expect(proposal.dispatch?.[1]?.settlement?.outcome).toMatchObject({
      failure: { code: 'proposal-method-cancelled' },
    })
    expect(
      resumed.state.edges().find(({ proposer }) => proposer?.name === 'ready')?.methodCostUsd,
    ).toBe(0.2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('resumes the interrupted turn and exposes all three configured methods with child evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-portfolio-'))
  try {
    const path = join(dir, 'ledger.jsonl')
    const portfolio = source('repair-rewrite-merge')
    const interruption = new Error('pause during rewrite')
    const controller = new AbortController()
    const called: string[] = []
    const run = async (pause: boolean) => {
      const recorder = await open(path, portfolio)
      const proposer = searchProposalPortfolio({
        source: portfolio,
        methods: [
          port('repair', ['0.4', '0.5'], 0.4, () => called.push('repair')),
          port('rewrite', ['0.6'], 0.6, () => {
            called.push('rewrite')
            if (pause) {
              controller.abort(interruption)
              throw interruption
            }
          }),
          port('merge', ['0.8'], 0.8, () => called.push('merge')),
        ],
      })
      return runSearch({
        recorder,
        root: '0.1',
        codec,
        policy: incumbent(),
        allocation: uniform(),
        proposer,
        executor,
        maxExpansions: 3,
        ...(pause ? { signal: controller.signal } : {}),
      })
    }
    await expect(run(true)).rejects.toThrow(interruption.message)
    const resumed = await run(false)
    expect(called).toEqual(['repair', 'rewrite', 'rewrite', 'merge'])
    expect(resumed.state.edges().flatMap(({ proposer }) => (proposer ? [proposer] : []))).toEqual([
      { kind: 'optimizer', source: source('repair'), name: 'repair', operationId: 'expand-0' },
      { kind: 'optimizer', source: source('repair'), name: 'repair', operationId: 'expand-0' },
      { kind: 'optimizer', source: source('rewrite'), name: 'rewrite', operationId: 'expand-2' },
      { kind: 'optimizer', source: source('merge'), name: 'merge', operationId: 'expand-3' },
    ])
    expect(searchProposerView(resumed.state).methodYield()).toMatchObject([
      { method: 'merge', proposals: 1, gain: { n: 1 } },
      { method: 'repair', proposals: 2, gain: { n: 2 } },
      { method: 'rewrite', proposals: 1, gain: { n: 1 } },
    ])
    const candidateOperations = [0, 1, 2, 3].map((index) =>
      resumed.state.operation(`expand-${index}`),
    )
    expect(candidateOperations).toMatchObject([
      {
        reservation: { usd: 0.8 },
        execution: { source: source('repair') },
        spentUsd: 0.2,
      },
      { reservation: { usd: 0.8 }, outcome: 'failed', costKnown: false },
      {
        reservation: { usd: 0.8 },
        execution: { source: source('rewrite') },
        spentUsd: 0.3,
      },
      {
        reservation: { usd: 0.8 },
        execution: { source: source('merge') },
        spentUsd: 0.4,
      },
    ])
    const reread = await open(path, portfolio)
    const ref = resumed.state
      .operation('expand-0')!
      .artifacts.find(({ role }) => role === 'proposal')!
    expect((reread.readBlob(ref) as SearchProposalBlob).dispatch).toEqual([
      { portfolio, method: { kind: 'optimizer', name: 'repair', source: source('repair') } },
    ])
    await run(false)
    expect(called).toEqual(['repair', 'rewrite', 'rewrite', 'merge'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('lets a caller select on train evidence and honors the selected method stop on resume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-portfolio-stop-'))
  try {
    const path = join(dir, 'ledger.jsonl')
    const portfolio = source('train-selector')
    const controller = new AbortController()
    const interruption = new Error('pause after stop was recorded')
    const called: string[] = []
    const stop = port('stop', ['0.9'], 0.4, () => called.push('stop'))
    const childMethod = {
      kind: 'compound',
      name: 'combined-edit',
      source: source('combined-edit'),
    } as const
    const run = async (pause: boolean) =>
      runSearch({
        recorder: await open(path, portfolio),
        root: '0.1',
        codec,
        policy: incumbent(),
        allocation: uniform(),
        maxExpansions: 4,
        proposer: searchProposalPortfolio({
          source: portfolio,
          methods: [
            {
              ...stop,
              async propose(request) {
                const result = await stop.propose(request)
                return {
                  ...result,
                  children: result.children.map((child) => ({ ...child, method: childMethod })),
                  stop: 'enough evidence',
                }
              },
            },
            port('measure', ['0.4', '0.5'], 0.4, () => called.push('measure')),
          ],
          selectMethod: ({ methods, methodYield }) => {
            expect(methods.map(({ name }) => name)).toEqual(['stop', 'measure'])
            return methodYield.some((row) => row.method === 'measure' && (row.gain.mean ?? 0) > 0)
              ? 'stop'
              : 'measure'
          },
        }),
        executor: {
          ...executor,
          async run(work) {
            if (pause && work.artifact === '0.9') controller.abort(interruption)
            return executor.run(work)
          },
        },
        ...(pause ? { signal: controller.signal } : {}),
      })
    await expect(run(true)).rejects.toThrow(interruption.message)
    const resumed = await run(false)
    expect(resumed.reason).toBe('converged')
    expect(called).toEqual(['measure', 'stop'])
    expect(resumed.state.operation('expand-2')).toBeUndefined()
    expect(resumed.state.edges().find(({ label }) => label === '0.9')?.proposer).toEqual({
      ...childMethod,
      operationId: 'expand-1',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('resumes after an empty method result and keeps other methods until the last one stops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-portfolio-method-stop-'))
  try {
    const path = join(dir, 'ledger.jsonl')
    const portfolio = source('method-stop-policy')
    const controller = new AbortController()
    const interruption = new Error('pause before the second method returns')
    const called: string[] = []
    const retire = (name: string, candidates: string[], reason: string, before: () => void) => {
      const method = port(name, candidates, 0.4, before)
      return {
        ...method,
        async propose(request: Parameters<typeof method.propose>[0]) {
          return { ...(await method.propose(request)), stop: reason }
        },
      }
    }
    const run = async (pause: boolean) =>
      runSearch({
        recorder: await open(path, portfolio),
        root: '0.1',
        codec,
        policy: incumbent(),
        allocation: uniform(),
        maxExpansions: 8,
        proposer: searchProposalPortfolio({
          source: portfolio,
          stopScope: 'method',
          methods: [
            port('empty', [], 0.4, () => called.push('empty')),
            retire('second', ['0.5'], 'second finished', () => {
              called.push('second')
              if (pause) {
                controller.abort(interruption)
                throw interruption
              }
            }),
            retire('third', ['0.8', '0.9'], 'third finished', () => called.push('third')),
          ],
        }),
        executor,
        ...(pause ? { signal: controller.signal } : {}),
      })
    await expect(run(true)).rejects.toThrow(interruption.message)
    const resumed = await run(false)
    expect(called).toEqual(['empty', 'second', 'second', 'third'])
    expect(resumed.reason).toBe('converged')
    expect(resumed.state.operation('expand-4')).toBeUndefined()
    expect(resumed.state.operation('expand-0')).toMatchObject({ costKnown: true, spentUsd: 0.2 })

    const recorder = await open(path, portfolio)
    const readProposal = (index: number) => {
      const ref = resumed.state
        .operation(`expand-${index}`)!
        .artifacts.find(({ role }) => role === 'proposal')!
      return recorder.readBlob(ref) as SearchProposalBlob
    }
    expect(readProposal(0)).toMatchObject({
      children: [],
      dispatch: [{ portfolio, methodStop: 'no candidates returned' }],
    })
    expect(readProposal(0).stop).toBeUndefined()
    expect(readProposal(2).dispatch).toMatchObject([
      { portfolio, method: { name: 'second' }, methodStop: 'second finished' },
    ])
    expect(readProposal(2).stop).toBeUndefined()
    expect(readProposal(3)).toMatchObject({
      stop: 'third finished',
      dispatch: [{ portfolio, method: { name: 'third' }, methodStop: 'third finished' }],
    })
    expect(readProposal(3).children).toHaveLength(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
