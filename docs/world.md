# World

Simulated environments in which agents act and the consequences are measured. There are two drivers, and they differ in when a move takes effect:

| You have | Use | Because |
|---|---|---|
| One agent, working through a budget over weeks | `runWorldEpisode` | Each spend takes effect at once, inside the agent's session. |
| Several actors in one place | `playWorld` | Everyone due at an instant acts on the same state, and the world settles all of their moves together. |

## Several actors in one world

A world is one `WorldModel`: plain functions over a JSON state. This one is complete.

```ts
import { playWorld, renderWorldReplay, verifyWorldReplay, type WorldActor, type WorldModel } from '@tangle-network/agent-eval/world'

interface Well { day: number; water: number; drawn: Record<string, number> }
type Draw = { take: number }
type Seen = { water: number; mine: number }

const well: WorldModel<Well, Draw, Seen> = {
  id: 'village-well',
  version: '1',
  assumptions: ['Rain is uniform between 0 and 6. Fitted to nothing.'],
  start: () => ({ day: 1, water: 20, drawn: {} }),
  next: (state) => (state.day > 30 ? null : { at: state.day, actors: ['ann', 'ben', 'cho'] }),
  view: (state, actor) => ({ water: state.water, mine: state.drawn[actor] ?? 0 }),
  refuse: (_state, _actor, { take }) => (take > 0 && take <= 5 ? null : 'take 1 to 5'),
  step(state, { at, actions, draw }) {
    for (const { actor, action } of actions) {
      const got = Math.min(state.water, action.take)
      state.water -= got
      state.drawn[actor] = (state.drawn[actor] ?? 0) + got
    }
    state.water = Math.min(30, state.water + Math.floor(draw('rain', at)() * 7))
    state.day += 1
    return state
  },
  outcome: (state) => ({ drawn: Object.values(state.drawn).reduce((a, b) => a + b, 0) }),
}

const greedy: WorldActor<Draw, Seen> = ({ act }) => void act({ take: 5 })
const replay = await playWorld({ model: well, seed: 1, actors: { ann: greedy, ben: greedy, cho: greedy } })
await verifyWorldReplay(well, replay)
const page = await renderWorldReplay(well, replay)
```

An actor is any function that gets a turn: a script, a person behind a form, or a model through `chatWorldActor`, which gives a chat model tools and one actor's own view. A new domain needs no change here.

What the driver guarantees:

- **Speed decides nothing.** Actors due at one instant see the same frozen state and may run at once. Their actions reach `step` in an order drawn from the seed and the instant, so neither the faster model nor the first name wins a contest.
- **`accepted` means legal now.** Whether the action won a contest shows in the actor's next view.
- **Nobody is asked for nothing.** `next` names who may act. An instant with no actors costs no inference, so a world may tick as finely as it needs.
- **Luck is named.** `draw('rain', 12)` is the same stream however often anyone looked, and two runs on one seed meet the same luck.
- **A failure is a consequence.** An actor that throws or exceeds `turnTimeoutMs` is recorded in `failed`, and what it had done by then stands. A call after its turn closed is refused. With `chatWorldActor`, a turn without an accepted action is a choice to wait only when the model finished an answer in words. Silence, an answer cut off, or running out of model calls is a failure. An error in the world's own rules stops the run at once. Without `turnTimeoutMs` an actor that never answers holds the instant open, so set it for models and people.
- **Messages are actions.** The world decides who hears them, so word can be lost, late or overheard.
- **The evaluator's facts stay with the evaluator.** An actor gets what `view` returns and nothing else. `outcome` reads the full state and is never given to an actor; null in it means not observed.

### Replay, pause and fork

A `WorldReplay` holds the seed, every action in the order it was resolved, and the digest of every state. `verifyWorldReplay` re-derives the run and names the first turn that does not follow. It shows that the record obeys the rules. It does not sample a model again, and it does not prove which model chose an action. A state that a fork changed is taken as given; the replay carries it, and the page shows the changed state as a step of its own.

- **Pause:** `until` stops before the first later instant. Pass the replay back as `from` to go on, without a `seed`: it continues on the seed of its last fork. The result equals an unbroken run when the actors are deterministic.
- **Fork:** `from: { replay, turn: 12 }` shares the first 12 turns. Give it another actor to change one decision maker, `change` to change the world, or another `seed` to change the luck. After such a fork, the replay's own `seed` is still the first one, and passing it changes the luck back. The replay lists its forks and carries the shared turns, so it still verifies alone.
- **Memory:** `turn.past` holds what this actor saw and did before, and is rebuilt after a fork. A model's hidden session is not restored; an actor that keeps other memory must rebuild it from `past`.

`renderWorldReplay` returns one offline page with the drawn state, a slider, who did what, what was refused, the outcome and the assumptions. It refuses every replay that `verifyWorldReplay` refuses. Refused moves and failures change no state, so both take them as recorded.

By default the page is made to be shared:

- It leaves out what each actor saw.
- Actions and states are redacted before anything is phrased or drawn. In the copy of the state that `draw` gets, a dot stands for each private character, so the layout stays true.
- A drawing is left out, and the page says so, when it cannot be cleared or could be false. That is so when a key or a number had to be hidden, such as a number under `team_id` or `mobile`, or when the picture of the copy differs from the true one in more than the dots in its visible words, for instance because a private text is a colour, or a colour was looked up by one. A style sheet that looks private costs the drawing too, since it cannot be changed.
- Everything under a key such as `password`, `credentials` or `shipping_address` is private, however deep. An object or list under a credential goes whole, names in it included, and so does one under a name that ends in `tokens` unless it holds counts. Under a key named `token`, the place of a piece stays: numbers under `x`, `y`, `z`, `q`, `r`, `row`, `col` or `column`. Under any other name that ends in `token`, name the key `piece` instead. Numbers in a group under `email` stay too, since it may be a channel; its texts are private. A number directly under a key named `email` costs the drawing; name the key `email_channel`, or nest the numbers. Keys below an address or a phone field are hidden when they hold a digit, as in `requests_by_ip: { '203.0.113.7': 12 }`, but not a numbered word such as `line1`. That costs the drawing too. A list under an identifier such as `user_id` gets one pseudonym per entry. An object or a number under an actor's name is about that person, whatever the name.
- What a drawing still shows is read again across its lines, cells and successive frames, and the words that together hold a private value are replaced. Three uneven figures in a row, such as 120, 340 and 1200, look like a phone number and are replaced too; a unit beside each prevents it.
- A value one actor tells in consecutive messages is removed from all of them. With another message in between it is not found, and neither is one told in messages of whole numbers only, or one digit at a time. Three whole numbers written as texts in one action, such as `{ from: '120', to: '340', max: '1200' }`, look like a phone number: they are removed there and hidden in every state. Numbers stay, so write them as numbers.
- It finds what [`redactForPage`](redaction.md#a-page-for-other-people) finds: credentials, email addresses, card, social security and phone numbers, local paths, and the names of this machine and its user where they stand for it. It finds no other names, and an actor's name stays. In the title, the assumptions and the log one path has one number; a path that only the drawing shows has none. A text that holds a credential goes whole, and the page says how many did.
- `draw` receives all other state, so do not draw what a reader may not know, and draw nothing but the state you are given: a `draw` that keeps drawings from an earlier call can show what is hidden here.

`private: true` leaves everything in, for your own copy.

### Compare ways of playing

Make each way an arm of `runArms`, with one task per world seed, and keep the run so far with `ctx.checkpoint(replay)` from `onTurn`. A judge then reads the replay afterwards, and `decidePairedPromotion` compares the arms on the same seeds. See [retained work](retained-work.md) and [`examples/_shared/world-comparison.ts`](../examples/_shared/world-comparison.ts). That example lists the seeds an arm broke off on and gives no verdict while any are missing. The seed is the independent unit: a continuous outcome needs 20 of them, and more turns do not make up for fewer seeds.

Two worlds are built this way: a [bathhouse](../examples/world-bathhouse/) that fills by word of mouth, and [three queues](../examples/world-queue/) run by one lead, a manager or peers.

A score inside a world is a fact about that world. Say in `assumptions` what it was fitted to, and check it against measurements it has not seen before reading a decision off it.

## One agent, a budget and a clock

`runWorldEpisode` plays one agent through a multi-day scenario to compare policies under delay, noise, and approval constraints.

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

A scenario claims to reward some behavior. Prove it with scripted policies first. `compareWorldPolicies()` runs every policy on every seed and tests each contrast on the per-seed differences.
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

### Moving off `compareWorldPolicies`

`beyondNoise` asks for a win on every seed by twice the seed noise. That is a check that a scenario ranks scripted policies as designed, not a test of a difference. To compare agents, make each policy an arm of `runArms` whose `run` calls `runWorldEpisode`, one task per seed, and read `decidePairedPromotion` on `episode.end.value`. A run then keeps its episodes, resumes after a kill and can be judged again without rerunning an agent.
