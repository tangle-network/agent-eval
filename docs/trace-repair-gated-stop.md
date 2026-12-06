# Gated stop against blind continuation

Does checking success after each step let the same model complete more rows at the same realized token budget? An early pass releases budget for later rows, so the hypothesis concerns how the campaign allocates work. The accuracy of a recorded “done” signal answers a different question. [Registered design](../scripts/tb-gated-stop/design.ts) · [Sealed draw and power](../benchmarks/trace-repair/gated-stop-ab/design.json)

<a id="choosing-the-draw"></a>

## The two arms

Both arms replay the same prefix and face the same suite after each step. Blind continuation spends its allotment. Gated continuation can stop at the first passing state. A blind run can pass and then undo its own work, so compare the best intermediate states in both arms and also report the contrast using the final control state. Lead with the less favorable contrast if they disagree. Keep row order fixed where it determines which later row receives freed budget. Refuse a contrast outside the registered realized-budget tolerance. [Row runner](../scripts/tb-gated-stop/row.ts) · [Decision and allocation](../scripts/tb-gated-stop-ab.ts)

<a id="running-the-confirmatory-arm"></a>

## The identity gate runs before the spend

Check the served model against the seal before interpreting the draw. A substituted model requires a new registration. Even at fixed temperature the seat can vary between identical prompts. Use the task-level power analysis to size the draw and keep pilot-exposed rows out of confirmatory measurement. [Recorded identity refusal](../benchmarks/trace-repair/gated-stop-ab/confirm-refusal.json) · [Draw selection](../benchmarks/trace-repair/gated-stop-ab/design.json)

<a id="measured-seat-behaviour"></a>
<a id="label-quality-on-qemu-startup"></a>
<a id="reading-the-result"></a>

## The measured result

The corrected paired estimate favored gated stopping, but its task-clustered interval crossed zero. The draw therefore did not establish an advantage. Provider rate limiting affected the measurement. The end-state screen also found a task whose corpus label disagreed with the replayed suite, limiting conclusions from that task alone. Read the estimate, its uncertainty and the provider history together. [Confirmatory result](../evidence/records/tb-gated-stop-ab-confirm.json) · [End-state screen](../benchmarks/trace-repair/gated-stop-ab/end-state-screen.json)

## Seal and confirm

```bash
node --import tsx scripts/tb-gated-stop-ab.ts design    # re-seal; prints both digests
node --import tsx scripts/tb-gated-stop-ab.ts confirm   # identity gate, then both arms
```
