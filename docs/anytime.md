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

It works on a run that is still going, was killed or has not been judged yet. The page is one file without scripts or network calls: every run from its start to its end, and a link from every dot to the exact version behind it, with its score, the judge's reason, its spend and its trace id. The page and the data leave out credentials, personal data and local paths, and the names of the machine that made them where they stand for the machine or an account, unless you ask for `--private`. A user name in plain prose stays, and so does one that is a whole text by itself. [What that covers and what it misses](./redaction.md#a-page-for-other-people). The names of another machine the run was on are not known to it. The work itself stays, so read both files before you publish.

Size is a limit: 1,200 runs made a 21 MB page on an earlier version. Analysing 4,800 runs with five versions each takes about 4 seconds of processor time, but the shared page for them did not finish within a minute, and it would pass the longest string Node can hold. Without `--out` and `--data` the command prints the numbers and makes no page.

[Compare organizations](../examples/compare-organizations/) runs five arms on this machine. Its workers are a small search program, so it shows the page and not how agents compare.

## Submitted, not best

The comparison reads the latest version an arm had **submitted** by the budget. The best score seen so far is drawn as a thin line and decides nothing: a judge is noisy, so an arm that makes twenty versions gets twenty draws and a better best without being better. The number of versions looked at stands beside it.

## What a point on the axis is

Everything the arm had spent on that task by then, once each: every attempt, a restart's earlier ones included, every call paid through `ctx.cost` on any channel, and every member. So a run that is retried does not get a fresh budget, and work handed in after the budget was spent has no part in the verdict. Judges are paid on a ledger of their own; the page names their cost and charges no arm for it.

Spend is known when each call goes through `ctx.cost`, or when the arm passes its own `meter` to `ctx.checkpoint`. When the spend of a version cannot be known, it has no place on the axis, the run has no reading there, and `notShown` says why. That happens when

- a call was still open and no meter covered it;
- a meter did not say `covers: 'attempt'`. One session's reading and a whole team's look alike, so it has to say that it adds up every member and call. That makes a team whose members work at the same time comparable;
- an earlier attempt spent an unknown amount. A killed attempt's tokens are known once its interrupted calls are [reconciled](./retained-work.md#after-a-kill-during-a-paid-call); its time never is.

An attempt that ended with no work and no call in the run's ledger counts as zero, if every attempt of that arm that had work to show did pay through the ledger. An arm that pays elsewhere gets no such zero.

Whether a meter reads what it says cannot be checked, so `notShown` names each arm that rests on one.

A meter that cannot give the spend still counts as a lower bound. When it read more than the receipts of that moment while no paid call was open, or more than the final ones, work was paid outside the ledger and nobody knows how much, so no version of that attempt, the returned one included, has a place on the axis. `notShown` names the arm, since its other runs may have cost more too. Later receipts do not repair that. When only the dollars are above, by half a cent or more, only the dollars are unknown. Readings of two meters are not added, nor is what a meter had read before it fell; `notShown` says where that happened, in any attempt. A meter that goes on from an earlier attempt has to say `resumed: true`, or its reading counts against the new attempt alone. Pass a `meter` whenever the agent runs on a subscription and only a critic goes through `ctx.cost`.

Work paid outside `ctx.cost` and outside the meter stays invisible. `runArms` cannot see it, so an arm that does this looks cheaper than it was. An arm that uses only a meter should return its last checkpoint: other returned work has no known spend.

## Submitted, or nothing

Longer runs, larger teams and finished statuses earn nothing by themselves. The same work at the same budget gets the same reading. A run known to have handed in nothing by the budget scores the lowest value of `scoreRange`, in the mean and in the verdict, and is counted beside both. When it handed something in after the budget, the verdict says on how many runs and at what spend: an arm that needs a little more than the budget is not an arm that has nothing.

## When a run has no reading

| Reason | Meaning |
|---|---|
| `unscored` | the work it had offered has no independent score, or it returned work that could not be retained |
| `restarted` | it was started again, and its last attempt had handed in nothing yet; what an earlier attempt had is not counted |
| `stopped-early` | a service failed, or the process was killed, before it had spent that much |
| `spend-unknown` | some work cannot be placed: its spend was unknown and could fall on either side |
| `no-attempt` | it was assigned and never started |

An assigned run never leaves the count. A mean covers the runs that have a reading, and `bounds` gives the mean if every other run had scored the lowest or the highest. A run that finished keeps its last submission at larger budgets. A failed dispatch counts as the service's fault unless `failure` says it was the agent's; an agent's failure keeps the work it had submitted.

## The verdict

`better` needs the paired interval over independent units to clear `margin`, and to clear it again with every missing run counted against the candidate. `worse` is the mirror image. Everything else is `not-shown`, with the reason in `why`. Repetitions are averaged inside a unit before units are compared, and several candidates share the error rate.

- A score between 0 and 1 needs at least 20 independent units. Two tasks repeated fifty times are still two units.
- Only the budget and axis declared in `runArms` get a verdict. Any other axis is a description chosen after the fact, and says so.
- `target` counts the runs whose final submission reached a score, and divides everything the arm spent, failures and earlier attempts included, by them. One unknown spend makes that unknown.

`why` gives the interval with its level: four candidates share a 95% decision, so each interval is at 98.75%. Two intervals must clear `margin`, a bootstrap and Student's t, and `interval` is the wider of the two on each side. The bootstrap alone, in `observed`, is too narrow at 20 to 24 units.

Beside each verdict the page shows what the compared work had cost on every known axis, what the arm spent in all, how many runs passed the cap, and which judge, `margin`, `confidence` and `failure` rule decided. Only the budget is declared before the run. The rest is chosen when you read the scores, so say so if you tried more than one.

### It is about the average

An arm can gain a little on most tasks, fail badly on a few, and still be `better`. With 20 units, a candidate that collapses on 10% of tasks shows no collapse at all in 12% of samples (0.9 to the 20th), and nothing in such a sample can warn the test. If its true mean is no better, `better` is then false about 12% of the time against a nominal 2.5%, and about 8% with 24 units.

`worse` has the mirror image: an arm that loses a little on most tasks and wins big on a few is falsely `worse` as often, when the sample holds none of its wins.

`losses` gives the units lost, the three worst, and how many lost, or gained (`soared`), a quarter of the score range or more. The page prints them beside the verdict, and every `better` and `worse` carries a line in `notShown` about them. If a rare collapse matters to you, run enough units to see one: 59 units show a collapse on 5% of tasks with 95% chance.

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

With one judge, a version's value is that judge's composite. With more, `value` says which one counts or how they combine, and `--judge <name>` picks one. The page names the judges that decided, and `notShown` names those that scored the run without counting. When a judge has scored under two versions, name the one to read in `judges`, or `--judge <name>@<version>`: scores of different versions are never mixed.
