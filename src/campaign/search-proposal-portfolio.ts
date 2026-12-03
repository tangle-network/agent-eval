import { roundDecimal } from '../math/round-decimal'
import { redactText } from '../trace/redact'
import {
  type SearchProposalDispatch,
  type SearchProposalRequest,
  type SearchProposalResult,
  type SearchProposerPort,
  searchProposalStopped,
} from './search-kernel-contract'
import { SearchProposalMethodSchema } from './search-ledger'
import type {
  SearchAttemptAccounting,
  SearchCostAccounting,
  SearchProposer,
  SearchSourceRef,
  SearchTokenCounts,
} from './search-ledger-types'
import type { SearchProposerView } from './search-summary'

type Method = Readonly<Omit<SearchProposer, 'operationId'>>
type MethodSettlement = NonNullable<SearchProposalDispatch['settlement']>
type MethodEntry<TArtifact> = {
  identity: Method
  port: SearchProposerPort<TArtifact>
  index: number
  children: number
  prior: number
  floor: number
}

export interface SearchProposalSelection<TArtifact> {
  request: SearchProposalRequest<TArtifact>
  methods: readonly Method[]
  methodYield: ReturnType<SearchProposerView['methodYield']>
}

export interface SearchProposalPortfolioOptions<TArtifact> {
  /** A pinned source describing the ordered methods, their settings and the selector. */
  source: SearchSourceRef
  methods: readonly SearchProposerPort<TArtifact>[]
  /** Return a configured method name. The default cycles through the configured order. */
  selectMethod?: (input: SearchProposalSelection<TArtifact>) => string
  /** Run these named methods concurrently in one expansion, up to the declared bound. */
  parallel?: {
    maxMethods: number
    /** Default to the next active methods in the configured order. */
    selectMethods?(input: SearchProposalSelection<TArtifact>): readonly string[]
  }
  /** Retire only the selected method when it stops or returns nothing. Default 'search'. */
  stopScope?: 'search' | 'method'
}

/** Compose named proposal ports without replacing the shared search kernel. */
export function searchProposalPortfolio<TArtifact>(
  options: SearchProposalPortfolioOptions<TArtifact>,
): SearchProposerPort<TArtifact> {
  const portfolio = methodIdentity({
    name: 'proposal-portfolio',
    kind: 'compound',
    source: options.source,
  })
  const { parallel } = options
  if (parallel && (!Number.isSafeInteger(parallel.maxMethods) || parallel.maxMethods < 2))
    throw new TypeError(
      'searchProposalPortfolio: parallel maxMethods must be an integer of at least 2',
    )
  if (parallel && options.selectMethod)
    throw new TypeError('searchProposalPortfolio: choose either selectMethod or parallel selection')
  const registry = new Map<string, MethodEntry<TArtifact>>()
  for (const port of options.methods) {
    const identity = methodIdentity(port)
    if (registry.has(identity.name)) {
      throw new Error(`searchProposalPortfolio: duplicate method ${identity.name}`)
    }
    const prior = port.reservationUsd ?? 0
    const floor = port.reservationFloorUsd ?? 0
    const children = port.childrenPerProposal ?? 1
    if (
      ![prior, floor].every((usd) => Number.isFinite(usd) && usd >= 0) ||
      !Number.isSafeInteger(children) ||
      children < 0
    ) {
      throw new TypeError(
        `searchProposalPortfolio: invalid reservation or child count for ${identity.name}`,
      )
    }
    registry.set(identity.name, { identity, port, children, prior, floor, index: registry.size })
  }
  const methods = Object.freeze([...registry.values()].map(({ identity }) => identity))
  if (methods.length === 0)
    throw new TypeError('searchProposalPortfolio: supply at least one method')
  const select = options.selectMethod
  const selectParallel = parallel?.selectMethods
  const retireMethods = options.stopScope === 'method'
  const entries = [...registry.values()]
  const maxMethods = parallel?.maxMethods ?? 1
  const bound = (value: (entry: MethodEntry<TArtifact>) => number) =>
    entries
      .map(value)
      .sort((a, b) => b - a)
      .slice(0, maxMethods)
      .reduce((sum, n) => sum + n, 0)
  const reservationUsd = roundDecimal(
    bound(({ prior }) => prior),
    9,
  )
  const reservationFloorUsd = roundDecimal(
    bound(({ floor, prior }) => (parallel ? Math.max(floor, prior) : floor)),
    9,
  )
  const childrenPerProposal = bound(({ children }) => children)
  if (!Number.isSafeInteger(childrenPerProposal) || !Number.isFinite(reservationFloorUsd))
    throw new TypeError('searchProposalPortfolio: combined reservations exceed supported bounds')
  const execution = {
    kind: parallel ? 'compound' : 'deterministic',
    source: portfolio.source,
  } as const
  return {
    ...portfolio,
    execution,
    reservationUsd,
    reservationFloorUsd,
    childrenPerProposal,
    async propose(request) {
      request.signal.throwIfAborted()
      const retired = new Set(
        (request.methodStops ?? [])
          .filter(
            ({ portfolio: source }) =>
              source.uri === portfolio.source.uri && source.revision === portfolio.source.revision,
          )
          .map(({ method }) => method.name),
      )
      const active = methods.filter(({ name }) => !retired.has(name))
      if (active.length === 0) throw new Error('searchProposalPortfolio: no active methods')
      const selection = async () => ({
        request,
        methods: Object.freeze(active),
        methodYield: (await request.methodYield?.()) ?? [],
      })
      const selected = (name: string) => {
        const entry = registry.get(name)
        if (!entry) throw new Error(`searchProposalPortfolio: selected unknown method ${name}`)
        if (retired.has(name))
          throw new Error(`searchProposalPortfolio: selected stopped method ${name}`)
        return entry
      }
      // Failed or interrupted operations get a new id but keep their turn.
      const completed = request.completedExpansions ?? request.expansion
      if (parallel) {
        const count = Math.min(maxMethods, active.length)
        const start = ((completed % active.length) * count) % active.length
        const ordered = [...active.slice(start), ...active.slice(0, start)]
        const names = selectParallel
          ? selectParallel(await selection())
          : ordered.slice(0, count).map(({ name }) => name)
        if (!names.length || names.length > maxMethods || names.length !== new Set(names).size)
          throw new Error(
            'searchProposalPortfolio: select distinct methods within parallel maxMethods',
          )
        request.signal.throwIfAborted()
        return proposeTogether({
          request,
          methods: names.map(selected),
          execution,
          retireMethods,
          active: active.length,
        })
      }
      const turn = completed % methods.length
      const name = select
        ? select(await selection())
        : (methods.slice(turn).find(({ name }) => !retired.has(name)) ?? active[0]!).name
      request.signal.throwIfAborted()
      const { identity: method, port } = selected(name)
      const result = await port.propose(request)
      const { stop, ...proposal } = result
      const methodStop =
        retireMethods && searchProposalStopped(result)
          ? (stop ?? 'no candidates returned')
          : undefined
      const searchStop =
        methodStop === undefined ? stop : active.length === 1 ? methodStop : undefined
      return {
        ...proposal,
        ...(searchStop === undefined ? {} : { stop: searchStop }),
        execution: result.execution ?? port.execution,
        dispatch: [
          {
            portfolio: portfolio.source,
            method,
            ...(methodStop === undefined ? {} : { methodStop }),
          },
          ...(result.dispatch ?? []),
        ],
        children: result.children.map((child) => ({ ...child, method: child.method ?? method })),
      }
    },
  }
}

async function proposeTogether<TArtifact>({
  request,
  methods,
  execution,
  retireMethods,
  active,
}: {
  request: SearchProposalRequest<TArtifact>
  methods: readonly MethodEntry<TArtifact>[]
  execution: MethodSettlement['execution']
  retireMethods: boolean
  active: number
}): Promise<SearchProposalResult<TArtifact>> {
  const calls = methods.map((entry) => ({
    ...entry,
    operationId: `${request.operationId}--method-${entry.index}`,
  }))
  const results = await Promise.allSettled(
    calls.map(async ({ port, operationId }) => port.propose({ ...request, operationId })),
  )
  const children: SearchProposalResult<TArtifact>['children'][number][] = []
  const dispatch: SearchProposalDispatch[] = []
  const usage: SearchAttemptAccounting[] = []
  const stops: string[] = []
  let failed = 0
  for (const [index, result] of results.entries()) {
    const { identity: method, port, operationId, children: limit } = calls[index]!
    const proposal = result.status === 'fulfilled' ? result.value : undefined
    const reason =
      result.status === 'rejected'
        ? redactText(
            result.reason instanceof Error ? result.reason.message : String(result.reason),
            { profile: 'share' },
          )
        : proposal!.children.length > limit
          ? 'The method exceeded its declared child count.'
          : undefined
    const cancelled =
      result.status === 'rejected' &&
      request.signal.aborted &&
      (result.reason === request.signal.reason ||
        (result.reason instanceof Error && result.reason.name === 'AbortError'))
    const outcome =
      reason !== undefined
        ? {
            status: 'failed' as const,
            failure: {
              code: cancelled ? 'proposal-method-cancelled' : 'proposal-method-failed',
              message: reason || 'The method failed.',
            },
          }
        : (proposal?.outcome ?? { status: 'completed' as const })
    const accounting = proposal?.accounting ?? {
      tokens: { status: 'unknown' as const, reason: 'The method did not return usage.' },
      cost: {
        status: 'unknown' as const,
        knownLowerBoundUsd: 0,
        reason: 'The method did not return spend.',
      },
    }
    const methodStop =
      outcome.status === 'completed' && proposal && searchProposalStopped(proposal)
        ? (proposal.stop ?? 'no candidates returned')
        : undefined
    if (outcome.status !== 'completed') failed++
    if (methodStop !== undefined) stops.push(methodStop)
    usage.push(accounting)
    dispatch.push(
      {
        portfolio: execution.source,
        method,
        ...(retireMethods && methodStop !== undefined && { methodStop }),
        settlement: {
          operationId,
          execution: proposal?.execution ?? port.execution,
          outcome,
          accounting,
        },
      },
      ...(proposal?.dispatch ?? []),
    )
    if (outcome.status !== 'failed' && proposal) {
      children.push(
        ...proposal.children.map((child) => ({
          ...child,
          method: child.method ?? method,
          methodOperationId: child.methodOperationId ?? operationId,
        })),
      )
    }
  }
  const allFailed = failed > 0 && children.length === 0
  const outcome =
    failed === 0
      ? undefined
      : {
          status: allFailed ? ('failed' as const) : ('partial' as const),
          failure: {
            code: 'proposal-method-failed',
            message: allFailed
              ? 'The methods could not return a usable proposal.'
              : 'A selected proposal method failed.',
          },
        }
  const stop =
    failed === 0 && stops.length && (!retireMethods || stops.length === active)
      ? stops[0]
      : undefined
  return {
    children,
    execution,
    dispatch,
    accounting: combinedAccounting(usage),
    ...(stop === undefined ? {} : { stop }),
    ...(outcome === undefined ? {} : { outcome }),
  }
}

function combinedAccounting(parts: readonly SearchAttemptAccounting[]): SearchAttemptAccounting {
  const totals: SearchTokenCounts = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }
  let partialTokens = false
  let someTokens = false
  let partialCost = false
  let usd = 0
  let seatUsd = 0
  const basis = new Map<string, SearchSourceRef>()
  let missingSeatPrice = false
  const costSources = new Set<Extract<SearchCostAccounting, { status: 'known' }>['source']>()
  for (const { tokens, cost } of parts) {
    const counts = tokens.status === 'known' ? tokens : tokens.lowerBound
    if (tokens.status === 'unknown') partialTokens = true
    if (counts) {
      someTokens = true
      totals.inputTokens += counts.inputTokens
      totals.outputTokens += counts.outputTokens
      totals.cachedTokens += counts.cachedTokens
    }
    if (cost.listPrice) {
      seatUsd += cost.listPrice.usd
      for (const source of cost.listPrice.basis) {
        basis.set(JSON.stringify([source.uri, source.revision]), source)
      }
    } else if (cost.status === 'known' && cost.source === 'subscription') {
      missingSeatPrice = true
    }
    if (cost.status === 'known') {
      usd += cost.usd
      costSources.add(cost.source)
    } else {
      partialCost = true
      usd += cost.knownLowerBoundUsd
    }
  }
  usd = roundDecimal(usd, 9)
  const hasSubscription = costSources.has('subscription')
  const valuation = basis.size
    ? { listPrice: { usd: roundDecimal(seatUsd, 9), basis: [...basis.values()] } }
    : {}
  return {
    tokens: partialTokens
      ? {
          status: 'unknown',
          reason: 'A method did not report complete tokens.',
          ...(someTokens && { cause: 'partial' as const, lowerBound: totals }),
        }
      : { status: 'known', ...totals },
    cost:
      partialCost || (missingSeatPrice && (usd > 0 || basis.size > 0))
        ? {
            status: 'unknown',
            ...valuation,
            knownLowerBoundUsd: usd,
            reason: 'A method has no complete dollar amount.',
          }
        : {
            status: 'known',
            usd,
            ...valuation,
            source:
              hasSubscription && usd === 0
                ? 'subscription'
                : costSources.size === 1
                  ? [...costSources][0]!
                  : 'combined',
          },
  }
}

function methodIdentity({ name, kind, source }: Method): Method {
  const identity = SearchProposalMethodSchema.parse({ name, kind, source })
  return Object.freeze({ ...identity, source: Object.freeze(identity.source) })
}
