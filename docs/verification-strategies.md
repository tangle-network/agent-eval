# Verification strategies: certifying without an answer key

This document covers the verification-strategy family and the blind statement-equivalence protocol (both [`src/verification-strategy.ts`](../src/verification-strategy.ts)), and verdict epistemics ([`src/verdict.ts`](../src/verdict.ts)). How every executed verifier lands in `DefaultVerdict` with a produced certification: [verdicts](./verdicts.md).

The package ships the taxonomy, the record types, and the refusals. It ships no checker implementation. A checker is an injected executable boundary that returns a typed outcome. Instruments, never methods.

## The family

Every member has a documented failure mode. The registry `VERIFICATION_STRATEGIES` carries each profile at runtime, so a reader can surface the failure mode without this document.

| Member | Determinism | Certifies | Failure mode |
| --- | --- | --- | --- |
| `compile` | deterministic | typecheck / build / lint passed | code that compiles is not code that is correct |
| `test` | deterministic | suite pass-rate against an answer key | certifies nothing outside suite coverage |
| `schema` | deterministic | structured output validates | shape is not meaning |
| `sandbox` | deterministic | sandbox execution exit code | one bit compresses the run |
| `judge` | probabilistic | LLM judge score | drifts; Goodhart-gameable |
| `composite` | inherited | weighted blend of members | scalar collapse hides which member carried the score |
| `proof-kernel` | deterministic | a proof assistant's kernel accepted a formal proof | the formalization gap |
| `invariant` | deterministic | invariant / metamorphic properties held | weak invariants pass everything |
| `replication` | deterministic (given pins) | independent re-execution reproduced the result | re-runs the method, so it never catches an error the method itself carries |
| `agreement` | probabilistic | independently-derived results agree | the shared blind spot |

Calibration rules: a `proof-kernel` certificate is incomplete until statement-equivalence is discharged; an `invariant` set earns weight only through seeded-bug calibration; an `agreement` certificate is only as strong as its blindness provenance.

## The port shape

Execution binds through one port, `StrategyChecker<Input, Result>`:

- `strategy` — which family member the checker discharges obligations for;
- `identity` — exact checker identity (`CheckerIdentity`): name, version, and content pins;
- `determinism` — the class the checker claims for its outcomes;
- `check(input)` — returns `CheckerOutcome<Result>`: `{ succeeded: true, value }` or `{ succeeded: false, error }` with the full error text.

A checker that ran but could not decide returns `succeeded: false` with the reason. `succeeded: true` is reserved for a discharged check.

## Verdict epistemics

`DefaultVerdict` carries optional `certification: VerdictCertification` with `strategy`, `checker`, `assumptions`, and `evidenceDigest`. A kernel-checked verdict and a judge-scored verdict can carry the same `{ valid: true, score: 1 }`; read `certification.strategy` to tell them apart. The field is additive.

## The statement-equivalence protocol

The proof-kernel failure mode gets its own discharge protocol, `defineEquivalenceCheck` (`src/verification-strategy.ts`): the blind two-arm design as a typed primitive.

Two arms derive the formal statement independently, blind to each other and to the outcome. A bound checker then discharges the obligation:

- `proved` — the statements match;
- `refuted-with-separating-witness` — the statements provably differ, with the witness in hand; a mismatch is a successful outcome;
- `unresolved` — the obligation was not discharged; the record keeps the full reason.

Refusals throw `EquivalenceProtocolError` with a machine-readable `code`: an arm that saw the other arm or the outcome; any arm count other than 2 or `blind: false`; a refutation without its witness; a proof carrying one; an unresolved obligation without its reason; a verdict without its evidence digest; a checker whose declared strategy differs from the spec. Arm refusals fire before the checker executes.
