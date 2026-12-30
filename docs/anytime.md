# What each arm had to show, and when

A final score hides how a team got there: what it had after a minute, which run died with a good draft, which team never formed. `analyzeAnytime` reads a [`runArms`](./retained-work.md) run and gives, for every arm, what it had submitted by every amount it had spent, and one verdict at the budget declared before the run.

```sh
agent-eval anytime /data/runs/essay-2 --out page.html --data page.json
```

```ts
import { analyzeAnytime, renderAnytimePage } from '@tangle-network/agent-eval/reporting'

const analysis = analyzeAnytime({ runDir: '/data/runs/essay-2' })
writeFileSync('page.html', renderAnytimePage(analysis))
```

It works on a run that is still going, was killed or has not been judged yet. The page is one file without scripts or network calls: every run from its start to its end, and a link from every dot to the exact version behind it, with its score, the judge's reason, its spend and its trace id. The page and the data leave out credentials, personal data and local paths unless you ask for `--private`. A path counts as local under the usual roots (`/home`, `/Users`, `/workspace`, `/tmp`, `/mnt` and the like, or a Windows drive) and under the roots of the run, home and working directories. Any other absolute path stays, because nothing tells it from a route such as `/api/users`. The work itself stays too, so read both before you publish.

[Compare organizations](../examples/compare-organizations/) runs five arms on this machine. Its workers are a small search program, so it shows the page and not how agents compare.

## Submitted, not best

The comparison reads the latest version an arm had **submitted** by the budget. The best score seen so far is drawn as a thin line and decides nothing: a judge is noisy, so an arm that makes twenty versions gets twenty draws and a better best without being better. The number of versions looked at stands beside it.

Longer runs, larger teams and finished statuses earn nothing by themselves. The same work at the same budget gets the same reading.

## When a run has no reading

| Reason | Meaning |
|---|---|
| `nothing-submitted` | it had offered no work by then, or ever |
| `unscored` | the work it had offered has no independent score, or it returned work that could not be retained |
| `stopped-early` | a service failed, or the process was killed, before it had spent that much |
| `spend-unknown` | some work cannot be placed: its spend was unknown and could fall on either side |
| `no-attempt` | it was assigned and never started |

An assigned run never leaves the count. A mean covers the runs that have a reading, and `bounds` gives the mean if every other run had scored the lowest or the highest. A run that finished keeps its last submission at larger budgets. A failed dispatch counts as the service's fault unless `failure` says it was the agent's; an agent's failure keeps the work it had submitted.

Spend is known when each model call goes through `ctx.cost`, or when the arm passes its own `meter` to `ctx.checkpoint`. An arm that uses only a meter should return its last checkpoint: other returned work has no known spend. Elapsed time is always known.

## The verdict

`better` needs the paired interval over independent units to clear `margin`, and to clear it again with every missing run counted against the candidate. `worse` is the mirror image. Everything else is `not-shown`, with the reason in `why`. Repetitions are averaged inside a unit before units are compared, and several candidates share the error rate.

- A score between 0 and 1 needs at least 20 independent units. Two tasks repeated fifty times are still two units.
- Only the budget and axis declared in `runArms` get a verdict. Any other axis is a description chosen after the fact, and says so.
- `target` counts the runs whose final submission reached a score, and divides everything the arm spent, failures and earlier attempts included, by them. One unknown spend makes that unknown.

`why` gives the interval with its level: four candidates share a 95% decision, so each interval is at 98.75%.

## What the run cannot show

`notShown` lists it in words, and the page prints it right under the verdict. Show it wherever you show the numbers. When no run recorded a model call, by receipt or by meter, it says that nothing here compares models or agents.

Only you know the rest: a program that stands in for an agent, tasks from one generator, members that take turns. State it in `limits`, or with `--limit` on the command line, and it leads the list.

## Events and teams

An arm can mark what happened between versions with a span, and the page draws it on the elapsed-time view:

```ts
ctx.trace.span('mark.handoff', { label: 'to the editor', member: 'writer' }).end()
```

Marks come from the default trace writer, and a killed process loses those it had not flushed.

`formation` says for each attempt whether the declared team came to exist. Runs where it did not stay in every average; how often each arm formed is reported beside its score.

## Several judges

With one judge, a version's value is that judge's composite. With more, `value` says which one counts or how they combine, and `--judge <name>` picks one. When a judge has scored under two versions, name the one to read in `judges`, or `--judge <name>@<version>`: scores of different versions are never mixed.
