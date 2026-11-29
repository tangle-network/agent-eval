/**
 * An outer search whose cells are inner searches (search-tree-design §2.6 and
 * §12, `metaSearch`).
 *
 * `runNestedSearch` runs the one kernel, `runSearch`, over search
 * configurations. Each outer node is a configuration; each outer task names a
 * problem; each outer cell runs one inner search with its node's configuration
 * on its task's problem. The inner search records the cell attempt as its
 * `containment`, so its ledger names the outer execution it belongs to, and
 * the outer cell binds the inner search's head hash, which commits to its
 * whole chain.
 *
 * An outer cell scores `metaSearchScore` of its closed inner search: the held-
 * out lift the inner claim measured per known dollar by default. With a fixed
 * resource budget, it scores the lift itself after checking the inner ledger's
 * recorded resource use, including zero-incremental-cost searches. An inner
 * search without such a score (open, no claim, `test-cannot-resolve`, a lift on
 * fewer than 2 test units, a claim its ledger contradicts) or with only a spend
 * floor settles its outer cell `errored`, not retryable, with the reason: the
 * score is unknown, not 0, and a node with such a cell cannot lead. The outer
 * cell costs what the inner search spent.
 *
 * The outer search keeps every rule of the kernel: its policy ranks
 * configurations on the selection problems, and with a test split it claims
 * once, on held-out problems, whether a configuration beats the root
 * configuration.
 */

import type {
  RunSearchOptions,
  SearchArtifactCodec,
  SearchCellResult,
  SearchCellWork,
  SearchLane,
  SearchRunResult,
} from '../campaign/search-kernel'
import { runSearch } from '../campaign/search-kernel'
import type { SearchRecorder } from '../campaign/search-ledger-recording'
import type {
  SearchAttemptAccounting,
  SearchOpenedEvent,
  SearchSourceRef,
  SearchSplit,
  SearchTaskOutcome,
} from '../campaign/search-ledger-types'
import type { SearchStateView } from '../campaign/search-state'
import { hashCanonical } from '../ledger-core/canonical'
import {
  META_SEARCH_SCORE_SOURCE,
  type MetaSearchScore,
  metaSearchScore,
} from './lenses/meta-search'

/** The outer cell attempt an inner search runs as. */
export type NestedSearchContainment = NonNullable<SearchOpenedEvent['containment']>

/** Shared ceilings for each inner search, including retries, proposals and assessment. */
export interface NestedSearchResourceBudget {
  readonly maxCellAttempts: number
  readonly maxOperations: number
  /** Sum of input and output tokens. Unknown usage cannot qualify under a token cap. */
  readonly maxTokens?: number
}

/** One inner search to run: a configuration on one outer task. */
export interface NestedSearchRunInput<TConfig> {
  config: TConfig
  /** Record this as the inner search's `containment`. */
  containment: NestedSearchContainment
  /** The inner search's id, a digest of `containment`: rerunning the same
   * attempt opens the same ledger, so an inner search resumes rather than
   * starting again. */
  searchId: string
  task: { taskId: string; unitId: string; split: SearchSplit; rep: number }
  /** Enforce this allowance while running the inner search, before any spend. */
  readonly resourceBudget?: NestedSearchResourceBudget
  signal: AbortSignal
}

export interface RunNestedSearchOptions<TConfig>
  extends Omit<RunSearchOptions<TConfig>, 'codec' | 'executor'> {
  /** How configurations are stored as nodes. Default `searchConfigCodec()`,
   * for plain JSON configurations. */
  codec?: SearchArtifactCodec<TConfig>
  /** How many inner searches run at once, and what one is expected to cost:
   * `cellUsd` is the admission rule's prior for one inner search. */
  lane: SearchLane
  /** Compare held-out lift under these same ceilings. Default lift per known dollar. */
  resourceBudget?: NestedSearchResourceBudget
  /** Run the inner search for one outer cell attempt to its close, recording
   * `containment` in its header, and return its closed state. */
  runInner(input: NestedSearchRunInput<TConfig>): Promise<SearchStateView>
  /** The closed inner search of an attempt an earlier outer process started,
   * or null to run it through `runInner`. Default null. */
  adoptInner?(input: NestedSearchRunInput<TConfig>): Promise<SearchStateView | null>
}

function validateResourceBudget(budget: NestedSearchResourceBudget): void {
  for (const [name, value] of [
    ['maxCellAttempts', budget.maxCellAttempts],
    ['maxOperations', budget.maxOperations],
    ...(budget.maxTokens === undefined ? [] : [['maxTokens', budget.maxTokens]]),
  ] as const) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new Error(`runNestedSearch: resourceBudget.${name} must be a positive safe integer`)
    }
  }
}

/** The exact judge an outer ledger must name when all inner cells share fixed resources. */
export function nestedSearchResourceJudge(budget: NestedSearchResourceBudget): SearchSourceRef {
  validateResourceBudget(budget)
  return {
    uri: 'npm:@tangle-network/agent-eval/search#nestedSearchResourceJudge',
    revision: hashCanonical({
      claim: META_SEARCH_SCORE_SOURCE,
      score: 'verified held-out lift within complete recorded resource ceilings',
      maxCellAttempts: budget.maxCellAttempts,
      maxOperations: budget.maxOperations,
      maxTokens: budget.maxTokens ?? null,
    }),
  }
}

/** The deterministic id of the inner search one outer cell attempt runs. */
export function nestedSearchId(containment: NestedSearchContainment): string {
  const { searchId, cellId, attempt } = containment
  return `nested_${hashCanonical({ searchId, cellId, attempt }).slice('sha256:'.length, 'sha256:'.length + 32)}`
}

/**
 * The codec for a plain JSON configuration: the node is the configuration's
 * canonical JSON, and the diff names each top-level key whose value changed.
 */
export function searchConfigCodec<TConfig>(): SearchArtifactCodec<TConfig> {
  return {
    node: (recorder, config) => {
      const artifact = recorder.blob('search-config', config)
      return {
        artifactDigest: hashCanonical(config),
        artifact,
        surfaces: [{ surfaceId: 'search-config', kind: 'runtime-config', artifact }],
      }
    },
    diff: (recorder, parent, child) => {
      const before = asRecord(parent)
      const after = asRecord(child)
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
      const changes = keys
        .filter((key) => hashCanonical(before[key] ?? null) !== hashCanonical(after[key] ?? null))
        .map((key) => ({ key, from: before[key] ?? null, to: after[key] ?? null }))
      return recorder.blob('diff', { kind: 'search-config-diff', changes })
    },
    load: (recorder, node) => recorder.readBlob(node.artifact) as TConfig,
  }
}

/**
 * Run an outer search over search configurations to its close, or continue
 * one from its ledger. The outer search must maximize, its nodes must be
 * `runtime-config` artifacts, and its judge must be `META_SEARCH_SCORE_SOURCE`
 * or `nestedSearchResourceJudge` of the supplied budget, respectively.
 */
export async function runNestedSearch<TConfig>(
  options: RunNestedSearchOptions<TConfig>,
): Promise<SearchRunResult> {
  const { recorder, lane, runInner, adoptInner } = options
  const resourceBudget = options.resourceBudget && Object.freeze({ ...options.resourceBudget })
  const scoreSource = resourceBudget
    ? nestedSearchResourceJudge(resourceBudget)
    : META_SEARCH_SCORE_SOURCE
  const header = (await recorder.state()).header
  if (!header) throw new Error(`runNestedSearch: search ${recorder.searchId} has not been opened`)
  if (header.objective.direction !== 'maximize') {
    throw new Error(
      'runNestedSearch: an outer search scores held-out lift, so its objective must maximize',
    )
  }
  if (header.artifactKind !== 'runtime-config') {
    throw new Error(
      `runNestedSearch: an outer search's nodes are configurations (runtime-config), not ${header.artifactKind}`,
    )
  }
  // The header pins the score and any caps before the first inner search runs.
  const judge = header.objective.judge
  if (
    !('uri' in judge) ||
    judge.uri !== scoreSource.uri ||
    judge.revision !== scoreSource.revision
  ) {
    throw new Error(
      `runNestedSearch: an outer search's judge must be ${scoreSource.uri}@${scoreSource.revision}, which scores its cells`,
    )
  }
  const input = (work: SearchCellWork<TConfig>): NestedSearchRunInput<TConfig> => {
    const containment = { searchId: work.searchId, cellId: work.cellId, attempt: work.attempt }
    return {
      config: work.artifact,
      containment,
      searchId: nestedSearchId(containment),
      task: { taskId: work.taskId, unitId: work.unitId, split: work.split, rep: work.rep },
      ...(resourceBudget ? { resourceBudget } : {}),
      signal: work.signal,
    }
  }
  return runSearch({
    ...options,
    codec: options.codec ?? searchConfigCodec<TConfig>(),
    executor: {
      lanes: () => [lane],
      place: () => lane.name,
      async adopt(work) {
        if (!adoptInner) return null
        const request = input(work)
        const inner = await adoptInner(request)
        return inner ? outerResult(recorder, request, inner, work.lane, null, resourceBudget) : null
      },
      async run(work) {
        const request = input(work)
        const startedAt = Date.now()
        const inner = await runInner(request)
        return outerResult(
          recorder,
          request,
          inner,
          work.lane,
          Date.now() - startedAt,
          resourceBudget,
        )
      },
    },
  })
}

/** The outer cell's result from its closed inner search. */
function outerResult<TConfig>(
  recorder: SearchRecorder,
  request: NestedSearchRunInput<TConfig>,
  inner: SearchStateView,
  lane: string,
  wallMs: number | null,
  resourceBudget: NestedSearchResourceBudget | undefined,
): SearchCellResult {
  const header = inner.header
  const expected = request.containment
  const recorded = header?.containment ?? null
  if (
    !header ||
    recorded === null ||
    recorded.searchId !== expected.searchId ||
    recorded.cellId !== expected.cellId ||
    recorded.attempt !== expected.attempt
  ) {
    throw new Error(
      `runNestedSearch: inner search ${inner.searchId} does not record outer cell ${expected.cellId} attempt ${expected.attempt} of ${expected.searchId} as its containment`,
    )
  }
  if (!inner.closed) {
    throw new Error(
      `runNestedSearch: inner search ${inner.searchId} is open; runInner must return it closed`,
    )
  }
  const score = metaSearchScore(inner, { requireVerifiedClaim: resourceBudget !== undefined })
  const { spend, tokens } = inner.audit
  const metrics: Record<string, number> = {
    knownUsd: spend.knownUsd,
    floorUsd: spend.floorUsd,
    nodes: inner.audit.nodes,
    cells: inner.audit.cells.settled,
  }
  if (score.status === 'scored') {
    metrics.lift = score.lift
    metrics.testUnits = score.estimate.pairs
  }
  const outcome = nestedOutcome(score, inner, metrics, resourceBudget)
  const unknownCost = spend.unknownCostCells + spend.unknownCostOperations
  const accounting: SearchAttemptAccounting = {
    tokens:
      tokens.unknownTokenAttempts > 0
        ? {
            status: 'unknown',
            reason: `${tokens.unknownTokenAttempts} attempt(s) of inner search ${inner.searchId} recorded no token usage`,
          }
        : {
            status: 'known',
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cachedTokens: tokens.cachedTokens,
          },
    // The sum of the inner search's recorded costs, each already priced by the
    // inner ledger's own accounting.
    cost:
      unknownCost > 0
        ? {
            status: 'unknown',
            knownLowerBoundUsd: spend.committedUsd,
            reason: `${unknownCost} cost(s) of inner search ${inner.searchId} are known only as a floor`,
          }
        : { status: 'known', usd: spend.knownUsd, source: 'pricing-table' },
  }
  const nested = recorder.blob('nested-search', {
    kind: 'nested-search',
    searchId: inner.searchId,
    containment: expected,
    head: inner.head,
    score,
    ...(resourceBudget ? { resourceBudget } : {}),
  })
  return {
    outcome,
    accounting,
    identity: header.identity,
    wallMs,
    placement: { lane, boxId: null },
    traceRef: {
      unknown: `the cell ran inner search ${inner.searchId}; its ledger records the execution`,
    },
    artifacts: [nested],
  }
}

function nestedOutcome(
  score: MetaSearchScore,
  inner: SearchStateView,
  metrics: Record<string, number>,
  budget?: NestedSearchResourceBudget,
): SearchTaskOutcome {
  const unscored = (code: string, message: string): SearchTaskOutcome => ({
    status: 'errored',
    metrics,
    error: { code, message, retryable: false },
  })
  if (score.status === 'unscored') return unscored(`inner-${score.reason}`, score.detail)
  if (!budget) {
    const perUsd = score.liftPerUsd
    return perUsd.status === 'known'
      ? { status: 'passed', score: perUsd.value, metrics }
      : unscored(`inner-cost-${perUsd.status}`, perUsd.reason)
  }
  const { attempts, operations, tokens } = inner.audit
  const knownTokens = tokens.inputTokens + tokens.outputTokens
  metrics.cellAttempts = attempts
  metrics.operations = operations.recorded
  if (tokens.unknownTokenAttempts === 0) metrics.tokens = knownTokens
  if (attempts > budget.maxCellAttempts || operations.recorded > budget.maxOperations) {
    return unscored(
      'inner-resource-budget-exceeded',
      'Inner search exceeded its attempt or operation cap',
    )
  }
  if (budget.maxTokens !== undefined) {
    if (knownTokens > budget.maxTokens) {
      return unscored('inner-resource-budget-exceeded', 'Inner search exceeded its token cap')
    }
    if (tokens.unknownTokenAttempts > 0) {
      return unscored(
        'inner-resource-unknown',
        'Inner search has unknown token usage against a token cap',
      )
    }
  }
  return { status: 'passed', score: score.lift, metrics }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value }
}
