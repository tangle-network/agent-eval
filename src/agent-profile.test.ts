import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  type AgentProfile,
  agentProfileHash,
  agentProfileId,
  agentProfileModelId,
  expandProfileAxes,
  harnessAxisOf,
} from './agent-profile'

const base: AgentProfile = {
  name: 'sonnet-baseline',
  version: 'v3',
  model: { default: 'claude-sonnet-4-6@2025-04-15' },
  resources: {
    skills: [
      { kind: 'inline', name: 'intake', content: 'intake skill' },
      { kind: 'inline', name: 'drafting', content: 'drafting skill' },
    ],
  },
  tools: { vault: true, search: true },
}

describe('agentProfileHash', () => {
  it('treats resource array order as behavior-bearing', () => {
    const first = {
      ...base,
      resources: {
        skills: [
          { kind: 'inline', name: 'first', content: 'first skill' },
          { kind: 'inline', name: 'second', content: 'second skill' },
        ],
      },
    } satisfies AgentProfile
    const second = {
      ...base,
      resources: {
        skills: [
          { kind: 'inline', name: 'second', content: 'second skill' },
          { kind: 'inline', name: 'first', content: 'first skill' },
        ],
      },
    } satisfies AgentProfile

    expect(agentProfileHash(first)).not.toBe(agentProfileHash(second))
  })

  it('ignores human-facing name and description', () => {
    expect(agentProfileHash({ ...base, name: 'a-different-label', description: 'docs' })).toBe(
      agentProfileHash(base),
    )
  })

  it('changes when the model changes', () => {
    expect(
      agentProfileHash({ ...base, model: { default: 'claude-opus-4-6@2025-04-15' } }),
    ).not.toBe(agentProfileHash(base))
  })

  it('changes when a skill resource is added — the primary behaviour lever', () => {
    expect(
      agentProfileHash({
        ...base,
        resources: {
          ...base.resources,
          skills: [
            ...(base.resources?.skills ?? []),
            { kind: 'inline', name: 'redline', content: 'redline skill' },
          ],
        },
      }),
    ).not.toBe(agentProfileHash(base))
  })

  it('changes when the profile version changes', () => {
    expect(agentProfileHash({ ...base, version: 'v4' })).not.toBe(agentProfileHash(base))
  })

  it('throws on a profile with no default model — an unkeyable profile fails loud', () => {
    expect(() => agentProfileHash({ name: 'broken', model: { default: '  ' } })).toThrow(
      /model.default/,
    )
  })
})

describe('agentProfileId', () => {
  it('does not collapse distinct profiles that share the same version label', () => {
    const first = agentProfileId({
      ...base,
      name: undefined,
      version: 'v3',
      model: { default: 'claude-sonnet-4-6@2025-04-15' },
    })
    const second = agentProfileId({
      ...base,
      name: undefined,
      version: 'v3',
      model: { default: 'claude-opus-4-6@2025-04-15' },
    })

    expect(first).not.toBe(second)
  })
})

describe('expandProfileAxes', () => {
  const axisBase: AgentProfile = { name: 'agent', model: { default: 'deepseek-v4-flash' } }

  it('crosses harnesses × models with a distinct id per cell (no collapse)', () => {
    const profiles = expandProfileAxes({
      base: axisBase,
      harnesses: ['opencode', 'codex'],
      models: ['m-a', 'm-b'],
    })
    expect(profiles).toHaveLength(4)
    expect(new Set(profiles.map((p) => agentProfileId(p))).size).toBe(4)
  })

  it('accepts the prime harness added to the shared profile contract', () => {
    const [profile] = expandProfileAxes({
      base: axisBase,
      harnesses: ['prime'],
      models: ['deepseek/deepseek-v4-flash'],
    })

    expect(profile).toMatchObject({
      harness: 'prime',
      model: { default: 'deepseek/deepseek-v4-flash' },
    })
    expect(harnessAxisOf(profile as AgentProfile)).toEqual({
      harness: 'prime',
      model: 'deepseek/deepseek-v4-flash',
    })
  })

  it('fails loud on no harnesses / no models', () => {
    expect(() => expandProfileAxes({ base: axisBase, harnesses: [] })).toThrow(/no harnesses/)
    expect(() => expandProfileAxes({ base: { name: 'x' } })).toThrow(/no models/)
  })

  it('carries harness + model in metadata and round-trips via harnessAxisOf', () => {
    const [p] = expandProfileAxes({ base: axisBase, harnesses: ['opencode'], models: ['m1'] })
    expect(p?.metadata?.harness).toBe('opencode')
    expect(p?.metadata?.harnessModel).toBe('m1')
    expect(harnessAxisOf(p as AgentProfile)).toEqual({ harness: 'opencode', model: 'm1' })
  })

  it('writes the selected harness onto each canonical profile and overrides the base harness', () => {
    const baseWithHarness: AgentProfile = { ...axisBase, harness: 'claude-code' }
    const profiles = expandProfileAxes({
      base: baseWithHarness,
      harnesses: ['opencode', 'codex'],
      models: ['m1'],
    })

    expect(profiles.map((profile) => profile.harness)).toEqual(['opencode', 'codex'])
    for (const profile of profiles) {
      expect(profile.harness).toBe(harnessAxisOf(profile)?.harness)
    }
    expect(baseWithHarness.harness).toBe('claude-code')
  })
})

describe('agentProfileHash byte stability', () => {
  it('reproduces the digest the key-sorted JSON.stringify encoder produced — regression: a changed profile hash silently re-keys every matrix row', () => {
    const profile: AgentProfile = {
      name: 'labelled',
      description: 'labels do not affect the hash',
      version: '2.1.0',
      prompt: 'do the thing',
      tags: ['b', 'a'],
      model: { default: 'deepseek-v4-flash' },
      permissions: { bash: 'ask' },
    } as AgentProfile

    const model = agentProfileModelId(profile)
    const behaviour = {
      ...profile,
      name: undefined,
      description: undefined,
      tags: [...(profile.tags ?? [])].sort(),
      model: { ...profile.model, default: model },
    }
    const legacy = createHash('sha256')
      .update(JSON.stringify(sortKeysDeep(behaviour)))
      .digest('hex')

    expect(agentProfileHash(profile)).toBe(legacy)
  })
})

/** Key-sorted `JSON.stringify` — the encoder the profile hash used before it
 * moved to RFC 8785. Kept here as the oracle that proves the bytes did not move. */
function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== undefined) out[key] = entry
  }
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(out).sort()) sorted[key] = sortKeysDeep(out[key])
  return sorted
}
