/** Intake: the artifacts a caller already holds, registered as seeds before any cell is allocated. */
import { canonicalString } from '../ledger-core/canonical'
import { redactText } from '../trace/redact'
import type {
  RunSearchOptions,
  SearchIntakeBlob,
  SearchProposalResult,
} from './search-kernel-contract'
import { searchIntakeIndex, USD_TOLERANCE } from './search-kernel-contract'
import { assertSearchOrderSeed, SEARCH_ORDER_SALT, searchSeededOrder } from './search-kernel-order'
import { SearchProposalMethodSchema } from './search-ledger'
import type { SearchRecorder } from './search-ledger-recording'
import type {
  SearchAttemptAccounting,
  SearchLedgerHash,
  SearchReservation,
} from './search-ledger-types'
import type { SearchStateView } from './search-state'

interface SearchIntakeHost<TArtifact> {
  readonly state: SearchStateView
  readonly recorder: SearchRecorder
  readonly options: Pick<
    RunSearchOptions<TArtifact>,
    'proposer' | 'codec' | 'admit' | 'root' | 'signal'
  >
  refresh(): Promise<void>
  /** Keep a returned child in memory until the ledger registers its node. */
  hold(artifactDigest: string, artifact: TArtifact): void
  /** A node the intake registered takes the artifact held under its digest. */
  registered(nodeId: string, artifactDigest: string): void
  /** Spend of work whose result was lost. */
  interruptedAccounting(): SearchAttemptAccounting
}

/**
 * The intake step. It runs when the kernel starts, after the root is
 * registered and before the kernel allocates a cell, so every child is in the
 * ledger before any measurement exists. An intake is one `intake-<n>`
 * operation whose stored output names the children in registration order; the
 * kernel draws that order from the search seed, so it does not depend on how
 * the caller listed them.
 */
export class SearchKernelIntake<TArtifact> {
  constructor(private readonly host: SearchIntakeHost<TArtifact>) {}

  async run(): Promise<void> {
    const { proposer } = this.host.options
    // An intake an earlier process started and never recorded lost its
    // output: it is recorded failed, and the next attempt takes a new index.
    let next = 0
    let recorded: string | null = null
    for (; ; next++) {
      const operationId = `intake-${next}`
      const operation = this.host.state.operation(operationId)
      if (!operation) break
      if (!operation.recorded) {
        await this.host.recorder.recordOperation({
          operationId,
          operationKind: 'candidate-generation',
          execution: proposer.execution,
          outcome: {
            status: 'failed',
            failure: {
              code: 'interrupted',
              message: 'the search stopped while this intake ran; its output was lost',
            },
          },
          accounting: this.host.interruptedAccounting(),
        })
        await this.host.refresh()
      } else if (operation.outcome !== 'failed') {
        recorded = operationId
      }
    }
    if (recorded !== null) {
      await this.finish(recorded)
      return
    }
    if (!proposer.intake) return
    const searchId = this.host.recorder.searchId
    if (this.host.state.audit.cells.allocated > 0) {
      throw new Error(
        `runSearch: search ${searchId} allocated cells before any intake was recorded, and its proposer now declares one; a changed pool is a derived search`,
      )
    }
    const reservation = this.assertAdmitted()

    const operationId = `intake-${next}`
    await this.host.recorder.startOperation({
      operationId,
      operationKind: 'candidate-generation',
      reservation,
    })
    await this.host.refresh()
    const root = this.host.state.rootNodeId!
    const seed = this.host.state.header!.policy.seed
    const controller = new AbortController()
    const { signal } = this.host.options
    const onAbort = (): void => controller.abort(signal?.reason)
    if (signal?.aborted) onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    let result: SearchProposalResult<TArtifact>
    try {
      result = await proposer.intake({
        operationId,
        root: { nodeId: root, artifact: this.host.options.root },
        seed,
        signal: controller.signal,
      })
    } catch (error) {
      // An intake cut short by a stop stays unrecorded, as an interrupted
      // proposal does: the restart records it failed and asks again.
      if (!signal?.aborted) await this.recordFailure(operationId, error)
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }

    const outcome = result.outcome ?? ({ status: 'completed' } as const)
    const method = SearchProposalMethodSchema.parse({
      kind: proposer.kind,
      name: proposer.name,
      source: proposer.source,
    })
    const { codec, admit } = this.host.options
    const returned = outcome.status === 'failed' ? [] : result.children
    const rootDigest = this.host.state.node(root)!.artifactDigest
    const byDigest = new Map<string, SearchIntakeBlob['children'][number]>()
    const dropped: SearchLedgerHash[] = []
    for (const child of returned) {
      const node = codec.node(this.host.recorder, child.artifact)
      const named = codec.digest?.(child.artifact)
      if (named !== undefined && named !== node.artifactDigest) {
        return await this.refuse(
          operationId,
          `the codec names an intake child ${named} but stores it as ${node.artifactDigest}`,
        )
      }
      // The root, or an artifact returned again, is not a new node; the
      // record keeps its digest, so nothing the intake returned goes unseen.
      if (node.artifactDigest === rootDigest || byDigest.has(node.artifactDigest)) {
        dropped.push(node.artifactDigest)
        continue
      }
      byDigest.set(node.artifactDigest, {
        node,
        label: redactText(child.label, { profile: 'share' }),
        rationale: redactText(child.rationale, { profile: 'share' }),
        attribution: child.attribution ?? null,
        invalid: admit?.(child.artifact) ?? null,
      })
      this.host.hold(node.artifactDigest, child.artifact)
    }
    const declared = proposer.intakeChildren ?? 0
    if (byDigest.size > declared) {
      // The node budget and the claim were sized from the declaration, so an
      // intake that returns more would register nodes nothing priced.
      return await this.refuse(
        operationId,
        `the intake returned ${byDigest.size} distinct children, but its proposer declares at most ${declared} (intakeChildren)`,
      )
    }
    const blob: SearchIntakeBlob = {
      kind: 'search-intake',
      proposer: method,
      seed,
      returned: returned.length,
      dropped,
      children: searchSeededOrder([...byDigest.keys()], seed, SEARCH_ORDER_SALT.intake).map(
        (digest) => byDigest.get(digest)!,
      ),
    }
    await this.host.recorder.recordOperation({
      operationId,
      operationKind: 'candidate-generation',
      execution: result.execution ?? proposer.execution,
      outcome,
      accounting: result.accounting,
      artifacts: [this.host.recorder.blob('intake', blob)],
    })
    await this.host.refresh()
    if (outcome.status === 'failed') throw new Error(outcome.failure.message)
    await this.finish(operationId)
  }

  /**
   * Refuse an intake the search cannot hold, before it is asked: more declared
   * children than `maxNodes` leaves room for, or an intake price the cap does
   * not admit. Returns the reservation the intake runs under. A proposer with
   * no intake, and a search whose intake is already recorded, pass.
   */
  assertAdmitted(): SearchReservation | null {
    const { proposer } = this.host.options
    if (!proposer.intake) return null
    const state = this.host.state
    for (let index = 0; ; index++) {
      const operation = state.operation(`intake-${index}`)
      if (!operation) break
      if (operation.recorded && operation.outcome !== 'failed') return null
    }
    const searchId = this.host.recorder.searchId
    // The registration order is drawn from the search seed.
    assertSearchOrderSeed(state.header!.policy.seed, `runSearch: search ${searchId}'s intake`)
    const { maxNodes } = state.header!.budget
    const room = maxNodes === null ? Number.POSITIVE_INFINITY : maxNodes - state.audit.nodes
    const declared = proposer.intakeChildren ?? 0
    if (declared > room) {
      throw new Error(
        `runSearch: search ${searchId} declares an intake of ${declared} children, but its maxNodes ${String(maxNodes)} leaves room for ${room}`,
      )
    }
    const usd = proposer.intakeReservationUsd ?? 0
    if (!Number.isFinite(usd) || usd < 0) {
      throw new TypeError('runSearch: intakeReservationUsd must be a finite non-negative number')
    }
    if (usd === 0) return null
    const { headroomUsd } = state.budget
    if (headroomUsd !== null && usd > headroomUsd + USD_TOLERANCE) {
      throw new Error(
        `runSearch: search ${searchId} prices its intake at $${usd}, but its cap leaves $${headroomUsd}`,
      )
    }
    return { kind: 'estimate', usd }
  }

  /** Register every child a recorded intake holds, each once. */
  private async finish(operationId: string): Promise<void> {
    const operation = this.host.state.operation(operationId)!
    const ref = operation.artifacts.find((artifact) => artifact.role === 'intake')
    if (!ref) {
      throw new Error(`runSearch: the ${operationId} operation has no stored intake`)
    }
    const blob = this.host.recorder.readBlob(ref) as SearchIntakeBlob
    const { proposer } = this.host.options
    if (
      proposer.intake &&
      canonicalString(blob.proposer.source) !== canonicalString(proposer.source)
    ) {
      throw new Error(
        `runSearch: search ${this.host.recorder.searchId} took its intake from ${blob.proposer.source.uri} at ${blob.proposer.source.revision}, not ${proposer.source.uri} at ${proposer.source.revision}; a changed pool is a derived search`,
      )
    }
    const index = searchIntakeIndex(operationId)!
    for (const [position, child] of blob.children.entries()) {
      const { nodeId } = await this.host.recorder.registerNode(child.node)
      this.host.registered(nodeId, child.node.artifactDigest)
      const edgeId = await this.host.recorder.recordEdge({
        childNodeId: nodeId,
        parents: [],
        operator: 'seed',
        attribution: 'explicit',
        proposer: null,
        proposalKey: `intake-${index}:${position}`,
        rationale:
          child.rationale.length > 0
            ? child.rationale
            : { unknown: 'the artifact is caller-supplied and came with no rationale' },
        diffs: [],
        label: child.label,
      })
      await this.host.refresh()
      const node = this.host.state.node(nodeId)!
      // A node whose first edge is another one was decided by that edge.
      if (node.edgeIds[0] !== edgeId) continue
      if (child.invalid !== null && node.status !== 'invalid') {
        await this.host.recorder.decideNode({
          nodeId,
          decision: { status: 'invalid' },
          rule: 'admission',
          reason: child.invalid,
        })
        await this.host.refresh()
      }
    }
  }

  /** Record the intake failed with `why` and stop the search with it. */
  private async refuse(operationId: string, why: string): Promise<never> {
    const error = new Error(`runSearch: search ${this.host.recorder.searchId}: ${why}`)
    await this.recordFailure(operationId, error)
    throw error
  }

  private async recordFailure(operationId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    await this.host.recorder.recordOperation({
      operationId,
      operationKind: 'candidate-generation',
      execution: this.host.options.proposer.execution,
      outcome: {
        status: 'failed',
        failure: {
          code: 'proposer-error',
          message:
            redactText(message, { profile: 'share' }).trim() ||
            'the intake failed without a message',
        },
      },
      accounting: this.host.interruptedAccounting(),
    })
    await this.host.refresh()
  }
}
