/**
 * The search process the design-search integration test kills. It runs the
 * shared search on the ledger in `argv[2]`; after `argv[3]` attempts every
 * further attempt stores its result and never returns. Once no further attempt
 * starts, the process reports `STALLED` and waits to be killed.
 */
import { join } from 'node:path'
import { runDesignSearch } from '../../src/campaign'
import { cellRunner, designSearchOptions } from './design-search-test-support'

const [dir, stallAfter] = process.argv.slice(2)
if (!dir || !stallAfter) throw new Error('usage: design-search-test-process <dir> <stallAfter>')

// A pending promise does not keep a process alive; this timer does.
const alive = setInterval(() => {}, 1_000)
let report: ReturnType<typeof setTimeout> | undefined
const runner = cellRunner(join(dir, 'attempts'), {
  stallAfter: Number(stallAfter),
  onStall: () => {
    // Each slot an earlier attempt frees starts one more attempt, and the
    // kernel fills a freed slot before it writes the result that freed it.
    // The report waits until attempts stop starting and that write is done.
    clearTimeout(report)
    report = setTimeout(() => process.stdout.write('STALLED\n'), 750)
  },
})
await runDesignSearch(designSearchOptions(dir, runner))
clearInterval(alive)
process.stdout.write('CLOSED\n')
