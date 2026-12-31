# Blind comparison of retained work

Show people two works and one question, without saying where either came from, and read an automated judge against what they answer. No model, network or server is involved.

```sh
agent-eval blind-pairs manifest.json first                              # makes the ballot
agent-eval blind-pairs manifest.json read ana.json ben.json judge.json  # reads the votes
```

The first command writes `first/review/index.html`. Open it, vote and save. Run the command again with the vote files and a new folder. The code is [blind-pairs.ts](../src/blind-pairs.ts).

## The manifest

```json
{
  "seed": "<output of uuidgen>",
  "repeat": 0.25,
  "scenarios": [
    {"id":"first", "png":"one.png", "sha256":"<64 hex digits>", "family":"pickup", "source":"revision 1"},
    {"id":"second", "png":"two.png", "sha256":"<64 hex digits>", "family":"pickup", "source":"revision 2", "costUsd":0.12}
  ],
  "pairs": [["first","second","Which screen makes pickup easier?"]]
}
```

- `seed` is private and random, such as the output of `uuidgen`. Ballot IDs are drawn from it, so a reader who guesses it can tell which side is which. It is stored in the manifest and nowhere else: keep that file, since the second command needs the same seed.
- A work is a `png` or a `file` ending in .txt, .md or .json. Capture HTML as a PNG. Paths are relative to the working directory, and digests are the original files' lowercase SHA-256 values.
- `family` names the task or idea a work belongs to. Families are what you have many of: ten pairs on one brief are one observation. Works compared with each other are joined into one family. Works without a `family` count as one observation together, and the command says how many there are. You can add families later: the ballot and its votes stay valid.
- `repeat` is the share of pairs asked again at the end with their sides exchanged. Without it you cannot tell a judge that reads from one that picks the left side.
- `costUsd` is an actual charge. Null means unknown.
- The third field of a pair is the question. Readers see it, so leave names out. Choose the pairs before you read any score.

From a [`runArms`](./retained-work.md) run, `ballotFromRun` writes the manifest: what one arm submitted last against the baseline, for every task, under a new random seed. `arm` names that arm, and a run with several refuses to choose for you. `label` compares an earlier version instead, such as the concept before it was built.

```ts
import { ballotFromRun } from '@tangle-network/agent-eval/meta-eval'

const { manifestPath, unavailable } = ballotFromRun({
  runDir, arm: 'director', outDir: 'private/manifest', repeat: 0.25,
  question: (taskId) => `${briefs[taskId]}\nWhich would you keep reading?`,
  view: (work) => (work as { text: string }).text, // or { png, sha256 } of a retained picture
})
```

**A ballot of several arms is not fully blind.** `arm: ['director', 'rewritten']` is accepted, but the baseline's work then returns once per arm for every task, and every other work appears in one pair. A reader who recognises the returning work knows which side is the baseline. Random sides and masked files do not hide that. The ballots of two arms tell the same reader the same thing, so give each reader one arm. The command prints `not fully blind` for any ballot in which some works meet more partners than others. Repeat that remark wherever you report its votes.

A work that cannot be shown keeps its pair in `evidence.json` with `ready: false` and its `problem`: a missing file, a missing or wrong digest, an unsupported format, or an arm whose attempt failed. A draft such an arm submitted before it failed is not shown as its final piece; ask about it with `label`. `source` in `evidence.json` says how each attempt `ended`. Two works with the same content are listed the same way, since there is nothing to choose. Read those before the votes. An arm that often leaves nothing has lost pairs nobody could vote on.

## What readers get

Give readers the **review/** folder and nothing else. The manifest and `evidence.json` record which side was which, so keep them private.

| Key | Answer |
|---|---|
| A, B | that work is better |
| T | tie |
| G, N | both good, neither |
| U | unsure |
| R | write a reason, which is optional. Straight after an answer it keeps that pair open |
| Z, then Space | see one work large, and exchange it for the other in place |
| ← → | go back, skip |

The page keeps its place in the browser, apart for every reader and every ballot. On the last screen the reader adds a name or initials and saves `votes.json`. It sends nothing, and its content policy refuses any address outside its folder. Text is shown as text, so markup in a work does not run.

Copies leave out PNG text chunks, EXIF, timestamps and the front matter a .md or .txt work opens with: a block between `---` and `---` or `...` that starts with a key or a comment. A text that opens with a rule stays whole, unless its next line reads as `key: value`. They keep pixels, color profiles and words, which can still name a source. Look through a ballot for logos, signatures and bylines before you send it. The seed, the source IDs and the digests fix the draw. Changing any of them, or a question, gives new ballot IDs and old votes are refused.

Every reader sees the same sides, so two people who both favour the left side would seem to agree. Read `people.choseFirst` before `people.betweenPeople`: far from 0.5, the agreement may be habit.

Several people can vote in one browser, also in two tabs at once. The page asks who is voting before it shows any earlier pick. One reader may use two tabs: open the second after the first vote and choose **Continue**. Both then add to the same votes, and the last pick for a pair counts, with the reason on that tab's screen. A tab shows what the other one added when you move to another pair. Whoever starts as a new reader in both tabs gets two sets of votes and two files. The command refuses two files with one name and does not join them, since two people can share a name.

## Votes

```json
{"kind":"human","reader":"ana","votes":[{"ballot":"<id from ballot.json>","pick":"A","reason":"It starts with the hour."}]}
```

Pass any number of files, one per reader. For an automated reading use `kind: "judge"`, name its exact revision as the `reader` and add `pA`, the probability it gave A. It reads the same folder through `ballot.json`. Omit a pair nobody read. Never label a machine's ranking as a person's.

`votesToOutcomes` turns one person's file into rows for an [outcome store](./outcome-validity.md), one per vote. The metric is `prefersA/<reader>`, so a study names the person it is about. `contrastsFromBallot` gives one person's votes as [contrasts](./contrasts.md), to test a judge or teach a rubric. Both refuse a judge's votes.

## Reading a judge against people

`evidence.json` holds `agreement`, computed by `contrastAgreement`. People are never averaged into one answer.

| Field | Says |
|---|---|
| `people.betweenPeople` | how often two people took the same side, with an interval over families. **This is the bar for a judge, not 100%** |
| `people.choseFirst` | how often people took the side shown first; 0.5 is clean |
| `people.withinPerson` | how often a person gave the same answer when asked again |
| `judges[x].accuracy` | agreement where both took a side, with an interval over families. A judge that takes the person's side in one order and not in the other agrees by half |
| `judges[x].byReader` | the same against each person: a judge can share one person's taste and not another's |
| `judges[x].answered` | how often it took a side at all |
| `judges[x].said` | what it answered for each kind of answer a person gave. `said.neither.side` counts the pairs a person called poor on both sides where the judge still took one. The command prints these counts for every answer without a side |
| `judges[x].choseFirst.judge`, `sameBothOrders` | position habit: 0.5 and 1 are clean |
| `judges[x].choseLonger` | length habit, beside how often people chose the longer text |
| `judges[x].brier` | error of its stated probabilities; 0.25 is a coin |

Null means not measured. `betweenPeople` is null for one person, since one person's agreement with nobody is not 1.

A judge whose agreement matches `betweenPeople` is about as close to these people as they are to each other, on these families. That does not show it can choose for someone else, in another genre, or that work improved by following it would please anyone. With few families the interval is wide, and it is meant to be.

To test a judge you can call, read each contrast in both orders and pass the readings on:

```ts
const contrasts = contrastsFromBallot('read/evidence.json', 'ana')
const { scenarios } = contrastCases(contrasts, { seed: 'draw-2' })
// run a campaign over `scenarios` with readBothOrders, then for each cell:
contrastAgreement({ contrasts, readings: [{ contrastId, reader: 'judge@3f2c', shownAsA: scenario.A, reading }] })
```

`shownAsA` is required because `contrastCases` draws the sides again.

[Creative direction](../examples/creative-direction/) is a complete example: five kinds of direction for one maker, and four ways a population can reuse its own work.
