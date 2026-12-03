/**
 * `agent-eval supervisor-run organization` describes the organization each
 * run record shows and, when asked, scores cells as assigned:
 *
 *   [<id>=]<runDir>...            Runtime run directories
 *   --sessions [<harness>:]<path> harness sessions; rows joined by parent are one record
 *   --rollouts <ledger.jsonl>     rollout rows; rows joined by parent are one record
 *   --spans [<id>=]<otlp.jsonl>   flat OTLP span lines; one record per file
 *   --design <design.json>        `{ "invariants": [...] }`, checked against every record
 *   --observations <rows.json>    arm rows `{ arm, pairKey, repKey?, pass?, metrics?, runRecordId? }`
 *   --assignments <roster.json>   the assigned roster `{ arm, pairKey, repKey? }`, with
 *   --baseline <arm> --treatment <arm>: the populations report
 *   --search <ledger.jsonl>       organization features per search node
 *   --validity-plan <plan.json>   seal the feature set's validity plan and write its rows
 *
 * A record id defaults to the directory or file name, or to the root row's
 * id. The output is one JSON document on stdout. Exit 2 is a usage error, 1
 * means a named source could not be read, 0 otherwise.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  ARM_POPULATIONS,
  type ArmAssignment,
  type ArmPopulationReading,
  prepareArmPopulations,
} from '../arm-populations'
import { replaySearchLedgerText } from '../campaign/search-ledger'
import type { SearchArtifactRef } from '../campaign/search-ledger-types'
import { errorMessage } from '../errors'
import type { SealedMeasureValidityPlan } from '../experiment/measure-validity-plan'
import type { MeasuredChange } from '../meta-eval/measure-records'
import type { PairedArmRow } from '../paired-arms'
import { readRolloutJournal } from '../rollout/ledger'
import {
  harnessSessionRefs,
  harnessSessionRolloutLines,
} from '../rollout/readers/harness-session-lines'
import type { RolloutLine } from '../rollout/schema'
import type { SupervisorRunCommandIo } from '../supervisor-run/report-command'
import { readRuntimeSupervisorRun } from '../supervisor-run/runtime-reader'
import {
  ORGANIZATION_FEATURE_SET_VERSION,
  type OrganizationFeatures,
  observedFeatureValues,
  organizationFeatures,
} from './features'
import {
  checkOrganizationInvariants,
  type OrganizationFormation,
  type OrganizationInvariant,
  parseOrganizationInvariants,
} from './invariants'
import {
  type OrganizationRecord,
  type OrganizationRecordOutcome,
  organizationRecordFromOtlpText,
  organizationRecordFromRollouts,
  organizationRecordFromSources,
} from './record'
import { type OrganizationLensData, organizationLens } from './search-join'
import {
  type OrganizationFeatureValidityInput,
  organizationFeatureChange,
  organizationFeatureValidityPlan,
} from './validity'

export const ORGANIZATION_USAGE =
  'usage: agent-eval supervisor-run organization [[<id>=]<runDir>...] [--sessions [<harness>:]<path>]... [--rollouts <ledger.jsonl>]... [--spans [<id>=]<otlp.jsonl>]... [--design <design.json>] [--observations <rows.json> --assignments <roster.json> --baseline <arm> --treatment <arm>] [--search <ledger.jsonl>] [--validity-plan <plan.json>]'

interface Named {
  id: string | null
  path: string
}

interface OrganizationArgs {
  runDirs: Named[]
  sessions: Array<{ path: string; harness?: string }>
  rollouts: string[]
  spans: Named[]
  design: string | null
  observations: string | null
  assignments: string | null
  baseline: string | null
  treatment: string | null
  search: string | null
  validityPlan: string | null
}

function named(raw: string): Named {
  const at = raw.indexOf('=')
  return at > 0 ? { id: raw.slice(0, at), path: raw.slice(at + 1) } : { id: null, path: raw }
}

function parseArgs(argv: readonly string[]): OrganizationArgs {
  const args: OrganizationArgs = {
    runDirs: [],
    sessions: [],
    rollouts: [],
    spans: [],
    design: null,
    observations: null,
    assignments: null,
    baseline: null,
    treatment: null,
    search: null,
    validityPlan: null,
  }
  const value = (i: number, flag: string): string => {
    const v = argv[i]
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} expects a value`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--sessions') {
      const raw = value(++i, arg)
      const prefixed = /^([a-z][a-z-]*):(.+)$/u.exec(raw)
      args.sessions.push(prefixed ? { harness: prefixed[1]!, path: prefixed[2]! } : { path: raw })
    } else if (arg === '--rollouts') args.rollouts.push(value(++i, arg))
    else if (arg === '--spans') args.spans.push(named(value(++i, arg)))
    else if (arg === '--design') args.design = value(++i, arg)
    else if (arg === '--observations') args.observations = value(++i, arg)
    else if (arg === '--assignments') args.assignments = value(++i, arg)
    else if (arg === '--baseline') args.baseline = value(++i, arg)
    else if (arg === '--treatment') args.treatment = value(++i, arg)
    else if (arg === '--search') args.search = value(++i, arg)
    else if (arg === '--validity-plan') args.validityPlan = value(++i, arg)
    else if (arg.startsWith('--')) throw new Error(`unknown flag "${arg}"`)
    else args.runDirs.push(named(arg))
  }
  const sources =
    args.runDirs.length + args.sessions.length + args.rollouts.length + args.spans.length
  if (sources === 0) throw new Error(`no sources given\n${ORGANIZATION_USAGE}`)
  const populations = [args.observations, args.assignments, args.baseline, args.treatment]
  if (populations.some((v) => v !== null) && populations.some((v) => v === null)) {
    throw new Error('--observations, --assignments, --baseline and --treatment go together')
  }
  return args
}

/** Rollout rows joined by parent are one run: each group is keyed by its topmost row. */
function rolloutRuns(lines: readonly RolloutLine[]): Map<string, RolloutLine[]> {
  const byId = new Map(lines.map((line) => [line.rollout_id, line]))
  const topOf = (line: RolloutLine): string => {
    const seen = new Set<string>()
    let at = line
    while (at.parent_rollout_id !== null && !seen.has(at.rollout_id)) {
      seen.add(at.rollout_id)
      const parent = byId.get(at.parent_rollout_id)
      if (parent === undefined) break
      at = parent
    }
    return at.rollout_id
  }
  const runs = new Map<string, RolloutLine[]>()
  for (const line of byId.values()) {
    const top = topOf(line)
    runs.set(top, [...(runs.get(top) ?? []), line])
  }
  return runs
}

/** A ledger's stored blob, read from `blobs/` beside it and returned only when its digest and length match. */
function ledgerBlobs(ledgerPath: string): (ref: SearchArtifactRef) => unknown | undefined {
  return (ref) => {
    const hex = ref.sha256.slice('sha256:'.length)
    const path = join(dirname(ledgerPath), 'blobs', `${hex}.json`)
    if (!existsSync(path)) return undefined
    const bytes = readFileSync(path)
    if (bytes.byteLength !== ref.byteLength) return undefined
    if (createHash('sha256').update(bytes).digest('hex') !== hex) return undefined
    try {
      return JSON.parse(bytes.toString('utf8'))
    } catch {
      return undefined
    }
  }
}

export interface OrganizationRecordReport {
  runRecordId: string
  features: OrganizationFeatures
  /** Null when no design was given. */
  formation: OrganizationFormation | null
}

export interface OrganizationReport {
  featureSetVersion: typeof ORGANIZATION_FEATURE_SET_VERSION
  records: OrganizationRecordReport[]
  errors: Array<{ source: string; message: string }>
  populations?: { primary: string; secondary: string; readings: ArmPopulationReading[] }
  search?: { coverage: number | null } & OrganizationLensData
  validity?: { plan: SealedMeasureValidityPlan; changes: MeasuredChange[]; skipped: string[] }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(path), 'utf8'))
}

export async function runOrganizationCommand(
  argv: readonly string[],
  io: SupervisorRunCommandIo,
): Promise<number> {
  let args: OrganizationArgs
  try {
    args = parseArgs(argv)
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`)
    return 2
  }
  const errors: OrganizationReport['errors'] = []
  const records = new Map<string, OrganizationRecord>()
  const admit = (source: string, outcome: OrganizationRecordOutcome, id: string | null) => {
    if (!outcome.succeeded) errors.push({ source, message: outcome.error.message })
    else
      records.set(id ?? outcome.value.runRecordId, {
        ...outcome.value,
        ...(id ? { runRecordId: id } : {}),
      })
  }
  const attempt = async (source: string, read: () => Promise<void>) => {
    try {
      await read()
    } catch (error) {
      errors.push({ source, message: errorMessage(error) })
    }
  }

  for (const run of args.runDirs) {
    await attempt(run.path, async () => {
      const sources = await readRuntimeSupervisorRun(resolve(run.path))
      admit(run.path, organizationRecordFromSources(sources), run.id ?? basename(resolve(run.path)))
    })
  }
  for (const target of args.sessions) {
    await attempt(target.path, async () => {
      const refs = await harnessSessionRefs(resolve(target.path), {
        ...(target.harness === undefined ? {} : { harness: target.harness }),
      })
      const lines: RolloutLine[] = []
      for await (const item of harnessSessionRolloutLines(refs)) {
        if (item.line) lines.push(item.line)
        else errors.push({ source: item.ref.path, message: item.error ?? 'unreadable session' })
      }
      for (const [id, run] of rolloutRuns(lines)) {
        admit(target.path, organizationRecordFromRollouts(id, run), null)
      }
    })
  }
  for (const path of args.rollouts) {
    await attempt(path, async () => {
      for (const [id, run] of rolloutRuns(await readRolloutJournal(resolve(path)))) {
        admit(path, organizationRecordFromRollouts(id, run), null)
      }
    })
  }
  for (const spans of args.spans) {
    await attempt(spans.path, async () => {
      const id = spans.id ?? basename(spans.path)
      admit(spans.path, organizationRecordFromOtlpText(id, await readFile(spans.path, 'utf8')), id)
    })
  }

  const design: { invariants: OrganizationInvariant[] | null } = { invariants: null }
  const designPath = args.design
  if (designPath !== null) {
    await attempt(designPath, async () => {
      const parsed = parseOrganizationInvariants(
        ((await readJson(designPath)) as { invariants?: unknown }).invariants,
      )
      if (!parsed.succeeded) throw new Error(parsed.error.message)
      design.invariants = parsed.value
    })
  }
  const declared = design.invariants
  const read = new Map<string, OrganizationRecordReport>()
  for (const [id, record] of records) {
    const features = organizationFeatures(record)
    read.set(id, {
      runRecordId: id,
      features,
      formation: declared === null ? null : checkOrganizationInvariants(record, features, declared),
    })
  }
  const report: OrganizationReport = {
    featureSetVersion: ORGANIZATION_FEATURE_SET_VERSION,
    records: [...read.values()],
    errors,
  }

  const { observations, assignments, baseline, treatment } = args
  if (observations !== null && assignments !== null && baseline !== null && treatment !== null) {
    await attempt(observations, async () => {
      const rows = (await readJson(observations)) as Array<PairedArmRow & { runRecordId?: string }>
      const roster = (await readJson(assignments)) as ArmAssignment[]
      const observed = rows.map(({ runRecordId, ...row }): PairedArmRow => {
        const cell = runRecordId === undefined ? undefined : read.get(runRecordId)
        // A row with no run record keeps whatever formation it states; none is inferred for it.
        return cell?.formation ? { ...row, formation: cell.formation } : row
      })
      const { readings } = prepareArmPopulations(observed, roster, {
        baselineArm: baseline,
        treatmentArm: treatment,
      })
      report.populations = { ...ARM_POPULATIONS, readings }
    })
  }
  if (args.search !== null) {
    const ledger = resolve(args.search)
    await attempt(ledger, async () => {
      const text = await readFile(ledger, 'utf8')
      const first = JSON.parse(text.slice(0, text.indexOf('\n'))) as { searchId?: unknown }
      if (typeof first.searchId !== 'string') throw new Error(`${ledger} line 1 names no searchId`)
      const lens = organizationLens(replaySearchLedgerText(text, first.searchId, ledger), {
        readArtifact: ledgerBlobs(ledger),
        recordFor: (id) => records.get(id),
      })
      report.search = { coverage: lens.signal.value, ...lens.data }
    })
  }
  if (args.validityPlan !== null) {
    const planPath = args.validityPlan
    await attempt(planPath, async () => {
      const plan = organizationFeatureValidityPlan(
        (await readJson(planPath)) as OrganizationFeatureValidityInput,
      )
      const changes: MeasuredChange[] = []
      const skipped: string[] = []
      for (const [id, record] of records) {
        const instants = record.members.flatMap((m) => (m.startedAt === null ? [] : [m.startedAt]))
        if (instants.length === 0) skipped.push(`${id}: the record carries no instant`)
        else {
          changes.push(
            organizationFeatureChange({
              features: read.get(id)!.features,
              at: Math.min(...instants),
              unit: id,
            }),
          )
        }
      }
      report.validity = { plan, changes, skipped }
    })
  }

  io.stdout(`${JSON.stringify(report, null, 2)}\n`)
  return errors.length > 0 ? 1 : 0
}

/** The features of a report's records as plain numbers, one row per record. */
export function organizationReportRows(
  report: OrganizationReport,
): Array<{ runRecordId: string; values: Record<string, number> }> {
  return report.records.map((record) => ({
    runRecordId: record.runRecordId,
    values: observedFeatureValues(record.features),
  }))
}
