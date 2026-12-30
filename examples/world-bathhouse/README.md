# A bathhouse that fills by word of mouth

Sixteen people live in a small town. Three have heard of the bathhouse. The rest hear of it only if a guest writes to them, and a letter can be late or lost.
Inside, four pools have too few places, everyone in a room hears what is said there, and guests remember what an evening was like.
One boiler fails on a day drawn from the seed, and the board at the door does not say so.

No arrival is scripted: a guest who has not heard of the place is never asked anything.

```sh
OUT_DIR=/tmp/bathhouse pnpm tsx examples/world-bathhouse/index.ts
open /tmp/bathhouse/replay.html
```

The script does three things:

1. It compares guests who go by memory and talk (`remembering`) with guests of the same tastes who trust the board and tell nobody (`forgetful`), on the same seeds.
2. It writes `replay.html`, one run to watch.
3. It forks that run at the evening after the boiler fails, mends the boiler, and lets the same guests go on in `mended.html`.

## Guests played by a model

| Variable | Default | Purpose |
|---|---|---|
| `LLM_BASE_URL` | none | OpenAI-compatible endpoint, up to its API prefix. Setting it with `AGENT_MODEL` turns this on. |
| `LLM_API_KEY` | required with the endpoint | Key for that endpoint. |
| `AGENT_MODEL` | required with the endpoint | Model that plays every guest. |
| `MODEL_SEEDS` | `2` | Worlds to play. |
| `SEEDS` | `24` | Worlds for the scripted comparison. |
| `OUT_DIR` | a new temporary directory | Where the runs and pages go. |

A model plays a smaller town: six guests for four days, up to three calls per turn.
Each guest gets its own view and its own past, in words. Two seeds are too few for a verdict, and the script says so.

## What it measures

`invitedFromMemory` is the share of first visits, among those a letter led to, whose writer had been there before. `distinctEvenings` is the share of evenings that differ in the pools visited. `meanPleasure` is this model's own number.

None of these say whether the place is fun or whether the guests seem alive. That needs people to watch the replays.

| File | Holds |
|---|---|
| [`model.ts`](./model.ts) | The rules and the state |
| [`guests.ts`](./guests.ts) | Two scripts and the model-backed guest |
| [`draw.ts`](./draw.ts) | The floor plan, drawn from the same state |

See [several actors in one world](../../docs/world.md#several-actors-in-one-world).
