import { readFile } from 'node:fs/promises'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { z } from 'zod'

export const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const name = z.string().trim().min(1)
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/)
const count = z.number().int().nonnegative().safe()
const positive = count.positive()
const usd = z.number().finite().nonnegative()
const site = z
  .string()
  .url()
  .refine((v) => v.startsWith('https://'))
const limits = z.object({ calls: positive, wallSeconds: positive, effort: name }).strict()
const setup = z
  .object({
    id: slug,
    label: name,
    harness: name,
    model: name,
    revision: name,
    price: z
      .object({
        source: site,
        asOf: z.string().date(),
        input: usd,
        cacheRead: usd,
        cacheWrite: usd,
        output: usd,
      })
      .strict(),
  })
  .strict()

export const config = z
  .object({
    id: slug,
    suite: z
      .object({
        id: slug,
        name,
        description: name,
        revision: name,
        source: site,
        contamination: name,
        metric: z
          .object({
            label: name,
            format: z.enum(['percent', 'number']),
            unit: name.optional(),
            min: z.number().finite(),
            max: z.number().finite(),
            reference: z.number().finite().optional(),
          })
          .strict(),
        frontier: z
          .object({ label: name, score: z.number().finite(), url: site, date: z.string().date() })
          .strict(),
      })
      .strict(),
    grader: z
      .object({ label: name, category: name, pass: name, revision: name, url: site.optional() })
      .strict(),
    limits,
    repetitions: positive,
    setups: z.array(setup).min(1),
    taskIds: z.array(name).min(1),
    purpose: z.enum(['pilot', 'board']),
    // Facts a reader needs that the sealed suite text cannot carry without re-keying graded cells (the suite is a
    // cell-digest input); the board record repeats them under its digest.
    notes: z.array(z.string().min(1)).optional(),
    bootstrap: z
      .object({ seed: z.number().int().safe(), resamples: positive.min(1000).max(100000) })
      .strict(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
    if (new Set(p.taskIds).size !== p.taskIds.length) fail('duplicate task')
    if (new Set(p.setups.map((s) => s.id)).size !== p.setups.length) fail('duplicate setup')
    if (p.suite.metric.min >= p.suite.metric.max) fail('invalid score range')
    if (p.purpose === 'board' && (p.setups.length < 3 || p.taskIds.length < 2))
      fail('board roster too small')
  })

export const plan = z
  .object({
    version: z.literal(1),
    config,
    tasks: z.array(z.object({ id: name, digest }).strict()),
    driverDigest: digest,
  })
  .strict()
export type Plan = z.infer<typeof plan>
export type Setup = z.infer<typeof setup>
export type Task = Plan['tasks'][number]
export const cell = z
  .object({ task: name, setup: slug, repetition: count, replay: z.boolean() })
  .strict()
export type Cell = z.infer<typeof cell>
export function cells(p: Plan): Cell[] {
  return p.tasks.flatMap((t) =>
    p.config.setups.flatMap((s) =>
      Array.from({ length: p.config.repetitions }, (_, repetition) => ({
        task: t.id,
        setup: s.id,
        repetition,
        replay: false,
      })),
    ),
  )
}

// Token categories are disjoint. Each price is USD per million tokens.
const tokens = z
  .object({ input: count, cacheRead: count, cacheWrite: count, output: count })
  .strict()
export const completed = z
  .object({
    status: z.literal('graded'),
    plan: digest,
    cell,
    taskDigest: digest,
    sandboxId: name,
    checkerSandboxId: name,
    artifactDigest: digest,
    gradeDigest: digest,
    provider: z.literal('tangle'),
    // A Router harness (Codex) pays with the board's Router key; every other harness runs on a subscription seat.
    billing: z.enum(['subscription', 'router']),
    servedModel: name,
    harnessRevision: name,
    // The exact builds served when the revision pins a release (tangle 0.23.550 served as 0.23.550-src.<commit>).
    servedBuild: z.record(z.string(), name).optional(),
    effort: name,
    calls: positive,
    tokens,
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime(),
    agentWallMs: positive,
    score: z.number().finite(),
    // null when the suite defines no pass notion (Frontier-CS ranks by mean score only); the board then omits
    // the solve rate rather than inventing a threshold.
    solved: z.boolean().nullable(),
    // Upstream scores a run without a submission as zero; a declined task is a graded result, not a harness failure.
    submission: z.enum(["submitted", "declined", "no-submission"]),
  })
  .strict()
export type Receipt = z.infer<typeof completed>

export function admit(p: Plan, c: Cell, input: unknown): Receipt {
  const r = completed.parse(input)
  const s = p.config.setups.find((x) => x.id === c.setup)
  const t = p.tasks.find((x) => x.id === c.task)
  if (!s || !t || r.plan !== seal(p) || seal(r.cell) !== seal(c) || r.taskDigest !== t.digest)
    throw Error('receipt does not belong to the scheduled cell')
  if (
    r.servedModel !== s.model ||
    r.harnessRevision !== s.revision ||
    r.effort !== p.config.limits.effort
  )
    throw Error('served setup differs from plan')
  const wall = Date.parse(r.endedAt) - Date.parse(r.startedAt)
  if (
    wall < r.agentWallMs ||
    r.calls > p.config.limits.calls ||
    r.agentWallMs > 1000 * p.config.limits.wallSeconds
  )
    throw Error('receipt timing or measured limits differ from plan')
  if (Object.values(r.tokens).every((n) => n === 0)) throw Error('model usage is empty')
  if (r.score < p.config.suite.metric.min || r.score > p.config.suite.metric.max)
    throw Error('native grade outside registered bounds')
  return r
}

export const seal = (v: unknown) => canonicalCandidateDigest(v)
export const json = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as unknown
export function price(s: Setup, r: Receipt): number {
  return (Object.keys(r.tokens) as Array<keyof Receipt['tokens']>).reduce(
    (sum, key) => sum + (s.price[key] * r.tokens[key]) / 1e6,
    0,
  )
}
