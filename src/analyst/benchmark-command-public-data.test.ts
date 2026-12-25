import { unlink } from 'node:fs/promises'

import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TraceAnalysisStore } from '../trace-analyst/store'
import { codeTraceFixture } from './benchmark-command.test-support'
import type { CodeTraceBenchRow } from './benchmark-datasets'

import {
  adaptPublicBenchmarkFindings,
  loadPublicBenchmarkRows,
  MAX_INCORRECT_BLOCK_STEPS,
  MAX_INCORRECT_BLOCKS,
} from './benchmark-real-model'
import {
  appendVerificationArtifactsToOtlp,
  loadCodeTraceVerificationArtifacts,
} from './benchmark-verification-artifacts'
import { makeFinding } from './types'

describe('public analyst benchmark output adapters', () => {
  it('expands a subject-encoded failure block into one incorrect-step finding per member', async () => {
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run/1',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'incorrect-steps-2-4-unescaped-consequence-6',
          claim: 'The block wrote and deployed an invalid configuration.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run%2F1/span/step-2', excerpt: adapterAction(2) },
            { kind: 'span', uri: 'trace://run%2F1/span/step-4', excerpt: adapterAction(4) },
          ],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('run/1', [2, 3, 4, 6]),
    })

    expect(findings.map((finding) => finding.area)).toEqual(['incorrect', 'incorrect', 'incorrect'])
    expect(findings.map((finding) => finding.evidence_refs[0]?.uri)).toEqual([
      'trace://run%2F1/span/step-2',
      'trace://run%2F1/span/step-3',
      'trace://run%2F1/span/step-4',
    ])
    expect(findings[0]?.metadata).toMatchObject({
      block_first_step: 2,
      block_last_step: 4,
      block_consequence_step: 6,
      escape_status: 'unescaped',
    })
    expect(diagnostics).toMatchObject({ reportedBlocks: 1, escapedBlocks: 0 })
  })

  it('drops a CodeTraceBench finding whose subject is not a failure block', async () => {
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run-4',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'incorrect-step-2',
          claim: 'Legacy per-step subject.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run-4/span/step-2', excerpt: adapterAction(2) },
          ],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('run-4', [2, 3]),
    })
    expect(findings).toEqual([])
    expect(diagnostics?.rejectedFindings).toHaveLength(1)
    expect(diagnostics?.rejectedFindings?.[0]).toMatch(
      /incorrect-steps-<first>-<last>-<escaped\|unescaped>-consequence-<step>/,
    )
  })

  it('drops a block whose own citation excerpt is not in the cited action', async () => {
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run-8',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'incorrect-steps-2-2-unescaped-consequence-3',
          claim: 'Quotes an action the span does not contain.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run-8/span/step-2', excerpt: 'rm -rf /invented' },
          ],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('run-8', [2, 3]),
    })
    expect(findings).toEqual([])
    expect(diagnostics?.rejectedFindings?.[0]).toMatch(/excerpt is not present/)
  })

  it('drops a block citation outside the block it declares but keeps a valid sibling', async () => {
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run-5',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'incorrect-steps-2-3-unescaped-consequence-6',
          claim: 'Cites a step the block does not cover.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run-5/span/step-5', excerpt: adapterAction(5) },
          ],
        }),
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'incorrect-steps-6-6-unescaped-consequence-7',
          claim: 'A valid single-step block.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run-5/span/step-6', excerpt: adapterAction(6) },
          ],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('run-5', [2, 3, 5, 6, 7]),
    })
    expect(findings.map((finding) => finding.subject)).toEqual(['incorrect-step-6'])
    expect(diagnostics?.rejectedFindings?.[0]).toMatch(/cites step 5 outside its block 2-3/)
  })

  it('drops blocks beyond the per-case maximum but keeps every accepted block', async () => {
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run-6',
      findings: Array.from({ length: MAX_INCORRECT_BLOCKS + 1 }, (_, index) =>
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: `incorrect-steps-${index + 1}-${index + 1}-unescaped-consequence-${index + 2}`,
          claim: 'Carpet bombing.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            {
              kind: 'span',
              uri: `trace://run-6/span/step-${index + 1}`,
              excerpt: adapterAction(index + 1),
            },
          ],
        }),
      ),
      analystId: 'model',
      store: adapterTraceStore(
        'run-6',
        Array.from({ length: MAX_INCORRECT_BLOCKS + 2 }, (_, index) => index + 1),
      ),
    })

    expect(findings).toHaveLength(MAX_INCORRECT_BLOCKS)
    expect(diagnostics?.droppedBlocks).toEqual([
      `block ${MAX_INCORRECT_BLOCKS + 1}-${MAX_INCORRECT_BLOCKS + 1} (consequence ${MAX_INCORRECT_BLOCKS + 2}): model reported ${MAX_INCORRECT_BLOCKS + 1} failure blocks; the maximum is ${MAX_INCORRECT_BLOCKS}`,
    ])
  })

  it('drops an oversized block, names the drop, and keeps a valid sibling', async () => {
    const last = MAX_INCORRECT_BLOCK_STEPS + 1
    const sibling = last + 2
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run-7',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: `incorrect-steps-1-${last}-unescaped-consequence-${last + 1}`,
          claim: 'One block swallowing the trajectory.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run-7/span/step-1', excerpt: adapterAction(1) },
          ],
        }),
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: `incorrect-steps-${sibling}-${sibling}-unescaped-consequence-${sibling + 1}`,
          claim: 'A valid single-step block.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            {
              kind: 'span',
              uri: `trace://run-7/span/step-${sibling}`,
              excerpt: adapterAction(sibling),
            },
          ],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore(
        'run-7',
        Array.from({ length: sibling + 1 }, (_, index) => index + 1),
      ),
    })

    expect(findings.map((finding) => finding.subject)).toEqual([`incorrect-step-${sibling}`])
    expect(diagnostics?.droppedBlocks).toEqual([
      `block 1-${last} (consequence ${last + 1}): failure block spans ${last} steps; the maximum is ${MAX_INCORRECT_BLOCK_STEPS}`,
    ])
  })

  it('keeps a block citing its consequence step and trims the out-of-range citation', async () => {
    // cartpole rep1 shape: a correct block 14-16 also cited step 17, its
    // consequence step, and previously lost the whole block for it.
    const { findings, diagnostics } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'run-10',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'incorrect-steps-14-16-unescaped-consequence-17',
          claim: 'The block corrupted training and step 17 shows the crash.',
          severity: 'high',
          confidence: 0.8,
          evidence_refs: [
            { kind: 'span', uri: 'trace://run-10/span/step-14', excerpt: adapterAction(14) },
            { kind: 'span', uri: 'trace://run-10/span/step-17', excerpt: adapterAction(17) },
          ],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('run-10', [14, 15, 16, 17]),
    })

    expect(findings.map((finding) => finding.subject)).toEqual([
      'incorrect-step-14',
      'incorrect-step-15',
      'incorrect-step-16',
    ])
    expect(diagnostics?.rejectedFindings).toEqual([])
    expect(diagnostics?.trimmedCitations).toHaveLength(1)
    expect(diagnostics?.trimmedCitations?.[0]).toMatch(
      /trimmed citation step 17 outside block 14-16/,
    )
  })

  it('maps the explicit CodeTraceBench clean sentinel to no findings', async () => {
    const { findings } = await adaptPublicBenchmarkFindings({
      dataset: 'codetracebench',
      trajectoryId: 'clean-run',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'clean',
          claim: 'No incorrect steps were found.',
          severity: 'info',
          confidence: 0.8,
          evidence_refs: [{ kind: 'span', uri: 'trace://clean-run/span/step-1' }],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('clean-run', [1]),
    })

    expect(findings).toEqual([])
  })

  it('uses the maintained AgentRx prediction adapter for taxonomy and root step', async () => {
    const { findings } = await adaptPublicBenchmarkFindings({
      dataset: 'agentrx',
      trajectoryId: 'rx-1',
      findings: [
        makeFinding({
          analyst_id: 'model-raw',
          area: 'model-output',
          subject: 'system-failure',
          claim: 'The provider became unavailable.',
          rationale: 'The first unrecoverable error occurs at step 3.',
          severity: 'high',
          confidence: 0.9,
          evidence_refs: [{ kind: 'span', uri: 'trace://rx-1/span/step-3' }],
        }),
      ],
      analystId: 'model',
      store: adapterTraceStore('rx-1', [3]),
    })

    expect(findings[0]).toMatchObject({
      analyst_id: 'model',
      area: 'system-failure',
      evidence_refs: [{ kind: 'span', uri: 'trace://rx-1/span/step-3' }],
    })
  })
})

describe('public benchmark verification evidence', () => {
  it('refuses cross-case attachment and marks missing outcomes explicitly', async () => {
    const presentFixture = await codeTraceFixture()
    const [presentRow] = await loadPublicBenchmarkRows(presentFixture.labelsPath)
    const present = await loadCodeTraceVerificationArtifacts({
      artifactDir: presentFixture.artifactDir,
      row: presentRow as unknown as CodeTraceBenchRow,
    })
    expect(() =>
      appendVerificationArtifactsToOtlp('{}', 'another-trace', present, '2026-01-01T00:00:00.000Z'),
    ).toThrow(/cannot be attached/)
    await expect(
      loadCodeTraceVerificationArtifacts({
        artifactDir: join(presentFixture.artifactDir, 'trace-1'),
        row: presentRow as unknown as CodeTraceBenchRow,
      }),
    ).resolves.toMatchObject({ manifest: { status: 'present' } })

    const missingFixture = await codeTraceFixture({ withVerificationArtifacts: false })
    const [missingRow] = await loadPublicBenchmarkRows(missingFixture.labelsPath)
    const missing = await loadCodeTraceVerificationArtifacts({
      artifactDir: missingFixture.artifactDir,
      row: missingRow as unknown as CodeTraceBenchRow,
    })
    const attached = appendVerificationArtifactsToOtlp(
      '{}',
      'trace-1',
      missing,
      '2026-01-01T00:00:00.000Z',
    )
    expect(attached).toContain('final verification outcome: unavailable')
    expect(missing).toMatchObject({
      manifest: { status: 'missing' },
      outcome: { status: 'unavailable', reason: 'missing-result' },
    })
  })

  it('orders final evidence after the source trace without inventing a distant timestamp', async () => {
    const fixture = await codeTraceFixture()
    const [row] = await loadPublicBenchmarkRows(fixture.labelsPath)
    const artifacts = await loadCodeTraceVerificationArtifacts({
      artifactDir: fixture.artifactDir,
      row: row as unknown as CodeTraceBenchRow,
    })

    const attached = appendVerificationArtifactsToOtlp(
      '{}',
      'trace-1',
      artifacts,
      '2026-01-01T00:00:00.000Z',
    )
    const spans = attached
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => {
        const span = JSON.parse(line) as { start_time: string; end_time: string }
        return { start_time: span.start_time, end_time: span.end_time }
      })

    expect(spans).toEqual([
      {
        start_time: '2026-01-01T00:00:00.001Z',
        end_time: '2026-01-01T00:00:00.002Z',
      },
      {
        start_time: '2026-01-01T00:00:00.003Z',
        end_time: '2026-01-01T00:00:00.004Z',
      },
    ])
  })

  it('requires a structured final result and accepts it without a duplicate test log', async () => {
    const testOnlyFixture = await codeTraceFixture()
    await unlink(
      join(testOnlyFixture.artifactDir, 'trace-1', 'cases', 'trace-1', 'task-1_result.json'),
    )
    const [testOnlyRow] = await loadPublicBenchmarkRows(testOnlyFixture.labelsPath)

    await expect(
      loadCodeTraceVerificationArtifacts({
        artifactDir: testOnlyFixture.artifactDir,
        row: testOnlyRow as unknown as CodeTraceBenchRow,
      }),
    ).resolves.toMatchObject({
      manifest: {
        status: 'missing',
        outcome: { status: 'unavailable', reason: 'missing-result' },
        missingRoles: expect.arrayContaining(['final-result']),
      },
    })

    const resultOnlyFixture = await codeTraceFixture()
    await unlink(
      join(resultOnlyFixture.artifactDir, 'trace-1', 'cases', 'trace-1', 'panes', 'post-test.txt'),
    )
    const [resultOnlyRow] = await loadPublicBenchmarkRows(resultOnlyFixture.labelsPath)

    await expect(
      loadCodeTraceVerificationArtifacts({
        artifactDir: resultOnlyFixture.artifactDir,
        row: resultOnlyRow as unknown as CodeTraceBenchRow,
      }),
    ).resolves.toMatchObject({
      manifest: {
        status: 'present',
        outcome: { status: 'failed' },
        missingRoles: expect.arrayContaining(['final-test-output']),
      },
    })
  })
})

function adapterAction(step: number | string): string {
  return `runCommand("attempt ${step}")`
}

function adapterTraceStore(traceId: string, steps: readonly number[]): TraceAnalysisStore {
  const spans = steps.map((step) => ({
    trace_id: traceId,
    span_id: `step-${step}`,
    parent_span_id: 'root',
    name: 'message.assistant',
    kind: 'LLM',
    start_time: '2026-01-01T00:00:00.000Z',
    end_time: '2026-01-01T00:00:01.000Z',
    duration_ms: 1_000,
    status: 'OK',
    service_name: null,
    agent_name: 'assistant',
    model_name: null,
    tool_name: null,
    attributes: { content: adapterAction(step) },
  }))
  return {
    async viewSpans(input: { span_ids: readonly string[] }) {
      const requested = new Set(input.span_ids)
      const found = spans.filter((span) => requested.has(span.span_id))
      const foundIds = new Set(found.map((span) => span.span_id))
      return {
        trace_id: traceId,
        spans: found,
        missing_span_ids: input.span_ids.filter((id) => !foundIds.has(id)),
        omitted_span_ids: [],
        has_more: false,
        truncated_attribute_count: 0,
      }
    },
  } as unknown as TraceAnalysisStore
}
