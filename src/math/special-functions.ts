/** Lanczos approximation to ln Gamma(z). */
export function lnGamma(z: number): number {
  const g = 7
  const coefficients = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ]
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z)
  }
  z -= 1
  let x = coefficients[0]!
  for (let i = 1; i < g + 2; i++) x += coefficients[i]! / (z + i)
  const t = z + g + 0.5
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x)
}

/**
 * Regularized incomplete beta function I_x(a, b).
 *
 * The Lentz continued fraction converges only for `x < (a+1)/(a+b+2)`; outside
 * that domain it must be reached through the symmetry `I_x(a,b) = 1 −
 * I_{1−x}(b,a)`. `studentTCdf` drives `x → 1` as `|t| → 0`, so the mirrored
 * branch is the one every near-null t-statistic takes.
 */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const logBeta = lnGamma(a) + lnGamma(b) - lnGamma(a + b)
  // x^a·(1−x)^b / B(a,b) — symmetric under (x,a,b) → (1−x,b,a), so the
  // mirrored branch reuses it unchanged.
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b - logBeta)
  if (x < (a + 1) / (a + b + 2)) {
    return (front * betaContinuedFraction(x, a, b)) / a
  }
  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b
}

/**
 * The x with I_x(a, b) = p, by bisection: I_x is increasing in x, and 80 halvings narrow the bracket past double
 * precision. 0 for p ≤ 0 and 1 for p ≥ 1. Clopper–Pearson bounds are its quantiles.
 */
export function inverseRegularizedIncompleteBeta(p: number, a: number, b: number): number {
  if (p <= 0) return 0
  if (p >= 1) return 1
  let lo = 0
  let hi = 1
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2
    if (regularizedIncompleteBeta(mid, a, b) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/** Modified Lentz evaluation of the beta continued fraction at `x`. */
function betaContinuedFraction(x: number, a: number, b: number): number {
  const maxIterations = 300
  const epsilon = 3e-15
  let c = 1
  let d = 1 - ((a + b) * x) / (a + 1)
  if (Math.abs(d) < 1e-30) d = 1e-30
  d = 1 / d
  let fraction = d
  for (let m = 1; m <= maxIterations; m++) {
    const m2 = 2 * m
    let numerator = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2))
    d = 1 + numerator * d
    if (Math.abs(d) < 1e-30) d = 1e-30
    c = 1 + numerator / c
    if (Math.abs(c) < 1e-30) c = 1e-30
    d = 1 / d
    fraction *= d * c
    numerator = -((a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1))
    d = 1 + numerator * d
    if (Math.abs(d) < 1e-30) d = 1e-30
    c = 1 + numerator / c
    if (Math.abs(c) < 1e-30) c = 1e-30
    d = 1 / d
    const delta = d * c
    fraction *= delta
    if (Math.abs(delta - 1) < epsilon) break
  }
  return fraction
}
