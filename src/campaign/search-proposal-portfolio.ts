import {
  type SearchProposalRequest,
  type SearchProposerPort,
  searchProposalStopped,
} from './search-kernel-contract'
import { SearchProposalMethodSchema } from './search-ledger'
import type { SearchProposer, SearchSourceRef } from './search-ledger-types'
import type { SearchProposerView } from './search-summary'

type Method = Readonly<Omit<SearchProposer, 'operationId'>>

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
  /** Retire only the selected method when it stops or returns nothing. Default 'search'. */
  stopScope?: 'search' | 'method'
}

/** Compose proposal ports for one search. Every expansion runs exactly one method. */
export function searchProposalPortfolio<TArtifact>(
  options: SearchProposalPortfolioOptions<TArtifact>,
): SearchProposerPort<TArtifact> {
  const portfolio = methodIdentity({
    name: 'proposal-portfolio',
    kind: 'compound',
    source: options.source,
  })
  const registry = new Map<string, { identity: Method; port: SearchProposerPort<TArtifact> }>()
  let reservationUsd = 0
  let childrenPerProposal = 0
  for (const port of options.methods) {
    const identity = methodIdentity(port)
    if (registry.has(identity.name)) {
      throw new Error(`searchProposalPortfolio: duplicate method ${identity.name}`)
    }
    const prior = port.reservationUsd ?? 0
    const children = port.childrenPerProposal ?? 1
    if (!Number.isFinite(prior) || prior < 0 || !Number.isSafeInteger(children) || children < 0) {
      throw new TypeError(
        `searchProposalPortfolio: invalid reservation or child count for ${identity.name}`,
      )
    }
    reservationUsd = Math.max(reservationUsd, prior)
    childrenPerProposal = Math.max(childrenPerProposal, children)
    registry.set(identity.name, { identity, port })
  }
  const methods = Object.freeze([...registry.values()].map(({ identity }) => identity))
  if (methods.length === 0)
    throw new TypeError('searchProposalPortfolio: supply at least one method')
  const select = options.selectMethod
  const retireMethods = options.stopScope === 'method'
  return {
    ...portfolio,
    execution: { kind: 'deterministic', source: portfolio.source },
    reservationUsd,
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
      // Failed or interrupted operations get a new id but keep their turn.
      const turn = (request.completedExpansions ?? request.expansion) % methods.length
      const name = select
        ? select({
            request,
            methods: Object.freeze(active),
            methodYield: (await request.methodYield?.()) ?? [],
          })
        : (methods.slice(turn).find(({ name }) => !retired.has(name)) ?? active[0]!).name
      const selected = registry.get(name)
      if (!selected) throw new Error(`searchProposalPortfolio: selected unknown method ${name}`)
      if (retired.has(name))
        throw new Error(`searchProposalPortfolio: selected stopped method ${name}`)
      request.signal.throwIfAborted()
      const { identity: method, port } = selected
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

function methodIdentity({ name, kind, source }: Method): Method {
  const identity = SearchProposalMethodSchema.parse({ name, kind, source })
  return Object.freeze({ ...identity, source: Object.freeze(identity.source) })
}
