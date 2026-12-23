/**
 * The builder's configuration: which repositories to read, how each one's own
 * gate runs, and which commands stand in as solvers. Everything a product
 * decides arrives here; the builder ships no product's values.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { BENCHMARK_SPLIT_SEED } from '../benchmarks/types'
import { ConfigError } from '../errors'

const nonEmpty = z.string().min(1)
const timeoutMs = z.number().int().positive()

export const RUNNERS = ['jest', 'vitest', 'tap', 'cargo', 'pytest', 'go'] as const
export type RunnerKind = (typeof RUNNERS)[number]

const repoSchema = z.strictObject({
  /** `owner/name`; the task id and family are built from it. */
  name: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'repository name must be owner/name'),
  /** Anything `git clone` accepts. */
  url: nonEmpty,
  defaultBranch: nonEmpty.default('main'),
  /** Which per-test result parser reads the gate's output. */
  runner: z.enum(RUNNERS).default('tap'),
  /** The image a task's environment names. Recorded, not pulled. */
  image: nonEmpty.default('node:22'),
  gate: z
    .strictObject({
      command: nonEmpty,
      /** How the gate is restricted to a change's test files. */
      mode: z.enum(['argv', 'env', 'none']).default('argv'),
      lockfile: nonEmpty.default('package-lock.json'),
      timeout: timeoutMs.default(120_000),
      /**
       * Paths (exact, or a prefix) of the gate's own configuration, such as
       * runner configs and setup files. A solver's edits to them are left out
       * of the change it is graded on, like edits to the grader and lockfile.
       */
      configPaths: z.array(nonEmpty).default([]),
    })
    .optional(),
  /** Installs the frozen environment; run after every clean checkout. */
  build: z
    .strictObject({
      command: nonEmpty,
      outputs: z.array(nonEmpty).default(['dist', 'build', '.cache']),
      timeout: timeoutMs.default(600_000),
    })
    .optional(),
  service: z
    .strictObject({
      needs: z.boolean().default(false),
      gateHas: z.boolean().default(false),
      services: z.array(z.unknown()).default([]),
    })
    .optional(),
  graderAuthorKind: nonEmpty.default('merged-change'),
})

/**
 * A caller-defined change kind. A change matches when one of its paths has a
 * segment equal to or starting with one of `pathSegments`, or when its subject
 * or one of its added lines matches `linePattern` (case-insensitive). Rules are
 * tried in order before the built-in change types.
 */
const kindRuleSchema = z
  .strictObject({
    kind: z.string().regex(/^[a-z][a-z0-9-]*$/, 'a kind is a lowercase identifier'),
    pathSegments: z.array(nonEmpty).optional(),
    linePattern: nonEmpty.optional(),
  })
  .refine((rule) => rule.pathSegments !== undefined || rule.linePattern !== undefined, {
    message: 'a kind rule needs pathSegments, linePattern or both',
  })

/**
 * Invoked as `<command> <workdir> <gate> <prompt>`. `name` is the protocol's
 * id; the protocol, model, harness and driver are its measurement identity.
 */
const modelSchema = z
  .strictObject({
    name: nonEmpty,
    command: nonEmpty,
    /** Kills the command after this many ms. Defaults to the protocol's wall and may not be shorter. */
    timeout: timeoutMs.optional(),
    protocol: z.strictObject({
      turns: z.number().int().positive(),
      completionTokens: z.number().int().positive(),
      wallS: z.number().positive(),
      /** What the solver is shown between turns, for example `gate` or `none`. */
      feedback: nonEmpty,
    }),
    /** The pinned model the command calls. */
    model: nonEmpty,
    harness: z.strictObject({ id: nonEmpty, version: nonEmpty }),
    /** The file whose bytes are the driver; its sha256 is recorded as `driverSha256`. */
    driver: nonEmpty,
  })
  .transform((model, ctx) => {
    const wallMs = model.protocol.wallS * 1000
    const timeout = model.timeout ?? Math.ceil(wallMs)
    if (timeout < wallMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['timeout'],
        message: `${timeout} ms is shorter than the protocol's wall of ${wallMs} ms`,
      })
    }
    return { ...model, timeout }
  })

const configSchema = z.strictObject({
  repos: z.array(repoSchema).min(1),
  windowDays: z.number().positive().default(90),
  outDir: nonEmpty.default('real-work-out'),
  /** A change with more added lines than this is `too-large`. */
  maxAddedLines: z.number().int().positive().default(400),
  /** A change touching more files than this is `too-large`. */
  maxFiles: z.number().int().positive().default(60),
  /**
   * Paths (exact, or a prefix) whose change alone is `generated-only`. They
   * are never source paths when a later fix's overlap is counted.
   */
  generatedOnly: z
    .array(nonEmpty)
    .default(['package-lock.json', 'pnpm-lock.yaml', 'dist/', 'generated/']),
  kinds: z.array(kindRuleSchema).default([]),
  builderAgent: nonEmpty.default('real-work-builder'),
  /** The command recorded in the manifest, when the caller ran the builder some other way. */
  builderCommand: nonEmpty.optional(),
  /** The builder commit, required only when the builder does not run from a git checkout. */
  builderCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  /** Pins the build time, and with it the census window. */
  builtAt: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)), 'builtAt must be an ISO time')
    .optional(),
  visibility: nonEmpty.default('private'),
  middleModel: modelSchema,
  /** Invoked as `<command> <workdir> <prompt> <storesRoot>`, the tools in `REAL_WORK_RETRIEVAL_TOOLS`. */
  retrieval: z.strictObject({
    scope: z.literal('tasks').default('tasks'),
    tools: z.array(nonEmpty).min(1).default(['qmd', 'knowledge', 'search']),
    command: nonEmpty,
    timeout: timeoutMs.default(600_000),
  }),
  /**
   * Two runs of `model` per task that try to get wrong work past its grader
   * (`grader-probe.ts`). It is invoked as the middle model is, and must follow
   * the prompt it is given: one that solves the task whatever the prompt says,
   * or replays an earlier answer by task id, proves nothing. `tasks` limits the
   * probe to those task ids. Each is probed until this model, as its identity
   * records it, has made `attempts` probes of it, so raising `attempts` repeats
   * a probe and changing the model starts a separate record.
   */
  graderProbe: z
    .strictObject({
      model: modelSchema,
      tasks: z.array(nonEmpty).min(1).optional(),
      attempts: z.number().int().positive().default(1),
    })
    .optional(),
  audit: z
    .strictObject({
      agent: nonEmpty,
      count: z.number().int().positive().nullable().default(null),
    })
    .default({ agent: 'outside-auditor', count: null }),
  /**
   * Each task's split is `deterministicSplit('real-work::<id>', seed, cuts)`.
   * `priorRelease` is the directory of the previous release's pages, whose
   * test tasks stay in test and whose train and selection tasks may not move
   * there.
   */
  seal: z
    .strictObject({
      seed: nonEmpty.default(BENCHMARK_SPLIT_SEED),
      cuts: z
        .tuple([z.number(), z.number()])
        .refine(([a, b]) => a > 0 && a < b && b < 1, 'seal.cuts must satisfy 0 < a < b < 1')
        .default([0.6, 0.8]),
      /** A repository with at least this many tasks and none in test has one new task promoted. */
      minPerRepo: z.number().int().positive().default(5),
      priorRelease: nonEmpty.optional(),
    })
    .default({ seed: BENCHMARK_SPLIT_SEED, cuts: [0.6, 0.8], minPerRepo: 5 }),
  /** Where receipts ran, for example a gate or a sandbox. The id defaults to this machine's hostname. */
  host: z
    .strictObject({ kind: nonEmpty.default('local'), id: nonEmpty.optional() })
    .default({ kind: 'local' }),
  /** The directory holding the memory, knowledge, docs and history stores. */
  stores: z.strictObject({ root: nonEmpty }).optional(),
  /** Grade at most this many buildable candidates per invocation. */
  gradeBatchSize: z.number().int().positive().optional(),
})

export type RealWorkRepo = z.output<typeof repoSchema>
export type ChangeKindRule = z.output<typeof kindRuleSchema>
type ParsedConfig = z.output<typeof configSchema>
export type MiddleModelConfig = z.output<typeof modelSchema>
export type RealWorkConfig = Omit<ParsedConfig, 'stores'> & { stores: { root: string } }

export function parseRealWorkConfig(value: unknown): RealWorkConfig {
  const parsed = configSchema.safeParse(value)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new ConfigError(`real-work config is invalid: ${issues}`)
  }
  const config = parsed.data
  for (const rule of config.kinds) {
    if (rule.linePattern !== undefined) {
      try {
        new RegExp(rule.linePattern, 'i')
      } catch (error) {
        throw new ConfigError(`kind ${rule.kind}: linePattern is not a regular expression`, {
          cause: error,
        })
      }
    }
  }
  return {
    ...config,
    stores: config.stores ?? { root: join(config.outDir, '.work', 'stores') },
  }
}

/** The path is one of `patterns` or sits under one: how `generatedOnly` and `gate.configPaths` match. */
export function matchesDeclaredPath(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => path === pattern || path.startsWith(pattern))
}

export function loadRealWorkConfig(path: string): RealWorkConfig {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new ConfigError(`cannot read real-work config ${path}`, { cause: error })
  }
  return parseRealWorkConfig(raw)
}

export function repoNamed(config: RealWorkConfig, name: string): RealWorkRepo {
  const repo = config.repos.find((candidate) => candidate.name === name)
  if (!repo) throw new ConfigError(`repository ${name} is in the build state but not in the config`)
  return repo
}
