import { describe, expect, it } from 'vitest'

import { GATE_CHECK_IDS, GATE_POLICIES } from './gate-checks'

/**
 * The mechanism suite: it does not test what the three checks say, it tests that
 * every entry point is FORCED to decide about every check.
 *
 * Four adversarial rounds all found the same defect — a guard that composed some
 * of the checks — and the reason it kept recurring is that composition was a
 * memory task performed independently in four files. The registry makes the
 * decision total at the type level; this suite makes it total at RUN time too,
 * because a cast (`as GatePolicy`) or a hand-written `Record<string, …>` can get
 * around the compiler and a silent gap is exactly what must not survive.
 */

describe('every entry point declares a disposition for every check', () => {
  it('leaves the runtime backstop with nothing skipped', () => {
    // `assertRewardGate` exists for callers the type system never saw, so a
    // check it skips is a check that does not run for them at all. This is the
    // exact hole the fourth round found: it composed two of the three.
    for (const id of GATE_CHECK_IDS) {
      expect(GATE_POLICIES.assertRewardGate[id].kind, `assertRewardGate skips ${id}`).toBe(
        'enforce',
      )
    }
  })
})
