import { randomUUID } from 'node:crypto'
import type { FindingCalibration, FindingLayer, FindingScope } from './analyst/finding-scope'
import type { FindingsLedger, FindingsLedgerOutcome } from './analyst/findings-ledger'
import { type AnalystFinding, type EvidenceRef, makeFinding } from './analyst/types'
import { CostCeilingReachedError, CostLedger, type CostLedgerHandle } from './cost-ledger'
import {
  type DecisionRecord,
  type DecisionRoute,
  decisionCalibrationSchema,
  decisionObservationSchema,
  decisionPointReliability,
  decisionRouteSchema,
  readDecisionRecord,
  validDecisionIdentity,
} from './decision-point-records'
import { errorMessage } from './errors'
import type { EvaluationContext } from './evaluation'
import { JudgeParseError } from './judges'
import { hashCanonical, jsonDocument } from './ledger-core/canonical'
import { deepFreezeCanonicalJson } from './ledger-core/deep-freeze'
import { LlmResponseError } from './llm-client/errors'
import { type SystemOneEvaluatorOptions, systemOneEvaluator } from './systemone'
import { systemOneChoiceMargin } from './systemone-domain-match'
import {
  parseSystemOneQuestions,
  parseSystemOneRequest,
  type SystemOneAnswer,
  type SystemOneQuestions,
  SystemOneResponseError,
  type SystemOneResult,
  type SystemOneState,
  systemOneDistribution,
  systemOneLabels,
  UNREPORTED_MODEL,
} from './systemone-protocol'

/**
 * Any System One question. A `noul` states the probability of yes, from 0 to 1. A `score` states a
 * number from 0 to its highest level. Each answer is stored as one probability per allowed label:
 * a choice's options, a noul's `true` and `false`, or a score's levels `"0"` upward.
 */
export type DecisionQuestions = SystemOneQuestions
export interface DecisionQuestionPolicy {
  /** Measure an answer that may not route anything, so it takes no calibration certificate. */
  recordOnly?: boolean
  minimumProbability: number
  minimumMargin: number
  /** What to do for each allowed label. */
  options: Record<string, DecisionRoute>
  /** Identity of an independently labeled calibration, bound to the exact question and model. */
  calibration?: FindingCalibration & {
    questionDigest: string
    servedModel: string
    evidenceRefs: EvidenceRef[]
  }
}
export interface DecisionPointOptions<Q extends DecisionQuestions> {
  id: string
  version: string
  layers: FindingLayer[]
  model: string
  questions: Q
  policy: { [K in keyof Q]: DecisionQuestionPolicy }
  ledger: FindingsLedger
  evaluator: SystemOneEvaluatorOptions
}
export interface DecisionInvocation {
  runId: string
  invocationId: string
  layer: FindingLayer
  consumer: string
  state: SystemOneState
  scope: FindingScope
  at: string
  evidenceRefs: EvidenceRef[]
}
export interface DecisionContext extends EvaluationContext {
  /**
   * Evaluate a reserved decision that has no result, under its own id. Its process may have paid
   * before it died, so this can pay twice; without it the reservation keeps escalating.
   *
   * The value names the attempt, and each name evaluates at most once. Pass a new name when a
   * resumed attempt dies too. The first result written is the decision; a recorded result, even a
   * failed one, always replays. A resume the cost ledger refuses keeps its name for later.
   */
  resume?: string
}
export interface DecisionPointResult {
  record: DecisionRecord | null
  finding: AnalystFinding
  replayed: boolean
  /** A reserved call without a durable result escalates until a `resume` attempt records one. */
  action: DecisionRoute['action']
}

/**
 * A call the cost ledger refuses reserves and records nothing, so the same decision can be asked
 * for again: with `budget-exhausted`, once a ledger has budget; with `unavailable`, once the calls
 * its message names are settled. A message that names none states what to change first. A call
 * cancelled before the model is called is not recorded either.
 */
export type DecisionOutcome =
  | FindingsLedgerOutcome<DecisionPointResult>
  | { succeeded: false; error: { kind: 'budget-exhausted'; message: string } }

/** Model identity and authored option order are part of what a calibration measured. */
export function decisionQuestionDigest(input: {
  id: string
  version: string
  model: string
  servedModel: string
  name: string
  question: DecisionQuestions[string]
}): string {
  return hashCanonical(jsonDocument({ ...input, optionOrder: systemOneLabels(input.question) }))
}

const invalid = (message: string): FindingsLedgerOutcome<never> => ({
  succeeded: false,
  error: { kind: 'invalid', message },
})

const cancelled = (next = ''): FindingsLedgerOutcome<never> => ({
  succeeded: false,
  error: {
    kind: 'unavailable',
    message: `Decision delivery cancelled; any durable observation is retained. ${next}`.trim(),
  },
})

/** Why the cost ledger refused a call, and what lets the same decision be made. */
function refused(cause: unknown, costs: CostLedgerHandle): DecisionOutcome {
  const reason = `The model was not called and nothing was decided: ${errorMessage(cause)}.`
  if (cause instanceof CostCeilingReachedError)
    return {
      succeeded: false,
      error: {
        kind: 'budget-exhausted',
        message: `${reason} Ask again with a cost ledger that has budget.`,
      },
    }
  const pending = costs.listPending?.() ?? []
  const named = (wanted: string) =>
    pending
      .filter(({ state }) => state === wanted)
      .map(({ callId }) => `'${callId}'`)
      .join(', ')
  const [interrupted, late] = [named('interrupted'), named('late')]
  const steps = [
    ...(interrupted ? [`Settle ${interrupted} with the cost ledger's reconcile().`] : []),
    // reconcile() refuses a cancelled call whose provider may still answer.
    ...(late ? [`Wait for ${late}: cancelled, but still running.`] : []),
  ]
  // Without a step that lifts the refusal, asking again would only be refused again.
  const message = [reason, ...steps, ...(steps.length > 0 ? ['Then ask again.'] : [])].join(' ')
  return { succeeded: false, error: { kind: 'unavailable', message } }
}

function decisionErrorKind(
  error: unknown,
  signal?: AbortSignal,
): NonNullable<DecisionRecord['error']> {
  if (signal?.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
  // Accounting and fetch can wrap the provider error. Its HTTP status takes
  // precedence over the wrapper's kind, including for otherwise unknown statuses.
  let kind: NonNullable<DecisionRecord['error']> = 'evaluation-failed'
  const seen = new Set<object>()
  while (error !== null && typeof error === 'object' && !seen.has(error)) {
    seen.add(error)
    const { status, statusCode, name, code, cause } = error as {
      status?: number
      statusCode?: number
      name?: string
      code?: string
      cause?: unknown
    }
    const httpStatus = status ?? statusCode
    if (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 600) {
      if (httpStatus === 429) return 'rate-limited'
      if (httpStatus === 408 || httpStatus === 504) return 'timeout'
      return 'evaluation-failed'
    }
    if (name === 'AbortError' || code === 'ABORT_ERR') kind = 'cancelled'
    else if (name === 'TimeoutError' || code === 'ETIMEDOUT') kind = 'timeout'
    else if (name === 'RateLimitError') kind = 'rate-limited'
    else if (
      error instanceof SystemOneResponseError ||
      error instanceof SyntaxError ||
      error instanceof LlmResponseError ||
      error instanceof JudgeParseError
    ) {
      kind = 'unparseable'
    }
    error = cause
  }
  return kind
}

/** Minimum independent nominal-label agreement required before routing can drive work. */
export const DECISION_POINT_MIN_KAPPA = 0.77
/** The second, named line beside κ: ROC area, its interval's low end and the gold count a probability reading needs. */
export const DECISION_POINT_AUC_BAR = { auc: 0.8, ciLow: 0.7, gold_n: 10 } as const

function validateDecisionDefinition<Q extends DecisionQuestions>(
  config: Omit<DecisionPointOptions<Q>, 'ledger' | 'evaluator'>,
): void {
  parseSystemOneQuestions(config.questions)
  const names = [
    config.id,
    config.version,
    config.model,
    ...Object.keys(config.questions),
    ...Object.values(config.questions).flatMap(systemOneLabels),
  ]
  if (names.some((name) => !validDecisionIdentity(name)))
    throw new TypeError('Decision identities must be nonempty without surrounding space')
  if (!config.layers.length || new Set(config.layers).size !== config.layers.length)
    throw new TypeError('Decision layers must be a nonempty set')
  if (Object.keys(config.policy).length !== Object.keys(config.questions).length)
    throw new TypeError('Policy must cover every question')
  for (const [name, question] of Object.entries(config.questions)) {
    const policy = config.policy[name]
    if (!policy) throw new TypeError('Policy must cover every question')
    if (
      !Number.isFinite(policy.minimumProbability) ||
      policy.minimumProbability < 0 ||
      policy.minimumProbability > 1 ||
      !Number.isFinite(policy.minimumMargin) ||
      policy.minimumMargin < 0 ||
      policy.minimumMargin > 1
    )
      throw new TypeError('Invalid decision threshold')
    if (
      policy.calibration !== undefined &&
      !decisionCalibrationSchema.safeParse(policy.calibration).success
    )
      throw new TypeError('Invalid decision calibration')
    if (policy.recordOnly !== undefined && typeof policy.recordOnly !== 'boolean')
      throw new TypeError('Invalid record-only policy')
    if (
      policy.recordOnly &&
      (policy.calibration !== undefined ||
        Object.values(policy.options).some((route) => route.action !== 'record'))
    )
      throw new TypeError('Record-only questions cannot route or carry calibration')
    const choices = systemOneLabels(question)
    if (choices.length < 2) throw new TypeError('A decision needs at least two options')
    if (
      Object.keys(policy.options).length !== choices.length ||
      choices.some((choice) => !Object.hasOwn(policy.options, choice))
    )
      throw new TypeError('Policy must cover every option')
    for (const route of Object.values(policy.options)) {
      if (!decisionRouteSchema.safeParse(route).success)
        throw new TypeError('Invalid decision route')
    }
  }
}

function recommendDecisionAnswer(
  config: Omit<DecisionPointOptions<DecisionQuestions>, 'ledger' | 'evaluator'>,
  name: string,
  servedModel: string | null,
  answer: SystemOneAnswer,
): DecisionRecord['answers'][string] {
  const policy = config.policy[name]!
  const probabilities = systemOneDistribution(answer)
  const choice =
    answer.type === 'choice'
      ? answer.choice
      : Object.keys(probabilities).reduce((best, label) =>
          probabilities[label]! > probabilities[best]! ? label : best,
        )
  const p = probabilities[choice]!
  const margin = systemOneChoiceMargin(probabilities, choice)
  const calibration = policy.calibration
  const calibrated =
    calibration &&
    calibration.kappa >= DECISION_POINT_MIN_KAPPA &&
    calibration.questionDigest ===
      decisionQuestionDigest({
        id: config.id,
        version: config.version,
        model: config.model,
        servedModel: calibration.servedModel,
        name,
        question: config.questions[name]!,
      })
  const reason = policy.recordOnly
    ? 'record-only'
    : !calibrated
      ? 'uncalibrated'
      : servedModel !== calibration.servedModel
        ? 'model-mismatch'
        : margin <= 0 || p < policy.minimumProbability || margin < policy.minimumMargin
          ? 'uncertain'
          : 'threshold'
  return {
    probabilities,
    choice,
    ...(answer.type === 'choice'
      ? {}
      : { value: answer.type === 'noul' ? answer.noul : answer.score }),
    recommendation:
      reason === 'record-only'
        ? { action: 'record' }
        : reason === 'threshold'
          ? policy.options[choice]!
          : { action: 'escalate' },
    reason,
  }
}

/** Cheap, reversible judgments only. This returns recommendations and never performs actions. */
export function decisionPoint<const Q extends DecisionQuestions>(options: DecisionPointOptions<Q>) {
  const { ledger, evaluator, ...definition } = options
  const config = deepFreezeCanonicalJson(structuredClone(definition))
  validateDecisionDefinition(config)
  const definitionDigest = hashCanonical(
    jsonDocument({
      ...config,
      questionOrder: Object.keys(config.questions),
      optionOrder: Object.values(config.questions).map(systemOneLabels),
    }),
  )
  // One cost ledger for every call, so an unsettled call is seen by the next one.
  const transport: SystemOneEvaluatorOptions = {
    ...evaluator,
    pricing: evaluator.pricing && { ...evaluator.pricing },
    costLedger: evaluator.costLedger ?? new CostLedger(),
  }
  const analystId = 'decision-point'
  const decisionId = (runId: string, invocationId: string) =>
    `decision:${hashCanonical({ point: config.id, runId, invocationId })}`
  const lookup = async (runId: string, ids: string[]) => {
    if (ledger.findFirst) return ledger.findFirst(runId, ids)
    const read = await ledger.read()
    if (!read.succeeded) return read
    for (const id of ids) {
      const row = read.value.findings.find((row) => row.run_id === runId && row.finding_id === id)
      if (row) return { succeeded: true as const, value: row }
    }
    return { succeeded: true as const, value: undefined }
  }
  const find = async (runId: string, ...ids: string[]) => {
    const found = await lookup(runId, ids)
    if (!found.succeeded) return found
    const row = found.value
    if (!row) return { succeeded: true as const, value: undefined }
    // Ledger custody fields belong to read(), not public decision findings.
    const { run_id: _runId, sequence: _sequence, entryHash: _entryHash, ...finding } = row
    return { succeeded: true as const, value: finding }
  }
  const readReplay = async (
    input: DecisionInvocation,
    inputDigest: string,
    id: string,
  ): Promise<FindingsLedgerOutcome<DecisionPointResult> | null> => {
    const result = await find(input.runId, id, `${id}:intent`)
    if (!result.succeeded) return result
    if (!result.value) return null
    if (result.value.finding_id === id) {
      const record = readDecisionRecord(result.value)
      if (
        !record ||
        record.inputDigest !== inputDigest ||
        record.definitionDigest !== definitionDigest
      )
        return invalid('Invocation identity conflicts with a different decision')
      return {
        succeeded: true,
        value: { record, finding: result.value, replayed: true, action: record.action },
      }
    }
    const metadata = result.value.metadata?.decision_point as Record<string, unknown> | undefined
    if (metadata?.inputDigest !== inputDigest || metadata.definitionDigest !== definitionDigest)
      return invalid('Invocation identity conflicts with a different intent')
    return {
      succeeded: true,
      value: { record: null, finding: result.value, replayed: true, action: 'escalate' },
    }
  }
  const baseFinding = (input: DecisionInvocation, area: string, claim: string) =>
    makeFinding({
      analyst_id: analystId,
      area,
      claim,
      confidence: 1,
      severity: 'info',
      subject: config.id,
      layer: input.layer,
      scope: input.scope,
      method: { kind: 'computed', name: 'decision-routing', version: config.version },
      evidence_refs: input.evidenceRefs,
      produced_at: input.at,
    })
  return {
    id: config.id,
    definitionDigest,
    async decide(
      invocation: DecisionInvocation,
      { resume, ...context }: DecisionContext = {},
    ): Promise<DecisionOutcome> {
      if (context.signal?.aborted) return cancelled()
      if (resume !== undefined && !validDecisionIdentity(resume))
        return invalid('A resume names its attempt without surrounding space')
      let input: DecisionInvocation
      let inputDigest: string
      try {
        input = structuredClone(invocation)
        if (!config.layers.includes(input.layer))
          return invalid('Invocation must name a supported layer')
        if (
          [input.runId, input.invocationId, input.consumer].some(
            (value) => typeof value !== 'string' || !value.trim() || value.trim() !== value,
          ) ||
          !input.evidenceRefs.length
        )
          return invalid(
            'Run, invocation, consumer and evidence are required without surrounding space',
          )
        inputDigest = hashCanonical(input)
        parseSystemOneRequest({
          model: config.model,
          state: input.state,
          questions: config.questions,
        })
      } catch {
        return invalid('Invocation must contain canonical JSON state and valid identity fields')
      }
      const id = decisionId(input.runId, input.invocationId)
      const replay = await readReplay(input, inputDigest, id)
      if (context.signal?.aborted) return cancelled()
      const attempt = replay?.succeeded && !replay.value.record ? resume : undefined
      if (replay && attempt === undefined) return replay
      // Competing owners append different tokens at the same ledger event id. Exactly one can infer.
      // Each appends once the cost ledger admits its call, so a refused call reserves nothing.
      const kind = attempt === undefined ? 'decision-intent' : 'decision-resume'
      const reservation: AnalystFinding = {
        ...baseFinding(
          input,
          kind,
          attempt === undefined
            ? 'Decision invocation reserved; unresolved intent requires escalation'
            : 'Unresolved decision evaluated again because its caller asked',
        ),
        finding_id:
          attempt === undefined ? `${id}:intent` : `${id}:resume:${encodeURIComponent(attempt)}`,
        metadata: {
          decision_point: {
            kind,
            definitionDigest,
            inputDigest,
            owner: randomUUID(),
          },
        },
      }
      let servedModel: string | null = null
      let receipt: unknown
      let error: DecisionRecord['error'] = null
      let reserving: ReturnType<FindingsLedger['append']> | undefined
      let called = false
      const answers: DecisionRecord['answers'] = Object.create(null)
      try {
        const evaluate = systemOneEvaluator({
          ...transport,
          evaluate: async (request, call) => {
            reserving = ledger.append(input.runId, [reservation])
            if (!(await reserving).succeeded) throw new Error('The decision was not reserved')
            call.signal.throwIfAborted()
            called = true
            return transport.evaluate(request, call)
          },
          // An admitted call that never reached the model cost nothing.
          receiptFromError: (error) =>
            called
              ? transport.receiptFromError?.(error)
              : { model: config.model, inputTokens: 0, outputTokens: 0, actualCostUsd: 0 },
        })
        const result = await evaluate(
          { model: config.model, state: input.state, questions: config.questions },
          {
            ...context,
            onReceipt: async (value) => {
              if (!called) return
              receipt = value
              await context.onReceipt?.(value)
            },
          },
        )
        if (!validDecisionIdentity(result.value.model))
          throw new TypeError('Invalid served model identity')
        // Two unknown models are not the same model, so an unknown one has no name to match.
        servedModel = result.value.model === UNREPORTED_MODEL ? null : result.value.model
        receipt = result.receipt
        for (const [name, answer] of Object.entries((result.value as SystemOneResult).answers)) {
          answers[name] = recommendDecisionAnswer(config, name, servedModel, answer)
        }
        context.signal?.throwIfAborted()
      } catch (cause) {
        const reserved = await reserving
        if (!reserved?.succeeded) {
          if (reserved && reserved.error.kind !== 'conflict') return reserved
          // Another owner may have reserved or decided this in the meantime.
          const current = await readReplay(input, inputDigest, id)
          if (context.signal?.aborted) return cancelled()
          if (reserved) return current ?? reserved
          const unresolved = current?.succeeded && !current.value.record
          if (current && !(unresolved && attempt !== undefined)) return current
          return refused(cause, context.costLedger ?? transport.costLedger!)
        }
        // The intent was written as the caller cancelled. Nothing was evaluated, so a resume can be.
        if (!called) return cancelled('Pass a resume name to decide it.')
        error = decisionErrorKind(cause, context.signal)
      }
      const routes = Object.values(answers).map((answer) => answer.recommendation.action)
      const action =
        error || routes.includes('escalate')
          ? 'escalate'
          : routes.includes('act')
            ? 'act'
            : 'record'
      const record: DecisionRecord = {
        kind: 'decision',
        pointId: config.id,
        definitionDigest,
        invocationId: input.invocationId,
        inputDigest,
        stateDigest: hashCanonical(input.state),
        requestedModel: config.model,
        servedModel,
        action,
        answers,
        error,
        definition: jsonDocument(config),
        consumer: input.consumer,
        ...(receipt === undefined ? {} : { receipt: jsonDocument(receipt) }),
      }
      const finding: AnalystFinding = {
        ...baseFinding(input, 'decision-point', `Decision routing recommendation: ${action}`),
        finding_id: id,
        metadata: { decision_point: record },
        evidence_refs: [
          ...input.evidenceRefs,
          { kind: 'finding', uri: `finding://${reservation.finding_id}` },
        ],
      }
      const saved = await ledger.append(input.runId, [finding])
      if (!saved.succeeded) {
        if (saved.error.kind !== 'conflict') return saved
        // Another attempt recorded its result first, and that one stands. This one was paid for
        // too, so its answer and receipt are kept beside the decision.
        const kept = await ledger.append(input.runId, [
          {
            ...finding,
            area: 'decision-superseded',
            claim: 'Decision result superseded by an earlier one',
            finding_id: `${reservation.finding_id}:superseded`,
          },
        ])
        if (!kept.succeeded) return kept
        const recorded = await readReplay(input, inputDigest, id)
        if (context.signal?.aborted) return cancelled()
        return recorded ?? saved
      }
      if (context.signal?.aborted) return cancelled()
      return { succeeded: true, value: { record, finding, replayed: false, action } }
    },
    async observe(input: {
      runId: string
      invocationId: string
      labels: Record<string, string>
      at: string
      evidenceRefs: EvidenceRef[]
    }): Promise<FindingsLedgerOutcome<{ appended: number; replayed: number }>> {
      let snapshot: typeof input
      try {
        const cloned = structuredClone(input)
        hashCanonical(cloned)
        snapshot = decisionObservationSchema.parse(cloned)
      } catch {
        return invalid(
          'Outcome requires canonical JSON labels and valid identity and evidence fields',
        )
      }
      const found = await find(snapshot.runId, decisionId(snapshot.runId, snapshot.invocationId))
      if (!found.succeeded) return found
      const decision = found.value && readDecisionRecord(found.value)
      if (!decision || decision.definitionDigest !== definitionDigest || decision.error)
        return invalid('Outcome requires a successful decision from this definition')
      for (const [question, label] of Object.entries(snapshot.labels)) {
        if (
          !decision.answers[question] ||
          !Object.hasOwn(decision.answers[question]!.probabilities, label)
        )
          return invalid('Outcome label does not name a stored option')
      }
      // Each question can be labeled later, independently, without rewriting another label.
      const findings: AnalystFinding[] = Object.entries(snapshot.labels).map(
        ([question, label]) => ({
          ...makeFinding({
            analyst_id: analystId,
            area: 'decision-outcome',
            claim: 'Observed label joined to decision probabilities',
            confidence: 1,
            severity: 'info',
            subject: config.id,
            produced_at: snapshot.at,
            layer: found.value!.layer,
            scope: found.value!.scope,
            method: { kind: 'computed', name: 'decision-outcome-join', version: config.version },
            evidence_refs: [
              ...snapshot.evidenceRefs,
              { kind: 'finding', uri: `finding://${found.value!.finding_id}` },
            ],
          }),
          finding_id: `${found.value!.finding_id}:outcome:${encodeURIComponent(question)}`,
          metadata: {
            decision_point: {
              kind: 'decision-outcome',
              definitionDigest,
              decisionFindingId: found.value!.finding_id,
              labels: { [question]: label },
            },
          },
        }),
      )
      return ledger.append(snapshot.runId, findings)
    },
    reliability: () =>
      decisionPointReliability(
        ledger,
        definitionDigest,
        config.questions,
        Object.keys(config.questions).filter((name) => config.policy[name]!.recordOnly),
      ),
  }
}
