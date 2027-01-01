# Does direction, or reuse, make better work?

Two small experiments that end in a ballot a person answers. Both keep one maker fixed and change one thing around it. No model runs until you name one.

```sh
pnpm exec tsx examples/creative-direction/index.ts       # five kinds of direction
pnpm exec tsx examples/creative-direction/population.ts  # four ways to reuse earlier work
```

Each prints the commands that turn its works into ballots, one for each arm against the baseline. **Give a reader the ballots of one arm only.** The baseline's work is in the ballot of every arm, so a reader who sees two arms can recognise it and know which side it is. One ballot of all arms has the same fault. Open `review/index.html` in that folder, vote, and pass the saved `votes.json` to the same command with another new folder. [Blind pairs](../../docs/blind-pairs.md) explains the page and how to read the votes.

Set `MAKER_COMMAND` to a command that reads a prompt on stdin and writes the work to stdout. Without it a synthetic stand-in writes labelled lines, which show how the experiment runs and nothing about direction. **No result of either experiment is published here.**

## Five kinds of direction

| Arm | What the maker is told |
|---|---|
| `direct`, the baseline | A person's brief, and nobody directs |
| `rewritten` | The brief after an agent rewrote it |
| `human-pack` | The brief and references a person chose |
| `agent-pack` | The brief and references an agent found |
| `director` | The brief, then one remark on the concept and one on the first build |

Each step is a fresh command. In every arm the maker gets the whole record: the brief, every earlier piece of work and every remark. The director gets the same record before each remark, so it knows the concept and its own earlier remark. This tests written direction. A maker that keeps one session may behave differently.

The concept, the first build and the final piece are checkpoints. For each arm one ballot asks which idea a reader would build, another which finished piece they would put up. An arm that wins the first and not the second chose well and built badly.

`director` speaks only after the concept, so its ideas differ from the baseline's by chance alone. Read that ballot as a measure of chance. The synthetic maker repeats itself exactly, so there it has nothing to compare.

The arms with more calls spend more. Before you read a difference as the effect of direction, give the baseline the same budget, for example by letting it make several pieces and submit one. Declare it with `budget` in [runArms](../../docs/retained-work.md).

## Four ways to reuse earlier work

| Arm | What a member may start from |
|---|---|
| `fresh`, the baseline | Nothing |
| `free-reuse` | Any work of the generation before |
| `curated-reuse` | The one an editor picked |
| `outside-exemplars` | Strong work made elsewhere |

Every generation is a checkpoint. A population is one observation: its works descend from each other, so four works from one population are not four answers. Use more themes to learn more, not more members.

The printed word overlap, like any embedding distance, is a diagnostic. It can show a population growing alike. Only readers can say whether that made it worse. A ballot shows one work drawn from each final population, so it asks about a typical work; a policy that yields one great piece among dull ones needs a second ballot on the best of each.

`curated-reuse` is only as good as its editor. Test the editor against people first, with `contrastAgreement`.
