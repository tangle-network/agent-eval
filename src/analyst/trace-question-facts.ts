/**
 * The fact sheet of a question call: what code already knows about the run, as
 * entries a reader can search, quote and cite like any other.
 *
 * It is one small trace, `facts`. Its entry `run` holds what the caller states
 * about the run. A team adds `team`, its measured organization features, and one
 * entry per member. Each fact is one attribute whose text names the fact and its
 * value, so a quote of it stands on its own.
 */

import {
  type OrganizationMember,
  type OrganizationRecord,
  organizationFeatures,
} from '../organization'
import type { AnswerScope, RecordCoverage } from '../organization/coverage'
import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import type { TraceAnalysisStore } from '../trace-analyst/store'
import { spanRecordsToTraceAnalysisStore } from '../trace-analyst/store-otlp'

export type RunFact = string | number | boolean | null

/** Named exact values. One the caller cannot state is `{ unavailable: reason }`, never left out. */
export type RunFacts = Readonly<Record<string, Measured<RunFact>>>

export const FACTS_TRACE = 'facts'

/** Facts printed in a prompt. The rest stay in the `facts` trace, where a reader can search. */
const PRINTED_FACTS = 120
const PRINTED_MEMBERS = 80
const PRINTED_VALUE_CHARACTERS = 600
/** Facts of a member that the record names. The others are counted from its entries. */
const NAMED_FACTS = ['label', 'role', 'parent'] as const
/** Facts of a member that count from the first known time in the record. */
const MINUTE_FACTS = ['started.minute', 'ended.minute'] as const
const BRIEF_MEMBER_FACTS = [...NAMED_FACTS, ...MINUTE_FACTS] as const

/**
 * What a reader is given. A question answered from one member's own work gets the
 * run's facts and that member's, so its answer does not depend on how the others
 * went on. With `everybody`, or with no member, it gets the whole sheet.
 */
export interface FactSheet {
  storeFor(member: string | null, everybody: boolean): TraceAnalysisStore
  /** The facts as a prompt states them. */
  print(member: string | null, everybody: boolean): string
  /** A fact, the text that states it, and where that text can be cited. */
  read(name: string, member: string | null): { value: Measured<RunFact>; uri: string; text: string }
}

/** One entry of the sheet. */
interface FactEntry {
  subject: string
  facts: RunFacts
  /** What a reader has to know beside the value of a fact, by its name. */
  notes?: ReadonlyMap<string, string>
}

/** The line that states a fact. A string is quoted, so its end is visible. */
function factText({ subject, notes }: FactEntry, name: string, value: Measured<RunFact>): string {
  if (isUnavailable(value)) return `${subject}: ${name} is unknown: ${value.unavailable}`
  const note = notes?.get(name)
  return `${subject}: ${name} = ${JSON.stringify(value)}${note === undefined ? '' : `. ${note}`}`
}

function printed(entry: FactEntry): string[] {
  const { subject, facts } = entry
  const known = Object.entries(facts).filter(([, value]) => !isUnavailable(value))
  const missing = Object.keys(facts).length - known.length
  const lines = known.slice(0, PRINTED_FACTS).map(([name, value]) => {
    const text = factText(entry, name, value)
    return text.length <= PRINTED_VALUE_CHARACTERS
      ? text
      : `${text.slice(0, PRINTED_VALUE_CHARACTERS)}... (shortened here, whole in the facts trace)`
  })
  if (known.length > PRINTED_FACTS) {
    lines.push(`${subject}: ${known.length - PRINTED_FACTS} more facts in the facts trace`)
  }
  if (missing > 0) {
    lines.push(`${subject}: ${missing} facts are unknown; the facts trace says why`)
  }
  return lines
}

/** Minutes from the first known time in the record, to a tenth. */
export function recordMinute(at: number, from: number): number {
  return Math.round((at - from) / 6_000) / 10
}

function measuredOf(member: OrganizationMember, record: OrganizationRecord): RunFacts {
  const minute = (at: number | null): Measured<number> =>
    at === null
      ? unavailable('the record gives no instant for it')
      : isUnavailable(record.window)
        ? record.window
        : recordMinute(at, record.window.from)
  const calls = member.toolCalls
  return {
    role: member.role,
    label: member.label,
    parent: member.parent,
    'started.minute': minute(member.startedAt),
    'ended.minute': minute(member.endedAt),
    'tokens.input': isUnavailable(member.tokens) ? member.tokens : member.tokens.input,
    'tokens.output': isUnavailable(member.tokens) ? member.tokens : member.tokens.output,
    output: member.output,
    'tool-calls.total': isUnavailable(calls) ? calls : calls.total,
    'tool-calls.failed': isUnavailable(calls) ? calls : calls.failed,
    'tool-calls.repeated': isUnavailable(calls) ? calls : calls.repeated,
  }
}

/** Facts counted from trace entries, each unknown when an entry that could change it is missing or has no owner. */
function covered(
  facts: RunFacts,
  scope: AnswerScope,
  coverage: RecordCoverage,
  named: readonly string[] = [],
): RunFacts {
  const why = coverage.whyNot(scope)
  if (why === null) return facts
  return Object.fromEntries(
    Object.entries(facts).map(([name, value]) => [
      name,
      isUnavailable(value) || named.includes(name)
        ? value
        : unavailable(`the record shows ${JSON.stringify(value)}, but ${why}`),
    ]),
  )
}

/**
 * Refuse unusable facts, and one the record measured differently: that is the
 * caller's to settle. A caller may withdraw a measured fact as unavailable.
 */
function checkStated(subject: string, stated: RunFacts, measured: RunFacts): void {
  for (const [name, value] of Object.entries(stated)) {
    if (!name.trim() || /[\r\n]/u.test(name)) {
      throw new TypeError(`askTraceQuestions: ${subject} has a fact with no usable name`)
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError(`askTraceQuestions: fact ${name} of ${subject} is not a finite number`)
    }
    const known = Object.hasOwn(measured, name) ? measured[name]! : undefined
    if (known !== undefined && !isUnavailable(known) && !isUnavailable(value) && known !== value) {
      throw new TypeError(
        `askTraceQuestions: ${subject} has two values for ${name}: the record shows ${JSON.stringify(known)}, the caller states ${JSON.stringify(value)}`,
      )
    }
  }
}

export function factSheet({
  organization,
  facts: run = {},
  memberFacts = {},
  coverage,
  minuteNote,
}: {
  organization: OrganizationRecord | undefined
  facts: RunFacts | undefined
  memberFacts: Readonly<Record<string, RunFacts>> | undefined
  coverage: RecordCoverage
  /** What to say beside a minute that the record gives; null when there is nothing to say. */
  minuteNote: string | null
}): FactSheet {
  // A journal or a rollout counts from rows of its own, whatever the trace entries show. Those rows
  // can lack a teammate too, and then no number about the team is certain.
  const everybody: AnswerScope =
    organization?.source === 'spans'
      ? { about: organization.members.map(({ id }) => id), read: null }
      : { about: null, read: [] }
  const measuredTeam: RunFacts =
    organization === undefined
      ? {}
      : covered(organizationFeatures(organization).values, everybody, coverage)
  checkStated('run', run, measuredTeam)
  // What the caller states about the run stands there once, not a second time as measured.
  const team = Object.fromEntries(
    Object.entries(measuredTeam).filter(([name]) => !Object.hasOwn(run, name)),
  )
  const sheet = new Map<string, FactEntry>([['run', { subject: 'run', facts: run }]])
  if (organization !== undefined) sheet.set('team', { subject: 'team', facts: team })
  for (const member of organization?.members ?? []) {
    const own = { about: [member.id], read: [member.id] }
    const its = measuredOf(member, organization!)
    const measured =
      organization!.source === 'spans' ? covered(its, own, coverage, NAMED_FACTS) : its
    const stated = Object.hasOwn(memberFacts, member.id) ? memberFacts[member.id]! : {}
    checkStated(member.id, stated, measured)
    const notes = new Map<string, string>()
    for (const name of MINUTE_FACTS) {
      if (minuteNote !== null && !Object.hasOwn(stated, name)) notes.set(name, minuteNote)
    }
    sheet.set(memberEntry(member.id), {
      subject: member.id,
      facts: { ...measured, ...stated },
      notes,
    })
  }
  for (const id of Object.keys(memberFacts)) {
    if (!sheet.has(memberEntry(id))) {
      throw new TypeError(`askTraceQuestions: memberFacts names ${id}, who is not in the team`)
    }
  }
  const at = new Date(
    organization === undefined || isUnavailable(organization.window) ? 0 : organization.window.to,
  ).toISOString()
  const store = spanRecordsToTraceAnalysisStore(
    [...sheet].map(([id, entry]) => ({
      trace_id: FACTS_TRACE,
      span_id: id,
      parent_span_id: id === 'run' ? null : 'run',
      name: `facts about ${entry.subject}`,
      kind: 'UNKNOWN',
      start_time: at,
      end_time: at,
      duration_ms: 0,
      status: 'OK',
      service_name: null,
      agent_name: null,
      model_name: null,
      tool_name: null,
      attributes: Object.fromEntries(
        Object.entries(entry.facts).map(([name, value]) => [name, factText(entry, name, value)]),
      ),
    })),
  )
  const reach = (member: string | null, everybody: boolean): string[] =>
    member === null || everybody ? [...sheet.keys()] : ['run', memberEntry(member)]
  return {
    storeFor: (member, everybody) =>
      store.within!([{ trace_id: FACTS_TRACE, span_ids: reach(member, everybody) }]),
    print: (member, everybody) => {
      const lines = ['FACTS. Quote one as it is written here, from the entry named above it.']
      const brief: string[] = []
      for (const id of reach(member, everybody)) {
        const entry = sheet.get(id)!
        if (id === 'run' || id === 'team' || (member !== null && id === memberEntry(member))) {
          lines.push(entryUri(id), ...printed(entry))
          continue
        }
        const known = BRIEF_MEMBER_FACTS.flatMap((name) => {
          const value = entry.facts[name]
          return value == null || isUnavailable(value) ? [] : [factText(entry, name, value)]
        })
        brief.push([entryUri(id), ...known].join(' | '))
      }
      lines.push(...brief.slice(0, PRINTED_MEMBERS))
      if (brief.length > PRINTED_MEMBERS) {
        lines.push(`${brief.length - PRINTED_MEMBERS} more members in the facts trace`)
      }
      return lines.join('\n')
    },
    read: (name, member) => {
      const own = member === null ? ['run', 'team'] : [memberEntry(member)]
      const id = own.find((one) => Object.hasOwn(sheet.get(one)?.facts ?? {}, name)) ?? own[0]!
      const entry = sheet.get(id)!
      const { facts } = entry
      const value = Object.hasOwn(facts, name)
        ? facts[name]!
        : unavailable(
            organization === undefined
              ? `nobody stated a fact named ${JSON.stringify(name)}; to have it measured, pass \`organization\`: one agent is a team of one`
              : `nobody stated or measured a fact named ${JSON.stringify(name)}`,
          )
      return { value, uri: entryUri(id), text: factText(entry, name, value) }
    },
  }
}

const memberEntry = (id: string): string => `member:${id}`

const entryUri = (id: string): string => `trace://${FACTS_TRACE}/span/${encodeURIComponent(id)}`
