/**
 * `agent-eval supervisor-run organization` describes the organization each
 * run record shows and, when asked, scores cells as assigned:
 *
 *   [<id>=]<runDir>...              Runtime run directories
 *   --journal [<id>=]<spawn.jsonl>  a spawn journal alone, with
 *   --coordination <log.jsonl>      the coordination log of the journal before it
 *   --sessions [<harness>:]<path>   harness sessions; rows joined by parent are one record
 *   --rollouts <ledger.jsonl>       rollout rows; rows joined by parent are one record
 *   --spans [<id>=]<otlp.jsonl>     flat OTLP span lines; one record per trace, keyed by
 *                                   its trace id (`<id>=` names a file that holds one trace)
 *   --design [<arm>=]<design.json>  `{ "invariants": [...] }`. Bare, it is checked against
 *                                   every record. With `<arm>=`, it is that arm's design.
 *   --observations <rows.json>      arm rows `{ arm, pairKey, repKey?, pass?, metrics?, runRecordId? }`
 *   --assignments <roster.json>     the assigned roster `{ arm, pairKey, repKey? }`, with
 *   --baseline <arm> --treatment <arm>: the populations report
 *   --formation-confidence <level>  level of each formation-rate interval
 *   --search <ledger.jsonl>         organization features per search node, with
 *   --root-design <design.json>     the invariants of the search's root design
 *   --validity-plan <sealed.json>   the feature set's sealed validity plan: write its rows, with
 *   --units <map.json>              `{ "<record id>": "<unit>" }`, the independent unit of each record
 *   --outcomes <outcomes.json>      recorded outcomes `{ runId, capturedAt, metrics }`: run the study
 *   --as-of <epoch ms>              when the outcomes were read
 *
 *   --seal-validity-plan <input.json>   on its own: seal the plan and print it
 *
 * A row of `--observations` that names a `runRecordId` takes its formation
 * from its own arm's design against that record. Each arm compared needs a
 * design once any arm has one: an arm without one would read as never formed.
 *
 * A record id defaults to the directory or file name, the root row's id, or
 * the trace id. The output is one JSON document on stdout. Exit 2 is a usage
 * error, 1 means a named source could not be read or joined, 0 otherwise.
 */

import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import {
  ARM_POPULATIONS,
  type ArmAssignment,
  type ArmPopulationReading,
  DEFAULT_FORMATION_CONFIDENCE,
  prepareArmPopulations,
} from '../arm-populations'
import { replaySearchLedgerText } from '../campaign/search-ledger'
import { errorMessage } from '../errors'
import {
  type SealedMeasureValidityPlan,
  verifyMeasureValidityPlan,
} from '../experiment/measure-validity-plan'
import type { MeasuredChange } from '../meta-eval/measure-records'
import { type DeploymentOutcome, InMemoryOutcomeStore } from '../meta-eval/outcome-store'
import type { PairedArmRow } from '../paired-arms'
import { readRolloutJournal } from '../rollout/ledger'
import {
  harnessSessionRefs,
  harnessSessionRolloutLines,
} from '../rollout/readers/harness-session-lines'
import type { RolloutLine } from '../rollout/schema'
import { firstLineSearchId, ledgerBlobReader } from '../search-command'
import type { SupervisorRunCommandIo } from '../supervisor-run/report-command'
import { readRuntimeSupervisorRun } from '../supervisor-run/runtime-reader'
import { isUnavailable } from '../supervisor-run/types'
import {
  ORGANIZATION_FEATURE_SET_VERSION,
  type OrganizationFeatures,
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
  organizationRecordFromJournal,
  organizationRecordFromRollouts,
  organizationRecordFromSources,
  organizationRecordsFromOtlpText,
} from './record'
import { type OrganizationLensData, organizationLens } from './search-join'
import {
  type OrganizationFeatureValidity,
  type OrganizationFeatureValidityInput,
  organizationFeatureChange,
  organizationFeatureValidity,
  organizationFeatureValidityPlan,
} from './validity'

export const ORGANIZATION_USAGE =
  'usage: agent-eval supervisor-run organization [[<id>=]<runDir>...] [--journal [<id>=]<spawn.jsonl> [--coordination <log.jsonl>]]... [--sessions [<harness>:]<path>]... [--rollouts <ledger.jsonl>]... [--spans [<id>=]<otlp.jsonl>]... [--design [<arm>=]<design.json>]... [--observations <rows.json> --assignments <roster.json> --baseline <arm> --treatment <arm> [--formation-confidence <level>]] [--search <ledger.jsonl> [--root-design <design.json>]] [--validity-plan <sealed.json> [--units <map.json>] [--outcomes <outcomes.json> [--as-of <epoch ms>]]]\n       agent-eval supervisor-run organization --seal-validity-plan <input.json>'

interface Named {
  id: string | null
  path: string
}

interface OrganizationArgs {
  runDirs: Named[]
  journals: Array<Named & { coordination: string | null }>
  sessions: Array<{ path: string; harness?: string }>
  rollouts: string[]
  spans: Named[]
  /** The design checked against every record; null when none was given bare. */
  design: string | null
  designByArm: Map<string, string>
  rootDesign: string | null
  observations: string | null
  assignments: string | null
  baseline: string | null
  treatment: string | null
  formationConfidence: number
  search: string | null
  validityPlan: string | null
  units: string | null
  outcomes: string | null
  asOf: number | null
  sealValidityPlan: string | null
}

/** `<name>=<path>` when the part before `=` is a plain name; a path that contains `=` stays a path. */
function named(raw: string): Named {
  const at = raw.indexOf('=')
  const name = raw.slice(0, at)
  return at > 0 && !/[\\/]/u.test(name)
    ? { id: name, path: raw.slice(at + 1) }
    : { id: null, path: raw }
}

function parseArgs(argv: readonly string[]): OrganizationArgs {
  const args: OrganizationArgs = {
    runDirs: [],
    journals: [],
    sessions: [],
    rollouts: [],
    spans: [],
    design: null,
    designByArm: new Map(),
    rootDesign: null,
    observations: null,
    assignments: null,
    baseline: null,
    treatment: null,
    formationConfidence: DEFAULT_FORMATION_CONFIDENCE,
    search: null,
    validityPlan: null,
    units: null,
    outcomes: null,
    asOf: null,
    sealValidityPlan: null,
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
    } else if (arg === '--journal') {
      args.journals.push({ ...named(value(++i, arg)), coordination: null })
    } else if (arg === '--coordination') {
      const journal = args.journals[args.journals.length - 1]
      if (journal === undefined || journal.coordination !== null) {
        throw new Error('--coordination follows the --journal it belongs to, once')
      }
      journal.coordination = value(++i, arg)
    } else if (arg === '--rollouts') args.rollouts.push(value(++i, arg))
    else if (arg === '--spans') args.spans.push(named(value(++i, arg)))
    else if (arg === '--design') {
      const design = named(value(++i, arg))
      if (design.id === null) {
        if (args.design !== null) throw new Error('one --design without an arm, at most')
        args.design = design.path
      } else {
        if (args.designByArm.has(design.id)) {
          throw new Error(`arm "${design.id}" has two designs`)
        }
        args.designByArm.set(design.id, design.path)
      }
    } else if (arg === '--root-design') args.rootDesign = value(++i, arg)
    else if (arg === '--observations') args.observations = value(++i, arg)
    else if (arg === '--assignments') args.assignments = value(++i, arg)
    else if (arg === '--baseline') args.baseline = value(++i, arg)
    else if (arg === '--treatment') args.treatment = value(++i, arg)
    else if (arg === '--formation-confidence') {
      const level = Number(value(++i, arg))
      if (!(level > 0 && level < 1)) throw new Error(`${arg} is a level between 0 and 1`)
      args.formationConfidence = level
    } else if (arg === '--search') args.search = value(++i, arg)
    else if (arg === '--validity-plan') args.validityPlan = value(++i, arg)
    else if (arg === '--units') args.units = value(++i, arg)
    else if (arg === '--outcomes') args.outcomes = value(++i, arg)
    else if (arg === '--as-of') {
      const at = Number(value(++i, arg))
      if (!Number.isFinite(at)) throw new Error(`${arg} is epoch milliseconds`)
      args.asOf = at
    } else if (arg === '--seal-validity-plan') args.sealValidityPlan = value(++i, arg)
    else if (arg.startsWith('--')) throw new Error(`unknown flag "${arg}"`)
    else args.runDirs.push(named(arg))
  }
  if (args.sealValidityPlan !== null) {
    if (argv.length !== 2) throw new Error('--seal-validity-plan takes one file and nothing else')
    return args
  }
  const sources =
    args.runDirs.length +
    args.journals.length +
    args.sessions.length +
    args.rollouts.length +
    args.spans.length
  if (sources === 0) throw new Error(`no sources given\n${ORGANIZATION_USAGE}`)
  const populations = [args.observations, args.assignments, args.baseline, args.treatment]
  const compared = populations.every((v) => v !== null)
  if (!compared && populations.some((v) => v !== null)) {
    throw new Error('--observations, --assignments, --baseline and --treatment go together')
  }
  if (args.designByArm.size > 0 && !compared) {
    throw new Error('--design <arm>=<design.json> needs the populations it is scored in')
  }
  if (compared) {
    if (args.design !== null) {
      throw new Error(
        'with populations each arm has its own design: --design <arm>=<design.json>',
      )
    }
    const arms = [args.baseline!, args.treatment!]
    const stray = [...args.designByArm.keys()].filter((arm) => !arms.includes(arm))
    if (stray.length > 0) throw new Error(`--design names no compared arm: ${stray.join(', ')}`)
    const missing = arms.filter((arm) => !args.designByArm.has(arm))
    if (args.designByArm.size > 0 && missing.length > 0) {
      throw new Error(`arm ${missing.join(', ')} has no --design, so its formation has no rule`)
    }
  }
  if (args.rootDesign !== null && args.search === null) {
    throw new Error('--root-design goes with --search')
  }
  if ((args.units !== null || args.outcomes !== null) && args.validityPlan === null) {
    throw new Error('--units and --outcomes go with --validity-plan')
  }
  if (args.asOf !== null && args.outcomes === null) throw new Error('--as-of goes with --outcomes')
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

export interface OrganizationRecordReport {
  runRecordId: string
  features: OrganizationFeatures
  /** Against the one design given for every record; null when none was. */
  formation: OrganizationFormation | null
}

export interface OrganizationValidityReport {
  plan: SealedMeasureValidityPlan
  changes: MeasuredChange[]
  /** Records that give no row, each with the reason. */
  skipped: string[]
  /** The study, when outcomes were given. */
  study?: Omit<OrganizationFeatureValidity, 'report'>
}

export interface OrganizationReport {
  featureSetVersion: typeof ORGANIZATION_FEATURE_SET_VERSION
  records: OrganizationRecordReport[]
  errors: Array<{ source: string; message: string }>
  populations?: { primary: string; secondary: string; readings: ArmPopulationReading[] }
  search?: { coverage: number | null } & OrganizationLensData
  validity?: OrganizationValidityReport
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(path), 'utf8'))
}

async function readDesign(path: string): Promise<OrganizationInvariant[]> {
  const design = await readJson(path)
  if (typeof design !== 'object' || design === null || Array.isArray(design)) {
    throw new Error('a design is an object with an invariants list')
  }
  const extra = Object.keys(design).filter((key) => key !== 'invariants')
  if (extra.length > 0) throw new Error(`a design has no field ${extra.join(', ')}`)
  const parsed = parseOrganizationInvariants((design as { invariants?: unknown }).invariants)
  if (!parsed.succeeded) throw new Error(parsed.error.message)
  return parsed.value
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
  if (args.sealValidityPlan !== null) {
    try {
      const sealed = organizationFeatureValidityPlan(
        (await readJson(args.sealValidityPlan)) as OrganizationFeatureValidityInput,
      )
      io.stdout(`${JSON.stringify(sealed, null, 2)}\n`)
      return 0
    } catch (error) {
      io.stderr(`${args.sealValidityPlan}: ${errorMessage(error)}\n`)
      return 1
    }
  }
  const errors: OrganizationReport['errors'] = []
  const records = new Map<string, OrganizationRecord>()
  const admit = (source: string, outcome: OrganizationRecordOutcome, id: string | null) => {
    if (!outcome.succeeded) {
      errors.push({ source, message: outcome.error.message })
      return
    }
    const runRecordId = id ?? outcome.value.runRecordId
    if (records.has(runRecordId)) {
      errors.push({ source, message: `a second record has the id ${runRecordId}; name one` })
      return
    }
    records.set(runRecordId, { ...outcome.value, runRecordId })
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
  for (const journal of args.journals) {
    await attempt(journal.path, async () => {
      const runRef = journal.id ?? basename(journal.path)
      admit(
        journal.path,
        organizationRecordFromJournal({
          runRef,
          spawnJournal: await readFile(resolve(journal.path), 'utf8'),
          coordinationLog:
            journal.coordination === null
              ? null
              : await readFile(resolve(journal.coordination), 'utf8'),
        }),
        runRef,
      )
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
      const read = organizationRecordsFromOtlpText(await readFile(resolve(spans.path), 'utf8'))
      if (read.unreadableLines > 0) {
        errors.push({
          source: spans.path,
          message: `${read.unreadableLines} lines are not span rows`,
        })
      }
      if (read.traces.length === 0) throw new Error('the file holds no span')
      if (spans.id !== null && read.traces.length > 1) {
        throw new Error(
          `the file holds ${read.traces.length} traces, so one id cannot name them; each is keyed by its trace id`,
        )
      }
      for (const trace of read.traces) admit(spans.path, trace.outcome, spans.id)
    })
  }

  const everyRecord: { invariants: OrganizationInvariant[] | null } = { invariants: null }
  const designPath = args.design
  if (designPath !== null) {
    await attempt(designPath, async () => {
      everyRecord.invariants = await readDesign(designPath)
    })
  }
  const read = new Map<string, OrganizationRecordReport>()
  for (const [id, record] of records) {
    const features = organizationFeatures(record)
    read.set(id, {
      runRecordId: id,
      features,
      formation:
        everyRecord.invariants === null
          ? null
          : checkOrganizationInvariants(record, features, everyRecord.invariants),
    })
  }
  const report: OrganizationReport = {
    featureSetVersion: ORGANIZATION_FEATURE_SET_VERSION,
    records: [...read.values()],
    errors,
  }

  // The independent unit of a record an observation row joins: that row's pair key.
  const pairKeyByRecord = new Map<string, string>()
  const { observations, assignments, baseline, treatment } = args
  if (observations !== null && assignments !== null && baseline !== null && treatment !== null) {
    await attempt(observations, async () => {
      const designs = new Map<string, OrganizationInvariant[]>()
      for (const [arm, path] of args.designByArm) designs.set(arm, await readDesign(path))
      const rows = (await readJson(observations)) as Array<PairedArmRow & { runRecordId?: string }>
      const roster = (await readJson(assignments)) as ArmAssignment[]
      const observed = rows.map(({ runRecordId, ...row }): PairedArmRow => {
        // A row with no run record keeps whatever formation it states; none is inferred for it.
        if (runRecordId === undefined) return row
        pairKeyByRecord.set(runRecordId, row.pairKey)
        const record = records.get(runRecordId)
        if (record === undefined) {
          errors.push({
            source: observations,
            message: `row ${row.arm}/${row.pairKey}${row.repKey === undefined ? '' : `/${row.repKey}`} names run record ${runRecordId}, which no source gave`,
          })
        }
        const design = designs.get(row.arm)
        if (design === undefined) return row
        // The arm's design decides, never the row. A record that was not given leaves the
        // cell in the roster with its outcome and an undecided formation.
        const { formation: _stated, ...cell } = row
        return record === undefined
          ? cell
          : {
              ...cell,
              formation: checkOrganizationInvariants(
                record,
                read.get(runRecordId)!.features,
                design,
              ),
            }
      })
      const { readings } = prepareArmPopulations(observed, roster, {
        baselineArm: baseline,
        treatmentArm: treatment,
        formationConfidence: args.formationConfidence,
      })
      report.populations = { ...ARM_POPULATIONS, readings }
    })
  }
  if (args.search !== null) {
    const ledger = resolve(args.search)
    await attempt(ledger, async () => {
      const rootInvariants =
        args.rootDesign === null ? undefined : await readDesign(args.rootDesign)
      const text = await readFile(ledger, 'utf8')
      const lens = organizationLens(
        replaySearchLedgerText(text, await firstLineSearchId(ledger), ledger),
        {
          readArtifact: ledgerBlobReader(ledger),
          recordFor: (id) => records.get(id),
          formationConfidence: args.formationConfidence,
          ...(rootInvariants === undefined ? {} : { rootInvariants }),
        },
      )
      report.search = { coverage: lens.signal.value, ...lens.data }
    })
  }
  if (args.validityPlan !== null) {
    const planPath = args.validityPlan
    await attempt(planPath, async () => {
      const plan = (await readJson(planPath)) as SealedMeasureValidityPlan
      if (!verifyMeasureValidityPlan(plan)) {
        throw new Error(
          'the plan seal does not verify; seal it with --seal-validity-plan before reading any run',
        )
      }
      const units = new Map<string, string>()
      if (args.units !== null) {
        const stated = await readJson(args.units)
        if (typeof stated !== 'object' || stated === null || Array.isArray(stated)) {
          throw new Error('--units is an object from record id to unit')
        }
        for (const [id, unit] of Object.entries(stated)) {
          if (typeof unit !== 'string' || !unit) throw new Error(`--units: ${id} names no unit`)
          units.set(id, unit)
        }
      }
      const changes: MeasuredChange[] = []
      const skipped: string[] = []
      for (const [id, record] of records) {
        const starts = record.members.flatMap((m) => (m.startedAt === null ? [] : [m.startedAt]))
        const at = !isUnavailable(record.window)
          ? record.window.from
          : starts.length > 0
            ? Math.min(...starts)
            : null
        const unit = units.get(id) ?? pairKeyByRecord.get(id)
        // A record is never its own unit: that would make every run independent of every other.
        if (unit === undefined) {
          skipped.push(`${id}: neither --units nor an observation row names its unit`)
        } else if (at === null) skipped.push(`${id}: the record carries no instant`)
        else changes.push(organizationFeatureChange({ features: read.get(id)!.features, at, unit }))
      }
      report.validity = { plan, changes, skipped }
      if (args.outcomes !== null) {
        const outcomes = new InMemoryOutcomeStore()
        for (const outcome of (await readJson(args.outcomes)) as DeploymentOutcome[]) {
          await outcomes.append(outcome)
        }
        const { report: _full, ...study } = await organizationFeatureValidity({
          plan,
          changes,
          outcomes,
          ...(args.asOf === null ? {} : { asOf: args.asOf }),
        })
        report.validity.study = study
      }
    })
  }

  io.stdout(`${JSON.stringify(report, null, 2)}\n`)
  return errors.length > 0 ? 1 : 0
}
