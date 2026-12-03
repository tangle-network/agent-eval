/**
 * feature validity — the organization features are measures, and a measure
 * earns a place by predicting a real outcome on changes it has not seen.
 *
 * This seals the same plan every other measure passes
 * (`sealMeasureValidityPlan`) over the feature set, and turns one run's
 * feature reading into the row the study reads. A feature the record could
 * not show has no key in that row: the study counts it as unmeasured, never
 * as zero. Until a feature is admitted by `measureValidityStudy` it describes
 * a run and decides nothing.
 */

import {
  type MeasureValidityPlanInput,
  type SealedMeasureValidityPlan,
  sealMeasureValidityPlan,
} from '../experiment/measure-validity-plan'
import type { MeasuredChange } from '../meta-eval/measure-records'
import { ORGANIZATION_FEATURES, type OrganizationFeatures, observedFeatureValues } from './features'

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
