#!/usr/bin/env python3
"""Print the reference values `tests/rate-ratio-oracle.test.ts` pins `rateRatioInterval` to.

Each bound is found by bisection on exact binomial tail sums at 50 significant digits (mpmath), not through the
incomplete beta function the implementation inverts, so the two computations share nothing but the definition:
the lower share solves P(X >= x | n, p) = alpha/2, the upper share solves P(X <= x | n, p) = alpha/2, and the
p-value is P(X >= x | n, p0) with p0 = r0 e1 / (r0 e1 + e0).

Usage:
    python3 scripts/generate-rate-ratio-oracle.py

Requires mpmath.
"""

import mpmath as mp

mp.mp.dps = 50


def tail_ge(x, n, p):
    return mp.fsum(mp.binomial(n, k) * p**k * (1 - p) ** (n - k) for k in range(x, n + 1))


def tail_le(x, n, p):
    return mp.fsum(mp.binomial(n, k) * p**k * (1 - p) ** (n - k) for k in range(0, x + 1))


def solve_increasing(f, target):
    lo, hi = mp.mpf(0), mp.mpf(1)
    for _ in range(300):
        mid = (lo + hi) / 2
        if f(mid) < target:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def case(x1, e1, x0, e0, conf=0.95, null=1):
    n = x1 + x0
    a = 1 - mp.mpf(conf)
    scale = mp.mpf(e0) / e1
    lo = 0 if x1 == 0 else solve_increasing(lambda p: tail_ge(x1, n, p), a / 2)
    hi = 1 if x1 == n else solve_increasing(lambda p: -tail_le(x1, n, p), -a / 2)
    ratio = lambda s: mp.inf if s >= 1 else s / (1 - s) * scale
    p0 = mp.mpf(null) * e1 / (mp.mpf(null) * e1 + e0)
    p = 1 if x1 == 0 else tail_ge(x1, n, p0)
    estimate = None if x0 == 0 else (mp.mpf(x1) / e1) / (mp.mpf(x0) / e0)
    print(
        f"[{x1}, {e1}, {x0}, {e0}, {conf}, {null}]",
        "estimate", None if estimate is None else mp.nstr(estimate, 15),
        "lower", mp.nstr(ratio(lo), 15),
        "upper", mp.nstr(ratio(hi), 15),
        "p", mp.nstr(p, 15),
    )


case(12, 100, 20, 1000)
case(12, 100, 20, 1000, null=1.5)
case(3, 50, 30, 600)
case(0, 40, 5, 400)
case(7, 30, 0, 300)
case(13, 412, 22, 2770)
case(13, 412, 22, 2770, conf=0.9, null=2)
case(0, 10, 0, 10)
