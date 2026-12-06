# Coding-agent session intake

A coding agent writes its session to a JSONL transcript.
This package turns that transcript into `RunRecord`s, a provider-neutral action stream, and per-session metrics, so a session that already happened can be scored, compared, and analyzed like any other run.

Import from `@tangle-network/agent-eval/contract`.

1. **Read the transcript.** `parseCodeAgentJsonl(text)` for a string you already hold, `parseCodeAgentJsonlFile(path)` for a file. Both return `{ entries, malformedLines }`; a line that is not JSON is counted, never dropped silently.
2. **Convert it.** One function per harness, below. Each returns `runs`, `diagnostics`, `metrics`, and `observations`.
3. **Read `diagnostics` before `runs`.** One `CodeAgentSessionDiagnostic` per session records what the transcript actually carried: `malformedLines`, `hasExplicitTerminalSignal`, `hasFinalOutput`, `hasQualityLabel`, `hasTokenUsage`, `hasCost`, the `costKind` that was used, and any `warnings`. A run whose diagnostic says `hasCost: false` has no known total cost, not a cost of zero — check the flag before you aggregate the field. A `lower-bound` cost states only a floor, in `costProvenance.knownLowerBoundUsd`.

`parseCodeAgentJsonlFile` holds every entry, so it grows with the transcript.
`streamCodeAgentJsonlFile(path)` is an async generator that keeps live memory bounded by the longest single line — use it when a rollout is large enough that the entry array itself is the problem.
Reading a session above V8's ~512MB string ceiling through the string path throws `ERR_STRING_TOO_LONG`; the streaming path does not.

```ts
import {
  fromCodexSession,
  parseCodeAgentJsonlFile,
} from '@tangle-network/agent-eval/contract'

const { entries, malformedLines } = await parseCodeAgentJsonlFile('/path/to/rollout.jsonl')
const { runs, diagnostics, metrics, observations } = fromCodexSession({
  entries,
  malformedLines,
  sourcePath: '/path/to/rollout.jsonl',
  scenarioId: 'refactor-billing',
})
```
