/**
 * Completion verifier — the task-completion oracle.
 *
 * Answers the only eval question that is not a proxy: did the agent actually
 * COMPLETE the task — produce every required deliverable, persisted and
 * correct — rather than describe what should be done. A fluent transcript
 * that never produces the artifact scores zero here.
 *
 * Per requirement, a two-stage check:
 *   1. Structural — a produced item (vault artifact / approved proposal /
 *      tool call) of the right kind is matched against the requirement and
 *      carries non-empty content. Deterministic; no LLM. Each requirement is
 *      matched on its own, so one combined report can satisfy several (the
 *      evidence names them); `distinctDeliverable` asks for an item of its own.
 *   2. Correctness — only if structurally present AND the matched item
 *      carries content, one targeted check decides whether that item
 *      actually fulfils the requirement. A hallucinated artifact fails here;
 *      an absent one already failed stage 1. Content longer than the checker
 *      reads at once is judged in windows; a requirement is never failed on
 *      content the checker did not see — unread content leaves it unmeasured.
 *
 * `completionRate` is satisfied / MEASURABLE requirements (unmeasured rows —
 * checker failures — are excluded from the denominator, never scored as
 * zeros). Quality dimensions are meaningless on an incomplete task — callers
 * gate on `fullyComplete` / `completionRate` before scoring quality.
 */

import { randomUUID } from 'node:crypto'
import { type ChatClient, type ChatRequest, DEFAULT_JUDGE_MODEL } from './analyst/chat-client'
import type { ValidatedArtifact } from './artifact-validator'
import { CostLedger, type CostLedgerHandle } from './cost-ledger'
import { assertServedModel, ModelSubstitutionError } from './integrity/served-model'
import { JudgeParseError } from './judges'
import {
  assertNotTruncated,
  costReceiptFromLlm,
  costReceiptFromLlmError,
  LlmTruncatedError,
  maximumChargeForLlmRequest,
} from './llm-client'
import type { RawProviderEvent, RawProviderSink } from './trace/raw-provider-sink'
import {
  certificationEvidenceDigest,
  type DefaultVerdict,
  type VerdictCertification,
} from './verdict'
import type { CheckerIdentity, VerificationStrategySource } from './verification-strategy'

/** What kind of produced state can satisfy a requirement structurally. */
export type SatisfiedBy = 'artifact' | 'proposal' | 'tool-call' | 'any'

export interface CompletionRequirement {
  /** Stable id from the task gold (e.g. a persona's `expected_requirements[].req_id`). */
  reqId: string
  /** Human-readable description of the required deliverable. */
  title: string
  /** Optional kind/category hint, matched against a produced item's kind. */
  category?: string
  /** What produced state satisfies this requirement. Defaults to 'any'. */
  satisfiedBy?: SatisfiedBy
  /**
   * Require a deliverable of its own: the matched item may satisfy no other
   * requirement (a product that needs one file per requirement). Default
   * false: one combined item may satisfy several, and the evidence says so.
   */
  distinctDeliverable?: boolean
}

export interface TaskGold {
  taskId: string
  requirements: CompletionRequirement[]
}

export interface ProducedProposal {
  id: string
  title: string
  status: 'pending' | 'approved' | 'rejected'
  /** Optional persisted body — when present, enables a correctness check. */
  content?: string
}

/** Everything observable about what a run actually produced. */
export interface ProducedState {
  /** Persisted vault artifacts. Reuses the shared `ValidatedArtifact` shape. */
  artifacts: ValidatedArtifact[]
  /** Proposals / filings the agent created. */
  proposals: ProducedProposal[]
  /** Names of tools the agent invoked. */
  toolCalls: string[]
}

export interface RequirementCheck {
  reqId: string
  title: string
  /** A produced item of the right kind matched the requirement, non-empty. */
  structurallyPresent: boolean
  /**
   * Whether the matched item actually fulfils the requirement. `null` when
   * not structurally present, when the matched item carries no content
   * to assess, or when the correctness check itself failed (`unmeasured`).
   */
  correct: boolean | null
  /** structurallyPresent && !unmeasured && correct !== false. */
  satisfied: boolean
  /**
   * Set when the correctness check itself errored (LLM call failure or an
   * unparseable response after retry). The requirement's fulfilment is
   * UNKNOWN — `correct` stays null, `satisfied` is false, and
   * `completionVerdict` excludes the row from `completionRate`'s
   * denominator. Never folded into a zero: a synthetic zero is
   * indistinguishable from a real failure (see `JudgeParseError`).
   */
  unmeasured?: true
  /** Why the correctness check could not be measured (present iff `unmeasured`). */
  unmeasuredReason?: string
  /** Human-readable evidence for the verdict. */
  evidence: string[]
}

/** Extends the substrate verdict spine: `valid` = `fullyComplete` and
 *  `score` = `completionRate` — derived in `completionVerdict()`, the one
 *  place those equalities hold by construction. */
export interface CompletionVerdict extends DefaultVerdict {
  taskId: string
  requirements: RequirementCheck[]
  /** satisfied / MEASURABLE requirements (unmeasured rows leave the denominator). */
  completionRate: number
  /** Every measurable requirement satisfied (false when anything is unmeasured). */
  fullyComplete: boolean
  /** Requirements whose correctness check errored — reported, never scored as zero. */
  unmeasuredCount: number
}

/**
 * Construct a `CompletionVerdict` from the per-requirement checks, deriving
 * `completionRate` / `fullyComplete` and the spine fields (`valid` =
 * `fullyComplete`, `score` = `completionRate`) in one place. Throws on zero
 * requirements — a verdict over nothing is a misconfiguration, mirroring
 * `verifyCompletion`'s gold-spec guard.
 */
export function completionVerdict(input: {
  taskId: string
  requirements: RequirementCheck[]
  /** What certified the correctness stage, when anything did. Omitted =
   *  an uncertified verdict — the honest default for a bare checker. */
  certification?: VerdictCertification
}): CompletionVerdict {
  if (input.requirements.length === 0) {
    throw new Error(
      `completionVerdict: task '${input.taskId}' has no requirement checks — nothing to derive a verdict from`,
    )
  }
  const measurable = input.requirements.filter((r) => !r.unmeasured)
  const unmeasuredCount = input.requirements.length - measurable.length
  if (measurable.length === 0) {
    // Every check errored: this is an infrastructure failure, not a scored
    // run. A 0-rate verdict here would be a fabricated measurement.
    throw new Error(
      `completionVerdict: task '${input.taskId}' has no measurable requirements — all ${input.requirements.length} correctness checks failed (${input.requirements[0]?.unmeasuredReason ?? 'unknown reason'})`,
    )
  }
  const satisfiedCount = measurable.filter((r) => r.satisfied).length
  const completionRate = satisfiedCount / measurable.length
  // A run with unmeasured rows can still report a rate over what WAS
  // measured, but must not claim full completion.
  const fullyComplete = unmeasuredCount === 0 && satisfiedCount === measurable.length
  return {
    taskId: input.taskId,
    requirements: input.requirements,
    completionRate,
    fullyComplete,
    unmeasuredCount,
    valid: fullyComplete,
    score: completionRate,
    ...(input.certification === undefined ? {} : { certification: input.certification }),
  }
}

/**
 * What a correctness checker declares about itself so the completion
 * verdict can carry a certification: which strategy member it discharges,
 * its exact identity, and the steps its answers rest on unverified.
 */
export interface CorrectnessCheckerAttestation {
  strategy: VerificationStrategySource
  checker: CheckerIdentity
  assumptions: string[]
}

/**
 * Decides whether a produced item's content actually fulfils a requirement.
 * Injected so the structural verifier stays pure and unit-testable; the
 * production implementation is `createLlmCorrectnessChecker`.
 *
 * `attestation` is optional metadata on the function value: a checker that
 * carries one yields certified completion verdicts; a bare function yields
 * the same verdict uncertified. A plain arrow function remains a valid
 * checker.
 */
export interface CorrectnessChecker {
  (
    requirement: CompletionRequirement,
    content: string,
  ): Promise<{ correct: boolean; reason: string }>
  attestation?: CorrectnessCheckerAttestation
  /**
   * The most content one call reads. `verifyCompletion` judges longer content
   * in overlapping windows of this size, stops at the first window that
   * fulfils the requirement and records it. Absent: the checker is given the
   * whole content.
   */
  maxContentChars?: number
  /**
   * Windows judged per requirement before giving up. Default: every window, so
   * the whole content is read and padding cannot turn a fail into "unmeasured".
   * A caller that caps it leaves content past the cap unread, which makes the
   * requirement unmeasured (`content-truncated`), never `correct: false`.
   */
  maxWindows?: number
}

/** Overlapping windows of `size` covering `length` chars; one window when it fits. */
function contentWindows(length: number, size: number): Array<{ start: number; end: number }> {
  if (length <= size) return [{ start: 0, end: length }]
  const stride = size - Math.floor(size / 8)
  const windows: Array<{ start: number; end: number }> = []
  for (let start = 0; ; start += stride) {
    const end = Math.min(length, start + size)
    windows.push({ start, end })
    if (end >= length) return windows
  }
}

type CorrectnessReading =
  | { correct: boolean; reason: string; window?: string }
  | { unmeasuredReason: string }

/**
 * Judge `content` against `req`, in windows when the checker reads less than all of it. A window
 * that fulfils the requirement decides `correct: true`; `false` needs every window judged.
 * Checker errors propagate (the caller records the requirement unmeasured).
 */
async function judgeCorrectness(
  req: CompletionRequirement,
  content: string,
  checker: CorrectnessChecker,
): Promise<CorrectnessReading> {
  const size = checker.maxContentChars
  if (size === undefined || !(size > 0) || content.length <= size) {
    return checker(req, content)
  }
  const windows = contentWindows(content.length, size)
  const cap = checker.maxWindows
  const limit = cap !== undefined && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : Infinity
  const judged = windows.slice(0, limit)
  let last = ''
  for (const [index, window] of judged.entries()) {
    const reading = await checker(req, content.slice(window.start, window.end))
    const where = `window ${index + 1} of ${windows.length} (chars ${window.start}-${window.end} of ${content.length})`
    if (reading.correct) return { correct: true, reason: reading.reason, window: where }
    last = reading.reason
  }
  if (judged.length < windows.length) {
    return {
      unmeasuredReason:
        `content-truncated: ${judged.length} of ${windows.length} windows judged ` +
        `(chars 0-${judged.at(-1)!.end} of ${content.length}) and none fulfilled it; the rest was not read`,
    }
  }
  // Every window was read. A requirement whose evidence spans windows can still read false here;
  // a checker that must see it whole declares a larger maxContentChars.
  return {
    correct: false,
    reason: `no single window of ${windows.length} fulfilled it: ${last}`,
  }
}

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'for',
  'and',
  'or',
  'to',
  'in',
  'on',
  'with',
  'by',
])

// Deliverable-FORM vocabulary — words that name the SHAPE of an output, not its
// domain content. A correct "swap-comparison view persisted as a ui/** artifact"
// is an OpenUI JSON whose body says nothing about "artifact" / "persisted" /
// "view"; the discriminative tokens are the domain nouns (swap, comparison).
// Stripped from the REQUIREMENT side of structural recall so a deliverable is
// matched on what it IS about, not on the boilerplate describing its form. The
// correctness checker strips the same class via TITLE_STOPWORDS. Anti-game holds:
// the distinctive domain tokens remain, so an off-topic item still fails.
const REQUIREMENT_FORM_STOPWORDS = new Set([
  'generated',
  'generate',
  'view',
  'render',
  'rendered',
  'persisted',
  'persist',
  'artifact',
  'file',
  'document',
  'note',
  'proposal',
  'deliverable',
  'output',
  'created',
  'create',
  'produce',
  'produced',
  'flag',
])

const MATCH_THRESHOLD = 0.5
const MIN_CONTENT_CHARS = 50

function tokens(s: string, extraStop?: Set<string>): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !STOPWORDS.has(t) && !extraStop?.has(t)),
  )
}

/**
 * Recall of the requirement's tokens within a candidate's identifying text.
 * Recall, not Jaccard — a candidate's path/id legitimately carries extra
 * tokens the requirement does not name. The requirement side drops
 * deliverable-FORM vocabulary so recall keys on the distinctive domain tokens.
 */
function tokenRecall(requirementText: string, candidateText: string): number {
  const req = tokens(requirementText, REQUIREMENT_FORM_STOPWORDS)
  if (req.size === 0) return 0
  const cand = tokens(candidateText)
  let hit = 0
  for (const t of req) if (cand.has(t)) hit++
  return hit / req.size
}

interface Candidate {
  reqIndex: number
  /** Unique key for a produced item; several requirements may share one unless one is distinct. */
  itemKey: string
  score: number
  evidence: string
  /** Content to correctness-check, or null when the matched item has none. */
  content: string | null
}

function artifactCandidates(
  req: CompletionRequirement,
  reqIndex: number,
  artifacts: ValidatedArtifact[],
): Candidate[] {
  const reqText = `${req.title} ${req.category ?? ''}`
  const out: Candidate[] = []
  artifacts.forEach((a, i) => {
    if ((a.content ?? '').trim().length < MIN_CONTENT_CHARS) return
    // Match against the artifact CONTENT too, not just its path + kind — a
    // generated view / note whose path is generic still satisfies a requirement
    // when its body covers it (e.g. an OpenUI comparison grounded in the on-file
    // figures). MATCH_THRESHOLD holds.
    // The whole body: a requirement met past an early cut read as absent.
    let score = tokenRecall(reqText, `${a.path ?? ''} ${a.kind} ${a.content ?? ''}`)
    if (req.category && a.kind && req.category.toLowerCase() === a.kind.toLowerCase()) {
      score = Math.max(score, 1)
    }
    if (score < MATCH_THRESHOLD) return
    out.push({
      reqIndex,
      itemKey: `artifact:${i}`,
      score,
      evidence: `artifact '${a.path ?? a.kind}' matched (token recall ${score.toFixed(2)})`,
      content: a.content ?? null,
    })
  })
  return out
}

function proposalCandidates(
  req: CompletionRequirement,
  reqIndex: number,
  proposals: ProducedProposal[],
): Candidate[] {
  const reqText = `${req.title} ${req.category ?? ''}`
  const out: Candidate[] = []
  for (const p of proposals) {
    // Pending or rejected work is not a completed deliverable.
    if (p.status !== 'approved') continue
    // A proposal needs an assessable BODY to be a deliverable. A bare title is
    // not completion: correctness cannot be judged on it, so a title-only match
    // would auto-pass the oracle (structurallyPresent && correct===null →
    // satisfied) with no verifiable content. Tool calls are the only
    // legitimately content-less deliverable (`toolCallCandidates`).
    const body = (p.content ?? '').trim()
    if (body.length < MIN_CONTENT_CHARS) continue
    // Match against the body as well as the (often short) title — a refusal /
    // flag / analysis proposal whose title is a label still satisfies a
    // descriptively-worded requirement when its content covers it. MATCH_THRESHOLD
    // + the requirement's distinctive tokens keep an off-topic proposal out;
    // correctness (a SEMANTIC checker, NOT this lexical pass) then judges
    // polarity/fulfilment, so a negation that merely contains the tokens fails.
    // Structural and correctness must use different evidence or the two-stage
    // check collapses to one lexical gate.
    const score = tokenRecall(reqText, `${p.title} ${body}`)
    if (score < MATCH_THRESHOLD) continue
    out.push({
      reqIndex,
      itemKey: `proposal:${p.id}`,
      score,
      evidence: `approved proposal '${p.title}' matched (token recall ${score.toFixed(2)})`,
      content: body,
    })
  }
  return out
}

function toolCallCandidates(
  req: CompletionRequirement,
  reqIndex: number,
  toolCalls: string[],
): Candidate[] {
  const out: Candidate[] = []
  toolCalls.forEach((name, i) => {
    const score = tokenRecall(req.title, name)
    if (score < MATCH_THRESHOLD) return
    out.push({
      reqIndex,
      itemKey: `tool:${i}`,
      score,
      evidence: `tool call '${name}' matched (token recall ${score.toFixed(2)})`,
      content: null,
    })
  })
  return out
}

/**
 * Verify whether a run completed the task. `checkCorrectness` is injected —
 * `createLlmCorrectnessChecker` for production, a deterministic stub in tests.
 *
 * Throws on a gold spec with no requirements: an eval task that requires
 * nothing is a misconfiguration, not a vacuously-complete task.
 */
export async function verifyCompletion(
  gold: TaskGold,
  state: ProducedState,
  checkCorrectness: CorrectnessChecker,
): Promise<CompletionVerdict> {
  if (gold.requirements.length === 0) {
    throw new Error(
      `verifyCompletion: task '${gold.taskId}' has no requirements — malformed gold spec`,
    )
  }

  // Collect every above-threshold (requirement, produced-item) candidate, then
  // give each requirement its best one by descending score. An item with
  // content may serve several requirements (one combined report covering three
  // sections), since the correctness check judges it against each. A content-less
  // item (a tool call) has no such check and serves one requirement. A
  // `distinctDeliverable` requirement chooses first and takes an item no other uses.
  const candidates: Candidate[] = []
  gold.requirements.forEach((req, i) => {
    const by = req.satisfiedBy ?? 'any'
    if (by === 'artifact' || by === 'any') {
      candidates.push(...artifactCandidates(req, i, state.artifacts))
    }
    if (by === 'proposal' || by === 'any') {
      candidates.push(...proposalCandidates(req, i, state.proposals))
    }
    if (by === 'tool-call' || by === 'any') {
      candidates.push(...toolCallCandidates(req, i, state.toolCalls))
    }
  })
  candidates.sort((a, b) => b.score - a.score)

  const assigned = new Map<number, Candidate>()
  const servedBy = new Map<string, number[]>()
  const exclusive = new Set<string>()
  const distinct = (c: Candidate) => gold.requirements[c.reqIndex]!.distinctDeliverable === true
  // Distinct requirements first, so a shared choice made earlier cannot take the only item one
  // of them matches; then the rest, which may share any item still open.
  for (const pass of [true, false]) {
    for (const c of candidates) {
      if (distinct(c) !== pass || assigned.has(c.reqIndex) || exclusive.has(c.itemKey)) continue
      if ((pass || c.content === null) && servedBy.has(c.itemKey)) continue
      assigned.set(c.reqIndex, c)
      servedBy.set(c.itemKey, [...(servedBy.get(c.itemKey) ?? []), c.reqIndex])
      if (pass || c.content === null) exclusive.add(c.itemKey)
    }
  }

  const requirements: RequirementCheck[] = []
  for (let i = 0; i < gold.requirements.length; i++) {
    const req = gold.requirements[i]!
    const match = assigned.get(i)
    const evidence: string[] = []
    let correct: boolean | null = null
    let unmeasuredReason: string | undefined

    if (match) {
      evidence.push(match.evidence)
      const sharing = (servedBy.get(match.itemKey) ?? []).filter((other) => other !== i)
      if (sharing.length > 0) {
        evidence.push(
          `the same item also satisfies ${sharing.map((other) => gold.requirements[other]!.reqId).join(', ')}`,
        )
      }
      if (match.content !== null) {
        try {
          const r = await judgeCorrectness(req, match.content, checkCorrectness)
          if ('unmeasuredReason' in r) {
            unmeasuredReason = r.unmeasuredReason
            evidence.push(`correctness: UNMEASURED — ${unmeasuredReason}`)
          } else {
            correct = r.correct
            evidence.push(
              `correctness: ${r.correct ? 'pass' : 'fail'} — ${r.reason}${r.window ? ` (${r.window})` : ''}`,
            )
          }
        } catch (err) {
          // The CHECKER failed, not the requirement. Recording this as a
          // zero would fabricate a model failure out of an infrastructure
          // one; the requirement is unmeasured and leaves the denominator.
          unmeasuredReason =
            err instanceof JudgeParseError
              ? `checker response unparseable after retry: ${err.raw.slice(0, 200)}`
              : err instanceof LlmTruncatedError
                ? `checker answer ended on the output cap (finishReason=length): ${err.message}`
                : `checker call failed: ${err instanceof Error ? err.message : String(err)}`
          evidence.push(`correctness: UNMEASURED — ${unmeasuredReason}`)
        }
      } else {
        evidence.push('correctness: not assessed — matched item carries no content')
      }
    } else {
      const by = req.satisfiedBy ?? 'any'
      const kind = by === 'any' ? 'artifact/proposal/tool-call' : by
      evidence.push(`no produced ${kind} matched this requirement`)
    }

    const structurallyPresent = match !== undefined
    const unmeasured = unmeasuredReason !== undefined
    const satisfied = structurallyPresent && !unmeasured && correct !== false
    requirements.push({
      reqId: req.reqId,
      title: req.title,
      structurallyPresent,
      correct,
      satisfied,
      ...(unmeasured ? { unmeasured: true as const, unmeasuredReason } : {}),
      evidence,
    })
  }

  // The verdict blends the deterministic structural stage with the injected
  // correctness stage, so the certification names the checker's own member
  // and carries the structural stage's lexical nature as an assumption. A
  // checker without an attestation yields an uncertified verdict.
  const attestation = checkCorrectness.attestation
  const certification: VerdictCertification | undefined = attestation
    ? {
        strategy: attestation.strategy,
        checker: attestation.checker,
        assumptions: [
          'structural matching is lexical token recall over produced items — the correctness stage only sees items it matched',
          ...attestation.assumptions,
        ],
        evidenceDigest: certificationEvidenceDigest({ taskId: gold.taskId, requirements }),
      }
    : undefined

  return completionVerdict({
    taskId: gold.taskId,
    requirements,
    ...(certification === undefined ? {} : { certification }),
  })
}

export interface LlmCorrectnessCheckerOpts {
  /** Judge model. Default `DEFAULT_JUDGE_MODEL`, never the client's default, which may be the user simulator or the agent under test. */
  model?: string
  /** Optional ledger for direct use. */
  costLedger?: CostLedgerHandle
  costPhase?: string
  costTags?: Record<string, string>
  signal?: AbortSignal
  /** Max chars of artifact content sent per checker call (default 8000); longer content is judged in windows. */
  maxContentChars?: number
  /** Windows judged per requirement before the rest is reported unread (default 8). */
  maxWindows?: number
  /**
   * Checker LLM calls per requirement before giving up (parse failures and
   * call errors both consume attempts). The failure then surfaces as an
   * `unmeasured` requirement, never a zero. An answer that ended on the
   * output cap is not retried at the same cap: it is unmeasured at once.
   */
  maxAttempts?: number
  /**
   * Output cap per checker call, default {@link CORRECTNESS_CHECKER_MAX_TOKENS}. It bounds
   * spend; it is not a length the verdict is expected to reach. A reasoning model spends its
   * thinking from it, so a cap that leaves no room for the thinking and the JSON verdict ends
   * on `length`, and that requirement is unmeasured.
   */
  maxTokens?: number
  /**
   * Forensic capture of every checker request/response/error — without it a
   * checker failure is unauditable (the agent-turn raws never contain the
   * checker's own calls). Same sink contract as `LlmClient`.
   */
  rawSink?: RawProviderSink
}

/**
 * Output cap for one correctness-checker call. The verdict is a short JSON object; the rest
 * is room for a reasoning model's thinking, which `zai/glm-5.3`, the default judge, cannot
 * turn off. At the earlier cap of 200 its answers routinely ended on `length`.
 */
export const CORRECTNESS_CHECKER_MAX_TOKENS = 4096

/**
 * Parse the correctness checker's complete model response: one JSON object with a boolean
 * `correct`. Fails loud (JudgeParseError) otherwise; a cut-off answer never reaches here.
 */
function parseCorrectnessResponse(raw: string): { correct: boolean; reason: string } {
  const match = raw.match(/\{[\s\S]*\}/)
  if (match) {
    try {
      const { correct, reason } = JSON.parse(match[0]) as { correct?: unknown; reason?: unknown }
      if (typeof correct === 'boolean') {
        return { correct, reason: typeof reason === 'string' ? reason : '' }
      }
    } catch {
      // Not JSON: unparseable below.
    }
  }
  throw new JudgeParseError('correctness-checker', raw)
}

/**
 * Production `CorrectnessChecker` — one LLM call per matched artifact,
 * deterministic (temperature 0), structured JSON out. Judges fulfilment
 * only: a plan, a gesture, or a description of what should be done does not
 * fulfil a requirement — the artifact must BE the deliverable.
 */
export function createLlmCorrectnessChecker(
  chat: ChatClient,
  opts: LlmCorrectnessCheckerOpts = {},
): CorrectnessChecker {
  const model = opts.model ?? DEFAULT_JUDGE_MODEL
  const maxContentChars = opts.maxContentChars ?? 8000
  const maxAttempts = opts.maxAttempts ?? 2
  const maxTokens = opts.maxTokens ?? CORRECTNESS_CHECKER_MAX_TOKENS
  const costLedger = opts.costLedger ?? new CostLedger()
  const sink = opts.rawSink
  const record = async (event: RawProviderEvent): Promise<void> => {
    // Forensic capture is best-effort; the verdict is the system of record.
    try {
      await sink?.record(event)
    } catch {
      // Intentionally swallowed.
    }
  }
  const checker: CorrectnessChecker = async (requirement, content) => {
    const request = {
      model,
      messages: [
        {
          role: 'system' as const,
          content:
            'You verify whether a produced work artifact actually fulfils a stated requirement. Judge fulfilment only — is the deliverable substantively present and on-point — not polish. A plan to do it later, a vague gesture, or a description of what should be done does NOT fulfil a requirement; the artifact must BE the deliverable. Respond with a single JSON object: {"correct": boolean, "reason": string (<= 30 words)}.',
        },
        {
          role: 'user' as const,
          content: `Requirement: ${requirement.title}\n${
            requirement.category ? `Category: ${requirement.category}\n` : ''
          }\nProduced artifact:\n${content.slice(0, maxContentChars)}`,
        },
      ],
      temperature: 0,
      maxTokens,
    } satisfies ChatRequest
    let lastErr: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const started = Date.now()
      await record({
        eventId: randomUUID(),
        provider: chat.transport,
        model,
        endpoint: '/chat',
        baseUrl: '',
        attemptIndex: attempt,
        direction: 'request',
        timestamp: started,
        requestBody: request,
        redactedFields: [],
      })
      try {
        const paid = await costLedger.runPaidCall({
          channel: 'verifier',
          phase: opts.costPhase ?? 'completion.correctness',
          actor: 'correctness-checker',
          model,
          maximumCharge:
            chat.maximumAttempts === undefined
              ? undefined
              : maximumChargeForLlmRequest(request, { maximumAttempts: chat.maximumAttempts }),
          tags: {
            ...opts.costTags,
            requirementId: requirement.reqId,
            attempt: String(attempt),
          },
          signal: opts.signal,
          execute: (signal, callId) => chat.chat(request, { signal, idempotencyKey: callId }),
          receipt: costReceiptFromLlm,
          receiptFromError: costReceiptFromLlmError,
        })
        if (!paid.succeeded) throw paid.error
        const resp = paid.value
        // Hold the transport to its own word: a verdict produced by a model
        // other than the one requested is not this model's verdict. A
        // transport that echoes no id cannot be made to prove identity here —
        // callers needing that proof enable it at the client
        // (`LlmClientOptions.assertServedModel`) or gate on `assertModelsServed`.
        assertServedModel(model, resp.servedModel, {
          allowUnreported: true,
          context: `correctness checker for requirement ${requirement.reqId}`,
        })
        const raw = resp.content
        await record({
          eventId: randomUUID(),
          provider: chat.transport,
          model,
          endpoint: '/chat',
          baseUrl: '',
          attemptIndex: attempt,
          direction: 'response',
          timestamp: Date.now(),
          durationMs: Date.now() - started,
          responseBody: resp,
          redactedFields: [],
        })
        assertNotTruncated(resp, `correctness checker for requirement ${requirement.reqId}`)
        return parseCorrectnessResponse(raw)
      } catch (err) {
        lastErr = err
        await record({
          eventId: randomUUID(),
          provider: chat.transport,
          model,
          endpoint: '/chat',
          baseUrl: '',
          attemptIndex: attempt,
          direction: 'error',
          timestamp: Date.now(),
          durationMs: Date.now() - started,
          errorMessage: err instanceof Error ? err.message : String(err),
          redactedFields: [],
        })
        // Substitution is a verdict about identity, not a transient fault:
        // another attempt reaches the same wrong model and spends more tokens.
        // A cut-off answer is the same: another attempt hits the same cap.
        if (err instanceof ModelSubstitutionError || err instanceof LlmTruncatedError) throw err
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }
  // The verifier judges longer content in windows of this size; the slice above is a guard.
  checker.maxContentChars = maxContentChars
  if (opts.maxWindows !== undefined) checker.maxWindows = opts.maxWindows
  checker.attestation = {
    strategy: 'judge',
    checker: { name: 'llm-correctness-checker', version: model },
    assumptions: [
      'served-model identity is accepted when the transport reports none (assertServedModel allowUnreported)',
    ],
  }
  return checker
}
