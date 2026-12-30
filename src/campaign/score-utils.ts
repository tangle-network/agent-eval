/**
 * Shared campaign-score reductions used by every optimizer preset
 * (`runOptimization`, external optimization methods, `compareOptimizationMethods`).
 * "composite of a campaign" and "per-scenario / per-dimension breakdown" so
 * the optimizers cannot drift on how a surface's score is computed.
 */

import { excerptEvidence } from '../reflective-mutation'
import { assertJsonValue } from './external-optimizer-contracts'
import { aggregatePairedHoldout, pairHoldout } from './gates/statistical-heldout'
import { projectCampaignCellQuality } from './run-record'
import type { CampaignCellResult, CampaignResult, JudgeScore, Scenario } from './types'

export interface CampaignComparisonUnits {
  pairedCellN: number
  unitIds: string[]
  /** Cells with no complete quality score on either arm. */
  unscoredCellIds: string[]
  /** Present when repetitions and source variants share an independent unit. */
  independentUnitByScenarioId?: Record<string, string>
}

/** Reduce complete paired cells using the same observation units as held-out inference. */
export function pairedCampaignComposites<TArtifact, TScenario extends Scenario>(
  baseline: CampaignResult<TArtifact, TScenario>,
  candidate: CampaignResult<TArtifact, TScenario>,
  independentUnitByScenarioId?: ReadonlyMap<string, string>,
): {
  before: number[]
  after: number[]
  beforeMean: number
  afterMean: number
  observations: CampaignComparisonUnits
} {
  const scoresByCell = (campaign: CampaignResult<TArtifact, TScenario>) => {
    const scores = new Map<string, Record<string, JudgeScore>>()
    for (const cell of campaign.cells) {
      if (scores.has(cell.cellId)) {
        throw new Error(`pairedCampaignComposites: duplicate cell '${cell.cellId}'`)
      }
      const quality = projectCampaignCellQuality(cell)
      scores.set(cell.cellId, quality.score === undefined ? {} : quality.successfulJudgeScores)
    }
    return scores
  }
  const scenarioIds = new Set(
    [...baseline.cells, ...candidate.cells].map((cell) => cell.scenarioId),
  )
  const paired = pairHoldout(
    scoresByCell(candidate),
    scoresByCell(baseline),
    scenarioIds,
    (score) => score.composite,
  )
  const observations = aggregatePairedHoldout(paired, independentUnitByScenarioId)
  const scoredCellIds = new Set(paired.cellIds)
  if (observations.before.length === 0) {
    throw new Error('pairedCampaignComposites: campaigns have no paired quality scores')
  }
  return {
    before: observations.before,
    after: observations.after,
    beforeMean:
      observations.before.reduce((sum, score) => sum + score, 0) / observations.before.length,
    afterMean:
      observations.after.reduce((sum, score) => sum + score, 0) / observations.after.length,
    observations: {
      pairedCellN: paired.cellIds.length,
      unitIds: observations.unitIds,
      unscoredCellIds: baseline.cells
        .filter((cell) => !scoredCellIds.has(cell.cellId))
        .map((cell) => cell.cellId)
        .sort(),
      ...(independentUnitByScenarioId
        ? {
            independentUnitByScenarioId: Object.fromEntries(
              [...scenarioIds].sort().map((id) => [id, independentUnitByScenarioId.get(id)!]),
            ),
          }
        : {}),
    },
  }
}

/** Mean composite across cells with complete task-quality evidence.
 *  Partial judge results remain on their cells but never enter this value.
 *  A campaign with no complete score has no numeric mean and fails loudly. */
export function campaignMeanComposite<TArtifact, TScenario extends Scenario>(
  campaign: CampaignResult<TArtifact, TScenario>,
): number {
  const mean = campaignMeanCompositeOrNull(campaign)
  if (mean === null) {
    throw new Error('campaignMeanComposite: campaign has no complete cell-quality scores')
  }
  return mean
}

/** Nullable campaign mean for wire and report fields that represent missing quality. */
export function campaignMeanCompositeOrNull<TArtifact, TScenario extends Scenario>(
  campaign: CampaignResult<TArtifact, TScenario>,
): number | null {
  const scores = campaign.cells.flatMap((cell) => {
    const score = projectCampaignCellQuality(cell).score
    return score === undefined ? [] : [score]
  })
  return scores.length === 0 ? null : scores.reduce((sum, score) => sum + score, 0) / scores.length
}

export interface CampaignBreakdown {
  /** Mean score per judge dimension across all cells. */
  dimensions: Record<string, number>
  /** Per-scenario composite (mean over reps + judges) + the judge's free-form
   *  `notes` for that scenario (the "why" a reflective proposer grounds on) +
   *  an optional `emitted` excerpt of the candidate's raw output (the "what it
   *  actually did" a reflective proposer grounds on). */
  scenarios: Array<{ scenarioId: string; composite: number; notes?: string; emitted?: string }>
}

/** How a caller describes an artifact to an optimizer. Return undefined to omit it.
 * The same hook serves native reflection and external optimizer callbacks. */
export type DescribeArtifact<TArtifact, TScenario extends Scenario> = (
  artifact: TArtifact,
  scenario: TScenario,
) => unknown

/**
 * What a `describeArtifact` hook returns to say which part of the evidence concerns which
 * component of the candidate, for example each graph node's own output. GEPA then revises a
 * component from that component's part and `shared`, not from every other component's evidence.
 */
export interface ComponentEvidence {
  readonly kind: 'component-evidence'
  /**
   * Component name to its evidence, undefined for a component this run never reached. Each name
   * must be a component of the complete candidate; a scoped search leaves out those it does not hold.
   */
  readonly components: Readonly<Record<string, unknown>>
  /** Evidence every component's revision reads, such as the final answer. */
  readonly shared?: unknown
}

export function isComponentEvidence(value: unknown): value is ComponentEvidence {
  if (!value || typeof value !== 'object') return false
  const { kind, components } = value as Partial<ComponentEvidence>
  if (kind !== 'component-evidence') return false
  if (!components || typeof components !== 'object' || Array.isArray(components)) {
    throw new TypeError('component evidence needs a components object, keyed by component name')
  }
  return true
}

export interface ArtifactEvidenceOptions<TArtifact, TScenario extends Scenario> {
  /** Overrides the default artifact excerpt. Return undefined to omit the artifact. */
  describeArtifact?: DescribeArtifact<TArtifact, TScenario>
  /** The scenarios the campaign ran, which `describeArtifact` receives. Required with it. */
  scenarios?: readonly TScenario[]
}

/** A designated judge's outcome dimension, on its original measurement scale. */
export interface ContrastiveEvidencePolicy {
  readonly judge: string
  readonly dimension: string
  readonly failureAtMost: number
  readonly successAtLeast: number
}

/**
 * What a scored cell shows an optimizer about what the agent did. An explicit
 * descriptor selects the evidence for any artifact. Without one, only a
 * nonblank string artifact is shown. String evidence is excerpted, a
 * component's own string evidence too, and other JSON values are kept whole.
 */
function cellArtifactEvidence<TArtifact, TScenario extends Scenario>(
  artifact: TArtifact,
  scenario: TScenario,
  describeArtifact?: DescribeArtifact<TArtifact, TScenario>,
): unknown {
  if (!describeArtifact) {
    return typeof artifact === 'string' && artifact.trim().length > 0
      ? excerptEvidence(artifact)
      : undefined
  }
  const described = structuredClone(describeArtifact(artifact, scenario))
  if (described === undefined) return undefined
  const excerpt = (value: unknown) => {
    assertJsonValue(value, `described artifact for '${scenario.id}'`)
    return typeof value === 'string' ? excerptEvidence(value) : value
  }
  if (!isComponentEvidence(described)) return excerpt(described)
  const { kind, components, shared } = described
  return {
    kind,
    components: Object.fromEntries(
      Object.entries(components)
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => [name, excerpt(value)]),
    ),
    ...(shared === undefined ? {} : { shared: excerpt(shared) }),
  } satisfies ComponentEvidence
}

/** An informative contrast needs two complete grades and two observed artifacts
 * from the same task. A score between the two thresholds is not a label. */
export function campaignContrastiveEvidence<TArtifact, TScenario extends Scenario>(
  cells: readonly CampaignCellResult<TArtifact>[],
  scenario: TScenario,
  policy: ContrastiveEvidencePolicy,
  describeArtifact?: DescribeArtifact<TArtifact, TScenario>,
) {
  type GradedCell = { cell: CampaignCellResult<TArtifact>; score: number; notes: string }
  const successful: GradedCell[] = []
  const failed: GradedCell[] = []
  for (const cell of cells) {
    if (cell.scenarioId !== scenario.id) continue
    const quality = projectCampaignCellQuality(cell)
    if (quality.score === undefined) continue
    if (!Object.hasOwn(quality.successfulJudgeScores, policy.judge)) continue
    const judge = quality.successfulJudgeScores[policy.judge]
    if (!judge || !Object.hasOwn(judge.dimensions, policy.dimension)) continue
    const score = judge.dimensions[policy.dimension]
    if (score === undefined || !Number.isFinite(score)) continue
    const graded = { cell, score, notes: judge.notes }
    if (score >= policy.successAtLeast) successful.push(graded)
    if (score <= policy.failureAtMost) failed.push(graded)
  }
  if (successful.length === 0 || failed.length === 0) return undefined

  const firstObserved = (ranked: GradedCell[]) => {
    for (const { cell, score, notes } of ranked) {
      const artifact = cellArtifactEvidence(cell.artifact, scenario, describeArtifact)
      if (artifact !== undefined) {
        return { rep: cell.rep, score, artifact, ...(notes.trim() ? { notes } : {}) }
      }
    }
    return undefined
  }
  // Callback completion order is nondeterministic when replicates run in parallel.
  const success = firstObserved(
    successful.sort((left, right) => right.score - left.score || left.cell.rep - right.cell.rep),
  )
  const failure = firstObserved(
    failed.sort((left, right) => left.score - right.score || left.cell.rep - right.cell.rep),
  )
  return success && failure
    ? { judge: policy.judge, dimension: policy.dimension, failure, success }
    : undefined
}

/** Evidence as reflection-prompt text: a string as is, a described value as its
 *  JSON, excerpted to the same bound. */
function artifactEvidenceText(evidence: unknown): string | undefined {
  if (evidence === undefined) return undefined
  return excerptEvidence(typeof evidence === 'string' ? evidence : JSON.stringify(evidence))
}

/** Each scenario's evidence: `cellArtifactEvidence` of its lowest-composite
 *  scored cell, because reflection grounds on the failure. */
export function campaignEvidence<TArtifact, TScenario extends Scenario>(
  cells: ReadonlyArray<CampaignCellResult<TArtifact>>,
  options: ArtifactEvidenceOptions<TArtifact, TScenario>,
): Map<string, unknown> {
  const worst = new Map<string, { score: number; cell: CampaignCellResult<TArtifact> }>()
  for (const cell of cells) {
    const score = projectCampaignCellQuality(cell).score
    const previous = worst.get(cell.scenarioId)
    if (score !== undefined && (!previous || score < previous.score)) {
      worst.set(cell.scenarioId, { score, cell })
    }
  }
  const evidence = new Map<string, unknown>()
  for (const [scenarioId, { cell }] of worst) {
    const scenario = options.scenarios?.find((candidate) => candidate.id === scenarioId)
    if (!scenario && options.describeArtifact) {
      throw new Error(`describeArtifact needs scenario '${scenarioId}', which was not supplied`)
    }
    const value = cellArtifactEvidence(
      cell.artifact,
      scenario ?? ({ id: scenarioId } as TScenario),
      options.describeArtifact,
    )
    if (value !== undefined) evidence.set(scenarioId, value)
  }
  return evidence
}

/** Per-candidate evidence a reflective/patch proposer grounds its next proposal
 *  on: mean score per judge dimension + per-scenario composite, notes and the
 *  scenario's evidence (`campaignEvidence`) as text. */
export function campaignBreakdown<TArtifact, TScenario extends Scenario>(
  campaign: CampaignResult<TArtifact, TScenario>,
  options: ArtifactEvidenceOptions<TArtifact, TScenario> = {},
): CampaignBreakdown {
  const dimSums: Record<string, number> = {}
  const dimCounts: Record<string, number> = {}
  const byScenario = new Map<string, number[]>()
  const notesByScenario = new Map<string, Set<string>>()
  const evidence = campaignEvidence(campaign.cells, options)
  for (const cell of campaign.cells) {
    const quality = projectCampaignCellQuality(cell)
    if (quality.score === undefined) continue
    const judgeScores = Object.values(quality.successfulJudgeScores)
    const cellComposite = quality.score
    const arr = byScenario.get(cell.scenarioId) ?? []
    arr.push(cellComposite)
    byScenario.set(cell.scenarioId, arr)
    // Collect the judges' free-form notes per scenario (deduped) — the failure
    // evidence the reflective proposer grounds on. Generalizable by contract;
    // the judge must not put case-specific ground truth here.
    for (const s of judgeScores) {
      if (s.notes?.trim()) {
        const set = notesByScenario.get(cell.scenarioId) ?? new Set<string>()
        set.add(s.notes.trim())
        notesByScenario.set(cell.scenarioId, set)
      }
    }
    for (const score of judgeScores) {
      for (const [key, value] of Object.entries(score.dimensions)) {
        if (!Number.isFinite(value)) continue
        dimSums[key] = (dimSums[key] ?? 0) + value
        dimCounts[key] = (dimCounts[key] ?? 0) + 1
      }
    }
  }
  const dimensions: Record<string, number> = {}
  for (const key of Object.keys(dimSums)) {
    const count = dimCounts[key] ?? 0
    dimensions[key] = count > 0 ? (dimSums[key] ?? 0) / count : 0
  }
  const scenarios = [...byScenario.entries()].map(([scenarioId, comps]) => {
    const notesSet = notesByScenario.get(scenarioId)
    const notes = notesSet && notesSet.size > 0 ? [...notesSet].join(' | ') : undefined
    const emitted = artifactEvidenceText(evidence.get(scenarioId))
    return {
      scenarioId,
      composite: comps.reduce((a, b) => a + b, 0) / comps.length,
      ...(notes ? { notes } : {}),
      ...(emitted ? { emitted } : {}),
    }
  })
  return { dimensions, scenarios }
}
