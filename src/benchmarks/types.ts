/**
 * Shared types for the reference benchmark wrappers under
 * `src/benchmarks/`. Each wrapper exports the three functions in
 * `BenchmarkAdapter` plus its own typed `DatasetItem` shape.
 */

import type { DispatchContext, Scenario } from '../campaign/types'
import type { RunSplitTag } from '../run-record'
import type { VerdictCertification } from '../verdict'
import type { BenchmarkDefinition } from './definition'
import type { BenchmarkResult } from './result'

export type BenchmarkTaskKind =
  | 'retrieval'
  | 'rag-answer'
  | 'hallucination'
  | 'kb-improvement'
  | 'routing'
  | 'custom'

export type BenchmarkFamily =
  | 'beir'
  | 'mteb-retrieval'
  | 'msmarco'
  | 'trec-dl'
  | 'miracl'
  | 'lotte'
  | 'bright'
  | 'crag'
  | 'hotpotqa'
  | 'kilt'
  | 'ragtruth'
  | 'faithbench'
  | 'first-party'
  | 'custom'

export interface BenchmarkDatasetItem<TPayload = unknown> {
  /** Stable dataset-local item id (used for split assignment + paper
   *  references). Unique within a benchmark. */
  id: string
  /** Free-form payload. Each benchmark defines its own shape. */
  payload: TPayload
  /** Optional precomputed split. When absent, adapters use assignSplit(id). */
  split?: RunSplitTag
  /** Benchmark family this row came from, e.g. `beir` or `crag`. */
  family?: BenchmarkFamily | string
  /** Benchmark-local task kind, e.g. retrieval vs answer quality. */
  taskKind?: BenchmarkTaskKind | string
  /** Slice labels such as language, domain, freshness, multihop, long-tail. */
  tags?: string[]
  /** Dataset provenance, version, URL, or license notes. */
  source?: BenchmarkSource
  metadata?: Record<string, unknown>
}

export interface BenchmarkEvaluation {
  /** [0, 1] score for the response on this item. Exact-match
   *  benchmarks use 0/1; partial-credit benchmarks may return
   *  fractional values. */
  score: number
  /**
   * Optional pass/fail projection. When absent the pass is undeclared: a pass rate over this
   * row reads `null` with reason `undeclared`. It is never derived from `score`.
   */
  passed?: boolean
  /** Numeric sub-metrics. These become report dimensions. */
  dimensions?: Record<string, number>
  /** Optional bag of raw scoring signals — e.g. parsed numeric
   *  answer, regex match, judge sub-scores. */
  raw: Record<string, unknown>
  /** Executed checker evidence, distinct from a planned definition's verification identity. */
  certification?: VerdictCertification
  notes?: string
}

export interface BenchmarkSource {
  name?: string
  url?: string
  version?: string
  /** The exact upstream revision, such as a git commit, when `version` names a release. */
  revision?: string
  license?: string
  citation?: string
  /** Where the upstream states how a result must be produced to count, such as leaderboard rules. */
  rules?: string
  /**
   * Whether the tasks or their solutions may be in a model's training data: `unknown` until
   * checked, `none-known`, `suspected`, or `confirmed` (then report results as historical).
   */
  contamination?: 'unknown' | 'none-known' | 'suspected' | 'confirmed'
}

/**
 * What a caller may ask of `loadDataset` beyond the split: a sample, or exact items. An adapter applies them with
 * `selectBenchmarkItems`: the asked `ids` that are in the split, in the asked order, then at most `limit` items.
 */
export interface BenchmarkLoadOptions {
  limit?: number
  ids?: readonly string[]
}

/**
 * What an agent runtime needs from a benchmark to run its items as agent turns, beyond loading and scoring. agent-eval
 * names the shapes and a runtime supplies the execution, so this package never imports a runtime: `TEvent` is the
 * runtime's own event type. `prompt` is required; every other hook is optional.
 */
export interface BenchmarkRuntimeHooks<TPayload = unknown, TArtifact = string, TEvent = unknown> {
  /** The task statement handed to the agent for one item. */
  prompt(item: BenchmarkDatasetItem<TPayload>): string
  /** Throw with actionable guidance when the benchmark's harness or grader cannot run on this host. */
  preflight?(): Promise<void>
  /** A known-good artifact, so a runner can check the grader before it spends model tokens. */
  goldArtifact?(item: BenchmarkDatasetItem<TPayload>): Promise<TArtifact | undefined>
  /** The judged artifact read from the run's collected events, when it is not the agent's final answer text. */
  output?: { parse(events: TEvent[]): TArtifact }
  /** A command run in the agent's workspace before the turn, such as checking the task's repository out at its base commit. */
  workspaceSetup?(item: BenchmarkDatasetItem<TPayload>): { command: string; cwd?: string }
  /** A command run in the agent's workspace after the turn whose output is the judged artifact, such as `git diff`. */
  workspaceExtract?(item: BenchmarkDatasetItem<TPayload>): { command: string; cwd?: string }
  /** A benchmark-owned worker, for a benchmark whose own protocol is the worker (an interactive episode); opaque here. */
  worker?(config: { model: string; routerBaseUrl: string; routerKey: string }): unknown
}

/** `BenchmarkLoadOptions` applied to one split's items: the asked ids present in the split, in order, then the limit. */
export function selectBenchmarkItems<T extends { id: string }>(
  items: readonly T[],
  options?: BenchmarkLoadOptions,
): T[] {
  let selected = [...items]
  if (options?.ids?.length) {
    const byId = new Map(items.map((item) => [item.id, item]))
    selected = options.ids.flatMap((id) => byId.get(id) ?? [])
  }
  return options?.limit === undefined ? selected : selected.slice(0, Math.max(0, options.limit))
}

/** Common signature implemented by every adapter under `src/benchmarks/*`. */
// `TPayload` is the per-item payload type; `_TItem` is preserved for
// downstream type-narrowing extensions (a richer `BenchmarkDatasetItem`
// subclass that adds e.g. provenance metadata) but is intentionally
// unused here. `noUnusedLocals` requires the leading underscore.
export interface BenchmarkAdapter<
  _TItem = unknown,
  TPayload = unknown,
  TArtifact = string,
  TEvent = unknown,
> {
  /** Stable benchmark id such as `beir/nfcorpus` or `crag/smoke`. */
  id?: string
  family?: BenchmarkFamily | string
  taskKind?: BenchmarkTaskKind | string
  description?: string
  source?: BenchmarkSource
  defaultMetric?: string
  /** Optional frozen measurement contract for a native or caller-owned benchmark. */
  definition?: BenchmarkDefinition
  /** Exact adapter/checker/projection implementation identity, included in resumable campaigns. */
  evaluationRef?: string
  /** Load the dataset for the given split. May hit the network on
   *  first call but should be cache-friendly. Adapters that don't
   *  ship the dataset itself MUST throw a clearly-marked error
   *  pointing the caller at the loader script. */
  loadDataset(
    split: RunSplitTag,
    options?: BenchmarkLoadOptions,
  ): Promise<BenchmarkDatasetItem<TPayload>[]>
  /** Present when an agent runtime can run this benchmark's items as agent turns. */
  runtime?: BenchmarkRuntimeHooks<TPayload, TArtifact, TEvent>
  /** Score a single response. Pure with respect to the inputs. */
  evaluate(item: BenchmarkDatasetItem<TPayload>, artifact: TArtifact): Promise<BenchmarkEvaluation>
  /** Optional identity-bound receipt, retained by the runner without executing the checker twice. */
  evaluateResult?(
    item: BenchmarkDatasetItem<TPayload>,
    artifact: TArtifact,
  ): Promise<BenchmarkResult>
  /** Deterministic split assignment via item id hashing. The
   *  fraction of items in each split is implementation-defined but
   *  MUST be stable across processes and platforms. */
  assignSplit(itemId: string): RunSplitTag
}

export interface BenchmarkScenario<TPayload = unknown> extends Scenario {
  kind: 'benchmark'
  benchmarkId: string
  family: BenchmarkFamily | string
  taskKind: BenchmarkTaskKind | string
  splitTag: RunSplitTag
  item: BenchmarkDatasetItem<TPayload>
}

export type BenchmarkResponder<TPayload = unknown, TArtifact = string> = (input: {
  scenario: BenchmarkScenario<TPayload>
  item: BenchmarkDatasetItem<TPayload>
  context: DispatchContext
}) => Promise<TArtifact> | TArtifact

// ── Deterministic split assignment ───────────────────────────────────

/**
 * 32-bit FNV-1a hash. Stable, allocation-free, deterministic across
 * runtimes. We use it to assign items to splits rather than depending
 * on a polyfilled crypto.subtle path.
 */
function fnv1a32(input: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i) & 0xff
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0
  }
  return h >>> 0
}

/** Split-assignment seed shared across all benchmarks. Bumping this
 *  value reshuffles every split — do NOT do that lightly. */
export const BENCHMARK_SPLIT_SEED = 'agent-eval-v1'

/**
 * Assign an item id to one of `'search' | 'dev' | 'holdout'` using a
 * stable 32-bit hash of `${seed}::${id}`. `cuts` [a, b] with 0 < a < b < 1 put
 * positions below a in search, below b in dev, the rest in holdout. Default [0.6, 0.8]:
 *
 *   search: 60%   (optimization-readable)
 *   dev:    20%   (held-out for tuning, leak-on-purpose during dev)
 *   holdout:20%   (paper-grade held-out, gated reads)
 */
export function deterministicSplit(
  itemId: string,
  seed: string = BENCHMARK_SPLIT_SEED,
  cuts: readonly [number, number] = [0.6, 0.8],
): RunSplitTag {
  const [a, b] = cuts
  if (!(a > 0 && a < b && b < 1))
    throw new RangeError(`split cuts need 0 < a < b < 1, got [${a}, ${b}]`)
  const pos = fnv1a32(`${seed}::${itemId}`) / 0x100000000
  if (pos < a) return 'search'
  if (pos < b) return 'dev'
  return 'holdout'
}
