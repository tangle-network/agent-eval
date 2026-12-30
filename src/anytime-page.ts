/**
 * The page people open to see how each arm spent its budget and what it had to show at every
 * point: one self-contained HTML string rendered from `analyzeAnytime`, with every retained
 * version one click away. It computes no result of its own, and no run is left out of it.
 */

import { homedir } from 'node:os'
import {
  type AnytimeAmounts,
  type AnytimeAnalysis,
  type AnytimeCurvePoint,
  type AnytimeMissing,
  type AnytimePath,
  type AnytimePoint,
  MISSING_WORDS,
} from './anytime'
import type { RetainedAttempt } from './campaign/checkpoints'
import type { ResourceAxis } from './campaign/run-arms'
import type { CheckpointSpend } from './campaign/types'
import { ValidationError } from './errors'
import {
  escapeHtml as esc,
  extent,
  grouped,
  htmlPage,
  plural,
  section,
  ticks,
} from './reporting-html'
import { redactForShare, shareAllowed } from './trace/redact'

/**
 * The analysis with credentials, personal data and this machine's directories removed, or a
 * refusal when something that must not leave survives. What a page or an export shows by default.
 * `redactForShare` decides what goes. It reads fields by name, so work stays structured until it
 * is drawn, and text that holds JSON is opened for it.
 */
export function shareableAnytime(analysis: AnytimeAnalysis): AnytimeAnalysis {
  const inRun = (attempt: RetainedAttempt): RetainedAttempt => ({
    ...attempt,
    dir: attempt.dir.slice(Math.max(0, attempt.dir.lastIndexOf(attempt.cellId))),
  })
  const home = homedir()
  const { opened, close } = openJsonText({
    ...analysis,
    paths: analysis.paths.map((path) => ({
      ...path,
      attempt: path.attempt && inRun(path.attempt),
      earlier: path.earlier.map(inRun),
    })),
  })
  const { value, verdict } = redactForShare(
    withoutLocalPaths(
      opened,
      [home, process.cwd(), ...analysis.paths.flatMap(({ attempt }) => attempt?.dir ?? [])],
    ),
    { profile: 'share', ...(home.length > 3 ? { knownSecrets: [home] } : {}) },
  )
  if (!shareAllowed(verdict)) {
    throw new ValidationError(
      `this run cannot be shared: ${verdict.status}. Ask for a private page to read it yourself`,
    )
  }
  return close(value)
}

/** Key of the stand-in for a text that holds JSON. No JSON an arm writes by accident has it. */
const OPENED = '\u0000json'

/**
 * Every text that is itself a JSON object or array beside its parsed form, so that rules by field
 * name and by line see inside it. `close` puts the text back, rewritten only where the parsed form
 * lost something.
 */
function openJsonText<T>(value: T): { opened: unknown; close: (redacted: unknown) => T } {
  const originals: string[] = []
  const open = (item: unknown): unknown => {
    if (typeof item === 'string') {
      if (!/^\s*[[{]/.test(item)) return item
      let parsed: unknown
      try {
        parsed = JSON.parse(item)
      } catch {
        return item
      }
      originals.push(JSON.stringify(parsed))
      return { [OPENED]: originals.length - 1, parsed: open(parsed), written: item }
    }
    return mapChildren(item, open)
  }
  const close = (item: unknown): unknown => {
    if (item !== null && typeof item === 'object' && OPENED in item) {
      const { parsed, written, [OPENED]: index } = item as Record<string, unknown>
      const now = close(parsed)
      const same = JSON.stringify(now) === originals[index as number]
      return same ? written : JSON.stringify(now, null, String(written).includes('\n') ? 2 : 0)
    }
    return mapChildren(item, close)
  }
  return { opened: open(value), close: (redacted) => close(redacted) as T }
}

function mapChildren(
  item: unknown,
  of: (child: unknown) => unknown,
  key: (name: string) => string = (name) => name,
): unknown {
  if (Array.isArray(item)) return item.map(of)
  if (item === null || typeof item !== 'object') return item
  return Object.fromEntries(Object.entries(item).map(([name, child]) => [key(name), of(child)]))
}

/** Where machines usually keep people's and customers' files. */
const LOCAL_ROOTS =
  'Users home root workspace workspaces tmp private var opt srv mnt media data Volumes'.split(' ')

/**
 * Paths under the usual roots, and under the roots of `here`, become `[local path N]`: one number
 * per path, so two tasks named by path stay two tasks. Other absolute paths stay, since nothing
 * tells them from a route such as `/api/users`.
 */
function withoutLocalPaths<T>(value: T, here: readonly string[]): T {
  const roots = new Set([
    ...LOCAL_ROOTS,
    ...here.flatMap((dir) => (dir.startsWith('/') ? dir.split('/')[1] || [] : [])),
  ])
  const names = [...roots].map((name) => name.replace(/[^\w-]/g, '\\$&')).join('|')
  const root = String.raw`\/(?:${names})(?=\/)`
  const pattern = new RegExp(
    [
      // Quoted, as in most system errors: up to the closing quote, spaces included.
      String.raw`(?<=(["'\x60]))${root}[^\n]*?(?=\1)`,
      // Bare: up to a space or closing mark. A URL's own path follows its host, so it stays. A
      // path may also follow an escaped line break, or a flag such as `-I` without a space.
      String.raw`(?<=^|[^\w./-]|file:\/\/|\\[nrt]|(?:^|\s)-[A-Za-z])${root}[^\s"'\x60<>|;,)\]}]*`,
      String.raw`(?<=^|\W|\\[nrt])[A-Za-z]:(?:\\{1,2}|\/(?!\/))[^\s"'\x60<>|;,)\]}]+`,
    ].join('|'),
    'g',
  )
  const numbers = new Map<string, number>()
  const clean = (text: string) =>
    text.replace(pattern, (path) => {
      const number = numbers.get(path) ?? numbers.size + 1
      numbers.set(path, number)
      return `[local path ${number}]`
    })
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return clean(item)
    return mapChildren(item, walk, clean)
  }
  return walk(value) as T
}

/** Render the page. The default removes what must not be shared; `private` shows the bytes. */
export function renderAnytimePage(
  analysis: AnytimeAnalysis,
  options: { private?: boolean } = {},
): string {
  const a = options.private ? analysis : shareableAnytime(analysis)
  const tasks = [...new Set(a.paths.map(({ taskId }) => taskId))]
  const title = `${a.arms.length} ways to do ${plural(tasks.length, 'task')}`
  const drawn = scaleOf(a)
  // The verdict already gives its own reasons; the other limits stand right under it.
  const limits = a.notShown.filter((line) => !a.decision.some(({ why }) => line.includes(why)))
  // Few tasks are read run by run; many are read as an average first.
  const sections = [
    section('Every run', everyRun(a, tasks, drawn)),
    section('On average', averages(a, drawn)),
  ]
  return htmlPage({
    title,
    description: `What each of ${a.arms.map(({ arm }) => arm).join(', ')} had to show by ${AXIS_NAME[a.axis]}, over ${plural(a.paths.length, 'run')}.`,
    style: STYLE,
    body: [
      `<h1>${esc(title)}</h1>`,
      `<div class="decision">${verdict(a)}</div>`,
      ...(limits.length > 0
        ? [section('Not shown', `<ul>${limits.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`)]
        : []),
      ...(tasks.length > OPEN_TASKS ? sections.reverse() : sections),
      section('Arms', armTable(a)),
      section('Runs', runTable(a)),
      drawers(a),
    ].join('\n'),
  })
}

const AXIS_NAME: Record<ResourceAxis, string> = {
  elapsedMs: 'elapsed time',
  tokens: 'tokens',
  usd: 'dollars',
}

const ENDED: Record<RetainedAttempt['ended'], string> = {
  finished: 'finished',
  'dispatch-failed': 'failed',
  'judge-failed': 'finished, not judged',
  unsettled: 'no result: killed, or still running',
}

/** Tasks a page opens with; the rest are one click away, not left out. */
const OPEN_TASKS = 6

/** Categorical slots in their validated order; an arm past the last one is drawn in gray. */
const SLOTS = 8

const STYLE = `
:root{--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--s5:#ee7fac;--s6:#008a17;--s7:#6a4ce2;--s8:#ec4647}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef;--s8:#eb6263}}
:root[data-theme="dark"]{--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef;--s8:#eb6263}
main{max-width:1240px}h3{font-size:14px;margin:18px 0 6px}
.a0{--c:var(--flat)}${Array.from({ length: SLOTS }, (_, i) => `.a${i + 1}{--c:var(--s${i + 1})}`).join('')}
.chip{display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--c);margin-right:6px}
.verdict{font-size:17px}.verdict b{font-weight:650}
.panels{display:grid;gap:10px;overflow-x:auto;padding-bottom:4px}.panels figure{margin:0}
.panels figcaption{color:var(--text);font-weight:600}
.own{fill:none;stroke:var(--c);stroke-width:2.25;stroke-linejoin:round}
.best{fill:none;stroke:var(--c);stroke-width:1;stroke-opacity:.75}
.other{fill:none;stroke:var(--flat);stroke-width:1;stroke-opacity:.35}
.band{fill:var(--c);fill-opacity:.1}
.lane{stroke:var(--c);stroke-width:1.5;stroke-opacity:.55}.track{stroke:var(--grid);stroke-width:1}
.budget{stroke:var(--text-2);stroke-width:1;stroke-dasharray:3 3}.budget.also{stroke-opacity:.4}
.mark{stroke:var(--text);stroke-width:1.25}
.v{fill:var(--c);stroke:var(--panel);stroke-width:1.5}.v.kept{fill:var(--panel);stroke:var(--c)}
.v.unscored{fill:var(--panel);stroke:var(--text-3)}
.hit{fill:transparent}a:hover .v,a:focus .v{stroke:var(--text);stroke-width:2}
svg .end{font-size:10px;fill:var(--text);font-weight:600}svg .q{fill:var(--text-2);text-decoration:underline}
.key{display:flex;flex-wrap:wrap;gap:4px 18px;font-size:12px;color:var(--text-2);margin:8px 0 12px;align-items:center}
.key svg{width:26px;height:12px;display:inline-block;vertical-align:middle;margin-right:5px}
td.wrap,th.wrap{white-space:normal;text-align:left;min-width:180px}td.left,th.left{text-align:left}
.bad{color:var(--worse);font-weight:600}
.drawer{display:none}
.drawer:target{display:block;position:fixed;inset:0 0 0 auto;width:min(640px,100%);overflow:auto;z-index:5;
background:var(--panel);border-left:1px solid var(--border);padding:20px;box-shadow:-12px 0 40px rgba(0,0,0,.18)}
.drawer nav{display:flex;gap:14px;font-size:13px}.drawer nav a:last-child{margin-left:auto}
.drawer h3{font-size:18px;margin:14px 0 8px}
.drawer dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;font-size:13px;margin:0 0 12px}
.drawer dt{color:var(--text-3)}.drawer dd{margin:0;overflow-wrap:anywhere}
.drawer pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;
background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:12px}
a{color:var(--accent)}
`

// ── Numbers in words ─────────────────────────────────────────────────

function amount(axis: ResourceAxis, value: number | null): string {
  if (value === null) return 'unknown'
  if (axis === 'usd') return `$${value < 0.1 ? Number(value.toPrecision(2)) : value.toFixed(2)}`
  if (axis === 'tokens') return grouped(value)
  if (value < 1000) return `${Math.round(value)} ms`
  if (value < 120_000) return `${Number((value / 1000).toFixed(1))} s`
  return `${Number((value / 60_000).toFixed(1))} min`
}

/** One unit for the whole axis, so its labels compare. */
function tickText(axis: ResourceAxis, value: number, max: number): string {
  const short = (v: number) => Number(v.toPrecision(3)).toString()
  if (value === 0) return '0'
  if (axis === 'usd') return `$${short(value)}`
  if (axis === 'tokens') return max >= 1000 ? `${short(value / 1000)}k` : short(value)
  if (max >= 120_000) return `${short(value / 60_000)}m`
  return max >= 1000 ? `${short(value / 1000)}s` : `${short(value)}ms`
}

/** The known axes of an amount, the one the page is drawn on first. */
function amounts(a: AnytimeAnalysis, known: AnytimeAmounts): string {
  const axes: ResourceAxis[] = ['tokens', 'usd', 'elapsedMs']
  axes.sort((p, q) => Number(q === a.axis) - Number(p === a.axis))
  const parts = axes.flatMap((axis) =>
    known[axis] === null
      ? axis === a.axis
        ? [`${axis === 'tokens' ? 'tokens' : axis === 'usd' ? 'cost' : 'time'} unknown`]
        : []
      : [`${amount(axis, known[axis])}${axis === 'tokens' ? ' tokens' : ''}`],
  )
  return parts.join(', ')
}

const quality = (value: number | null) =>
  value === null ? '—' : Number(value.toFixed(3)).toString()

function spendText(spend: CheckpointSpend): string {
  const read = `${spend.tokens === null ? 'unknown' : grouped(spend.tokens)} tokens, ${amount('usd', spend.usd)}`
  const from =
    spend.source === 'executor'
      ? ` (read by ${spend.meter ?? 'the executor'})`
      : spend.source === 'receipts'
        ? ' (settled receipts)'
        : ''
  return `${read}${from}${spend.unknown ? `. Unknown because ${spend.unknown}` : ''}`
}

const slotOf = (a: AnytimeAnalysis, arm: string) => {
  const index = a.arms.findIndex((entry) => entry.arm === arm)
  return `a${index < SLOTS ? index + 1 : 0}`
}

const versionId = (a: AnytimeAnalysis, path: AnytimePath, { checkpoint }: AnytimePoint) =>
  `r${a.paths.indexOf(path)}v${checkpoint.seq}`

// ── The answer ───────────────────────────────────────────────────────

function verdict(a: AnytimeAnalysis): string {
  const at = a.budget && `${amount(a.budget.axis, a.budget.decideAt)}${a.budget.axis === 'tokens' ? ' tokens' : ''}`
  const lines = a.decision.map(({ arm, verdict, why }) => {
    const words =
      verdict === 'not-shown'
        ? `<b>Not shown</b> whether ${esc(arm)} beats ${esc(a.baseline)} by ${at}`
        : `${esc(arm)} is <b>${verdict}</b> than ${esc(a.baseline)} by ${at}`
    return `<p class="verdict">${words}: ${esc(why)}.</p>`
  })
  if (lines.length === 0) {
    lines.push(
      `<p class="verdict"><b>No verdict.</b> ${
        a.budget === null
          ? 'No budget was declared before the run, so this view is exploratory.'
          : a.budget.axis === a.axis
            ? 'There is only one arm.'
            : `The comparison was declared at ${at}; this view by ${AXIS_NAME[a.axis]} is exploratory.`
      }</p>`,
    )
  }
  if (a.decision.length > 0) lines.push(besideVerdict(a), ruleText(a))
  const judges = Object.keys(a.judges)
  const failed = a.paths.filter(({ attempt }) => attempt === null || attempt.ended !== 'finished')
  const unformed = a.paths.filter(({ formation }) => formation.formed === false).length
  const checked = a.paths.some(({ formation }) => formation.formed !== null)
  lines.push(
    `<p class="note">${plural(a.paths.length, 'assigned run')}, ${failed.length} without a finished attempt, ` +
      `${checked ? `${unformed} where the declared team never formed` : 'whether the teams formed was not checked'}. ` +
      `${judges.length > 0 ? `Scored after the run by ${esc(judges.join(', '))}. ${judgingText(a)}` : 'Nothing has been scored yet.'}</p>`,
  )
  return lines.join('')
}

/** What a mean difference does not say: what each side had spent, and what the worst cases were. */
function besideVerdict(a: AnytimeAnalysis): string {
  const signed = (value: number) => `${value > 0 ? '+' : ''}${quality(value)}`
  const rows = a.spend.map(({ arm, handedIn, inAll, overCap }) => {
    const step = a.curves.find((entry) => entry.arm === arm && entry.at === a.budget!.decideAt)!
    const { mean, empty, read, assigned } = step.submitted
    const losses = a.decision.find((entry) => entry.arm === arm)?.losses
    return (
      `<tr><td class="left ${slotOf(a, arm)}"><span class="chip"></span>${esc(arm)}</td>` +
      `<td>${quality(mean)}<span class="sub">${read} of ${assigned} runs read${empty > 0 ? `, ${empty} with nothing handed in` : ''}</span></td>` +
      `<td>${amounts(a, handedIn)}</td>` +
      `<td>${amounts(a, inAll)}${overCap > 0 ? `<span class="sub">${plural(overCap, 'run')} past the cap</span>` : ''}</td>` +
      (losses
        ? `<td>${losses.lost} of ${losses.units}</td>` +
          `<td class="wrap">${losses.worst.map(({ unit, delta }) => `${signed(delta)} on ${esc(unit)}`).join('<br>') || 'none'}</td>` +
          `<td>${losses.collapsed} of ${losses.units}</td>`
        : '<td>—</td><td class="wrap">—</td><td>—</td>') +
      '</tr>'
    )
  })
  const collapse = quality(a.decision[0]!.losses.collapse)
  return (
    '<div class="scroll"><table><thead><tr><th class="left">Arm</th><th>Mean score by then</th><th>That work had cost, on average</th><th>Spent in all, on average</th>' +
    `<th>Units it lost</th><th class="wrap">Worst losses</th><th>Lost ${collapse} or more</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
  )
}

/** Choices made when the scores were read. Another choice could have given another verdict. */
function ruleText({ rule }: AnytimeAnalysis): string {
  const { decidedBy, ownValue, margin, confidence, failure } = rule
  const from =
    decidedBy.length === 0
      ? 'No score decided anything yet'
      : ownValue
        ? `Decided by a value read from ${esc(decidedBy.join(' and '))}`
        : `Decided by the score of ${esc(decidedBy.join(' and '))}`
  return (
    `<p class="note">${from}, with a margin of ${margin} and ${Number((confidence * 100).toFixed(2))}% confidence shared by all arms. ` +
    `A failed run was the ${failure === 'service' ? "service's fault" : "service's or the agent's fault as the caller judged it"}. ` +
    'These were chosen when the scores were read; only the budget was declared before the run.</p>'
  )
}

function judgingText({ judging: { calls, tokens, usd } }: AnytimeAnalysis): string {
  if (calls === 0) return 'The judges recorded no paid call.'
  const read = `${tokens === null ? 'unknown' : grouped(tokens)} tokens, ${amount('usd', usd)}`
  return `The judges cost ${read} over ${plural(calls, 'call')}, charged to no arm.`
}

// ── Every run ────────────────────────────────────────────────────────

interface Drawn {
  xMax: number
  y: [number, number]
}

/** One scale for the whole page, so any two panels compare. */
function scaleOf(a: AnytimeAnalysis): Drawn {
  const xs = a.paths.flatMap((path) => [endOf(a, path) ?? 0, ...path.points.map(({ at }) => at ?? 0)])
  if (a.budget && a.budget.axis === a.axis) xs.push(a.budget.decideAt)
  const values = a.paths.flatMap(({ points }) => points.flatMap(({ value }) => value ?? []))
  const xMax = xs.reduce((max, x) => Math.max(max, x), 0) || 1
  return { xMax, y: values.length > 0 ? extent(values, a.scoreRange) : [...a.scoreRange] }
}

function endOf(a: AnytimeAnalysis, path: AnytimePath): number | null {
  const { attempt, points } = path
  const end = attempt && path.end[a.axis]
  const last = points.reduce<number | null>((max, { at }) => at ?? max, null)
  return end === null ? last : Math.max(end, last ?? 0)
}

const [W, L, R, T, PLOT, AXIS, LANE] = [290, 34, 20, 8, 128, 20, 15]

function everyRun(a: AnytimeAnalysis, tasks: readonly string[], drawn: Drawn): string {
  const rows = tasks.map((task) => {
    const panels = a.arms.map(({ arm }) => panel(a, task, arm, drawn)).join('')
    return (
      `<h3>${esc(task)}</h3>` +
      `<div class="panels" style="grid-template-columns:repeat(${a.arms.length},minmax(210px,1fr))">${panels}</div>`
    )
  })
  const folded =
    rows.length > OPEN_TASKS
      ? `<details><summary>${plural(rows.length - OPEN_TASKS, 'more task')}</summary>${rows.slice(OPEN_TASKS).join('')}</details>`
      : ''
  const line = (body: string, text: string) =>
    `<span class="a1"><svg viewBox="0 0 26 12" aria-hidden="true">${body}</svg>${text}</span>`
  return [
    `<p class="note">Score against ${AXIS_NAME[a.axis]}, one line per repetition, with the other arms behind in gray. ` +
      'Below each plot, one track per repetition runs from its start to its end. Open any dot to read that version.</p>',
    '<div class="key">',
    line('<path class="own" d="M1 9H12V3H25"/>', 'latest work submitted'),
    line('<path class="best" d="M1 9H12V3H25"/>', 'best score seen so far'),
    line('<circle class="v" cx="13" cy="6" r="4"/>', 'submitted version'),
    line('<circle class="v kept" cx="13" cy="6" r="4"/>', 'kept, not submitted'),
    line('<circle class="v unscored" cx="13" cy="6" r="4"/>', 'no score'),
    line('<path class="mark" d="M13 1V11"/>', a.axis === 'elapsedMs' ? 'recorded event' : 'labelled version'),
    '<span>● finished &nbsp; ✕ failed &nbsp; ▶ no result &nbsp; ? versions of unknown spend</span>',
    '</div>',
    ...rows.slice(0, OPEN_TASKS),
    folded,
  ].join('\n')
}

/** Submitted work as steps. The line breaks where spend or the score is unknown. */
function submittedSteps(
  { points }: AnytimePath,
  end: number | null,
  sx: (v: number) => number,
  sy: (v: number) => number,
): string {
  let d = ''
  let known = 0
  let drawing = false
  for (const { checkpoint, at, value } of points) {
    if (at !== null) known = at
    if (!checkpoint.submitted) continue
    if (at === null || value === null) {
      if (drawing) d += `H${sx(known)}`
      drawing = false
      continue
    }
    d += drawing ? `H${sx(at)}V${sy(value)}` : `M${sx(at)} ${sy(value)}`
    drawing = true
  }
  return drawing && end !== null ? `${d}H${sx(end)}` : d
}

function bestSteps(
  { points }: AnytimePath,
  end: number | null,
  sx: (v: number) => number,
  sy: (v: number) => number,
): string {
  let d = ''
  let best = -Infinity
  for (const { at, value } of points) {
    if (at === null || value === null || value <= best) continue
    d += best === -Infinity ? `M${sx(at)} ${sy(value)}` : `H${sx(at)}V${sy(value)}`
    best = value
  }
  return d && end !== null ? `${d}H${sx(end)}` : d
}

function versionLink(
  a: AnytimeAnalysis,
  path: AnytimePath,
  point: AnytimePoint,
  x: number,
  y: number,
  radius: number,
): string {
  const { checkpoint, at, value } = point
  const kind = value === null ? ' unscored' : checkpoint.submitted ? '' : ' kept'
  const tip = [
    `${path.arm}, repetition ${path.rep + 1}, version ${checkpoint.seq}`,
    checkpoint.label,
    checkpoint.member && `by ${checkpoint.member}`,
    value === null ? 'no score' : `score ${quality(value)}`,
    `at ${amount(a.axis, at)}`,
  ].filter(Boolean)
  return (
    `<a href="#${versionId(a, path, point)}"><title>${esc(tip.join(' · '))}</title>` +
    `<circle class="hit" cx="${x}" cy="${y}" r="9"/><circle class="v${kind}" cx="${x}" cy="${y}" r="${radius}"/></a>`
  )
}

function panel(a: AnytimeAnalysis, task: string, arm: string, { xMax, y: [y0, y1] }: Drawn): string {
  const here = a.paths.filter(({ taskId }) => taskId === task)
  const own = here.filter((path) => path.arm === arm)
  const H = T + PLOT + AXIS + own.length * LANE + 4
  const round = (v: number) => Number(v.toFixed(1))
  const sx = (v: number) => round(L + (v / xMax) * (W - L - R))
  const sy = (v: number) => round(T + PLOT - ((v - y0) / (y1 - y0 || 1)) * PLOT)
  // Repetitions that score alike would hide each other; each sits two pixels from the last.
  const dodged = (index: number) => (v: number) =>
    round(sy(v) + (index - (own.length - 1) / 2) * 2)
  const parts: string[] = []
  for (const t of ticks(y0, y1, 4)) {
    parts.push(`<line class="grid" x1="${L}" x2="${W - R}" y1="${sy(t)}" y2="${sy(t)}"/>`)
    parts.push(`<text x="${L - 5}" y="${sy(t) + 4}" text-anchor="end">${Number(t.toPrecision(3))}</text>`)
  }
  for (const t of ticks(0, xMax, 4)) {
    parts.push(
      `<text x="${sx(t)}" y="${T + PLOT + 14}" text-anchor="middle">${tickText(a.axis, t, xMax)}</text>`,
    )
  }
  if (a.budget && a.budget.axis === a.axis) {
    for (const at of [a.budget.decideAt, ...(a.budget.alsoAt ?? [])]) {
      if (at > xMax) continue
      const main = at === a.budget.decideAt
      parts.push(
        `<line class="budget${main ? '' : ' also'}" x1="${sx(at)}" x2="${sx(at)}" y1="${T}" y2="${H - 4}">` +
          `<title>${main ? 'The arms are compared here' : 'Also read here'}: ${amount(a.axis, at)}</title></line>`,
      )
    }
  }
  for (const path of here) {
    if (path.arm !== arm) {
      parts.push(`<path class="other" d="${submittedSteps(path, endOf(a, path), sx, sy)}"/>`)
    }
  }
  own.forEach((path, index) => {
    const end = endOf(a, path)
    parts.push(`<path class="best" d="${bestSteps(path, end, sx, dodged(index))}"/>`)
    parts.push(`<path class="own" d="${submittedSteps(path, end, sx, dodged(index))}"/>`)
  })
  own.forEach((path, index) => {
    const radius = path.points.length > 12 ? 2.25 : 3.5
    for (const point of path.points) {
      if (point.at === null || point.value === null) continue
      parts.push(versionLink(a, path, point, sx(point.at), dodged(index)(point.value), radius))
    }
    parts.push(lane(a, path, T + PLOT + AXIS + index * LANE + LANE / 2, sx))
  })
  const label = `Score of ${arm} on ${task} against ${AXIS_NAME[a.axis]}, ${plural(own.length, 'run')}`
  return (
    `<figure class="${slotOf(a, arm)}"><figcaption><span class="chip"></span>${esc(arm)}</figcaption>` +
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${parts.join('')}</svg></figure>`
  )
}

/** One repetition from its start to its end: nothing about a run is only in the score plot. */
function lane(a: AnytimeAnalysis, path: AnytimePath, y: number, sx: (v: number) => number): string {
  const { attempt, points, marks, rep } = path
  const text = (x: number, body: string, title: string, anchor = 'start') =>
    `<text class="end" x="${x}" y="${y + 4}" text-anchor="${anchor}">${body}<title>${esc(title)}</title></text>`
  const parts = [
    `<text x="${L - 5}" y="${y + 4}" text-anchor="end">${rep + 1}</text>`,
    `<line class="track" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/>`,
  ]
  if (attempt === null) return parts.concat(text(L + 4, 'never started', 'never started')).join('')
  const end = endOf(a, path)
  if (end !== null) {
    parts.push(`<line class="lane" x1="${L}" x2="${sx(end)}" y1="${y}" y2="${y}"/>`)
  }
  const tick = (x: number, title: string) =>
    `<path class="mark" d="M${x} ${y - 6}V${y + 6}"><title>${esc(title)}</title></path>`
  const before = path.before[a.axis]
  if (path.earlier.length > 0 && before !== null) {
    parts.push(
      tick(sx(before), `started again after ${plural(path.earlier.length, 'earlier attempt')}`),
    )
  }
  if (a.axis === 'elapsedMs' && before !== null) {
    for (const { elapsedMs, kind, label, member } of marks) {
      parts.push(
        tick(
          sx(before + elapsedMs),
          [kind, label, member, amount('elapsedMs', elapsedMs)].filter(Boolean).join(' · '),
        ),
      )
    }
  }
  for (const point of points) {
    if (point.at === null) continue
    const { label } = point.checkpoint
    if (label !== undefined && label !== 'returned') parts.push(tick(sx(point.at), label))
    parts.push(versionLink(a, path, point, sx(point.at), y, 2.75))
  }
  const why = attempt.error ?? attempt.unretained
  const ended = `${ENDED[attempt.ended]}${why ? `: ${why}` : ''}`
  const glyph = attempt.ended === 'dispatch-failed' ? '✕' : attempt.ended === 'unsettled' ? '▶' : '●'
  parts.push(text((end === null ? L : sx(end)) + 5, glyph, ended))
  const unplaced = points.filter(({ at }) => at === null)
  if (unplaced.length > 0) {
    parts.push(
      `<a href="#${versionId(a, path, unplaced[0]!)}"><text class="q" x="${W - 4}" y="${y + 4}" text-anchor="end">?` +
        `<title>${plural(unplaced.length, 'version')} of unknown spend</title></text></a>`,
    )
  }
  return parts.join('')
}

// ── Averages ─────────────────────────────────────────────────────────

function averages(a: AnytimeAnalysis, { xMax }: Drawn): string {
  // Its own scale: before an arm hands anything in, its mean lies below every score.
  const means = a.curves.flatMap(({ submitted, bestObserved }) => [
    ...(submitted.mean === null ? [] : [submitted.mean]),
    ...(bestObserved.mean === null ? [] : [bestObserved.mean]),
  ])
  const [y0, y1] = means.length > 0 ? extent(means, a.scoreRange) : a.scoreRange
  const [w, h, l, r, t, b] = [1100, 300, 44, 130, 12, 40]
  const round = (v: number) => Number(v.toFixed(1))
  const sx = (v: number) => round(l + (v / xMax) * (w - l - r))
  const sy = (v: number) => round(h - b - ((v - y0) / (y1 - y0 || 1)) * (h - t - b))
  const parts: string[] = []
  for (const v of ticks(y0, y1, 5)) {
    parts.push(`<line class="grid" x1="${l}" x2="${w - r}" y1="${sy(v)}" y2="${sy(v)}"/>`)
    parts.push(`<text x="${l - 6}" y="${sy(v) + 4}" text-anchor="end">${Number(v.toPrecision(3))}</text>`)
  }
  for (const v of ticks(0, xMax, 8)) {
    parts.push(
      `<text x="${sx(v)}" y="${h - b + 16}" text-anchor="middle">${tickText(a.axis, v, xMax)}</text>`,
    )
  }
  const comparable = a.budget !== null && a.budget.axis === a.axis
  if (comparable) {
    const x = sx(a.budget!.decideAt)
    parts.push(`<line class="budget" x1="${x}" x2="${x}" y1="${t}" y2="${h - b}"/>`)
    parts.push(`<text x="${x + 4}" y="${t + 8}">compared here</text>`)
  }
  const ends: Array<{ arm: string; y: number }> = []
  for (const { arm } of a.arms) {
    const steps = a.curves.filter((step) => step.arm === arm && step.at <= xMax)
    const line = (of: (step: AnytimeCurvePoint) => number | null) => {
      let d = ''
      let drawing = false
      for (const step of steps) {
        const value = of(step)
        if (value === null) {
          if (drawing) d += `H${sx(step.at)}`
          drawing = false
        } else {
          d += drawing ? `H${sx(step.at)}V${sy(value)}` : `M${sx(step.at)} ${sy(value)}`
          drawing = true
        }
      }
      return drawing ? `${d}H${sx(xMax)}` : d
    }
    parts.push(
      `<g class="${slotOf(a, arm)}"><path class="best" d="${line((s) => s.bestObserved.mean)}"/>` +
        `<path class="own" d="${line((s) => s.submitted.mean)}"><title>${esc(arm)}</title></path></g>`,
    )
    const last = steps.filter((step) => step.submitted.mean !== null).at(-1)
    if (last) ends.push({ arm, y: sy(last.submitted.mean!) })
  }
  // Labels at the line ends, pushed apart where lines end close together.
  ends.sort((p, q) => p.y - q.y)
  ends.forEach((end, index) => {
    if (index > 0) end.y = Math.max(end.y, ends[index - 1]!.y + 14)
    parts.push(
      `<g class="${slotOf(a, end.arm)}"><rect x="${w - r + 8}" y="${end.y - 5}" width="9" height="9" rx="2" fill="var(--c)"/>` +
        `<text x="${w - r + 22}" y="${end.y + 4}">${esc(end.arm)}</text></g>`,
    )
  })
  parts.push(
    `<text class="title" x="${(l + w - r) / 2}" y="${h - 6}" text-anchor="middle">${AXIS_NAME[a.axis]}</text>`,
  )
  const budgets = comparable
    ? [...new Set([...(a.budget!.alsoAt ?? []), a.budget!.decideAt, a.budget!.cap])].sort((p, q) => p - q)
    : [...new Set(a.curves.map(({ at }) => at))].sort((p, q) => p - q).slice(-1)
  return [
    `<figure><svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Mean score of each arm against ${AXIS_NAME[a.axis]}">${parts.join('')}</svg>` +
      '<figcaption>The mean of the runs that have a reading; one that had handed in nothing counts as the lowest score. It can move when a run ends or its spend becomes unknown. ' +
      'Thick: latest work submitted. Thin: best score seen so far, which rises with every version judged.</figcaption></figure>',
    '<div class="scroll"><table><thead><tr><th>Budget</th><th class="left">Arm</th><th>Mean submitted</th><th>If missing runs scored lowest or highest</th><th>Runs read</th><th class="wrap">Missing</th><th>Best seen</th></tr></thead><tbody>',
    ...budgets.flatMap((at) =>
      a.arms.map(({ arm }) => {
        const step = a.curves.find((entry) => entry.arm === arm && entry.at === at)!
        const label = `${amount(a.axis, at)}${comparable && at === a.budget!.decideAt ? ' (compared)' : ''}`
        const name = `<td class="left ${slotOf(a, arm)}"><span class="chip"></span>${esc(arm)}</td>`
        const { submitted: s, bestObserved: best } = step
        const missing = Object.entries(s.missing)
          .filter(([, count]) => count > 0)
          .map(([reason, count]) => `${count} ${MISSING_WORDS[reason as AnytimeMissing]}`)
        const empty = s.empty > 0 ? `<span class="sub">${s.empty} had nothing yet</span>` : ''
        return (
          `<tr><td>${label}</td>${name}<td>${quality(s.mean)}</td>` +
          `<td>${s.read === s.assigned ? '—' : `${quality(s.bounds.low)} to ${quality(s.bounds.high)}`}</td>` +
          `<td>${s.read} of ${s.assigned}${empty}</td><td class="wrap">${missing.join(', ') || '—'}</td>` +
          `<td>${quality(best.mean)}<span class="sub">of ${best.looks} scored</span></td></tr>`
        )
      }),
    ),
    '</tbody></table></div>',
  ].join('\n')
}

// ── Tables ───────────────────────────────────────────────────────────

function armTable(a: AnytimeAnalysis): string {
  const spent = (axis: ResourceAxis, metric: { n: number; missing: number; mean: number | null } | undefined) =>
    !metric || metric.mean === null
      ? 'unknown'
      : `${amount(axis, metric.mean)}${metric.missing > 0 ? `<span class="sub">${metric.n} of ${metric.n + metric.missing} known</span>` : ''}`
  const rows = a.arms.map(({ arm, ref }) => {
    const population = a.populations.find((entry) => entry.arm === arm)!
    const { formationRate: f, asAssigned } = population
    const goal = a.target?.find((entry) => entry.arm === arm)
    return (
      `<tr><td class="${slotOf(a, arm)}"><span class="chip"></span>${esc(arm)}<span class="sub">${esc(ref)}</span></td>` +
      `<td>${
        f.unknown === f.assigned
          ? 'not checked'
          : `${f.formed} of ${f.assigned}${f.unknown > 0 ? `<span class="sub">${f.unknown} unknown</span>` : ''}`
      }</td>` +
      `<td>${a.distinctSubmitted[arm]}</td>` +
      `<td>${spent('elapsedMs', asAssigned.metrics.elapsedMs)}</td>` +
      `<td>${spent('tokens', asAssigned.metrics.tokens)}</td><td>${spent('usd', asAssigned.metrics.usd)}</td>` +
      (goal
        ? `<td>${goal.reached} of ${goal.of}</td><td>${goal.spendPerSuccess === null ? 'unknown' : amount(a.axis, goal.spendPerSuccess)}</td>`
        : '') +
      '</tr>'
    )
  })
  return (
    '<p class="note">Over every assigned run. Mean spend is what all attempts of a run used on every channel, without the judges; it is reported, never used to drop a run.</p>' +
    '<div class="scroll"><table><thead><tr><th>Arm</th><th>Team formed</th><th>Different works submitted</th><th>Mean time</th><th>Mean tokens</th><th>Mean cost</th>' +
    `${a.target ? `<th>Reached the target</th><th>All ${AXIS_NAME[a.axis]} per success</th>` : ''}</tr></thead>` +
    `<tbody>${rows.join('')}</tbody></table></div>`
  )
}

function runTable(a: AnytimeAnalysis): string {
  const rows = a.paths.map((path) => {
    const { attempt, earlier, end, formation, points } = path
    const last = points.filter(({ checkpoint }) => checkpoint.submitted).at(-1)
    const ended = attempt === null ? 'never started' : ENDED[attempt.ended]
    const bad = attempt?.ended === 'dispatch-failed' || attempt === null || attempt.ended === 'unsettled'
    const history = earlier.map(
      (before) =>
        `earlier attempt ${ENDED[before.ended]}, ${plural(before.checkpoints.length, 'version')} kept in ${before.dir}`,
    )
    // Work that was returned but not retained came after every version on record.
    const final =
      attempt?.unretained !== undefined
        ? 'not retained'
        : last
          ? `<a href="#${versionId(a, path, last)}">${last.value === null ? 'no score' : quality(last.value)}</a>`
          : 'nothing submitted'
    const formed =
      formation.formed === null ? 'unknown' : formation.formed ? 'yes' : '<span class="bad">no</span>'
    const why = [attempt?.error, attempt?.unretained, ...history].filter(Boolean).map((x) => esc(x!))
    return (
      `<tr><td class="${slotOf(a, path.arm)}"><span class="chip"></span>${esc(path.arm)}</td><td class="left">${esc(path.taskId)}</td><td>${path.rep + 1}</td>` +
      `<td class="wrap"><span${bad ? ' class="bad"' : ''}>${ended}</span>${why.map((x) => `<span class="sub">${x}</span>`).join('')}</td>` +
      `<td>${formed}${formation.reason && formation.formed !== true ? `<span class="sub">${esc(formation.reason)}</span>` : ''}</td>` +
      `<td>${points.length}</td>` +
      `<td>${final}</td>` +
      `<td>${amount('elapsedMs', attempt && end.elapsedMs)}</td>` +
      `<td>${amount('tokens', attempt && end.tokens)}</td><td>${amount('usd', attempt && end.usd)}</td></tr>`
    )
  })
  return (
    '<div class="scroll"><table><thead><tr><th>Arm</th><th class="left">Task</th><th>Repetition</th><th class="wrap">How it ended</th><th>Team formed</th><th>Versions</th><th>Last submitted</th><th>Time</th><th>Tokens</th><th>Cost</th></tr></thead>' +
    `<tbody>${rows.join('')}</tbody></table></div>`
  )
}

// ── One version ──────────────────────────────────────────────────────

/** Opened by its link alone, without a script, so an address can point at one version. */
function drawers(a: AnytimeAnalysis): string {
  const shown = new Map<string, string>()
  return a.paths
    .flatMap((path) =>
      path.points.map((point, index) => {
        const { checkpoint, at, scores } = point
        const { sha256, label, member, seq } = checkpoint
        const id = versionId(a, path, point)
        const link = (to: AnytimePoint | undefined, text: string) =>
          to ? `<a href="#${versionId(a, path, to)}">${text}</a>` : ''
        const facts: Array<[string, string]> = [
          ['Submitted', checkpoint.submitted ? 'yes' : 'no, only kept'],
          ...(member ? [['Made by', member] as [string, string]] : []),
          ['Time', amount('elapsedMs', checkpoint.elapsedMs)],
          ['Spent by then', spendText(checkpoint.spend)],
          ...(path.earlier.length > 0
            ? [['Earlier attempts', `${amounts(a, path.before)}, to be added`] as [string, string]]
            : []),
          ...(at === null
            ? [['Place', 'not on the plot: its spend is unknown'] as [string, string]]
            : []),
          ...Object.entries(scores).flatMap(([judge, score]): Array<[string, string]> => [
            [
              judge,
              score.failed
                ? 'the judge failed'
                : [
                    quality(score.composite),
                    ...Object.entries(score.dimensions).map(([name, x]) => `${name} ${quality(x)}`),
                  ].join(' · '),
            ],
            ...(score.notes ? [['Reason', score.notes] as [string, string]] : []),
          ]),
          ...(Object.keys(scores).length === 0 ? [['Score', 'none'] as [string, string]] : []),
          ['Trace', traceText(path.attempt)],
          ['Digest', sha256],
        ]
        const first = shown.get(sha256)
        if (first === undefined) shown.set(sha256, id)
        const stored = a.works[sha256]
        const work = typeof stored === 'string' ? stored : JSON.stringify(stored, null, 2)
        const body =
          stored === undefined
            ? '<p class="bad">The stored bytes no longer match their digest, so they are not shown.</p>'
            : first === undefined
              ? `<pre>${esc(work)}</pre>`
              : `<p><a href="#${first}">The same work as an earlier version.</a></p>`
        return (
          `<article class="drawer" id="${id}"><nav>${link(path.points[index - 1], 'Previous version')}` +
          `${link(path.points[index + 1], 'Next version')}<a href="#close">Close</a></nav>` +
          `<h3>${esc(path.arm)}, ${esc(path.taskId)}, repetition ${path.rep + 1}: version ${seq}${label ? ` (${esc(label)})` : ''}</h3>` +
          `<dl>${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${body}</article>`
        )
      }),
    )
    .join('\n')
}

function traceText(attempt: RetainedAttempt | null): string {
  const ref = attempt?.traceRef
  if (!ref) return 'not recorded'
  return 'traceId' in ref ? ref.traceId : `unknown: ${ref.unknown}`
}
