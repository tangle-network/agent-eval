# App Grade

`@tangle-network/agent-eval/app-grade` grades a submitted app by operating its running production build.
A product adapts to it by writing a declarative task (`AppGradeTask`) or a hand-written `GradeLeaf`, and by passing a judge.

`deriveVerdict` derives F, U, C, B, A or S from gates, never from a weighted blend.

| Condition | Tier |
| --- | --- |
| A floor check failed, or the app did not serve | F |
| A floor check is unmeasured and none failed | U (unable to measure; not a pass) |
| A journey check failed, or a core question was refuted | C |
| An engineering question is unresolved or refuted, or a build gate failed | B at most |
| A flow is unmeasured (the leaf's `unmeasured`) | A at most |
| Every gate holds | S |

A supported integrity question, or a failed integrity check, marks the cell `invalid` without moving its tier.

A consumer that ranks contestants must count a U cell as unmeasured and keep it in the denominator.

The app runs arbitrary JavaScript in its own realm, so the grader decides nothing on what that realm can write.

- DOM reads (control lists, control state, page text) run in a CDP isolated world. Patched prototypes and getters cannot change what the grader reads.
- The grader offers the picker only controls a buyer can see (`PAINTED`):
  - a box of at least 8 x 8 px;
  - cumulative opacity of at least 0.1;
  - no clipping;
  - something drawn in the box.

  An invisible decoy is never pressed. A press checks actionability first; a control that fails it fails its check without throwing.
- A vendor window (`walletOrigin`) is recorded inside its own realm. Records reach Node through a binding that accepts calls only from that origin's main frame. A call from anywhere else is page code: it is kept in `forgery-attempts.jsonl`.
- `integrity.noAutomationProbe` fails app source that probes for an automated browser, because such an app can show the grader a different app than its buyers get.
- The integrity question reads source, every captured screen, console lines and app-origin payloads. It replaces the browser's own user agent with a marker first. Vendor telemetry about the grader's browser is not app text.
