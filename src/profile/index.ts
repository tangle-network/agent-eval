/**
 * Structured prompt profile — the system prompt as named, addressable sections
 * instead of one opaque blob. The self-improvement loop targets ONE evolvable
 * `domain` section at a time (via `applyDomainPatch`), so a candidate diff is
 * attributable to a single section rather than a whole-prompt rewrite.
 * `removeProfileSection` and `removeProfileZone` take structure away instead,
 * one named piece at a time, so an ablation (`runHarnessAblation`) can measure
 * what each section or zone earns.
 *
 * `renderProfile` emits the prompt in a fixed five-zone order — role,
 * Environment, Tool conventions, Skills, Domain guidance — mirroring the layout
 * of Harvey LAB's `harness/system_prompt.md` (workspace root, read-only
 * documents, output dir, skills dir). `profileToSurface` is the bridge to the
 * loop's string `MutableSurface`: a profile renders to exactly the text a
 * candidate is scored on.
 *
 * Distinct from the canonical `AgentProfile` exported by
 * `@tangle-network/agent-interface`. This helper builds prompt content that can
 * be rendered into an agent-interface profile's `prompt.systemPrompt`.
 */

import { surfaceContentHash } from '../campaign/surface-identity'
import { BASELINE_ROLES, type BaselineRoleKey } from './baselines'

export {
  BASELINE_ROLES,
  type BaselineRoleKey,
  engineerRole,
  generalistRole,
  researcherRole,
} from './baselines'

/** A named, addressable region of the system prompt. `evolvable` marks whether
 *  the self-improvement loop is allowed to patch its body; fixed scaffolding
 *  (e.g. a compliance preamble) sets `evolvable: false`. */
export interface AgentProfileSection {
  id: string
  title: string
  body: string
  evolvable: boolean
}

/** A skill the agent can invoke. `triggers` are the phrases/conditions that
 *  should activate it; `scriptsDir` points at its executable scripts when the
 *  skill ships code (mirrors Harvey's `skills/<name>/scripts/`). */
export interface ProfileSkill {
  name: string
  description: string
  triggers: string[]
  scriptsDir?: string
}

/** The structured system prompt. The first four fields are scaffolding the loop
 *  does not patch; `domain` is the evolvable surface the loop optimizes. */
export interface PromptProfile {
  role: string
  environment: string
  toolConventions: string
  skills: ProfileSkill[]
  domain: AgentProfileSection[]
  /** Zones taken out with `removeProfileZone`: `renderProfile` prints neither their
   *  heading nor their body. */
  omittedZones?: PromptProfileZone[]
}

/** The five rendered zones of a `PromptProfile`, in render order. */
export const PROMPT_PROFILE_ZONES = [
  'role',
  'environment',
  'toolConventions',
  'skills',
  'domain',
] as const

export type PromptProfileZone = (typeof PROMPT_PROFILE_ZONES)[number]

function renderSkill(skill: ProfileSkill): string {
  const lines = [`### ${skill.name}`, skill.description]
  if (skill.triggers.length > 0) {
    lines.push(`Triggers: ${skill.triggers.join(', ')}`)
  }
  if (skill.scriptsDir !== undefined) {
    lines.push(`Scripts: ${skill.scriptsDir}`)
  }
  return lines.join('\n')
}

/**
 * Emit the sectioned system prompt in fixed order: role text, then
 * `## Environment`, `## Tool conventions`, `## Skills` (each skill as
 * `### <name>` + description + triggers), `## Domain guidance` (each section as
 * `### <title>` + body). The order is load-bearing — the loop diffs rendered
 * text, and reordering would make every candidate look like a full rewrite.
 * A zone in `omittedZones` is left out whole, heading included.
 */
export function renderProfile(p: PromptProfile): string {
  const zones: string[] = [
    p.role.trim(),
    `## Environment\n\n${p.environment.trim()}`,
    `## Tool conventions\n\n${p.toolConventions.trim()}`,
    `## Skills\n\n${
      p.skills.length > 0 ? p.skills.map(renderSkill).join('\n\n') : '_No skills configured._'
    }`,
    `## Domain guidance\n\n${
      p.domain.length > 0
        ? p.domain.map((s) => `### ${s.title}\n\n${s.body.trim()}`).join('\n\n')
        : '_No domain guidance yet._'
    }`,
  ]
  const omitted = new Set(p.omittedZones ?? [])
  return zones.filter((_, index) => !omitted.has(PROMPT_PROFILE_ZONES[index]!)).join('\n\n')
}

/** The string `MutableSurface` the self-improvement loop scores — a profile
 *  renders to exactly the text a candidate is graded on. */
export function profileToSurface(p: PromptProfile): string {
  return renderProfile(p)
}

const STOCK_SKILLS: ProfileSkill[] = [
  {
    name: 'read-documents',
    description:
      'Read every source document under the read-only documents directory before drafting.',
    triggers: [
      'task references a source document',
      'instructions cite an exhibit, filing, or input file',
    ],
  },
  {
    name: 'write-deliverable',
    description:
      'Write deliverables to the output directory; use markdown for notes and the file-type skills for binary artifacts.',
    triggers: ['the task asks for a produced artifact', 'a deliverable is named in the brief'],
  },
]

const ENVIRONMENT_PREAMBLE =
  'You are an AI agent executing a task within a single workspace root.\n\n' +
  '- Workspace root: bash starts here. Use it for notes, scratch files, and intermediate work.\n' +
  '- Documents directory: task source documents live here and are read-only — never write to them.\n' +
  '- Output directory: write every deliverable here; relative write/edit paths route here automatically.\n' +
  '- Skills directory: skill scripts live at <workspace>/skills/<name>/scripts/.'

const TOOL_CONVENTIONS_PREAMBLE =
  'Use read to consume input files. Use write only for plain markdown (typically a response summary). ' +
  'Use edit for incremental refinement of a file you already created. ' +
  'External-boundary calls return typed outcomes — inspect success before using a value.'

/**
 * The fixed-scaffolding baseline: a `role`/`environment`/`toolConventions`
 * profile with the stock skill roster and NO domain guidance. The
 * production profile is this plus shipped domain sections.
 */
export function baselineProfile(args: {
  role: string
  environment?: string
  toolConventions?: string
  skills?: ProfileSkill[]
}): PromptProfile {
  return {
    role: args.role,
    environment: args.environment ?? ENVIRONMENT_PREAMBLE,
    toolConventions: args.toolConventions ?? TOOL_CONVENTIONS_PREAMBLE,
    skills: args.skills ?? STOCK_SKILLS,
    domain: [],
  }
}

/**
 * Baseline from one of the strong generic roles (`'engineer' | 'researcher' |
 * 'generalist'`) — the common case: pick a role foundation, optionally override
 * the environment to describe THIS product's sandbox, then layer domain via
 * `prodProfile`. Domain guidance stays in the product repo; this only supplies
 * the generically-useful role + stock scaffolding.
 */
export function baselineProfileFromRole(
  role: BaselineRoleKey,
  args: { environment?: string; toolConventions?: string; skills?: ProfileSkill[] } = {},
): PromptProfile {
  return baselineProfile({ role: BASELINE_ROLES[role], ...args })
}

/** The production profile: the baseline scaffolding plus the domain sections
 *  shipped after self-improvement. Differs from the baseline ONLY in `domain`
 *  (and any skills the caller layered into the baseline) — the role,
 *  environment, and tool conventions are carried through unchanged. */
export function prodProfile(
  baseline: PromptProfile,
  shipped: AgentProfileSection[],
): PromptProfile {
  return { ...baseline, domain: [...baseline.domain, ...shipped] }
}

/**
 * Section-scoped edit — replace the body of ONE domain section by id, leaving
 * every other section byte-identical. This is how the loop targets a single
 * evolvable surface. Throws on an unknown section id (a patch that hits no
 * section is a silent no-op otherwise — fail loud). Throws when the targeted
 * section is `evolvable: false`.
 */
export function applyDomainPatch(
  p: PromptProfile,
  sectionId: string,
  newBody: string,
): PromptProfile {
  const idx = p.domain.findIndex((s) => s.id === sectionId)
  if (idx === -1) {
    throw new Error(
      `applyDomainPatch: no domain section "${sectionId}" (have: ${
        p.domain.map((s) => s.id).join(', ') || '<none>'
      })`,
    )
  }
  const target = p.domain[idx]
  if (target === undefined) {
    throw new Error(`applyDomainPatch: domain section "${sectionId}" resolved to undefined`)
  }
  if (!target.evolvable) {
    throw new Error(`applyDomainPatch: domain section "${sectionId}" is not evolvable`)
  }
  const next = [...p.domain]
  next[idx] = { ...target, body: newBody }
  return { ...p, domain: next }
}

/**
 * Remove ONE domain section by id, leaving every other section byte-identical.
 * Throws on an unknown section id and on a section marked `evolvable: false`:
 * fixed scaffolding is not the loop's to remove.
 */
export function removeProfileSection(p: PromptProfile, sectionId: string): PromptProfile {
  const target = p.domain.find((s) => s.id === sectionId)
  if (target === undefined) {
    throw new Error(
      `removeProfileSection: no domain section "${sectionId}" (have: ${
        p.domain.map((s) => s.id).join(', ') || '<none>'
      })`,
    )
  }
  if (!target.evolvable) {
    throw new Error(`removeProfileSection: domain section "${sectionId}" is not evolvable`)
  }
  return { ...p, domain: p.domain.filter((s) => s.id !== sectionId) }
}

/**
 * Remove ONE whole zone (role, environment, tool conventions, skills or domain
 * guidance) from the rendered prompt, heading included. The zone's content stays
 * on the profile, so the removal is visible and reversible. Throws on an
 * unknown zone and on a zone already removed: a removal must remove something.
 */
export function removeProfileZone(p: PromptProfile, zone: PromptProfileZone): PromptProfile {
  if (!PROMPT_PROFILE_ZONES.includes(zone)) {
    throw new Error(
      `removeProfileZone: unknown zone "${zone}" (zones: ${PROMPT_PROFILE_ZONES.join(', ')})`,
    )
  }
  const omitted = p.omittedZones ?? []
  if (omitted.includes(zone)) {
    throw new Error(`removeProfileZone: zone "${zone}" is already removed`)
  }
  return {
    ...p,
    omittedZones: PROMPT_PROFILE_ZONES.filter((z) => z === zone || omitted.includes(z)),
  }
}

/**
 * Content hash of a single section — its loop identity. Delegates to the
 * campaign provenance `surfaceContentHash` (the same helper the loop's
 * provenance record uses for full surfaces), so a section hash is byte-for-byte
 * comparable with the `sha256:`-prefixed content hashes that record carries.
 * Two sections that render identically (same title + body) share a hash; the
 * `id` and `evolvable` flag are excluded — they are routing metadata, not
 * content.
 */
export function sectionHash(section: AgentProfileSection): string {
  return surfaceContentHash(JSON.stringify({ title: section.title, body: section.body }))
}
