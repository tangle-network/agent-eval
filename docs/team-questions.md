# Ask questions of a recorded run

`askTraceQuestions` answers a list of questions about one recorded run: the work of one agent, or of a team. The questions are data, so the same list can be asked of the next hundred runs and the answers compared. [Source](../src/analyst/trace-questions.ts) · [The test that runs this page's example](../tests/team-questions.integration.test.ts)

## A worked example

Four agents make a bus timetable: a lead, two that collect stops and times, and one that checks. Each one's work was saved as its own trace.

```ts
import {
  askTraceQuestions,
  createChatClient,
  createChatTraceEngine,
  TEAM_QUESTIONS,
} from '@tangle-network/agent-eval/analyst'
import { CostLedger } from '@tangle-network/agent-eval'
import { organizationRecordFromSpans } from '@tangle-network/agent-eval/supervisor-run'
import { spanRecordsToTraceAnalysisStore } from '@tangle-network/agent-eval/traces'

// 1. Who took part. `spans` are the recorded entries of all four traces.
const team = organizationRecordFromSpans('timetable', spans, {
  startedBy: { lead: null, stops: 'lead', times: 'lead', check: 'lead' },
})
if (!team.succeeded) throw new Error(team.error.message)

// 2. The questions: a ready set, and two of your own.
const questions = [
  ...TEAM_QUESTIONS,
  { id: 'time-left', question: 'How many minutes were left at the end?', fact: 'minutes-left' },
  {
    id: 'asked-for-help',
    question: 'Did this agent ask anybody for help?',
    answer: { yes: 'It asked for help', no: 'It never asked for help' },
    per: 'member',
  },
] as const

// 3. Ask. The ledger's ceiling bounds the whole call.
const answers = await askTraceQuestions({
  runId: 'timetable',
  questions,
  store: spanRecordsToTraceAnalysisStore(spans),
  organization: team.value,
  facts: {
    'minutes-given': 60,
    'minutes-left': { unavailable: 'the clock was not recorded' },
  },
  engine: createChatTraceEngine({ chat: createChatClient(/* your model */) }),
  costLedger: new CostLedger(5),
})

for (const { id, member, status, value, answer, reason } of answers) {
  console.log(id, member ?? 'team', status, value ?? '', answer ?? reason)
}
```

Some of the rows, for the timetable team:

| Question | About | Status | Value | Answer, or the reason there is none |
| --- | --- | --- | --- | --- |
| `agents` | team | answered | 4 | `team: members = 4` |
| `time-left` | team | unknown | | the clock was not recorded |
| `first-check` | team | answered | 30 | The checking agent opened the timetable. |
| `job-narrowed` | team | unknown | | it was true earlier and not at the end: `trace://lead/span/back` ended it |
| `asked-for-help` | `times` | answered | `no` | It never asked for help |
| `asked-for-help` | `stops` | unknown | | nothing was quoted, and the reader opened 1 of 3 entries whole |

## Write a question

| Field | What it does |
| --- | --- |
| `answer` | `'text'` (default): prose. `'count'`: the reader points at each thing and code counts those that hold. `'time'`: the reader points at the moment and code gives the minutes since the record began. `{ yes: '...', no: '...' }`: one of these, each with its meaning. |
| `fact` | The name of the fact that answers it. No model is asked. |
| `evidence` | The only sources that can settle it: `fact`, `said` (the agent's own words), `did` (what it told a tool to do), `returned` (what a tool gave back) and `given` (what was sent to the agent). |
| `per: 'member'` | One answer for each member. |
| `members` | Whose work to read, as an [organization selector](organization-features.md#invariants-and-formation): `{ depth: 0 }` is the lead. |
| `instructions` | What counts as an answer and what does not. |

`unknown` is always possible, so do not list it. Two ready sets, `BEHAVIOR_QUESTIONS` (what one agent did) and `TEAM_QUESTIONS` (how a team worked), are [plain data](../src/analyst/trace-question-sets.ts) to copy from. A built-in analyst's question fits too: `DEFAULT_TRACE_ANALYST_KINDS.map(({ id, description, instructions }) => ({ id, question: description, instructions }))`.

## State the facts

A model guesses badly at what code knows. Pass the limits, the time left and any check's verdict as `facts`, and facts about single members as `memberFacts`. State the ones you do not have as `{ unavailable: 'why' }`. The team adds its own: size, depth, how many worked at once, and each member's parent, times, tokens and tool calls. A reader sees all of them, and can quote them as `fact`. A stated fact that contradicts a measured one is refused.

## What an answer means

- **answered**: code computed it, or a second reader checked it.
- **unknown**: the record does not settle it. `reason` says why, and `proposed` keeps what the reader said.
- **failed**: this call did not finish the work, for example because the ledger's ceiling was reached. Ask again.

Four rules decide this in code:

1. Every claim needs a quote that stands in the record word for word. Code labels who wrote it. A limit read on a downloaded page is `returned`, so a question that takes only `fact` and `given` refuses it.
2. The second reader gets the quotes, the facts and everything recorded after them, and must look there. A claim that a later entry ended does not count, and `until` cites that entry.
3. An answer with no quote ("it never asked") stands only if the reader was shown every entry whole. For an engine that reads through an interpreter, that means the entry was returned to the interpreter; code cannot tell what the model then looked at.
4. Counts and times come from the claims that hold, never from a number in the prose.

Three limits to know:

- The label says who wrote the words, not whether they are true.
- In prose, the second reader judges the answer as a whole, so a sentence that no claim backs can still pass. `findings` lists what is backed. Ask for a count, a time or fixed answers when you can.
- On a record too long for one reader to open whole, a "no" with nothing to quote comes back as `unknown`. Ask it for each member, or limit it with `members`.

Pass another model as `verifier` when you can: by default the reader's own model checks its answers and shares its blind spots.

## Ask again while the run goes on

Pass the earlier rows as `previous`. A row whose question, facts, entries and readers are the same comes back as it was, at no cost. A question about one member depends only on that member's entries and facts, and on the run's `facts`: leave a clock that is still running out of those until the run ends. `asOf` is the last instant an answer could see.

## Know how often it is right

`gradeTraceAnswers(answers, marks)` compares rows with answers people gave and returns, for each question, how many were right with an interval, how many wrong ones passed the check and how many right ones it refused. For a question with fixed answers it adds agreement for each answer from `calibrateChoiceQuestion`, which also reads probabilities when a judge gives them.

To learn whether an answer predicts how runs turn out, turn each run's rows into measures with [`traceAnswersMeasuredChange`](outcome-validity.md).

## The store

Any `TraceAnalysisStore` works if it can limit itself to some entries (`within`), as the built-in ones do. For another store, read its spans into `spanRecordsToTraceAnalysisStore`.
