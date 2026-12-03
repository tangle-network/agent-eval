/**
 * feature validity — the organization features are measures, and a measure
 * earns a place by predicting a real outcome on changes it has not seen.
 *
 * This seals the same plan every other measure passes
 * (`sealMeasureValidityPlan`) over the feature set, turns one run's feature
 * reading into the row the study reads, and runs the study. A feature the
 * record could not show has no key in that row: the study counts it as
 * unmeasured, never as zero. A feature the study has not admitted describes a
 * run and is not a basis to rank, select or predict.
 *
 * The plan's floors (fewest joined changes, units and minority-class changes)
 * belong to `src/experiment/measure-validity-plan.ts`; a sealed plan states
 * the ones it resolved.
 */

import {
  type MeasureValidityPlanInput,
  type SealedMeasureValidityPlan,
  sealMeasureValidityPlan,
} from '../experiment/measure-validity-plan'
import type { MeasuredChange } from '../meta-eval/measure-records'
import {
  type MeasureOutcomeValidity,
  type MeasureValidityReport,
  measureValidityStudy,
} from '../meta-eval/measure-validity'
import type { OutcomeStore } from '../meta-eval/outcome-store'
import {
  isOrganizationFeatureId,
  ORGANIZATION_FEATURES,
  type OrganizationFeatures,
  observedFeatureValues,
} from './features'

/** Prefix that keeps a feature's measure id apart from every other measure in a study. */
export const ORGANIZATION_MEASURE_PREFIX = 'organization.'

export function organizationMeasureId(featureId: string): string {
  return `${ORGANIZATION_MEASURE_PREFIX}${featureId}`
}

export interface OrganizationFeatureValidityInput
  extends Omit<MeasureValidityPlanInput, 'measures'> {
  /** Feature ids to test. Default: every fixed feature; name a role's share with `roleTokenShareFeatureId`. */
  features?: readonly string[]
}

/** The sealed validity plan for the feature set: every feature is one measure in one tested family. */
export function organizationFeatureValidityPlan(
  input: OrganizationFeatureValidityInput,
  options: { sealedAt?: string } = {},
): SealedMeasureValidityPlan {
  const { features, ...plan } = input
  const ids = features ?? ORGANIZATION_FEATURES.map((feature) => feature.id)
  const unknown = ids.filter((id) => !isOrganizationFeatureId(id))
  if (unknown.length > 0) {
    throw new TypeError(`not organization feature ids: ${unknown.join(', ')}`)
  }
  return sealMeasureValidityPlan(
    { ...plan, measures: ids.map((id) => ({ id: organizationMeasureId(id) })) },
    options,
  )
}

/** One run's features as the row a validity study reads; `id` joins the run's recorded outcome. */
export function organizationFeatureChange(input: {
  features: OrganizationFeatures
  /** Epoch milliseconds the run was made. */
  at: number
  /** Independent unit the run belongs to, such as a task. */
  unit: string
  /** Outcome join key. Default: the run record id. */
  id?: string
}): MeasuredChange {
  return {
    id: input.id ?? input.features.runRecordId,
    at: input.at,
    unit: input.unit,
    measures: Object.fromEntries(
      Object.entries(observedFeatureValues(input.features)).map(([id, value]) => [
        organizationMeasureId(id),
        value,
      ]),
    ),
  }
}

export interface OrganizationFeatureValidity {
  planDigest: string
  /** The plan's floors beside what the rows hold, so a reader sees how far a study is from being run. */
  floors: { minJoined: number; minUnits: number; minMinority: number }
  rows: { total: number; preCut: number; postCut: number; units: number }
  /** Each feature against each planned outcome. */
  pairs: Array<
    Pick<MeasureOutcomeValidity, 'outcome' | 'label' | 'reason' | 'direction'> & {
      feature: string
    }
  >
  /** Features the study labels `predicts` for at least one outcome. */
  admitted: string[]
  report: MeasureValidityReport
}

/**
 * The feature set against recorded outcomes, under its sealed plan. Only a
 * feature in `admitted` has been shown to forecast an outcome on runs after
 * the plan's cut.
 */
export async function organizationFeatureValidity(input: {
  plan: SealedMeasureValidityPlan
  changes: readonly MeasuredChange[]
  outcomes: OutcomeStore
  asOf?: number
}): Promise<OrganizationFeatureValidity> {
  const report = await measureValidityStudy(input)
  const featureOf = (measure: string) =>
    measure.startsWith(ORGANIZATION_MEASURE_PREFIX)
      ? measure.slice(ORGANIZATION_MEASURE_PREFIX.length)
      : measure
  const { minJoined, minUnits, minMinority } = report.plan
  return {
    planDigest: report.planDigest,
    floors: { minJoined, minUnits, minMinority },
    rows: {
      total: report.changes.total,
      preCut: report.changes.preCut,
      postCut: report.changes.postCut,
      units: new Set(input.changes.map((change) => change.unit)).size,
    },
    pairs: report.pairs.map((pair) => ({
      feature: featureOf(pair.measure),
      outcome: pair.outcome,
      label: pair.label,
      reason: pair.reason,
      direction: pair.direction,
    })),
    admitted: [
      ...new Set(
        report.pairs
          .filter((pair) => pair.label === 'predicts')
          .map((pair) => featureOf(pair.measure)),
      ),
    ].sort(),
    report,
  }
}
