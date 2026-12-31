/** A stand-alone program: nearest neighbour, then the first improving 2-opt move until none is left. */
import { text } from 'node:stream/consumers'

const { points } = JSON.parse(await text(process.stdin))
const d = (a, b) => Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1])

const tour = [0]
const left = new Set(points.keys())
left.delete(0)
while (left.size > 0) {
  const next = [...left].reduce((a, b) => (d(tour.at(-1), a) <= d(tour.at(-1), b) ? a : b))
  tour.push(next)
  left.delete(next)
}
console.log(JSON.stringify(tour))

const n = tour.length
for (let improved = true; improved; ) {
  improved = false
  for (let i = 0; i < n - 1; i++) {
    for (let j = i + 2; j < n; j++) {
      const [a, b, c, e] = [tour[i], tour[i + 1], tour[j], tour[(j + 1) % n]]
      if (a !== e && d(a, c) + d(b, e) < d(a, b) + d(c, e) - 1e-9) {
        tour.splice(i + 1, j - i, ...tour.slice(i + 1, j + 1).reverse())
        improved = true
      }
    }
  }
  if (improved) console.log(JSON.stringify(tour))
}
