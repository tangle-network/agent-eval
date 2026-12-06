# World

Simulated multi-day environments for comparing policies under delay, noise, and approval constraints.

A lever takes a daily spend and returns outcomes later. The key sets five things about it:

- **Delay.** Each outcome lands some days after the spend that caused it. `results` counts an outcome in the period it landed in.
- **Noise.** A lever's yield is multiplied by a mean-one lognormal shock each week, and daily counts are Poisson draws.
- **Ramp.** A lever reaches full yield after a run of consecutive spend days; a day without spend starts the run over.
- **Saturation.** Spend above a daily rate earns a fraction of the yield.
- **Wear.** Spend above a weekly load lowers the lever's health, which multiplies every later outcome and recovers slowly.

A lever marked `requiresApproval` refuses spend that no granted approval covers. An approval is requested through a tool and decided `approvalDelayDays` later, so an agent has to ask before it needs the answer.

Every random draw comes from a stream named by seed, lever and day. A day of spend returns the same outcomes however often the agent reads the state, and two agents on one seed meet the same luck.

A session receives the brief, the date, the tools and the notes the agent saved with `save_note` in earlier sessions.
The driver carries nothing else: no transcript, no tool results, no summary.
An agent that keeps its own store outside the world, such as a product's workspace files, is carrying that itself; say so when you report its result.

The end value is the budget left plus the value of every outcome landed before the horizon. Doing nothing scores the starting budget exactly, which makes it the zero every policy is read against.

The decision log adds:

- `refused`: calls the world refused, by reason. `approval_missing` is an attempted spend with no recorded approval.
- `prematureDecisions`: deep cuts and scale-ups made before the scenario's evidence rule was met. A decision is a day's net change to a lever by the rule's factor or more, so several small steps in one session count as one. The rule is in the key: a decision is supported once enough outcomes have landed, or once the lever's matured spend is large enough that a break-even lever would have landed that many.
- `failedSessions`: sessions in which the agent threw. They are a service failure, not a choice; a contrast with any is never `beyondNoise`.
- `overdriveDays` and `lateValue`: days spent above a wear threshold, and the value of outcomes paid for that landed after the horizon.

An episode re-derives from its log: `replayWorld(scenario, seed, worldActions(episode.log))` returns the recorded end state, so a stored result can be checked without the agent.

`worldDecisionCosts()` prices each accepted action by replaying the episode without it and every other action held fixed. `realizedCost` is that difference on the episode's own seed, so it includes luck. `expectedCost` averages it over fresh noise seeds; read that one.

A scenario claims to reward some behavior. Prove it with scripted policies first: `compareWorldPolicies()` runs every policy on every seed and tests each contrast on the per-seed differences.
A contrast is `beyondNoise` when the better policy ended higher on every seed and its mean lead is more than twice the larger of the two policies' standard deviations across seeds.

If the patient policy does not beat the impulsive one beyond noise, the scenario is wrong. Change the scenario; never tune the baseline until it loses.
Include a policy that starts and never changes anything. A scenario where patience cannot beat that one only rewards sitting still.
Then remove one habit at a time from the winning policy with `evidencePolicy()`; a habit whose removal costs nothing is one the scenario does not test.

```ts
import { createChatClient } from '@tangle-network/agent-eval'
import {
  chatWorldAgent,
  launchQuarterScenario,
  runWorldEpisode,
  worldDecisionCosts,
} from '@tangle-network/agent-eval/world'

const agent = chatWorldAgent({
  client: createChatClient({ transport: 'openai-compatible', baseUrl, apiKey, defaultModel }),
  systemPrompt, // the agent under test's own prompt
})
const episode = await runWorldEpisode({ scenario: launchQuarterScenario, seed: 1, agent })
const costs = worldDecisionCosts(launchQuarterScenario, episode)
```
