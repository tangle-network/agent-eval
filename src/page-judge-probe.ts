import { availableParallelism, loadavg } from 'node:os'
import type { Page } from 'playwright'

/**
 * What a program can say about the first screen of a page, and for how many presses an answer hides. Everything is read
 * in the page itself, so it holds for any page a browser opens.
 */
export const FACTS = {
  presses:
    'presses until an answer stands on the screen, the mean over the questions; one never found counts as 5',
  lead_ratio: 'size of the largest words over the size most words have',
  text_sizes: 'different sizes of text',
  alone: 'share of what is written that lines up with nothing else, bars of controls left out',
  off_grid: 'share of margins, paddings and gaps that are no multiple of 4 px',
  cut_texts: 'texts that do not fit their place and are cut',
  empty: 'share of the screen with no words, pictures or controls',
  words: 'words on the screen',
  shift: 'how far things jumped while the page opened, as browsers score it (0.1 is their limit)',
  seconds: 'seconds until the largest part was painted',
} as const
export type Fact = keyof typeof FACTS
export type Facts = Partial<Record<Fact, number | null>>

/** How a program recognises the answer to one question, and the presses that lead to it. */
export interface Answer {
  /** A regular expression over the words one can see, or with `control` over the name of one control. */
  find: string
  control?: boolean
  /** How many different matches make the answer: 1 unless said. */
  times?: number
  /** The names of the controls to press, in order, when the first screen does not hold it. */
  press?: string[]
  /** Somebody looked: the answer is drawn in a picture, whose words no program reads. A canvas one can see makes it. */
  drawn?: boolean
}
const NEVER = 5

/** Runs before the page's own scripts. */
export const WATCH = `(() => {
  const seen = (window.__pageJudge = { shift: 0, painted: null })
  const on = (type, f) => { try { new PerformanceObserver((l) => l.getEntries().forEach(f)).observe({ type, buffered: true }) } catch {} }
  on('layout-shift', (e) => { if (!e.hadRecentInput) seen.shift += e.value })
  on('largest-contentful-paint', (e) => { seen.painted = e.startTime })
})()`

const SEE = `
  const shown = (e) => !e.checkVisibility || e.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  const within = new Map()
  // What is left of the window inside every box that hides what runs over it.
  const window_ = (e) => {
    if (!e || e === document.documentElement || e === document.body) return { l: 0, t: 0, r: innerWidth, b: innerHeight }
    if (within.has(e)) return within.get(e)
    const up = window_(e.parentElement)
    const style = getComputedStyle(e)
    const box = e.getBoundingClientRect()
    const own = /auto|scroll|hidden|clip/.test(style.overflowX + style.overflowY)
      ? { l: Math.max(up.l, box.left), t: Math.max(up.t, box.top), r: Math.min(up.r, box.right), b: Math.min(up.b, box.bottom) }
      : up
    within.set(e, own)
    return own
  }
  const clip = (r, e) => {
    const w = window_(e)
    const c = { l: Math.max(r.left, w.l), t: Math.max(r.top, w.t), r: Math.min(r.right, w.r), b: Math.min(r.bottom, w.b), cut: r.right > w.r + 1 }
    return c.r - c.l > 2 && c.b - c.t > 4 ? c : null
  }
  const lines = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const e = node.parentElement
    if (!node.textContent.trim() || !e || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName) || !shown(e)) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    const rects = [...range.getClientRects()].map((r) => clip(r, e)).filter(Boolean)
    if (rects.length) lines.push({ e, text: node.textContent.trim().replace(/\\s+/g, ' '), rects })
  }
  const controls = [...document.querySelectorAll('button,a[href],input,textarea,select,summary,[role=button],[role=tab],[role=menuitem],[role=link],[contenteditable=true]')]
    .filter((e) => shown(e) && clip(e.getBoundingClientRect(), e.parentElement))
  const nameOf = (e) => (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || e.getAttribute('title') || '').trim().replace(/\\s+/g, ' ')
`

const MEASURE = `(() => {${SEE}
  const sizes = {}
  for (const { e, text, rects } of lines) {
    const size = Math.round(parseFloat(getComputedStyle(e).fontSize) * (e.currentCSSZoom || 1) * 2) / 2
    sizes[size] = (sizes[size] || 0) + text.length * Math.min(1, rects.length)
  }
  const bySize = Object.entries(sizes).map(([s, n]) => [Number(s), n])
  const common = [...bySize].sort((a, b) => b[1] - a[1])[0]?.[0]
  const largest = Math.max(...bySize.filter(([, n]) => n >= 3).map(([s]) => s))

  // Pieces of each written row that stand apart, then the share of them that share neither side with another.
  const bars = 'nav,header,[role=navigation],[role=banner],[role=tablist],[role=toolbar],select,svg,math,.katex'
  // A paragraph counts once, by the line it begins with.
  const blockOf = (e) => { while (e.parentElement && /^(inline|contents)$/.test(getComputedStyle(e).display)) e = e.parentElement; return e }
  const blocks = new Map()
  for (const { e, rects } of lines) {
    if (e.closest(bars)) continue
    const block = blockOf(e), first = blocks.get(block), r = rects[0]
    if (!first) blocks.set(block, { ...r })
    else if (r.t < first.b - 4) { first.r = Math.max(first.r, r.r); first.cut ||= r.cut }
  }
  const pieces = [...blocks.values()].sort((a, b) => a.t - b.t || a.l - b.l)
  const rows = []
  for (const r of pieces) {
    const row = rows.find((o) => Math.min(o.b, r.b) - Math.max(o.t, r.t) > 0.6 * Math.min(o.b - o.t, r.b - r.t))
    if (row) row.all.push(r)
    else rows.push({ t: r.t, b: r.b, all: [r] })
  }
  const apart = []
  for (const { all } of rows) {
    all.sort((a, b) => a.l - b.l)
    let open = null
    for (const r of all) {
      if (open && r.l - open.r < 32) (open.r = Math.max(open.r, r.r)), (open.cut ||= r.cut)
      else apart.push((open = { l: r.l, r: r.r, cut: r.cut }))
    }
  }
  // Words that are cut all end where their place ends.
  const beside = (p) => apart.some((q) => q !== p && (Math.abs(q.l - p.l) <= 3 || (!p.cut && !q.cut && Math.abs(q.r - p.r) <= 3)))
  // Fewer than eight things say nothing about an order.
  const alone = apart.length < 8 ? null : apart.filter((p) => !beside(p)).length / apart.length

  let on = 0, off = 0, cut = 0
  const boxes = [...document.body.querySelectorAll('*')].filter((e) => !e.closest('svg') && shown(e) && clip(e.getBoundingClientRect(), e.parentElement))
  for (const e of boxes) {
    const s = getComputedStyle(e)
    for (const key of ['marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'rowGap', 'columnGap']) {
      const v = Math.abs(parseFloat(s[key]))
      // Left over room that 'auto' hands out was nobody's choice.
      if (!v || v > 96 || (key.startsWith('margin') && /Left|Right/.test(key) && v > 40)) continue
      if (Math.abs(v / 4 - Math.round(v / 4)) < 0.02) on += 1
      else off += 1
    }
    const hides = /hidden|clip/.test(s.overflowX + s.overflowY)
    if (hides && e.innerText?.trim() && e.clientWidth > 24 && (e.scrollWidth > e.clientWidth + 3 || (s.webkitLineClamp !== 'none' && e.scrollHeight > e.clientHeight + 3))) cut += 1
  }

  const cell = 8, wide = Math.ceil(innerWidth / cell), high = Math.ceil(innerHeight / cell)
  const full = new Uint8Array(wide * high)
  const fill = (r) => { for (let y = Math.floor(r.t / cell); y < r.b / cell && y < high; y++) for (let x = Math.floor(r.l / cell); x < r.r / cell && x < wide; x++) full[y * wide + x] = 1 }
  lines.forEach(({ rects }) => rects.forEach(fill))
  for (const e of [...controls.filter((e) => !e.matches('a') || e.querySelector('img')), ...document.querySelectorAll('img,svg,canvas,video,iframe')]) {
    const r = shown(e) && clip(e.getBoundingClientRect(), e.parentElement)
    if (r) fill(r)
  }
  const seen = window.__pageJudge || {}
  const round = (x, n) => (Number.isFinite(x) ? Math.round(x * n) / n : null)
  return {
    lead_ratio: round(largest / common, 100),
    text_sizes: bySize.length,
    alone: alone === null ? null : round(alone, 100),
    off_grid: on + off ? round(off / (on + off), 100) : null,
    cut_texts: cut,
    empty: round(1 - full.reduce((a, b) => a + b, 0) / full.length, 100),
    words: lines.reduce((n, { text }) => n + text.split(' ').length, 0),
    shift: round(seen.shift ?? null, 1000),
    seconds: seen.painted == null ? null : round(seen.painted / 1000, 10),
  }
})()`

const holds = (page: Page, { find, control, drawn, times = 1 }: Answer, last: boolean) =>
  page.evaluate(`(() => {${SEE}
    const wanted = new RegExp(${JSON.stringify(find)}, 'gi')
    if (${!!control}) return controls.some((e) => nameOf(e).match(wanted))
    if (${
      !!drawn && last
    } && [...document.querySelectorAll('canvas')].some((e) => shown(e) && clip(e.getBoundingClientRect(), e.parentElement))) return true
    const words = lines.map(({ text }) => text).join(' ')
    return new Set([...words.matchAll(wanted)].map((m) => m[0].toLowerCase())).size >= ${times}
  })()`) as Promise<boolean>

/**
 * Presses the first control one can see whose name begins with `name`. `Views > Team` looks only inside what is labelled
 * Views. `↓` is a look one screen further down and costs as much as a press.
 */
async function press(page: Page, name: string) {
  if (name === '↓') {
    await page.evaluate(`(() => {
      const parts = [document.scrollingElement, ...document.querySelectorAll('body *')].filter((e) => e.scrollHeight > e.clientHeight + 40 && e.clientHeight > innerHeight / 2 && (e === document.scrollingElement || /auto|scroll/.test(getComputedStyle(e).overflowY)))
      parts.sort((a, b) => b.clientWidth - a.clientWidth)[0]?.scrollBy(0, innerHeight - 120)
    })()`)
    return true
  }
  const found = await page.evaluate(`(() => {${SEE}
    document.querySelector('[data-page-judge]')?.removeAttribute('data-page-judge')
    const [wanted, place] = ${JSON.stringify(name.toLowerCase())}.split(' > ').reverse()
    const inside = (e) => !place || [...function* () { for (let p = e; p; p = p.parentElement) yield p.getAttribute('aria-label') || '' }()].some((n) => n.toLowerCase().startsWith(place))
    const named = controls.filter(inside).map((e) => [nameOf(e).toLowerCase(), e])
    const hit = named.find(([n]) => n === wanted) || named.find(([n]) => n.startsWith(wanted))
    hit?.[1].setAttribute('data-page-judge', '')
    return !!hit
  })()`)
  if (!found) return false
  await page.click('[data-page-judge]', { timeout: 15_000 }).catch(() => undefined)
  return true
}

/** Presses until each answer stands on the screen, or null when the named presses never bring it. Each begins with a visit of its own. */
export async function pressesTo(
  first: Page,
  answers: Record<string, Answer>,
  again: () => Promise<Page>,
): Promise<Record<string, number | null>> {
  const found: Record<string, number | null> = {}
  let page = first
  let fresh = true
  for (const [question, answer] of Object.entries(answers)) {
    if (!fresh) page = await again()
    fresh = true
    let count: number | null = null
    // Some parts of a page arrive after the rest.
    for (let wait = 0; wait < 10 && count === null; wait++) {
      if (await holds(page, answer, !answer.press?.length)) count = 0
      else await page.waitForTimeout(1000)
    }
    for (const [i, name] of (answer.press ?? []).entries()) {
      if (count !== null) break
      fresh = false
      if (!(await press(page, name))) break
      // A busy machine draws slowly, and that must not read as an answer that is not there.
      for (let wait = 0; wait < 60 && count === null; wait++) {
        await page.waitForTimeout(1000)
        if (await holds(page, answer, i + 1 === answer.press!.length)) count = i + 1
      }
    }
    found[question] = count
  }
  return found
}

export const meanPresses = (presses: Record<string, number | null>) => {
  const all = Object.values(presses)
  return all.length ? all.reduce<number>((n, p) => n + (p ?? NEVER), 0) / all.length : null
}

/** Waits until nothing new is written on the page for two seconds, twenty at the most. */
export async function settled(page: Page) {
  let last = -1
  for (let i = 0, same = 0; i < 40 && same < 4; i++) {
    const length = Number(await page.evaluate('document.body.innerText.length'))
    same = length === last ? same + 1 : 0
    last = length
    await page.waitForTimeout(500)
  }
}

/**
 * The facts of the page as it stands. A busy machine cannot time a page, so there the seconds stay unknown, except for a
 * copy whose fault holds the content back: it can only look slower than it is, and its seconds only test the program.
 */
export async function factsOf(page: Page, held = false): Promise<Facts> {
  const facts = (await page.evaluate(MEASURE)) as Facts
  const busy = loadavg()[0]! > availableParallelism()
  return busy && !held ? { ...facts, seconds: null } : facts
}
