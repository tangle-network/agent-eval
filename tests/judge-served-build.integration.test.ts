import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { createChatClient } from '../src/analyst/chat-client'
import { runCampaign } from '../src/campaign'
import { inMemoryCampaignStorage } from '../src/campaign/storage'
import { llmJudge } from '../src/llm-judge'

// Two local OpenAI-compatible routes behind one requested id. The second campaign
// must refuse the cached scores, or re-judge them, and must not keep a score from
// the build the alias left. Router itself is not in this test.

const requested = 'judge-alias'
const november = 'judge-alias-2026-11-01'
const december = 'judge-alias-2026-12-01'
const scenarios = [
  { id: 's1', kind: 'fixture' },
  { id: 's2', kind: 'fixture' },
]

describe('a resumed campaign and the judge build that scored it', () => {
  const servers: Server[] = []
  afterAll(async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections()
            server.close((error) => (error ? reject(error) : resolve()))
          }),
      ),
    )
  })

  it('refuses a cached score when the alias moves, and re-judges only when asked', async () => {
    let served = november
    let requests = 0
    const server = createServer(async (request, response) => {
      requests += 1
      for await (const _chunk of request) {
        /* consume the body */
      }
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          model: served,
          choices: [
            {
              message: { content: '{"dimensions":{"accuracy":1},"notes":"ok"}' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      )
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const client = createChatClient({
      transport: 'openai-compatible',
      apiKey: 'fixture-only',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      defaultModel: requested,
      maximumAttempts: 1,
      minIntervalMs: 0,
    })
    const judge = llmJudge('grader', 'Score accuracy from 0 to 1.', {
      chat: client,
      model: requested,
      dimensions: ['accuracy'],
    })
    const storage = inMemoryCampaignStorage()
    const run = (rerunInvalidCachedCells?: boolean) =>
      runCampaign({
        scenarios,
        storage,
        runDir: 'mem://judge-served-build',
        judges: [judge],
        ...(rerunInvalidCachedCells === undefined ? {} : { rerunInvalidCachedCells }),
        dispatch: async () => 'the agent answered',
      })

    const first = await run()
    expect(first.cells.map((cell) => cell.cached)).toEqual([false, false])
    expect(first.cells.map((cell) => cell.judgeServedModels)).toEqual([
      { grader: [november] },
      { grader: [november] },
    ])
    const judged = requests

    served = december
    await expect(run()).rejects.toThrow(/judge-snapshot-mismatch/)
    // The resume looked at the live build and did not score either cached cell.
    expect(requests).toBe(judged + 1)

    const rerun = await run(true)
    expect(rerun.cells.map((cell) => cell.cached)).toEqual([false, false])
    expect(rerun.cells.map((cell) => cell.judgeServedModels)).toEqual([
      { grader: [december] },
      { grader: [december] },
    ])
    expect(rerun.cells.every((cell) => cell.judgeScores.grader?.composite === 1)).toBe(true)
  })
})
