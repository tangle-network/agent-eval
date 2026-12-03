/**
 * `agent-eval search <subcommand>`: work with a search ledger from a terminal.
 *
 *   agent-eval search ship <search-ledger.jsonl> --run-kind optimization|eval [--content full|digests]
 *   agent-eval search show <search-ledger.jsonl> [--tree] [--operator-yield] [--front] [--task-matrix]
 *                          [--edit-credit] [--landscape] [--skill-manifold]
 *                          [--estimates] [--screen] [--noise-floor]
 *                          [--comparison-units=<n>] [--confidence=<c>] [--json]
 *   agent-eval search show <search-ledger.jsonl> [<search-ledger.jsonl> ...] --meta [--objective <key>] [--json]
 *
 * `ship` sends the ledger to the hosted store named by `TANGLE_INGEST_URL`,
 * `TANGLE_INGEST_API_KEY` and `TANGLE_TENANT_ID`, starting from the store's
 * head, so it finishes or resumes a ship that a loop could not complete.
 *
 * `show` verifies the ledger and prints `renderSearchSummary`: the same
 * compact text a proposer reads, on the search's own ranking split (the
 * selection split when the search declares one, else train). There is no
 * local HTML renderer; the hosted store's page is the visual view (§5 of the
 * search-tree design). A search that opened with a plan prints it next: what
 * the search stated it would cost and resolve, every flag, and, once closed,
 * the plan against the realized ledger. A lens flag adds that lens's text
 * form after that, so an agent reads what a person sees; `--json` prints the
 * lens results as JSON instead, the shape a view renders.
 *
 * `show --meta` reads every ledger it is given and prints the `metaSearch`
 * lens over them instead of one search's summary: each search as one node
 * scored by its held-out lift per known dollar, the configurations best first,
 * and the searches arranged by derivation and containment.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatNoiseFloor, isNoiseFloorSearch, noiseFloor } from './campaign/noise-floor'
import { replaySearchLedgerText } from './campaign/search-ledger'
import type { SearchArtifactRef } from './campaign/search-ledger-types'
import {
  renderSearchPlan,
  renderSearchPlanReport,
  storedSearchPlan,
  storedSearchPlanReport,
} from './campaign/search-plan'
import type { SearchStateView } from './campaign/search-state'
import { renderSearchSummary } from './campaign/search-summary'
import { hostedTenantFromEnv } from './hosted/client'
import { SEARCH_LEDGER_BATCH_MAX_BYTES, SearchRunKindSchema } from './hosted/search-ledger-wire'
import { SearchShipConflictError, shipSearchLedger } from './hosted/search-shipper'
import { editCredit, editCreditText } from './search/lenses/edit-credit'
import { type FrontData, front } from './search/lenses/front'
import { formatLandscape, landscape, surfaceTextEdits } from './search/lenses/landscape'
import { metaSearch } from './search/lenses/meta-search'
import { renderMetaSearchText } from './search/lenses/meta-search-text'
import { type OperatorYieldData, operatorYield } from './search/lenses/operator-yield'
import { formatReportedEstimates, reportedEstimates } from './search/lenses/reported-estimates'
import { formatScreenFalseDrop, screenFalseDrop } from './search/lenses/screen-false-drop'
import { INSUFFICIENT_FROM } from './search/lenses/shared'
import { formatSkillManifold, skillManifold } from './search/lenses/skill-manifold'
import { type TaskMatrixData, taskMatrix } from './search/lenses/task-matrix'
import { type TreeData, type TreeNode, tree } from './search/lenses/tree'

const USAGE = `usage: agent-eval search <subcommand> ...

  ship <search-ledger.jsonl> --run-kind optimization|eval [--content full|digests]
        Ships the ledger's entries, and the blobs they name, to the hosted store in
        TANGLE_INGEST_URL (or TANGLE_ORCHESTRATOR_URL) as tenant TANGLE_TENANT_ID with
        TANGLE_INGEST_API_KEY (or TANGLE_API_KEY). It starts from the store's head, so
        running it again sends only what the store lacks. Prints the result as JSON.
        Exits 1 when the store holds a different chain for the search.

  show <search-ledger.jsonl> [--tree] [--operator-yield] [--front] [--task-matrix]
                              [--edit-credit] [--landscape] [--skill-manifold]
                              [--estimates] [--screen] [--noise-floor]
                              [--comparison-units=<n>] [--confidence=<c>] [--json]
        Verifies the ledger and prints its search summary: the leading nodes
        against the root, the most recently discarded nodes and why, and a log
        of recent proposals. The same text a proposer reads as context, on the
        search's own ranking split. A search that opened with a plan prints it
        next (cells, cost, what its claim resolves, every flag) and, once
        closed, the plan against the realized ledger; both are read from the
        blobs the ledger names, verified by digest. Each lens flag adds that
        lens's text form (search-tree-design §12) below them — the same JSON
        Intelligence, discovery lab, VerticalBench and agent-runtime read.
        --tree           the tidy tree of nodes and edges.
        --operator-yield outcome counts and yield per known dollar, by edge operator.
        --front          the Pareto front over score and known cost per cell.
        --task-matrix    nodes × units, clustered, with specialist gain per cluster.
        --edit-credit    every edit as a gene followed down the lineage, its
                         credit, interacting pairs, and skill candidates. It
                         reads node artifacts from the blobs the ledger names,
                         verified by digest.
        --landscape      nodes placed by line edits between their profile
                         surfaces (read from the blobs, verified by digest), the
                         kriged score surface, its basins, and the plateau score
                         a policy drafts on.
        --skill-manifold the node × unit score matrix factored into skill axes,
                         its cross-validated intrinsic dimension, and the unit
                         that best separates the leaders.
        --estimates      what to report for each node beside its raw mean: its
                         gain on test units where it ran them, else its mean
                         partially pooled toward its peers; the selected node,
                         the claim's finalists and the best-measured node.
        --screen         how often the screen dropped a node that, measured one
                         rung further, beat the median node it kept: from the
                         nodes a random-promotion share advanced.
        --noise-floor    for an A/A search: the within-run and between-run
                         variance of a difference between two runs of one
                         design and the false-win rate of the claim's
                         decision, each with an interval, at the settings the
                         A/A header carries.
        --comparison-units=<n>, --confidence=<c>
                         read --noise-floor at another comparison size or
                         decision confidence than the header's.
        --json           prints the requested lenses as JSON instead of text.

  show <search-ledger.jsonl> [<search-ledger.jsonl> ...] --meta [--objective <key>] [--json]
        Verifies every ledger and prints the meta-search lens over them: each
        search as one node, scored by its claim's held-out lift per known
        dollar (unscored searches say why), configurations best first with
        their interval, method and n, and the searches arranged by derivation
        and containment. --objective names the objective the best
        configuration is chosen within when the searches span several.`

export async function runSearchCommand(argv: string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand === undefined || subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (subcommand === 'show') return await runShowCommand(rest)
  if (subcommand !== 'ship') {
    process.stderr.write(`unknown search subcommand: ${subcommand}\n${USAGE}\n`)
    return 1
  }
  if (rest.some((arg) => arg === undefined || arg === '--help' || arg === '-h')) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const { path, flags } = parseShipArgs(rest)
  const runKind = SearchRunKindSchema.safeParse(flags['run-kind'])
  if (!runKind.success) throw new Error(`--run-kind must be optimization or eval\n${USAGE}`)
  const content = flags.content ?? 'full'
  if (content !== 'full' && content !== 'digests') {
    throw new Error(`--content must be full or digests\n${USAGE}`)
  }
  const tenant = hostedTenantFromEnv()
  if (!tenant) {
    throw new Error(
      'set TANGLE_INGEST_URL, TANGLE_INGEST_API_KEY and TANGLE_TENANT_ID to name the store',
    )
  }
  const searchId = await firstLineSearchId(path)
  try {
    const shipped = await shipSearchLedger({
      tenant,
      ledger: { path, searchId },
      runKind: runKind.data,
      content,
    })
    process.stdout.write(`${JSON.stringify(shipped, null, 2)}\n`)
    return shipped.head.nextSequence === shipped.localLines ? 0 : 1
  } catch (error) {
    if (!(error instanceof SearchShipConflictError)) throw error
    process.stderr.write(`${error.message}\n`)
    return 1
  }
}

async function runShowCommand(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (argv.includes('--meta')) return await runShowMetaCommand(argv)
  const positional = argv.filter((arg) => !arg.startsWith('--'))
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const equals = arg.indexOf('=')
    if (equals < 0) flags.add(arg)
    else values.set(arg.slice(0, equals), arg.slice(equals + 1))
  }
  const unknown = [
    ...[...flags].filter((flag) => !SHOW_FLAGS.has(flag)),
    ...[...values.keys()].filter((flag) => !SHOW_VALUE_FLAGS.has(flag)).map((flag) => `${flag}=`),
  ]
  if (positional.length !== 1 || unknown.length > 0) {
    if (unknown.length > 0) process.stderr.write(`unknown flag ${unknown.join(', ')}\n`)
    process.stdout.write(`${USAGE}\n`)
    return 1
  }
  const path = positional[0]!
  const searchId = await firstLineSearchId(path)
  const text = await readFile(path, 'utf8')
  const state = replaySearchLedgerText(text, searchId, path)
  const split =
    state.header && state.header.splits.selection.tasks.length > 0 ? 'selection' : 'train'
  const lenses = showLenses(state, path, flags, values)
  if (flags.has('--json')) {
    if (lenses.length === 0) {
      process.stderr.write('--json needs a lens flag\n')
      return 1
    }
    const json = Object.fromEntries(lenses.map((lens) => [lens.name, lens.result]))
    process.stdout.write(`${JSON.stringify(json, null, 2)}\n`)
    return 0
  }
  const sections = [
    renderSearchSummary(state, { split }),
    ...searchPlanSections(state, path),
    ...lenses.map((lens) => lens.text),
  ]
  process.stdout.write(`${sections.join('\n\n')}\n`)
  return 0
}

/**
 * The plan a search opened with and, once closed, that plan against the
 * realized ledger. Empty for a search that opened without a plan. The summary
 * above stays what a proposer reads; the plan is for whoever runs the search.
 */
function searchPlanSections(state: SearchStateView, ledgerPath: string): string[] {
  const read = ledgerBlobReader(ledgerPath)
  const plan = storedSearchPlan(state, read)
  if (!plan) return []
  const report = storedSearchPlanReport(state, read)
  return [renderSearchPlan(plan), ...(report ? [renderSearchPlanReport(report)] : [])]
}

async function runShowMetaCommand(argv: string[]): Promise<number> {
  const paths: string[] = []
  let objective: string | undefined
  let json = false
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!
    if (token === '--meta') continue
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--objective') {
      objective = argv[++index]
      if (objective === undefined) throw new Error(`--objective needs a value\n${USAGE}`)
      continue
    }
    if (token.startsWith('--')) throw new Error(`unknown flag ${token}\n${USAGE}`)
    paths.push(token)
  }
  if (paths.length === 0) throw new Error(`show --meta needs at least one ledger\n${USAGE}`)
  const states = []
  for (const path of paths) {
    const searchId = await firstLineSearchId(path)
    states.push(replaySearchLedgerText(await readFile(path, 'utf8'), searchId, path))
  }
  const lens = metaSearch(states, objective === undefined ? {} : { objective })
  process.stdout.write(
    json ? `${JSON.stringify({ metaSearch: lens }, null, 2)}\n` : `${renderMetaSearchText(lens)}\n`,
  )
  return 0
}

const SHOW_FLAGS = new Set([
  '--edit-credit',
  '--json',
  '--tree',
  '--operator-yield',
  '--front',
  '--task-matrix',
  '--landscape',
  '--skill-manifold',
  '--estimates',
  '--screen',
  '--noise-floor',
])

/** Flags that take a value, written `--name=value`. */
const SHOW_VALUE_FLAGS = new Set(['--comparison-units', '--confidence'])

/** A numeric `--name=value`; undefined when the flag is absent. */
function numericFlag(values: ReadonlyMap<string, string>, name: string): number | undefined {
  const text = values.get(name)
  if (text === undefined) return undefined
  const value = Number(text)
  if (text.trim() === '' || !Number.isFinite(value)) {
    throw new Error(`${name} needs a number, got ${JSON.stringify(text)}\n${USAGE}`)
  }
  return value
}

function showLenses(
  state: SearchStateView,
  ledgerPath: string,
  flags: ReadonlySet<string>,
  values: ReadonlyMap<string, string> = new Map(),
): Array<{ name: string; result: unknown; text: string }> {
  const lenses: Array<{ name: string; result: unknown; text: string }> = []
  if (flags.has('--tree')) {
    const result = tree(state)
    lenses.push({ name: 'tree', result, text: renderTreeText(result.data) })
  }
  if (flags.has('--operator-yield')) {
    const result = operatorYield(state)
    lenses.push({ name: 'operatorYield', result, text: renderOperatorYieldText(result.data) })
  }
  if (flags.has('--front')) {
    const result = front(state)
    lenses.push({ name: 'front', result, text: renderFrontText(result.data) })
  }
  if (flags.has('--task-matrix')) {
    const result = taskMatrix(state)
    lenses.push({ name: 'taskMatrix', result, text: renderTaskMatrixText(result.data) })
  }
  if (flags.has('--edit-credit')) {
    const result = editCredit(state, { readArtifact: ledgerBlobReader(ledgerPath) })
    lenses.push({ name: 'editCredit', result, text: editCreditText(result) })
  }
  if (flags.has('--landscape')) {
    const read = ledgerBlobReader(ledgerPath)
    const result = landscape(
      state,
      surfaceTextEdits((surface) => read(surface.artifact) ?? null),
    )
    lenses.push({ name: 'landscape', result, text: formatLandscape(result) })
  }
  if (flags.has('--skill-manifold')) {
    const result = skillManifold(state)
    lenses.push({ name: 'skillManifold', result, text: formatSkillManifold(result) })
  }
  if (flags.has('--estimates')) {
    const result = reportedEstimates(state)
    lenses.push({ name: 'reportedEstimates', result, text: formatReportedEstimates(result) })
  }
  if (flags.has('--screen')) {
    const result = screenFalseDrop(state)
    lenses.push({ name: 'screenFalseDrop', result, text: formatScreenFalseDrop(result) })
  }
  if (flags.has('--noise-floor')) {
    const comparisonUnits = numericFlag(values, '--comparison-units')
    const confidence = numericFlag(values, '--confidence')
    const result = isNoiseFloorSearch(state)
      ? noiseFloor(state, {
          ...(comparisonUnits === undefined ? {} : { comparisonUnits }),
          ...(confidence === undefined ? {} : { confidence }),
        })
      : null
    const text = result
      ? formatNoiseFloor(result)
      : `noise floor: this search did not run as an A/A (expansion policy ${state.header?.policy.expansion ?? 'unknown'})`
    lenses.push({ name: 'noiseFloor', result, text })
  }
  return lenses
}

/**
 * Reads a blob a ledger names: at its `file:` URI, else under `blobs/` beside
 * the ledger, where `SearchRecorder` writes them. Bytes that do not hash to the
 * reference's digest and length read as unavailable, never as content.
 */
export function ledgerBlobReader(
  ledgerPath: string,
): (ref: SearchArtifactRef) => unknown | undefined {
  const cache = new Map<string, unknown>()
  return (ref) => {
    if (cache.has(ref.sha256)) return cache.get(ref.sha256)
    const hex = ref.sha256.slice('sha256:'.length)
    const candidates = [join(dirname(ledgerPath), 'blobs', `${hex}.json`)]
    if (ref.uri.startsWith('file:')) candidates.unshift(fileURLToPath(ref.uri))
    let value: unknown
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue
      const bytes = readFileSync(candidate)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== hex || bytes.byteLength !== ref.byteLength) continue
      try {
        value = JSON.parse(bytes.toString('utf8'))
      } catch {
        // Verified bytes that are not JSON are not content a lens can read.
      }
      break
    }
    cache.set(ref.sha256, value)
    return value
  }
}

function renderTreeText(data: TreeData): string {
  const lines = [
    `tree: ${data.nodeCount} node${data.nodeCount === 1 ? '' : 's'}, ${data.edgeCount} edge${data.edgeCount === 1 ? '' : 's'}`,
  ]
  const walk = (node: TreeNode, prefix: string, isLast: boolean): void => {
    const branch = prefix === '' ? '' : isLast ? '└─ ' : '├─ '
    const op = node.operator ? `${node.operator} → ` : ''
    const rung = node.rung === null ? '' : ` rung ${node.rung}`
    const depth = node.depth === null ? ' depth unknown' : ''
    const cost =
      node.unknownCostCells === 0
        ? `$${node.knownCostUsd.toFixed(2)}`
        : `$${node.knownCostUsd.toFixed(2)} known + at least $${node.floorUsd.toFixed(2)} over ${node.unknownCostCells} unknown-cost cell${node.unknownCostCells === 1 ? '' : 's'}`
    lines.push(
      `${prefix}${branch}${op}${node.nodeId} (${node.status ?? 'undecided'}${rung}${depth}) ${cost}`,
    )
    const childPrefix = prefix + (prefix === '' ? '' : isLast ? '   ' : '│  ')
    node.children.forEach((child, index) => {
      walk(child, childPrefix, index === node.children.length - 1)
    })
  }
  data.roots.forEach((root, index) => {
    walk(root, '', index === data.roots.length - 1)
  })
  return lines.join('\n')
}

function renderOperatorYieldText(data: OperatorYieldData): string {
  const lines = [`operator yield (${data.split} split, gain per known $ of proposal + screen):`]
  if (data.rows.length === 0) lines.push('  no edges yet')
  for (const row of data.rows) {
    const y = row.yield
    const outcomes = Object.entries(row.outcomes)
      .filter(([, count]) => count > 0)
      .map(([status, count]) => `${status}=${count}`)
      .join(' ')
    const yieldText =
      y.method === 'none'
        ? y.n === 0
          ? 'yield: no measured children'
          : `yield unknown (${y.n} of ${INSUFFICIENT_FROM}, none)`
        : y.method === 'insufficient'
          ? `yield≈${y.mean!.toFixed(4)}/$ (${y.n} of ${INSUFFICIENT_FROM}, insufficient)`
          : `yield≈${y.mean!.toFixed(4)}/$ [${y.interval![0].toFixed(4)}, ${y.interval![1].toFixed(4)}] (${y.method}, ${y.intervalMethod}, n=${y.n})`
    const nodes = Object.values(row.outcomes).reduce((sum, count) => sum + count, 0)
    const reproposals = row.reproposals > 0 ? `, ${row.reproposals} re-proposals` : ''
    lines.push(
      `  ${row.operator}: ${row.proposals} proposals${reproposals} → ${nodes} node${nodes === 1 ? '' : 's'} (${outcomes || 'no decisions yet'}); ${yieldText}; ${row.excluded} excluded`,
    )
  }
  return lines.join('\n')
}

function renderFrontText(data: FrontData): string {
  const onFront = data.rows.filter((row) => row.onFront)
  const reasons = Object.entries(data.exclusions)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(', ')
  const lines = [
    `front (${data.split} split, axes: ${data.axes.join(', ')}): ${data.frontierSize} of ${data.rows.length} node(s) on the frontier, ${data.excludedCount} excluded${reasons ? ` (${reasons})` : ''}`,
  ]
  for (const row of onFront) {
    lines.push(
      `  ${row.nodeId}: score=${row.score!.toFixed(4)} on ${row.units} units (${row.method}) costPerCell=$${row.costPerCellUsd!.toFixed(4)}`,
    )
  }
  return lines.join('\n')
}

function renderTaskMatrixText(data: TaskMatrixData): string {
  const lines = [
    `task matrix (${data.split} split, ${data.direction}): ${data.nodeIds.length} node(s) × ${data.unitIds.length} unit(s), ${data.nodeClusters.length} node cluster(s), ${data.unitClusters.length} unit cluster(s)`,
  ]
  if (data.sampling) {
    lines.push(
      `  clustered ${data.sampling.nodesClustered} of ${data.sampling.nodesTotal} nodes (cap ${data.sampling.cap}), evenly sampled in registration order; unit clusters and specialist gains use the same nodes`,
    )
  }
  for (const row of data.specialistGain) {
    const gain =
      row.gain === null
        ? `insufficient (${row.insufficient})`
        : `${row.gain.toFixed(4)} (best ${row.bestNodeId}, ${row.nodesContributing} nodes on ${row.unitIds.length} units)`
    lines.push(`  cluster ${row.clusterId} [${row.unitIds.join(', ')}]: specialist gain ${gain}`)
  }
  return lines.join('\n')
}

function parseShipArgs(argv: string[]): { path: string; flags: Record<string, string> } {
  const flags: Record<string, string> = {}
  const positional: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const [name, inline] = token.slice(2).split('=', 2) as [string, string | undefined]
    if (name !== 'run-kind' && name !== 'content') throw new Error(`unknown flag --${name}`)
    const value = inline ?? argv[++index]
    if (value === undefined) throw new Error(`--${name} needs a value`)
    flags[name] = value
  }
  if (positional.length !== 1) throw new Error(USAGE)
  return { path: positional[0]!, flags }
}

/** The ledger names its search on every line; read the first. */
export async function firstLineSearchId(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    // A line longer than one request's limit cannot ship anyway.
    const bytes = Buffer.alloc(SEARCH_LEDGER_BATCH_MAX_BYTES + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, 0)
    const newline = bytes.subarray(0, bytesRead).indexOf(0x0a)
    if (newline < 0) throw new Error(`${path} holds no complete ledger line`)
    const first = JSON.parse(bytes.toString('utf8', 0, newline)) as { searchId?: unknown }
    if (typeof first.searchId !== 'string') throw new Error(`${path} line 1 names no searchId`)
    return first.searchId
  } finally {
    await handle.close()
  }
}
