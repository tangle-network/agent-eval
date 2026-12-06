# Trajectory replay

`@tangle-network/agent-eval/trajectory-replay` re-executes a recorded shell trajectory and produces a verdict about what really happened.
Every verdict here lands in the shared `DefaultVerdict` spine with a `replication`-strategy certification — see [docs/verdicts.md](./verdicts.md) for the vocabulary.

The primitive is one question: replay steps `1..k-1` of a recording inside the image it ran in, execute step `k`, and does the recorded failure come back?
That question needs a recording, an image, and a way to run a command.

The package never depends on a sandbox client, a container runtime, or a model provider.
Every entry point takes the execution boundary as an argument.

```ts
import {
  type ReplayExecBackend,
  replayVerify,
} from '@tangle-network/agent-eval/trajectory-replay'

const backend: ReplayExecBackend = {
  async open() {
    const box = await myPlatform.create({ image })
    return {
      async exec(command, timeoutMs) {
        const r = await box.exec(command, { timeoutMs })
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
      },
      async close() {
        await box.delete()
      },
    }
  },
}

const verdict = await replayVerify({
  stepsPath: 'normalized/<traj>/steps.json',
  image: 'example/img:tag',
  at: 37,
  cwd: '/repo',
  out: 'out/proof',
  backend,
})
```

`open()` must return a FRESH environment every call.
Each arm replays the prefix in its own session, so a reused session would prove the corrected step against debris from the previous arm.

Entry points that resolve images themselves take a `ReplayExecBackendFactory` instead: `(image) => ReplayExecBackend`.
Those are `runReplayBatch`, `replayVerifyFinding`, and `verifyFindings`.

A verdict is only as good as the state the prefix rebuilt.
Agreement therefore requires positive evidence: a prefix step counts as confirmed only when the recording carries a returncode AND the replayed exit equals it.

Every other step is a divergence of one of two kinds.

| Kind | Meaning |
|---|---|
| `returncode-mismatch` | The recording carries a returncode and the replayed exit differs. |
| `unknown-expectation` | The recording carries no returncode, so the replay was never checked. |

An `unknown-expectation` step is never agreement.
Counting it as agreement lets a replay that fails on every step report a perfect prefix, which makes every verdict built on that prefix meaningless.

`runReplayBatch` reports the same split per case and across the corpus, under `headline.prefixFidelity`.
Its `replayed` predicate requires `prefixWithinTolerance`, so an unconfirmed prefix is never admitted.
An exit-0 gold action does not establish a reproduced failure, even if its output mentions an error.
The batch excludes a gold target with no recorded returncode before it starts a sandbox.
The batch reports each excluded case and reason.
`verifyFindings` applies the same rule: a proof whose prefix fell outside the tolerance is `divergent`, whatever its arms did.
The finding wire rejects a target with exit 0 or no recorded exit before it calls a fix model.

Prefix divergence is reported, never hidden.
A high divergence rate is a finding about replay fidelity, not a harness error.

`steps` decodes turns into steps, and it is the only place that grammar is read.

A turn is not a step.
The system prompt, the task statement and every turn the scaffold rejected are turns that executed nothing.
`decodeRecordedTurns` keeps the turns that ran a command and pairs each one with the observation of its own turn.
A turn the scaffold rejected is dropped even when the published dump kept a command for it, because the scaffold ran none of the blocks that turn held.

`classifyObservation` names four recorded shapes plus two absences: a command result carrying `<returncode>`, a timeout notice, a format-error notice, an elision marker `$<hex>`, no observation at all, and a shape this grammar does not know.
Only a command result carries an exit status.

`finalRecordedOutcome` reads the last executed command.
It separates `killed` — the environment stopped the command and wrote a notice instead of an exit status — from `unreadable`, which names the shape that blocked the read.
A run that ended on the submit sentinel has no observation for that turn, because the scaffold records one only when it hands one back to the model; `decodeRecordedTurns` reports the sentinel rather than reading it as the trajectory's last step.

An elided field is unrecoverable.
The marker is a counter, not a key: the same marker carries different text in different rows, and the dump ships no dictionary.
A row whose commands cannot be reconstructed exactly as recorded is rejected, because a replay that guesses is worse than a smaller corpus.
