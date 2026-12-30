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
| `first-check` | team | answered | 30 | check: The checking agent opened the timetable. |
| `job-narrowed` | team | unknown | | it was true earlier and not at the end: `trace://lead/span/back` ended it |
| `asked-for-help` | `times` | answered | `no` | It never asked for help |
| `asked-for-help` | `stops` | unknown | | the reader opened 1 of 3 entries whole |

### One agent

Leave `organization` out and the store is the work of one agent. Its measured facts, such as `tool-calls.repeated` in `BEHAVIOR_QUESTIONS`, still need a record: give it a team of one.

```ts
const alone = organizationRecordFromSpans('session', spans, { startedBy: { [traceId]: null } })
// then `organization: alone.value`, as above
```

### Spans that do not say who made them

A journal, rollouts or a supervisor run records the team and not whose spans are whose. State it, or a question about one member has nothing to open and a "no" about the team is `unknown`:

```ts
const organization = {
  ...record,
  members: record.members.map((member) => ({
    ...member,
    entries: [{ trace_id: traceOf(member.id) }], // add `span_ids` when agents share a trace
  })),
  otherEntries: [{ trace_id: 'scheduler' }], // entries that are no member's work, if there are any
}
```

State every entry of the store. One that is in neither list could be the work of any member.

### Entries that are missing or have no owner

A "no", a count, a first time and a measured fact speak for entries nobody quoted. So each is `unknown` while such an entry is not there to read:

| What is wrong with the entry | What it makes `unknown` |
| --- | --- |
| It has no known owner: neither list names it, or its parent is lost | Every such answer about one member or some members, also when the readers see the whole record |
| It is a member's own, and the store does not hold it | Such answers about that member and about the run |
| It is nobody's, and the store does not hold it | Such answers about the run |
| It is the work of a teammate that the record only names: `startedBy` gives a trace without spans, or a rollout row a parent without a row | Such answers about the run. What another member did itself can still be counted |

`unread` on the row lists what was missing, and whose work it was (`member: null` for nobody's, or for that of a teammate the record lacks). An answer that rests on quotes alone still stands.

A span that names a parent which nobody recorded has lost it, and that parent counts as a missing entry. The reason names its id and says what to do. Three cases to know:

- The parent was never part of the run, such as the request that started it. Name it: `organizationRecordFromSpans(..., { outside: ['<span id>'] })`. For a whole trace that started a member from outside, state `null` for that member in `startedBy`.
- You state the team yourself, or leave it out. Then code learns of a lost parent from the entries a reader was shown. Clear `parent_span_id` on a span whose parent was never part of the run.
- The run still goes on. Many exporters write a span only when it ends, so the parents of the latest entries are not there yet and more answers are `unknown`.

### A capture that is not whole

Code sees that an entry is missing only when another one names it. If the capture was sampled, was cut off, or keeps only the last part of a run, say so:

```ts
await askTraceQuestions({ ..., partial: 'the export keeps the last hour' })
```

A "no", a count, a first time and a fact counted from the entries are then `unknown` with your reason, and no minute is given, because the start of the run may be missing. Answers that rest on quotes alone still stand, as do facts from a journal or from rollouts, which count rows of their own.

### Entries whose time is not known

A time that is missing, or zero (1970), is not known: exporters write zero when they know none, as for the end of a span that is still open. An entry that ends before it starts has a time nobody can rely on. A number too large for a date, such as nanoseconds in a field of milliseconds, is not known either. Such an entry is never taken for the start of the run, nor for older than what a claim quotes:

- Quoted, it gives no first time. The answer is `unknown`.
- Not quoted, it could stand before the quote if its start is not known or its clock ran backwards across that moment. A first time then stands only if the reader was shown it whole.
- It can end a claim, and the second reader has to look for it.
- A member with such an entry of its own has no `started.minute` if the start is not known, and no `ended.minute` if the end is not.

Minutes count from the start of the run, and that start has to be certain:

| Entries with no known start | A minute |
| --- | --- |
| One came before the first known time, or may have | `unknown`, for a first time and for `started.minute` and `ended.minute` of every member. The reason names the entry. `citations` still give the time of a quote, so the order can be read |
| All of them came later | A number, as always |

An entry came later when an entry with a known start holds it (`parent_span_id`), or when its agent was started by another one (`startedBy`). Its place in a file shows nothing, because many exporters write a span when it ends, and the first one then comes last. Without `organization`, code does not look for this, and a first time is `unknown` while any start is not known.

## Write a question

| Field | What it does |
| --- | --- |
| `answer` | `'text'` (default): the claims that hold, one sentence each. `'count'`: the reader points at each thing and code counts those that hold. `'time'`: the reader points at the moment and code gives the minutes since the record began. `{ yes: '...', no: '...' }`: one of these, each with its meaning. |
| `fact` | The name of the fact that answers it. No model is asked. |
| `absence` | The listed answer that says the record holds no such thing. It takes no quote and needs a full reading. `no` when it is listed; `null` when a quote can show each answer, as in `{ yes: 'It passed', no: 'It failed' }`. |
| `evidence` | The only sources that can settle it: `fact`, `said` (the agent's own words), `did` (what it told a tool to do), `returned` (what a tool gave back) and `given` (what was sent to the agent). For one answer only: `{ time: ['fact'] }`. |
| `per: 'member'` | One answer for each member. |
| `members` | Whom it is about, as an [organization selector](organization-features.md#invariants-and-formation): `{ depth: 0 }` is the lead. The readers can open only the work of those members. |
| `reads: 'everybody'` | The readers can open the whole record, as "was this agent's work used?" needs. |
| `instructions` | What counts as an answer and what does not. |

`unknown` is always possible, so do not list it. Two ready sets, `BEHAVIOR_QUESTIONS` (what one agent did) and `TEAM_QUESTIONS` (how a team worked), are [plain data](../src/analyst/trace-question-sets.ts) to copy from. A built-in analyst's question fits too: `DEFAULT_TRACE_ANALYST_KINDS.map(({ id, description, instructions }) => ({ id, question: description, instructions }))`.

## State the facts

A model guesses badly at what code knows. Pass the limits, the time left and any check's verdict as `facts`, and facts about single members as `memberFacts`. State the ones you do not have as `{ unavailable: 'why' }`. The team adds its own: size, depth, how many worked at once, and each member's parent, times, tokens and tool calls. A reader sees all of them, and can quote them as `fact`. A stated fact that contradicts a measured one is refused; `{ unavailable: 'why' }` withdraws it.

Pass `ledger`, made by [`teamLedger`](organization-features.md#count-what-each-member-did), to add what code counted of each member: `turns`, `files-written`, `hand-ins`, `messages.sent`, `messages.received`, `idle.minutes` and `idle.longest.minutes`.

While a run goes on, name the members still at work in `organizationRecordFromSpans(..., { running })`. Otherwise the last entry of each is taken for its end.

## What an answer means

- **answered**: code computed it, or a second reader checked it.
- **unknown**: the record does not settle it. `reason` says why.
- **failed**: this call did not finish the work, for example because the ledger's ceiling was reached, the signal was aborted, or the second reader raised an objection that could not be used. Ask again.

`proposed` keeps what the reader answered before the check, on every row that has a reader's answer.

Five rules decide this in code:

1. An answer that says something happened is made only from claims, and every claim needs a quote that stands in the record word for word. Code labels who wrote it. A limit read on a downloaded page is `returned`, so a question that takes only `fact` and `given` refuses it. Words whose author the entry does not say are `unclear`, and a question with `evidence` refuses those too.
2. Code [checks each claim](#what-code-checks-in-a-claim) before the second reader sees it, and drops one that fails.
3. The second reader judges every claim and must open entries where the answer could be proved wrong: later ones, earlier ones for a first time, any for a "no". Prose and a count drop a claim that does not hold. An objection counts only with a quote that stands in the record. One without it, with a malformed field, about no claim, or from before the claim that the verdict accepts, could still be right, so it leaves the row `failed` and no claim verified. When a later entry ended a claim, `until` cites that entry; one with the same time counts as later, since the order cannot be known. A chosen answer or a first time that rests on the claim is then `unknown`.
4. "It never asked", a count and a first time also speak of entries nobody quoted, so they stand only if [none is missing or without an owner](#entries-that-are-missing-or-have-no-owner) and the reader was shown each one whole: all of them, or for a first time all that started before it. The same holds for a claim in any answer that says "never", "nobody", "none", "nothing" or "nowhere", unless those words are a whole sentence of its quote: the claim repeats that sentence, or sets it in quotation marks. Another "nobody" in the quote does not count. Otherwise the reason says how far the reading got, as in "at least 3: the reader opened 40 of 90 entries whole". An entry or a search hit that the engine cut off a long result does not count as shown, for either reader. For an engine that reads through an interpreter, "shown" means the entry was returned to the interpreter; code cannot tell what the model then looked at.
5. Counts and times come from the claims that hold, never from a number in the prose.

The quote and its `uri` are in `citations`, with the whole sentence it stands in. For a fact the quote is the whole fact, because the trace `facts` can be opened only by the readers.

### What code checks in a claim

A claim that fails is dropped, and `why` on the finding gives the reason:

| What is checked | What fails |
| --- | --- |
| **The quote is whole.** The second reader gets the sentence that holds it, so "the tests pass" is shown as "I doubt that the tests pass". | Words that stand in several different sentences of the entry; a sentence that is cut off, because the entry is too large for one read |
| **The right agent is named.** When the readers can open the entries of more than one agent, a claim begins with the id of the member it quotes: `check: Stop 7 has no return time.` `nobody` stands for an entry of no member, `unknown` for one whose member the record does not name. In a question about one member, every quote is of that member's own entries. | Another member's name, no name, or a label that two members share; for one member, an entry that another one is named for too |
| **The numbers stand.** Each number is in the quote, or in a fact it quotes; the question does not count. A minute counts when the claim calls it one, as in "at minute 12". Tool calls, failed tool calls, turns, files written, hand-ins and messages are what code counted of that member, whatever the agent says of itself. | "It made 9 tool calls" when code counted 3, or when the record does not settle the number |
| **A count or a first time takes each thing once, where it happened.** A later model call is given the earlier conversation, and an entry around a whole session repeats its last words. | The same words about the same moment a second time; words quoted from an earlier part of the conversation |

A dropped claim can still be about something real. So a count or a first time with such a claim is `unknown`, unless the claim only repeats another one: the same words about the same moment. This holds for every claim that was dropped, also for one whose quote does not stand, whose source the question refuses, or that had a malformed field and so never reached a check. A claim without a quote that stands can never be shown to repeat another. Prose keeps the claims that passed.

Limits to know:

- No real team has been measured with this feature yet. Long records will often return `unknown` for absence, counts and first times because those answers require complete coverage.
- The label says who wrote the words, not whether they are true.
- A claim that says in other words that something did not happen, such as "it ignored the reply", is checked by the second reader alone.
- Whether a quote means what the claim says is the second reader's to judge. Code compares words, names and numbers, and it knows only English words for them.
- A claim about a part, such as "it sent two messages to the lead" or "it made two tool calls in its first turn", is not compared with the member's total. Nor is one that names another member before the number, such as "lead: check made 2 tool calls". Its number has to stand in the quote.
- A number that a reader converted, such as 1 hour for "60 minutes" or 300 for "three hundred", is refused.
- The number of entries a claim quotes, and of members, counts as standing: with one quote, a wrong "1" is left to the second reader.
- In an entry around a whole conversation, only the last message has a time. A list of messages shows that an earlier one was followed by others; a conversation stored as plain text, or with authors in fields other than `role` and LangChain's `type`, does not, so its words all get the time at which the entry ended.
- A sentence is shown with at most 300 characters on either side of the quote.
- A reader that does not follow the format for names loses its claims, so its answers become `unknown`.
- An engine from `createDspyRlmTraceEngine` with `structuredReport: true` is refused: it asks its model once more without the rules of a check and drops findings it had.
- `createDspyRlmTraceEngine` can refuse a tool result over `traceToolLimits.maxResponseBytes`. The entries in it then count as shown although the reader never got them, so do not set that limit below 1 MB. The default of 4 MB is larger than any result of the built-in stores.
- Without `organization`, code learns of a lost parent only from an entry the reader was shown. So a first time does not account for a parent that only a later, unopened entry names. Give a record made from spans: it knows them all.
- A long record or one long entry makes a "no", a count or a first time `unknown`. An engine keeps `limits.maxOutputChars` characters of each result, 10,000 unless you change it, so a longer entry is never shown whole. The reason names the value that would show the longest entry the reader met. An entry over about 150,000 bytes is never shown whole, and only quotes from the beginning of each of its fields can be used. If the words stand again in the part that is cut off, code does not see it. For a long record, raise the other `limits` too, or ask for each member or some `members`.

Pass another model as `verifier` when you can: by default the reader's own model checks its answers and shares its blind spots.

## Ask while the run goes on

Every call reads the record again, so an answer never rests on entries that have since changed. `asOf` is the last instant an answer could see. To spend less while the run goes on, ask only the questions, or only about the `members`, that you need then.

## Know how often it is right

`gradeTraceAnswers(answers, marks)` compares rows with answers people gave and returns, for each question, how many were right with an interval, how many wrong ones passed the check and how many right ones it refused. The rules above prefer `unknown` to a wrong answer, so watch the last number. A grade belongs to one wording, one answer form and one pair of readers, so rows of a question that differ in those are refused. Rows do not hold the `instructions`, so keep rows from before a change of those apart yourself. For a question with fixed answers it adds agreement for each answer from `calibrateChoiceQuestion`, which also reads probabilities when a judge gives them.

To learn whether an answer predicts how runs turn out, turn each run's rows into measures with [`traceAnswersMeasuredChange`](outcome-validity.md).

## The store

Any `TraceAnalysisStore` works if it can limit itself to some entries (`within`), as the built-in ones do; facts need it too, to find entries without an owner. For another store, read its spans into `spanRecordsToTraceAnalysisStore`.

A reader who opens an entry sees its attributes, its status and, as `span.events`, the events recorded inside it. Nothing else on the line is shown. A store of your own that shortens a field must end it with `[trace-analyst truncated: original <n> bytes]`, or the entry passes for whole.
