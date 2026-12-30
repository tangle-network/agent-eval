import { ValidationError } from '../errors'
import {
  defineEvaluationClaim,
  type EvaluationClaim,
  summarizeEvaluationUnits,
} from '../experiment/claim'
import {
  FinalEvidenceConflictError,
  FinalEvidenceError,
  type FinalEvidenceLedger,
  type FinalEvidenceRecord,
  type FinalEvidenceReservation,
} from '../experiment/final-evidence'
import {
  compareCodeUnits,
  hashCanonical,
  LEDGER_HASH_PATTERN,
  type LedgerHash,
} from '../ledger-core/canonical'
import { contentHash } from '../verdict-cache'
import type { SearchClaimPlan } from './search-claim'
import { CLAIM_OPERATION, type RunSearchOptions } from './search-kernel-contract'
import type { SearchRecorder } from './search-ledger-recording'
import type { SearchOpenedEvent, SearchTask } from './search-ledger-types'
import type { SearchStateView } from './search-state'
import type { MutableSurface, Scenario } from './types'

/** Durable final-data policy. Keep its ledger shared across related campaigns. */
export interface FinalEvidencePolicy {
  ledger: FinalEvidenceLedger
  requestId: string
  evaluatorDigest: LedgerHash
  /** Immutable task/evidence content identities for every final and development scenario.
   * Exclude display ids, statistical grouping labels and run identifiers from the digest. */
  sourceDigestByScenarioId?: ReadonlyMap<string, LedgerHash>
}

export interface FinalEvidenceUse {
  claim: EvaluationClaim
  record: FinalEvidenceRecord
}

/** Capture identities before an asynchronous search can mutate its caller's options. */
export function captureFinalEvidencePolicy(policy: FinalEvidencePolicy): FinalEvidencePolicy {
  return Object.freeze({
    ledger: policy.ledger,
    requestId: policy.requestId,
    evaluatorDigest: policy.evaluatorDigest,
    ...(policy.sourceDigestByScenarioId === undefined
      ? {}
      : {
          sourceDigestByScenarioId: new Map(policy.sourceDigestByScenarioId),
        }),
  })
}

/** Capture an optional policy, requiring one for a claim with a registered minimum. */
export function captureClaimEvidencePolicy(
  claim: EvaluationClaim | undefined,
  policy: FinalEvidencePolicy | undefined,
): FinalEvidencePolicy | undefined {
  if (claim?.requiredFinalUnits !== undefined && !policy)
    throw new ValidationError(
      'a claim with requiredFinalUnits needs the shared final evidence policy',
    )
  return policy && captureFinalEvidencePolicy(policy)
}

/** Opt into content-based exposure checks without teaching Eval a product's input schema. */
export function withFinalEvidenceSources(
  policy: FinalEvidencePolicy,
  sourceDigestByScenarioId: ReadonlyMap<string, LedgerHash>,
): FinalEvidencePolicy {
  assertSourceIdentities(sourceDigestByScenarioId)
  return captureFinalEvidencePolicy({ ...policy, sourceDigestByScenarioId })
}

function assertSourceIdentities(sources: ReadonlyMap<string, LedgerHash>): void {
  for (const [id, source] of sources)
    if (!id.trim() || !LEDGER_HASH_PATTERN.test(source))
      throw new ValidationError(
        'final evidence source identities require scenario ids and content digests',
      )
}

export function evaluationUnitMap<TScenario extends Scenario>(
  claim: EvaluationClaim,
  scenarios: readonly TScenario[],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  for (const scenario of scenarios) {
    const summary = summarizeEvaluationUnits(claim, [scenario])
    const unit = summary.units[0]
    if (!unit)
      throw new ValidationError('final evidence has a scenario without an independent unit')
    if (map.has(scenario.id)) throw new ValidationError(`duplicate final scenario '${scenario.id}'`)
    map.set(scenario.id, unit.id)
  }
  return map
}

/** Shared source variants cannot serve as unseen-unit evidence after development. A method that
 *  `learnsByUnit` may not meet a final case again under another unit name either. */
export function assertIndependentEvaluationSplit<TScenario extends Scenario>(
  claim: EvaluationClaim,
  finalScenarios: readonly TScenario[],
  developmentScenarios: readonly TScenario[],
  learnsByUnit = false,
): void {
  const finalUnitIds = new Set(evaluationUnitMap(claim, finalScenarios).values())
  const developmentUnits = summarizeEvaluationUnits(claim, developmentScenarios)
  const overlap = developmentUnits.units.filter((unit) => finalUnitIds.has(unit.id))
  if (overlap.length) {
    throw new ValidationError(
      `development and final evidence share independent units: ${overlap.map((unit) => unit.id).join(', ')}`,
    )
  }
  if (!learnsByUnit) return
  const taught = new Map(
    developmentScenarios.map((scenario) => [taskDigest(scenario, claim), scenario.id]),
  )
  for (const scenario of finalScenarios) {
    const digest = taskDigest(scenario, claim)
    const same = digest === undefined ? undefined : taught.get(digest)
    if (same !== undefined) {
      throw new ValidationError(
        `final case '${scenario.id}' and development case '${same}' are the same apart from their id and '${claim.independentUnit}'; keep one, or give each case what tells its task apart`,
      )
    }
  }
}

/** What a case asks, without the names it goes by. Undefined for one that only names its task. */
function taskDigest(scenario: Scenario, claim: EvaluationClaim): string | undefined {
  const { id: _id, seedGroup: _seedGroup, ...named } = scenario
  const task = withoutField(named, claim.independentUnit.split('.'))
  const asks = Object.keys(task).some((key) => key !== 'kind' && key !== 'tags')
  return asks ? contentHash(task) : undefined
}

/** A record without one field, or the parents that field leaves empty. */
function withoutField(record: object, [key = '', ...rest]: string[]): Record<string, unknown> {
  const { [key]: value, ...others } = record as Record<string, unknown>
  const left = rest.length > 0 ? withoutField(value as object, rest) : {}
  return Object.keys(left).length > 0 ? { ...others, [key]: left } : others
}

function finalEvidenceReservation<TScenario extends Scenario>(
  policy: FinalEvidencePolicy,
  claimInput: EvaluationClaim | undefined,
  scenarios: readonly TScenario[],
  developmentScenarios: readonly TScenario[],
  searchId?: string,
): { claim: EvaluationClaim; reservation: FinalEvidenceReservation } {
  if (claimInput === undefined)
    throw new ValidationError('fresh final evidence requires an evaluation claim')
  const claim = defineEvaluationClaim(claimInput)
  if (claim.use === 'development') {
    throw new ValidationError('final evidence requires a comparison or certification claim')
  }
  if (!LEDGER_HASH_PATTERN.test(policy.evaluatorDigest)) {
    throw new ValidationError('final evidence requires the evaluator content digest')
  }
  if (claim.requiredFinalUnits !== undefined && scenarios.length === 0)
    refuseInsufficientUnits(claim.requiredFinalUnits, 0)
  const units = evaluationUnitMap(claim, scenarios)
  const finalUnitIds = new Set(units.values())
  assertIndependentEvaluationSplit(claim, scenarios, developmentScenarios)
  const sources = policy.sourceDigestByScenarioId
  let sourceDigests: LedgerHash[] | undefined
  let developmentSourceDigests: LedgerHash[] | undefined
  if (sources !== undefined) {
    assertSourceIdentities(sources)
    for (const scenario of [...scenarios, ...developmentScenarios])
      if (!sources.has(scenario.id))
        throw new ValidationError(`final evidence source identity is missing for '${scenario.id}'`)
    const finalIds = new Set(scenarios.map((scenario) => scenario.id))
    sourceDigests = [...new Set(scenarios.map((scenario) => sources.get(scenario.id)!))].sort(
      compareCodeUnits,
    )
    developmentSourceDigests = [
      ...new Set([...sources].filter(([id]) => !finalIds.has(id)).map(([, source]) => source)),
    ].sort(compareCodeUnits)
    if (sourceDigests.some((source) => developmentSourceDigests!.includes(source)))
      throw new ValidationError('development and final evidence share source content')
    assertSourceUnitBindings(units, sources)
  }
  return {
    claim,
    reservation: {
      requestId: policy.requestId,
      claimDigest: hashCanonical({
        claim,
        evaluatorDigest: policy.evaluatorDigest,
        ...(searchId === undefined ? {} : { searchId }),
      }),
      populationId: claim.population.id,
      inputDigest: hashCanonical([...scenarios].sort((a, b) => compareCodeUnits(a.id, b.id))),
      unitIds: [...finalUnitIds].sort(compareCodeUnits),
      ...(sourceDigests === undefined ? {} : { sourceDigests, developmentSourceDigests }),
    },
  }
}

/** Reserve before search. An identical retry may resume until final data is exposed. */
export async function reserveFinalEvidence<TScenario extends Scenario>(
  policy: FinalEvidencePolicy,
  claimInput: EvaluationClaim | undefined,
  scenarios: readonly TScenario[],
  developmentScenarios: readonly TScenario[] = [],
): Promise<FinalEvidenceUse> {
  policy = captureFinalEvidencePolicy(policy)
  const { claim, reservation } = finalEvidenceReservation(
    policy,
    claimInput,
    scenarios,
    developmentScenarios,
  )
  const record = await reserveSearchUnits(
    policy,
    reservation,
    evaluationUnitMap(claim, scenarios),
    claim.requiredFinalUnits,
  )
  if (record.exposure !== null) {
    throw new FinalEvidenceConflictError(
      `final evidence for '${policy.requestId}' was already exposed; read its recorded result or use fresh evidence`,
    )
  }
  return { claim, record }
}

/** Append exposure before dispatch, so a failed or interrupted measurement still consumes evidence. */
export async function exposeFinalEvidence<TScenario extends Scenario>(
  policy: FinalEvidencePolicy,
  claim: EvaluationClaim | undefined,
  scenarios: readonly TScenario[],
  surfaces: readonly MutableSurface[],
): Promise<FinalEvidenceUse> {
  policy = captureFinalEvidencePolicy(policy)
  const measurement = {
    evaluatorDigest: policy.evaluatorDigest,
    candidateDigests: surfaces.map((surface) => hashCanonical(surface)),
  }
  const reserved = await reserveFinalEvidence(policy, claim, scenarios)
  const result = await policy.ledger.expose(policy.requestId, measurement)
  if (!result.succeeded) throw new FinalEvidenceError(result.error.kind, result.error.message)
  if (result.value.replayed) {
    throw new FinalEvidenceConflictError(
      `final evidence for '${policy.requestId}' is already being measured`,
    )
  }
  return { claim: reserved.claim, record: result.value.record }
}

type BeforeSearchClaim = NonNullable<RunSearchOptions<unknown>['beforeClaim']>
type SearchClaimExposure = Parameters<BeforeSearchClaim>[0]

function sealedSearchClaim(
  recorder: SearchRecorder,
  state: SearchStateView,
): SearchClaimExposure | null {
  const operation = state.operation(CLAIM_OPERATION)
  if (!operation) return null
  const reference = operation.artifacts.find((artifact) => artifact.role === 'claim-plan')
  if (!reference) throw new ValidationError('final evidence: search claim has no stored plan')
  const plan = recorder.readBlob(reference) as SearchClaimPlan
  if (plan.kind !== 'search-claim-plan') {
    throw new ValidationError('final evidence: search claim has an invalid plan')
  }
  if (plan.test !== 'run') return null
  return {
    searchId: recorder.searchId,
    claim: state.header!.objective.claim,
    plan,
    candidateDigests: [state.rootNodeId!, ...plan.finalists.map((finalist) => finalist.nodeId)].map(
      (nodeId) => {
        const node = state.node(nodeId)
        if (!node) throw new ValidationError('final evidence: sealed candidate is missing')
        return node.artifactDigest
      },
    ),
    tasks: state.header!.splits.test.tasks,
  }
}

function assertSearchScenarioUnits(
  units: ReadonlyMap<string, string>,
  tasks: readonly SearchTask[],
): void {
  if (units.size !== tasks.length || tasks.some((task) => units.get(task.taskId) !== task.unitId)) {
    throw new ValidationError('final evidence scenarios do not match the search task units')
  }
}

export interface SearchFinalEvidenceInput<TScenario extends Scenario = Scenario> {
  policy: FinalEvidencePolicy
  finalScenarios: readonly TScenario[]
  developmentScenarios: readonly TScenario[]
}

type BoundSearchEvidence = { beforeClaim: BeforeSearchClaim; receipt: () => FinalEvidenceUse }

/** Reserve before development; expose only the recorder's durable sealed roster. */
export async function prepareSearchFinalEvidence<TScenario extends Scenario>(
  input: SearchFinalEvidenceInput<TScenario> & { recorder: SearchRecorder; claim: EvaluationClaim },
): Promise<BoundSearchEvidence> {
  const state = await input.recorder.state()
  if (!state.header || hashCanonical(state.header.objective.claim) !== hashCanonical(input.claim)) {
    throw new ValidationError('final evidence claim does not match the opened search')
  }
  return bindSearchFinalEvidence(
    input,
    state,
    state.header,
    state.header.objective.claim.requiredFinalUnits,
  )
}

/** Distinct unused independent units in a candidate pool. This read is advisory;
 * the shared journal's locked reserve at search open enforces capacity. */
export async function countUnusedFinalUnits<TScenario extends Scenario>(
  policy: Pick<FinalEvidencePolicy, 'ledger' | 'sourceDigestByScenarioId'>,
  claim: EvaluationClaim,
  scenarios: readonly TScenario[],
): Promise<number> {
  const units = evaluationUnitMap(claim, scenarios)
  const sources = policy.sourceDigestByScenarioId && new Map(policy.sourceDigestByScenarioId)
  if (sources) {
    assertSourceIdentities(sources)
    assertSourceUnitBindings(units, sources)
  }
  const records = await readFinalHistory(policy.ledger)
  return unusedUnitCount(records, units, sources)
}

function assertSourceUnitBindings(
  units: ReadonlyMap<string, string>,
  sources: ReadonlyMap<string, LedgerHash>,
): void {
  const unitBySource = new Map<LedgerHash, string>()
  for (const [id, unit] of units) {
    const source = sources.get(id)
    if (!source) throw new ValidationError(`final evidence source identity is missing for '${id}'`)
    if (unitBySource.has(source) && unitBySource.get(source) !== unit) {
      throw new ValidationError(
        'identical final source content cannot name different independent units',
      )
    }
    unitBySource.set(source, unit)
  }
}

async function readFinalHistory(ledger: FinalEvidenceLedger): Promise<FinalEvidenceRecord[]> {
  const history = await ledger.read()
  if (!history.succeeded) throw new FinalEvidenceError(history.error.kind, history.error.message)
  return history.value
}

/**
 * Independent units of `scenarios` the shared ledger holds for a request other
 * than `policy.requestId`: reserved or exposed as final evidence, or, with
 * source identities, sharing a source another request used. A search draws
 * its sealed units from the rest. This read is advisory; the shared journal's
 * locked reserve at search open enforces it.
 */
export async function finalUnitsHeldElsewhere<TScenario extends Scenario>(
  policy: Pick<FinalEvidencePolicy, 'ledger' | 'requestId' | 'sourceDigestByScenarioId'>,
  claim: EvaluationClaim,
  scenarios: readonly TScenario[],
): Promise<Set<string>> {
  const units = evaluationUnitMap(claim, scenarios)
  const sources = policy.sourceDigestByScenarioId && new Map(policy.sourceDigestByScenarioId)
  if (sources) {
    assertSourceIdentities(sources)
    assertSourceUnitBindings(units, sources)
  }
  const records = await readFinalHistory(policy.ledger)
  return unavailableUnits(records, units, sources, policy.requestId)
}

function unusedUnitCount(
  records: FinalEvidenceRecord[],
  units: ReadonlyMap<string, string>,
  sourceById: ReadonlyMap<string, LedgerHash> | undefined,
  resumeRequestId?: string,
): number {
  const held = unavailableUnits(records, units, sourceById, resumeRequestId)
  return new Set([...units.values()].filter((unit) => !held.has(unit))).size
}

/** The units of `units` an earlier request reserved, exposed or used by source. */
function unavailableUnits(
  records: FinalEvidenceRecord[],
  units: ReadonlyMap<string, string>,
  sourceById: ReadonlyMap<string, LedgerHash> | undefined,
  resumeRequestId?: string,
): Set<string> {
  const unavailable = new Set<string>()
  const sources = new Set<string>()
  for (const { reservation } of records) {
    if (reservation.requestId === resumeRequestId) continue
    if (Boolean(reservation.sourceDigests) !== Boolean(sourceById)) {
      throw new FinalEvidenceConflictError(
        'comparable source identities are required to count unused units',
      )
    }
    for (const id of reservation.unitIds) unavailable.add(id)
    for (const source of reservation.sourceDigests ?? []) sources.add(source)
    for (const source of reservation.developmentSourceDigests ?? []) sources.add(source)
  }
  const held = new Set<string>()
  for (const [id, unit] of units) {
    const source = sourceById?.get(id)
    if (unavailable.has(unit) || (source !== undefined && sources.has(source))) held.add(unit)
  }
  return held
}

async function assertUnusedCapacity(
  policy: FinalEvidencePolicy,
  units: ReadonlyMap<string, string>,
  required: number,
  expectedReservation?: LedgerHash,
): Promise<void> {
  const records = await readFinalHistory(policy.ledger)
  if (expectedReservation && !records.some((r) => r.reservationHash === expectedReservation)) {
    throw new FinalEvidenceConflictError(
      'the shared ledger does not contain the opening reservation',
    )
  }
  const unused = unusedUnitCount(records, units, policy.sourceDigestByScenarioId, policy.requestId)
  if (unused < required) refuseInsufficientUnits(required, unused)
}

function refuseInsufficientUnits(required: number, unused: number): never {
  throw new FinalEvidenceConflictError(
    `final evidence requires ${required} independent units; ${unused} unused in the fixed roster`,
  )
}

async function reserveSearchUnits(
  policy: FinalEvidencePolicy,
  reservation: FinalEvidenceReservation,
  units: ReadonlyMap<string, string>,
  requiredUnits?: number,
  expectedReservation?: LedgerHash,
): Promise<FinalEvidenceRecord> {
  const needed = Math.max(requiredUnits ?? 0, reservation.unitIds.length)
  if (requiredUnits !== undefined)
    await assertUnusedCapacity(policy, units, needed, expectedReservation)
  const reserved = await policy.ledger.reserve(reservation)
  if (!reserved.succeeded) {
    if (requiredUnits !== undefined && reserved.error.kind === 'conflict')
      await assertUnusedCapacity(policy, units, needed)
    throw new FinalEvidenceError(reserved.error.kind, reserved.error.message)
  }
  return reserved.value.record
}

/** @internal Bind a new opening or resume its exact claim from the shared ledger. */
export async function bindSearchFinalEvidence(
  input: SearchFinalEvidenceInput & { recorder: SearchRecorder },
  state: SearchStateView,
  header: SearchOpenedEvent,
  requiredUnits?: number,
): Promise<BoundSearchEvidence> {
  const policy = captureFinalEvidencePolicy(input.policy)
  const { recorder } = input
  const { claim, reservation } = finalEvidenceReservation(
    policy,
    header.objective.claim,
    input.finalScenarios,
    input.developmentScenarios,
    recorder.searchId,
  )
  const finalUnits = evaluationUnitMap(claim, input.finalScenarios)
  const developmentUnits = evaluationUnitMap(claim, input.developmentScenarios)
  assertSearchScenarioUnits(finalUnits, header.splits.test.tasks)
  assertSearchScenarioUnits(developmentUnits, [
    ...header.splits.train.tasks,
    ...header.splits.selection.tasks,
  ])
  const record = await reserveSearchUnits(
    policy,
    reservation,
    finalUnits,
    requiredUnits,
    state.header?.finalEvidence?.reservationHash,
  )
  let use: FinalEvidenceUse = { claim, record }
  const expose = async (sealed: SearchClaimExposure): Promise<void> => {
    const exposed = await policy.ledger.expose(policy.requestId, {
      evaluatorDigest: policy.evaluatorDigest,
      candidateDigests: [...sealed.candidateDigests],
    })
    if (!exposed.succeeded) throw new FinalEvidenceError(exposed.error.kind, exposed.error.message)
    use = { claim, record: exposed.value.record }
  }
  if (use.record.exposure !== null) {
    const sealed = sealedSearchClaim(recorder, state)
    if (!sealed) {
      throw new FinalEvidenceConflictError('exposed final evidence requires the same sealed search')
    }
    await expose(sealed)
  } else if (state.cells().some((cell) => cell.split === 'test')) {
    throw new FinalEvidenceConflictError('search test cells exist without prior final exposure')
  }
  return {
    beforeClaim: async (descriptor) => {
      const sealed = sealedSearchClaim(recorder, await recorder.state())
      if (!sealed || hashCanonical(descriptor) !== hashCanonical(sealed)) {
        throw new FinalEvidenceConflictError(
          'final exposure does not match the sealed search claim',
        )
      }
      await expose(sealed)
    },
    receipt: () => structuredClone(use),
  }
}
