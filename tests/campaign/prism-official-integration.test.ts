import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { compareOptimizationMethods, prismOptimizationMethod } from '../../src/campaign'
import type { Scenario } from '../../src/campaign/types'
import type { LlmToolCall } from '../../src/llm-client/contract'
import { contentHash } from '../../src/verdict-cache'

const python = process.env.AGENT_EVAL_PRISM_TEST_PYTHON?.trim()
const officialIt = python ? it : it.skip

const seed = 'Reply with plain text.'
const ready = 'Reply with this JSON: {"status":"ready"}.'

officialIt.each([
  { baseline: seed, generations: 1, proposes: true, artifact: 'report.json' },
  { baseline: seed, generations: 2, proposes: true, artifact: 'prism-stop.json' },
  { baseline: ready, generations: 2, proposes: false, artifact: 'prism-stop.json' },
])(
  'runs pinned PRISM with $generations rounds, proposal requested $proposes, and retains $artifact',
  async ({ baseline, generations, proposes, artifact }) => {
    const runDir = await mkdtemp(join(tmpdir(), 'agent-eval-official-prism-'))
    const observedCalls: string[] = []
    const requests: Array<{ tools: string[]; system: string }> = []
    const caseFor = (id: string): Scenario => ({ id, kind: 'json-response' })
    const source = { uri: 'fixture:prism-search', revision: contentHash('prism-fixture-v1') }
    const model = { provider: 'fixture', alias: 'prism-fixture', unknown: 'scripted fixture' }
    const ledgerPath = join(runDir, 'search-ledger.jsonl')
    try {
      const method = prismOptimizationMethod<Scenario, string>({
        name: 'prism-official',
        objective: 'Update the baseline instruction to require a JSON response with status ready.',
        evaluationId: 'official-prism-json-response',
        python,
        generations,
        candidatesPerGeneration: 1,
        maxConcurrentEvaluations: 2,
        maxEvaluations: 8,
        maxOptimizerCostUsd: 0,
        passScore: 1,
        searchLedger: {
          path: ledgerPath,
          identity: {
            agent: source,
            model,
            search: source,
            proposer: { kind: 'model', model, source },
          },
        },
        optimizer: {
          model: 'claude-opus-4-7',
          callRef: 'scripted-prism-owner',
          budget: {
            maxRequests: 12,
            maxRequestBytes: 300_000,
            maxResponseBytes: 30_000,
            maxOutputTokensPerRequest: 2_000,
            pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
          },
          call: async ({ request }) => {
            const model = request.model
            expect(request.maxTokens).toBe(2_000)
            const tools = new Set(request.tools?.map(({ function: tool }) => tool.name))
            requests.push({
              tools: [...tools],
              system: JSON.stringify(
                request.messages.find(({ role }) => role === 'system') ?? {},
              ).slice(0, 420),
            })
            const previousCalls = request.messages.flatMap((message) => message.toolCalls ?? [])
            let tool: LlmToolCall | undefined
            let content = 'The prompt now requires the JSON response.'
            if (tools.size === 0) {
              content = JSON.stringify({
                clusters: [
                  {
                    root_cause: 'The prompt asks for a text response.',
                    fix_surface: 'prompt_only',
                    case_ids: ['train'],
                    reasoning: 'Specify the response format in the prompt.',
                  },
                ],
              })
            } else if (!previousCalls.some((entry) => entry.name === 'read_file')) {
              expect(tools.has('read_file')).toBe(true)
              tool = {
                id: 'read_prompt',
                name: 'read_file',
                argumentsJson: JSON.stringify({ file_path: '/current/system_prompt.txt' }),
              }
            } else if (!previousCalls.some((entry) => entry.name === 'edit_file')) {
              expect(tools.has('edit_file')).toBe(true)
              tool = {
                id: 'edit_prompt',
                name: 'edit_file',
                argumentsJson: JSON.stringify({
                  file_path: '/current/system_prompt.txt',
                  old_string: seed,
                  new_string: ready,
                }),
              }
            }
            observedCalls.push(tool?.name ?? 'text')
            return {
              succeeded: true,
              response: {
                content: tool ? '' : content,
                ...(tool ? { toolCalls: [tool] } : {}),
                usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
                costUsd: 0,
                model,
                servedModel: model,
                durationMs: 1,
                finishReason: tool ? 'tool_calls' : 'stop',
                raw: {},
              },
              receipt: {
                inputTokens: 20,
                outputTokens: 10,
                cachedTokens: 0,
                model,
                actualCostUsd: 0,
              },
              execution: { model, kind: 'scripted-prism-owner' },
            }
          },
        },
      })
      const evaluation = await compareOptimizationMethods({
        methods: [method],
        baselineSurface: baseline,
        trainScenarios: [caseFor('train')],
        selectionScenarios: [caseFor('selection')],
        testScenarios: [caseFor('final-1'), caseFor('final-2')],
        dispatchWithSurface: async (surface) => String(surface),
        judges: [
          {
            name: 'response-contract',
            dimensions: [{ key: 'format', description: 'Requires ready JSON' }],
            score: ({ artifact, scenario }) => {
              const score = artifact.includes('{"status":"ready"}') ? 1 : 0
              return {
                dimensions: { format: score },
                composite: score,
                notes: `artifact for ${scenario.id}`,
              }
            },
          },
        ],
        runDir,
        costCeiling: 0,
        seed: 3,
        expectUsage: 'off',
        optimizationRunOptions: { expectUsage: 'off' },
        searchHistoryPolicy: 'require-complete',
        searchHistoryVerification: 'ledger',
      })
      const artifactDir = evaluation.best.provenance!.artifactDir
      if (proposes) {
        const processOutput = await readFile(join(artifactDir, 'process-output.json'), 'utf8')
        expect(observedCalls, `${processOutput}\n${JSON.stringify(requests)}`).toEqual(
          expect.arrayContaining(['read_file', 'edit_file']),
        )
      } else {
        expect(observedCalls).toEqual([])
      }
      expect(evaluation.best.winnerSurface).toContain('{"status":"ready"}')
      expect(evaluation.best.winnerComposite).toBe(1)
      expect(evaluation.best.provenance).toMatchObject({
        optimizerModel: 'claude-opus-4-7',
        optimizerCallRef: 'scripted-prism-owner',
        modelExecutions: { calls: observedCalls.length, failed: 0 },
      })
      const ledger = await readFile(ledgerPath, 'utf8')
      expect(ledger).toContain('"taskId":"train"')
      expect(ledger).toContain('"taskId":"selection"')
      expect(ledger).not.toContain('final-1')
      expect(ledger).not.toContain('final-2')
      const report = await readFile(join(artifactDir, artifact), 'utf8')
      expect(report).toContain('artifact for train')
      expect(report).not.toContain('artifact for selection')
      expect(report).not.toContain('artifact for final')
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  },
  300_000,
)
