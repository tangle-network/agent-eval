import { randomUUID } from 'node:crypto'
import { CostLedger } from '../cost-ledger'
import { hashCanonical } from '../ledger-core/canonical'
import { TraceAnalysisLimitError } from '../trace-analyst/errors'
import type {
  ReadSpanSourceResult,
  TraceAnalysisStore,
  TraceAnalysisStoreContext,
} from '../trace-analyst/store'
import { DEFAULT_TRACE_ANALYST_BUDGETS, type TraceAnalystSpan } from '../trace-analyst/types'
import type {
  TraceAnalysisActivity,
  TraceAnalysisEngine,
  TraceAnalysisEngineResult,
  TraceAnalystLimits,
} from './engine'
import { resolveTraceAnalystLimits } from './engine'
import { type ExactCapableAnalyst, snapshotExactExecutionComponentIdentity } from './exact-types'
import {
  evidenceRefsFromRawFinding,
  parseRawFinding,
  parseTraceSpanEvidenceUri,
  RAW_FINDING_SCHEMA_PROMPT,
  type RawAnalystFinding,
} from './finding-signature'
import { KIND_EXPECTED_SUBJECTS, parseFindingSubject } from './finding-subject'
import { buildTraceToolsForGroup, type TraceToolGroupName } from './tool-groups'
import type { AnalystContext, AnalystFinding, AnalystUsageReceipt } from './types'
import { makeFinding } from './types'
import { settleUsageReceiptFromCostLedger, validateUsageSettlementTimeout } from './usage-receipt'

/** A named research question independent of the recursive engine that runs it. */
export interface TraceAnalystDefinition {
  id: string
  description: string
  area: string
  version: string
  /** User-facing question. A function may derive it from run context. */
  question?: string | ((context: AnalystContext) => string)
  /** Research policy, evidence rules, and domain-specific instructions. */
  instructions: string
  /** Smallest trace-tool set that can answer the question. */
  toolGroup: TraceToolGroupName
  /** Optional bounded context assembled deterministically before the investigation. */
  prepareContext?: (
    store: TraceAnalysisStore,
    context: AnalystContext,
  ) => string | undefined | Promise<string | undefined>
  limits?: Partial<TraceAnalystLimits>
  postProcess?: (row: RawAnalystFinding, context: AnalystContext) => RawAnalystFinding | null
  minimumEvidenceCitations?: number
  requireStructuredFindings?: boolean
}

export interface CreateTraceAnalystOptions {
  engine: TraceAnalysisEngine
  /** Override the definition's `version` (e.g. when an optimizer has fitted new instructions). */
  versionSuffix?: string
  settlementTimeoutMs?: number
}

/** A quote found in a recorded entry, and the attributes of that entry that hold it. */
export interface LocatedQuote {
  uri: string
  excerpt: string
  /** The entry with its fields whole, unless it is too large for one read. */
  span: TraceAnalystSpan
  /** Attribute names; `status_message` for the entry's own status text. */
  attributes: readonly string[]
}

/** One investigation: the engine's result with only the findings whose evidence resolved. */
export interface TraceAnalystRun extends TraceAnalysisEngineResult {
  /** For each finding, where each of its trace quotes stands. A citation with no excerpt has none. */
  quotes: readonly (readonly LocatedQuote[])[]
  /** Why each finding that matched no schema was dropped, by the engine or here. */
  rejectedFindings: readonly string[]
  /** Well-formed findings refused by an evidence rule, with the reason. */
  refused: readonly { finding: RawAnalystFinding; reason: string }[]
}

/** Run one definition and retain its answer, findings, and full investigation record. */
export async function runTraceAnalyst(args: {
  definition: TraceAnalystDefinition
  engine: TraceAnalysisEngine
  store: TraceAnalysisStore
  context: AnalystContext
  settlementTimeoutMs?: number
  /** Called with what each trace tool returned to the engine. */
  onToolResult?: (tool: string, input: unknown, result: unknown) => void
}): Promise<TraceAnalystRun> {
  const { definition, context } = args
  validateDefinition(definition)
  const minimumEvidenceCitations = definition.minimumEvidenceCitations ?? 1
  const settlementTimeoutMs = validateUsageSettlementTimeout(args.settlementTimeoutMs)
  const costLedger = context.costLedger ?? new CostLedger(context.budgetUsd)
  const limits = resolveTraceAnalystLimits(definition.limits)
  const costTags = {
    ...(context.tags ?? {}),
    analystId: definition.id,
    ...(context.correlationId ? { analystRunId: context.correlationId } : {}),
    // Its own tag: a caller may ask the same thing twice against one ledger.
    investigationId: randomUUID(),
  }
  let activity: TraceAnalysisActivity | undefined

  try {
    const preparedContext = await definition.prepareContext?.(args.store, context)
    if (preparedContext !== undefined && typeof preparedContext !== 'string') {
      throw new TypeError(`trace analyst '${definition.id}' prepareContext must return a string`)
    }
    const instructions = [
      definition.instructions.trim(),
      renderPriorFindings(context.priorFindings),
      renderUpstreamFindings(context.upstreamFindings),
      RAW_FINDING_SCHEMA_PROMPT,
      minimumEvidenceCitations > 1
        ? `Every finding requires at least ${minimumEvidenceCitations} distinct evidence citations.`
        : '',
      preparedContext ? `PREPARED CONTEXT:\n${preparedContext}` : '',
      'Return a direct prose answer and a strict findings array. Use trace tools to investigate. Do not infer trace facts from the question alone.',
    ]
      .filter(Boolean)
      .join('\n\n')

    const sourceReads: ReadSpanSourceResult[] = []
    const tools = buildTraceToolsForGroup(definition.toolGroup, args.store, {
      // One limit cuts an entry: a field the engine would show whole is not shortened before it.
      budgets: {
        perAttributeSpanBudget: Math.max(
          DEFAULT_TRACE_ANALYST_BUDGETS.perAttributeSpanBudget,
          limits.maxOutputChars,
        ),
      },
    }).map((tool) => ({
      ...tool,
      handler: async (...input: Parameters<typeof tool.handler>) => {
        const result = await tool.handler(...input)
        if (tool.name === 'readSpanSource') {
          // The canonical handler validated the provider result before evidence admission.
          const read = result as ReadSpanSourceResult
          // Detach before returning: engine-owned result mutation cannot alter cited evidence.
          sourceReads.push(
            read.status === 'available' ? { ...read, source: { ...read.source } } : { ...read },
          )
        }
        args.onToolResult?.(tool.name, input[0], result)
        return result
      },
    }))
    const completed = await args.engine.analyze({
      analystId: definition.id,
      question: deriveQuestion(context, definition),
      instructions,
      tools,
      limits,
      costLedger,
      costPhase: context.costPhase ?? 'trace-analysis',
      costTags,
      recordActivity: (counts) => {
        activity = { ...counts }
      },
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.log ? { log: context.log } : {}),
    })
    activity = { modelCalls: completed.modelCalls, toolCalls: completed.toolCalls }
    const observedSourceReads = sourceReads.slice()
    const { findings, quotes, refused, rejectedFindings } = await acceptFindings(
      definition,
      completed.findings,
      args.store,
      context,
      minimumEvidenceCitations,
      observedSourceReads.filter((read) => read.status === 'available'),
    )
    if (definition.requireStructuredFindings && findings.length === 0) {
      throw new Error(
        `trace analyst '${definition.id}' returned no valid structured findings: ${truncateForContext(completed.answer, 600)}`,
      )
    }
    context.log?.(`trace analyst ${definition.id} completed`, {
      engine: args.engine.id,
      model_calls: completed.modelCalls,
      tool_calls: completed.toolCalls,
      submitted_findings: completed.findings.length,
      accepted_findings: findings.length,
    })
    return {
      ...completed,
      findings,
      rejectedFindings: [...(completed.rejectedFindings ?? []), ...rejectedFindings],
      quotes,
      refused,
      runtime: {
        ...completed.runtime,
        // Only canonical handler observations can populate this provenance field.
        source_reads: observedSourceReads.map((read) => {
          if (read.status === 'unavailable') return read
          const { text, ...receipt } = read
          return { ...receipt, byte_length: Buffer.byteLength(text, 'utf8') }
        }),
      },
    }
  } finally {
    const usage = await settleUsageReceiptFromCostLedger(costLedger, {
      channel: 'analyst',
      tags: costTags,
      timeoutMs: settlementTimeoutMs,
    })
    if (!usage.settled) {
      context.log?.(`trace analyst ${definition.id} provider settlement timed out`, {
        pending_calls: usage.pendingCalls,
        timeout_ms: settlementTimeoutMs,
      })
    }
    const receipt = withUnrecordedModelCalls(usage.receipt, activity?.modelCalls)
    context.recordUsage?.(activity ? { ...receipt, activity } : receipt)
  }
}

/**
 * An engine that reports model calls while the ledger recorded none paid outside the ledger: its
 * spend is unknown, not $0.
 */
function withUnrecordedModelCalls(
  receipt: AnalystUsageReceipt,
  reportedModelCalls: number | undefined,
): AnalystUsageReceipt {
  if (!reportedModelCalls || receipt.calls !== 0) return receipt
  return {
    calls: reportedModelCalls,
    tokens: null,
    cost: { kind: 'uncaptured', usd: null },
    knownCostUsd: 0,
  }
}

/** Adapt a research definition to the common Analyst registry contract. */
export function createTraceAnalyst(
  definition: TraceAnalystDefinition,
  options: CreateTraceAnalystOptions,
): ExactCapableAnalyst<TraceAnalysisStore> {
  validateDefinition(definition)
  const version = options.versionSuffix
    ? `${definition.version}+${options.versionSuffix}`
    : definition.version
  const settlementTimeoutMs = validateUsageSettlementTimeout(options.settlementTimeoutMs)
  // Resolve once: the sealed digest and the executed request must not drift.
  const limits = resolveTraceAnalystLimits(definition.limits)
  const engineIdentity = snapshotExactExecutionComponentIdentity(
    {
      id: options.engine.id,
      version: options.engine.version,
      config: options.engine.executionConfig,
    },
    'createTraceAnalyst engine',
  )
  return {
    id: definition.id,
    description: definition.description,
    inputKind: 'trace-store',
    cost: {
      kind: 'llm',
      ...(options.engine.model ? { models: [options.engine.model] } : {}),
      settlement_timeout_ms: settlementTimeoutMs,
    },
    version,
    executionConfig: {
      kind: 'trace-analyst',
      model: options.engine.model ?? null,
      engine: options.engine.id,
      engine_identity: engineIdentity,
      instructions_digest: hashCanonical(definition.instructions.trim()),
      question:
        typeof definition.question === 'string'
          ? hashCanonical(definition.question.trim())
          : definition.question === undefined
            ? 'context-derived'
            : 'version-bound',
      tool_group: definition.toolGroup,
      max_iterations: limits.maxIterations,
      max_llm_calls: limits.maxLlmCalls,
      max_tool_calls: limits.maxToolCalls,
      max_output_chars: limits.maxOutputChars,
      minimum_evidence_citations: definition.minimumEvidenceCitations ?? 1,
      require_structured_findings: definition.requireStructuredFindings ?? false,
      prepare_context: definition.prepareContext === undefined ? 'disabled' : 'version-bound',
      post_process: definition.postProcess === undefined ? 'disabled' : 'version-bound',
      evidence_verification: EVIDENCE_VERIFICATION_VERSION,
      settlement_timeout_ms: settlementTimeoutMs,
    },
    async analyze(store, context) {
      const completed = await runTraceAnalyst({
        definition,
        engine: options.engine,
        store,
        context,
        settlementTimeoutMs: options.settlementTimeoutMs,
      })
      return completed.findings.map((finding) =>
        toAnalystFinding(definition, version, finding, {
          analysis_engine: options.engine.id,
          ...(options.engine.model === undefined ? {} : { analysis_model: options.engine.model }),
          analysis_model_calls: completed.modelCalls,
          analysis_tool_calls: completed.toolCalls,
          analysis_runtime: completed.runtime,
        }),
      )
    },
  }
}

/** Why a row an engine returned without checking it was dropped; the fields go to the log. */
const MALFORMED_FINDING = 'a finding does not match the finding schema'

async function acceptFindings(
  definition: TraceAnalystDefinition,
  submitted: readonly unknown[],
  store: TraceAnalysisStore,
  context: AnalystContext,
  minimumEvidenceCitations: number,
  sourceWindows: ReadonlyArray<Extract<ReadSpanSourceResult, { status: 'available' }>>,
): Promise<{
  findings: RawAnalystFinding[]
  quotes: LocatedQuote[][]
  refused: Array<{ finding: RawAnalystFinding; reason: string }>
  rejectedFindings: string[]
}> {
  const expectedSubjects = KIND_EXPECTED_SUBJECTS[definition.id]
  const accepted: RawAnalystFinding[] = []
  const quotes: LocatedQuote[][] = []
  const refused: Array<{ finding: RawAnalystFinding; reason: string }> = []
  const rejectedFindings: string[] = []
  for (const row of submitted) {
    const parsed = parseRawFinding(row, context.log)
    if (!parsed) {
      rejectedFindings.push(MALFORMED_FINDING)
      continue
    }
    const processed = definition.postProcess ? definition.postProcess(parsed, context) : parsed
    if (!processed) continue
    const validated = parseRawFinding(processed, context.log)
    if (!validated) {
      rejectedFindings.push(MALFORMED_FINDING)
      continue
    }
    if (expectedSubjects && validated.subject !== undefined) {
      const subject = parseFindingSubject(validated.subject)
      if (subject === null || !expectedSubjects.includes(subject.kind)) {
        context.log?.('finding rejected: subject is not valid for analyst', {
          analyst_id: definition.id,
          subject: validated.subject,
          allowed: expectedSubjects,
        })
        refused.push({ finding: validated, reason: 'the subject is not one this analyst reports' })
        continue
      }
    }
    const distinctEvidence = new Set(validated.evidence.map((citation) => citation.uri.trim())).size
    if (distinctEvidence < minimumEvidenceCitations) {
      context.log?.('finding rejected: insufficient evidence citations', {
        analyst_id: definition.id,
        required: minimumEvidenceCitations,
        distinct: distinctEvidence,
      })
      refused.push({
        finding: validated,
        reason: `it cites ${distinctEvidence} of the ${minimumEvidenceCitations} entries required`,
      })
      continue
    }
    const located = await locateEvidence(validated, store, context, sourceWindows)
    if ('refused' in located) {
      context.log?.('finding rejected: unresolved evidence', {
        uri: located.uri,
        reason: located.refused,
      })
      refused.push({ finding: validated, reason: located.refused })
      continue
    }
    accepted.push(validated)
    quotes.push(located.quotes)
  }
  return { findings: accepted, quotes, refused, rejectedFindings }
}

/** One entry with its fields whole, or as its store shortens it when it is too large for one read. */
export async function viewWholeSpan(
  store: TraceAnalysisStore,
  { traceId, spanId }: { traceId: string; spanId: string },
  context?: TraceAnalysisStoreContext,
): Promise<{ span: TraceAnalystSpan | undefined; whole: boolean }> {
  const input = { trace_id: traceId, span_ids: [spanId] }
  try {
    const { spans } = await store.viewSpans(
      { ...input, per_attribute_byte_cap: Number.MAX_SAFE_INTEGER },
      context,
    )
    return { span: spans.find((entry) => entry.span_id === spanId), whole: true }
  } catch (error) {
    if (!(error instanceof TraceAnalysisLimitError)) throw error
    const { spans } = await store.viewSpans(input, context)
    return { span: spans.find((entry) => entry.span_id === spanId), whole: false }
  }
}

/** Resolve every citation of a finding, or the first one that does not and why. */
async function locateEvidence(
  finding: RawAnalystFinding,
  store: TraceAnalysisStore,
  context: AnalystContext,
  sourceWindows: ReadonlyArray<Extract<ReadSpanSourceResult, { status: 'available' }>>,
): Promise<{ quotes: LocatedQuote[] } | { refused: string; uri: string }> {
  const quotes: LocatedQuote[] = []
  const knownFindings = new Map(
    [...(context.priorFindings ?? []), ...(context.upstreamFindings ?? [])].map((entry) => [
      entry.finding_id,
      entry,
    ]),
  )
  for (const citation of finding.evidence) {
    if (citation.excerpt !== undefined && citation.excerpt.trim().length < MINIMUM_EXCERPT_LENGTH) {
      return { uri: citation.uri, refused: 'excerpt is too short to verify' }
    }
    const traceLocation = parseTraceSpanEvidenceUri(citation.uri)
    if (traceLocation) {
      const storeContext = context.signal ? { signal: context.signal } : undefined
      const existing = await store.hasSpans(
        {
          trace_id: traceLocation.traceId,
          span_ids: [traceLocation.spanId],
        },
        storeContext,
      )
      if (!existing.includes(traceLocation.spanId)) {
        return { uri: citation.uri, refused: 'trace span does not exist' }
      }
      if (citation.excerpt !== undefined) {
        const { span } = await viewWholeSpan(store, traceLocation, storeContext)
        const excerpt = citation.excerpt
        const windows = sourceWindows.filter(
          (window) =>
            window.trace_id === traceLocation.traceId &&
            window.span_id === traceLocation.spanId &&
            window.text.includes(excerpt),
        )
        // Matches only content-bearing values: identifier fields are not quotable.
        const attributes = new Set(windows.map((window) => window.attribute))
        for (const [name, value] of Object.entries(span?.attributes ?? {})) {
          if (containsExactText(value, excerpt)) attributes.add(name)
        }
        if (containsExactText(span?.status_message, excerpt)) attributes.add('status_message')
        if (attributes.size === 0) {
          return {
            uri: citation.uri,
            refused: 'excerpt is not present in the cited span content',
          }
        }
        if (span) quotes.push({ uri: citation.uri, excerpt, span, attributes: [...attributes] })
      }
      continue
    }

    const findingId = parseFindingEvidenceUri(citation.uri)
    const referenced = findingId ? knownFindings.get(findingId) : undefined
    if (!referenced) {
      return {
        uri: citation.uri,
        refused: 'citation is not a supplied finding or trace span',
      }
    }
    if (
      citation.excerpt !== undefined &&
      !containsExactText(
        [
          referenced.claim,
          referenced.rationale,
          referenced.recommended_action,
          referenced.validation_plan,
          referenced.evidence_refs?.map((evidence) => evidence.excerpt),
        ],
        citation.excerpt,
      )
    ) {
      return {
        uri: citation.uri,
        refused: 'excerpt is not present in the cited finding content',
      }
    }
  }
  return { quotes }
}

function parseFindingEvidenceUri(uri: string): string | null {
  const match = /^finding:\/\/([^/?#]+)$/.exec(uri)
  if (!match) return null
  try {
    return decodeURIComponent(match[1]!) || null
  } catch {
    return null
  }
}

/** Excerpts must quote enough content to be checkable evidence, not an
 *  incidental substring of an id, status, or timestamp. */
const MINIMUM_EXCERPT_LENGTH = 8

/** Bumped whenever the evidence-acceptance rules change, so two differently
 *  strict builds cannot seal identical execution plans. */
const EVIDENCE_VERIFICATION_VERSION = 'resolvable-excerpt-whole-field-v3'

/** Matches only within the passed content-bearing values — callers must not
 *  hand this whole spans or findings, or identifier fields become quotable. */
function containsExactText(value: unknown, expected: string, depth = 0): boolean {
  if (!expected || depth > 20) return false
  if (typeof value === 'string') return value.includes(expected)
  if (Array.isArray(value)) {
    return value.some((entry) => containsExactText(entry, expected, depth + 1))
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((entry) => containsExactText(entry, expected, depth + 1))
  }
  return false
}

function validateDefinition(definition: TraceAnalystDefinition): void {
  for (const [name, value] of [
    ['id', definition.id],
    ['description', definition.description],
    ['area', definition.area],
    ['version', definition.version],
    ['instructions', definition.instructions],
  ] as const) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new TypeError(`trace analyst ${name} must be a non-empty string`)
    }
  }
  const minimumEvidenceCitations = definition.minimumEvidenceCitations ?? 1
  if (!Number.isSafeInteger(minimumEvidenceCitations) || minimumEvidenceCitations < 1) {
    throw new TypeError('minimumEvidenceCitations must be a positive safe integer')
  }
  resolveTraceAnalystLimits(definition.limits)
}

function deriveQuestion(context: AnalystContext, definition: TraceAnalystDefinition): string {
  const supplied =
    typeof definition.question === 'function' ? definition.question(context) : definition.question
  const base =
    supplied?.trim() ||
    `Analyze this trace dataset and report ${definition.area} findings. ${definition.description}`
  const focus = context.tags?.focus?.trim()
  return focus ? `${base}\nFocus: ${focus}` : base
}

function toAnalystFinding(
  definition: TraceAnalystDefinition,
  version: string,
  raw: RawAnalystFinding,
  metadata: Record<string, unknown>,
): AnalystFinding {
  return makeFinding({
    analyst_id: definition.id,
    area: definition.area,
    claim: raw.claim,
    severity: raw.severity,
    confidence: raw.confidence,
    evidence_refs: evidenceRefsFromRawFinding(raw),
    ...(raw.subject === undefined ? {} : { subject: raw.subject }),
    ...(raw.rationale === undefined ? {} : { rationale: raw.rationale }),
    ...(raw.recommended_action === undefined ? {} : { recommended_action: raw.recommended_action }),
    metadata: { definition_version: version, ...metadata },
  })
}

function renderPriorFindings(prior: AnalystContext['priorFindings']): string {
  if (!prior || prior.length === 0) return ''
  const maxRows = 40
  const rows = prior.slice(0, maxRows).map((finding) => {
    const subject = finding.subject ? ` [${finding.subject}]` : ''
    return `- id=${finding.finding_id} ${finding.severity}${subject} ${truncateForContext(finding.claim, 160)}`
  })
  if (prior.length > maxRows) rows.push(`- ${prior.length - maxRows} older findings omitted`)
  return [
    'PRIOR FINDINGS:',
    'Reuse a matching finding id through id_basis and raise confidence only when current evidence confirms recurrence.',
    ...rows,
  ].join('\n')
}

function renderUpstreamFindings(upstream: AnalystContext['upstreamFindings']): string {
  if (!upstream || upstream.length === 0) return ''
  const maxRows = 40
  const rows = upstream.slice(0, maxRows).map((finding) => {
    const subject = finding.subject ? ` [${finding.subject}]` : ''
    const evidence = finding.evidence_refs[0]?.uri
      ? ` evidence=${truncateForContext(finding.evidence_refs[0].uri, 120)}`
      : ''
    return `- id=${finding.finding_id} source=${finding.analyst_id} ${finding.severity}${subject} claim=${truncateForContext(finding.claim, 160)}${evidence}`
  })
  if (upstream.length > maxRows) {
    rows.push(`- ${upstream.length - maxRows} additional upstream findings omitted`)
  }
  return [
    'UPSTREAM FINDINGS:',
    'Build on these findings instead of repeating them. Cite dependencies as finding://<id>.',
    ...rows,
  ].join('\n')
}

function truncateForContext(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, max - 3).trimEnd()}...`
}
