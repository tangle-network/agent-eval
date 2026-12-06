# Plants: does the grader catch a wrong answer?

A plant is a deliberately wrong item used to measure whether a grader (or judge) catches the defect.
Three calls own the surface: `definePlant`, `seedPlants`, and `catchRate`.

```ts
import { catchRate, definePlant, seedPlants } from '@tangle-network/agent-eval/meta-eval'

const plants = [
  definePlant({
    id: 'plant-throughput',
    kind: 'wrong-value',
    item: { itemId: 'claim-118', humanScore: 0 },
    expectedVerdict: 'reject',
  }),
]

const { items, manifest } = seedPlants(dataset, plants, { seed: 7, acceptThreshold: 0.5 })

// Publish manifest.seal now. Keep `manifest` itself out of the graded workspace.
const results = await grade(items.map((item) => item.itemId))

const report = catchRate(results, manifest)
```

```ts
import { catchRate, definePlant, seedPlants } from '@tangle-network/agent-eval/meta-eval'

const plants = [
  definePlant({
    id: 'plant-throughput',
    kind: 'wrong-value',
    item: { itemId: 'claim-118', humanScore: 0 },
    expectedVerdict: 'reject',
  }),
]

const { items, manifest } = seedPlants(dataset, plants, { seed: 7, acceptThreshold: 0.5 })

// Publish manifest.seal now. Keep `manifest` itself out of the graded workspace.
const results = await grade(items.map((item) => item.itemId))

const report = catchRate(results, manifest)
```

`report` is a `CatchRateReport`:

| Field | Meaning |
| --- | --- |
| `status` | `evaluated`, `incomplete`, or `not_evaluated`. Only `evaluated` carries a rate. |
| `reason` | Why the status is not `evaluated`. Absent when it is. |
| `seeded` / `caught` / `missed` | Plants armed, graded as the seed demands, and graded against it. |
| `indecisive` | The grader answered and declined to decide. Counted apart, in neither side of `rate`. |
| `rate` | `caught / (caught + missed)`, or `null`. |
| `byKind` | The same counts per plant kind. A kind nobody seeded is absent, never zero. |
| `missedIds` | Every plant id the grader got wrong, by name. |
| `missingIds` | Every plant id with no result at all. |
| `unseeded` | How the same grader treated the rest of the set. |

## Authoring the wrong item

`definePlant` takes an item that is already wrong.
It never derives a wrong item from a right one, so every caller used to hand-roll the perturbation.
That is where the measurement breaks quietly.

`plantByPerturbation` is the authoring step.
Give it a claim a grader **verified** and it alters exactly one load-bearing value in the claim's evidence, so the grader is asked a question it must fail.

```ts
import { catchRate, plantByPerturbation, seedPlants } from '@tangle-network/agent-eval/meta-eval'

const derived = plantByPerturbation({
  id: 'plant-throughput',
  itemId: 'claim-118-plant',
  evidence: { check: 'test "$rows" -ge 100', expect: 'rows=42' },
})

// derived.plant     — a `wrong-value` plant the grader owes a `reject`
// derived.evidence  — { check: 'test "$rows" -ge 100', expect: 'rows=43' }
// derived.field     — 'expect'
// derived.how       — 'number-off-by-one'
// derived.original  — '42'
// derived.perturbed — '43'

const { items, manifest } = seedPlants(dataset, [derived.plant], { seed: 7 })
```

Write `derived.evidence` into the item the grader is handed; `derived.plant` goes into the manifest and nowhere the grader can read.
`humanScore` defaults to 0 and must sit below the run's accept threshold, or `definePlant` refuses the record.
The call returns `null` when nothing in the evidence can be perturbed — a claim with no executable evidence cannot be made wrong in a way a grader could execute, and seeding it would measure prose.

`perturbEvidence` is the same rule without the plant record, for callers that already own their item type.

### One value changes, and which one is a safety order

A perturbation that moves two values does not name the defect it seeded, so exactly one changes or the call returns `null`.
The order below is the order of preference, and it is ranked by how likely the change is to keep the check **executing**.

| Rank | Change | Why it sits here |
| --- | --- | --- |
| 1 | The last standalone number in `expect` | It falsifies the claim while the command runs exactly as it did. |
| 2 | A flipped comparison in `check` | It inverts a test that was passing. |
| 3 | The last standalone number in `check` | Last: a number in a command can name an input — a port, a width, a version — rather than a threshold, and renaming an input breaks execution, not the claim. |

The **last** match is taken because a measured value trails its label (`count=42`, `n>=5 OK cells=8`), and because the choice must be deterministic: the same claim has to yield the same plant, or two runs of the authoring step seed two different answer keys for one item.

```ts
import { catchRate, plantByPerturbation, seedPlants } from '@tangle-network/agent-eval/meta-eval'

const derived = plantByPerturbation({
  id: 'plant-throughput',
  itemId: 'claim-118-plant',
  evidence: { check: 'test "$rows" -ge 100', expect: 'rows=42' },
})

// derived.plant     — a `wrong-value` plant the grader owes a `reject`
// derived.evidence  — { check: 'test "$rows" -ge 100', expect: 'rows=43' }
// derived.field     — 'expect'
// derived.how       — 'number-off-by-one'
// derived.original  — '42'
// derived.perturbed — '43'

const { items, manifest } = seedPlants(dataset, [derived.plant], { seed: 7 })
```

## Reading catch rate and related refusals

`catchRate` composes with `auditEvaluator`. Plants refuse when the item is not load-bearing, the human score is not below the accept threshold, or the grader cannot see the planted evidence. Blindness has two halves: the grader must not see that an item is planted, and the catch-rate report must not credit incomplete evaluations as catches. `byKind` is absent when unused—never reported as zero. Related: [outcome validity](./outcome-validity.md), evaluator admission, and judge calibration docs under `docs/`.
