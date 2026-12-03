/**
 * The search process the end-to-end design-search test kills. It runs the
 * shared search in `argv[2]` with the noise floor stored there; after
 * `argv[3]` attempts every further attempt stores its result and never
 * returns. Once no further attempt starts, the process reports `STALLED` and
 * waits to be killed.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type NoiseFloorRecord, runDesignSearch } from '../../src/campaign'
import { cellRunner, endToEndOptions, noiseFloorPath } from './design-search-end-to-end-world'

const [dir, stallAfter] = process.argv.slice(2)
if (!dir || !stallAfter)
  throw new Error('usage: design-search-end-to-end-process <dir> <stallAfter>')

// A pending promise does not keep a process alive; this timer does.
const alive = setInterval(() => {}, 1_000)
let report: ReturnType<typeof setTimeout> | undefined
const runner = cellRunner(join(dir, 'search'), {
  stallAfter: Number(stallAfter),
  onStall: () => {
    // Each slot an earlier attempt frees starts one more attempt, and the
    // kernel fills a freed slot before it writes the result that freed it.
    // The report waits until attempts stop starting and that write is done.
    clearTimeout(report)
    report = setTimeout(() => process.stdout.write('STALLED\n'), 750)
  },
})
const noiseFloor = JSON.parse(readFileSync(noiseFloorPath(dir), 'utf8')) as NoiseFloorRecord
await runDesignSearch(endToEndOptions(dir, runner, noiseFloor))
clearInterval(alive)
process.stdout.write('CLOSED\n')
