# Distributed campaign execution: coordinator-on-A, workers-on-B

The coordinator process runs `runCampaign()`, `runImprovementLoop()`, or `compareOptimizationMethods()`. The worker runs your agent. They do not have to share a process, machine, region, or cloud. `Dispatch` is a function from scenario to artifact; the implementation can be local, remote, sandboxed, or spread across a worker fleet.

## Placement and attempt identity

| Where | What |
|---|---|
| `DispatchContext.placement?: string` | Opaque placement key the substrate forwards to the Dispatch. |
| `DispatchContext.runAttemptId: string` | Unique identity for this campaign invocation, including failed retries. |
| `RunCampaignOptions.cellPlacement?(input) → string \| undefined` | Strategy function the substrate calls per cell to compute the placement key. |
| `@tangle-network/agent-eval/adapters/http` | `httpDispatch` (client) + `runDispatchServer` (server). |

`runAttemptId` is not part of the cache key. Completed cells remain reusable; each failed retry receives a new attempt identity. Keep this value in any worker workspace or receipt path that must not collide with another attempt.

## Topologies

### In-process

```ts
await runCampaign({
  scenarios,
  dispatch,
  judges: [judge],
  storage,
  runDir,
})
```

`ctx.placement` is `undefined`; existing consumers are unchanged.

### Single remote worker

```ts
import { httpDispatch } from '@tangle-network/agent-eval/adapters/http'

const dispatch = httpDispatch<MyScenario, MyArtifact>({
  url: 'https://worker.your-infra.com/dispatch',
  auth: process.env.WORKER_TOKEN,
  timeoutMs: 5 * 60 * 1000,
  retries: 2,
})
```

```ts
import { runDispatchServer } from '@tangle-network/agent-eval/adapters/http'

const handle = await runDispatchServer<MyScenario, MyArtifact>({
  dispatch: async (scenario, ctx) => {
    const artifact = await runMyAgent(scenario, ctx.signal)
    return artifact
  },
  port: 8080,
  auth: process.env.WORKER_TOKEN,
})
```

### Multi-region fan-out

```ts
import { httpDispatch } from '@tangle-network/agent-eval/adapters/http'

const REGION_URLS: Record<string, string> = {
  'us-east': 'https://worker-use1.your-infra.com/dispatch',
  'eu-west': 'https://worker-euw1.your-infra.com/dispatch',
  'ap-south': 'https://worker-aps1.your-infra.com/dispatch',
}

const dispatch = httpDispatch<MyScenario, MyArtifact>({
  resolveUrl: ({ placement }) => REGION_URLS[placement ?? 'us-east'],
  auth: process.env.WORKER_TOKEN,
})

await runCampaign({
  scenarios,
  dispatch,
  judges: [judge],
  storage,
  runDir,
  cellPlacement: ({ scenario }) => {
    if (scenario.tags?.includes('eu')) return 'eu-west'
    if (scenario.tags?.includes('ap')) return 'ap-south'
    return 'us-east'
  },
  maxConcurrency: 8,
})
```

`cellPlacement` is a pure function. Cancellation, timeouts, retries on 5xx/408/429, auth, and attempt identity cross the wire. Worker `ctx.cost.runPaidCall(...)` receipts replay into the coordinator's ledger; a worker without a real cost meter sends none.

## Reference example

```sh
# Terminal 1: worker
pnpm tsx examples/distributed-driver/worker.ts

# Terminal 2: coordinator
WORKER_URL=http://localhost:8080/dispatch \
WORKER_TOKEN=dev-token \
pnpm tsx examples/distributed-driver/driver.ts
```

See [`examples/distributed-driver/`](../examples/distributed-driver/) and [adapters observability](./adapters-observability.md). Shared artifact storage across workers and non-HTTP transports remain consumer-owned.
