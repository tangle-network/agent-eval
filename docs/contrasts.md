# Outcome contrasts

A contrast is two works, one question and what independently turned out to be better: a person's choice, a checker's result or a deployed outcome. It is the evidence that can test a judge or teach a rubric. The code is [contrasts.ts](../src/meta-eval/contrasts.ts), exported from `@tangle-network/agent-eval/meta-eval`.

```ts
import { runCampaign } from '@tangle-network/agent-eval/campaign'
import { contrastCases, readBothOrders, splitContrasts } from '@tangle-network/agent-eval/meta-eval'

const { train, selection, final } = splitContrasts(contrasts, { seed: 'cut-1', selection: 0.2, final: 0.3 })
const { scenarios, judge, excluded } = contrastCases(selection, { seed: 'draw-1' })

const campaign = await runCampaign({
  runDir: '/data/runs/rubric-3',
  scenarios,
  judges: [judge],
  dispatchRef: 'reader@3f2c',
  dispatch: (scenario, ctx) => readBothOrders(read, scenario, ctx),
})
```

`contrasts` and `read` are yours. `read` receives the question and two works, never the outcome, who decided it or when. If one of its two readings fails, the cell waits for the other and then fails or is retried. Set `dispatchTimeoutMs`, so that a reading that never ends cannot hold the cell.

## What a reader states

`{ pick, pA }`: one of `A`, `B`, `tie`, `both`, `neither` or `unsure`, and for a side the probability that A is better. The judge refuses a side without a probability or against it.

| Dimension | Reads |
|---|---|
| `composite` | `1 - (pA - y)^2` over both orders, a proper score: stating the true belief gains most, and abstaining earns 0.75 |
| `correct` | exact pick; `both` does not match `tie` |
| `answered` | share of readings that took a side |
| `sameBothOrders`, `choseFirst` | whether position decided |

An overconfident reader can score below one that abstains, although it is right more often. When choosing between readers or optimizing one, read `correct` and `answered` beside the composite.

## What the evidence covers

- An outcome nobody observed is excluded with its reason, never counted as a loss.
- One call takes one authority kind, and the judge is named for it: `human-outcome`, `checker-outcome`, `deployment-outcome` or `constructed-outcome`. Agreement with pairs you constructed says nothing about agreement with people.
- `invariantContrast` builds a constructed control: the same work with one irrelevant fact changed, so the right answer is a tie.
- `splitContrasts` keeps a family on one side of each cut and refuses a work that appears on two. Count families, not pairs, as independent observations.

[Blind pairs](./blind-pairs.md) collects the choices of people with the same six answers.
