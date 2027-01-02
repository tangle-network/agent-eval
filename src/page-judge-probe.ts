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
  raw_marks:
    'signs only a machine reads: Markdown marks, long identifiers, commands as they were sent',
  body_size: 'size most words have, in px',
  grey_steps: 'contrast of the strongest words over the contrast of the faintest',
  pale_words: 'share of words with less contrast than 4.5 to 1, or than 3 to 1 when they are large',
  icon_sizes: 'different sizes of icons',
  width_used: 'how far across its panel the content reaches, the middle of all rows that hold some',
  screen_fills: "share of its tile that a terminal's screen fills",
  keys: 'share of controls that the keyboard reaches, with a name and a visible ring',
  small_targets:
    'share of controls smaller than 44 px on a phone, links inside a line of text left out',
  reacts: 'seconds until anything changes after a press, the slowest',
  first_time: 'seconds until what was pressed for stands there the first time, the slowest',
  again: 'seconds until it stands there the second time, the slowest',
  stand_ins: 'placeholders shown one after another',
  dead: 'share of controls that do nothing',
  own_rules: "faults found by the app's own checks of its layout",
  jobs: "share of the page's jobs that can be done",
  job_presses: 'presses to do a job, the mean',
} as const
export type Fact = keyof typeof FACTS
/** No look at an opened page gives these: they need presses on a quiet machine, or an app's own checks. */
export const ELSEWHERE: Fact[] = [
  'reacts',
  'first_time',
  'again',
  'stand_ins',
  'dead',
  'own_rules',
  'jobs',
  'job_presses',
]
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

export const CONTROLS =
  'button,a[href],input,textarea,select,summary,[role=button],[role=tab],[role=menuitem],[role=link],[contenteditable=true]'
/** The part of a page that holds its work, as an expression in the page. */
export const MAIN =
  "([...document.querySelectorAll('main,[role=main]')].find((e) => e.getBoundingClientRect().width > innerWidth / 3) || document.body)"
/** Any colour CSS can write as red, green, blue and alpha from 0 to 255, as an expression in the page. */
export const PIXEL = `(() => {
    const pen = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true }), known = new Map()
    return (css) => {
      if (!known.has(css)) { pen.clearRect(0, 0, 1, 1); pen.fillStyle = css; pen.fillRect(0, 0, 1, 1); known.set(css, [...pen.getImageData(0, 0, 1, 1).data]) }
      return known.get(css)
    }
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
  const controls = [...document.querySelectorAll('${CONTROLS}')]
    .filter((e) => shown(e) && clip(e.getBoundingClientRect(), e.parentElement))
  const nameOf = (e) => (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || e.getAttribute('title') || '').trim().replace(/\\s+/g, ' ')
  const round = (x, n) => (Number.isFinite(x) ? Math.round(x * n) / n : null)
`

/** Never meant for a person, wherever it stands: a shell's own call, and identifiers of 16 signs and more. */
const WRAPPED =
  /\b(?:ba|z|da)?sh -l?c\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{16,}\b|\b[a-z]{2,12}[-_](?=\w*\d)[A-Za-z0-9]{16,}\b/g
/** Marks that were to be drawn as something else. In code they are at home. */
const MARKS =
  /\]\(|\*\*[^*]+\*\*|(?:^|\s)#{1,6} (?=\S)|`[^`]+`|```|\|\s*:?-{3,}|&(?:amp|lt|gt|quot|nbsp|#\d+);|\\n(?![a-z])|\[object Object\]|\{"[\w$-]+":|\b\d{4}-\d\d-\d\dT\d\d:\d\d/g

/** Gives the facts of the page as it stands, without touching it. */
export const MEASURE = `(() => {${SEE}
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

  // How far each row of the main part reaches, the middle of all that hold something.
  const main = ${MAIN}.getBoundingClientRect(), reach = []
  const from = Math.max(0, Math.floor(main.left / cell)), to = Math.min(wide, Math.ceil(main.right / cell))
  for (let y = Math.max(0, Math.floor(main.top / cell)); y < Math.min(high, main.bottom / cell); y++) {
    const row = full.slice(y * wide + from, y * wide + to), first = row.indexOf(1)
    if (first >= 0) reach.push((row.lastIndexOf(1) + 1 - first) / row.length)
  }
  reach.sort((a, b) => a - b)

  // Contrast of every piece of text with the ground under it. On a picture or a gradient it is unknown.
  const pixel = ${PIXEL}
  const over = (top, under) => [0, 1, 2].map((i) => (top[i] * top[3] + under[i] * (255 - top[3])) / 255)
  const light = (c) => c.slice(0, 3).map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0)
  const scheme = getComputedStyle(document.documentElement).colorScheme
  const bare = /dark/.test(scheme) && (!/light/.test(scheme) || matchMedia('(prefers-color-scheme: dark)').matches) ? [18, 18, 18] : [255, 255, 255]
  const contrastOf = (e) => {
    const grounds = []
    let left = 1
    for (let p = e; p; p = p.parentElement) {
      const s = getComputedStyle(p)
      if (/url|gradient/.test(s.backgroundImage)) return null
      const c = pixel(s.backgroundColor)
      if (c[3]) grounds.push(c)
      if (c[3] > 250) break
      left *= Number(s.opacity)
    }
    const ground = grounds.reverse().reduce((under, c) => over(c, under), bare)
    const ink = pixel(getComputedStyle(e).color)
    const [a, b] = [light(over([...ink.slice(0, 3), ink[3] * left], ground)), light(ground)].sort((x, y) => y - x)
    return (a + 0.05) / (b + 0.05)
  }
  const tones = []
  let marks = 0
  for (const { e, text } of lines) {
    const s = getComputedStyle(e), size = parseFloat(s.fontSize), code = e.closest('code,kbd,samp') || /mono|courier|consol|menlo/i.test(s.fontFamily)
    if (!e.closest('pre,textarea,.xterm,.cm-editor,.monaco-editor,[contenteditable=true]')) marks += (text.match(${WRAPPED}) || []).length + (code ? 0 : (text.match(${MARKS}) || []).length)
    const contrast = e.closest(':disabled,[aria-disabled=true]') ? null : contrastOf(e)
    if (contrast) tones.push({ contrast, letters: text.length, words: text.split(' ').length, enough: size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5 })
  }
  tones.sort((a, b) => a.contrast - b.contrast)
  const sum = (all, of) => all.reduce((n, t) => n + t[of], 0)
  const letters = sum(tones, 'letters')
  // The contrast that a share of all letters stays under.
  const toneAt = (share) => { let n = 0; return tones.find((t) => (n += t.letters) >= share * letters)?.contrast }

  const icons = [...document.querySelectorAll('svg,img')].filter((e) => !e.parentElement.closest('svg') && shown(e)).map((e) => [e, e.getBoundingClientRect()])
    .filter(([e, r]) => Math.min(r.width, r.height) >= 8 && Math.max(r.width, r.height) <= 48 && clip(r, e.parentElement)).map(([, r]) => Math.round(Math.max(r.width, r.height)))

  // The place of a terminal is the largest box around it that holds nothing else.
  const screens = [...document.querySelectorAll('.xterm-screen')].filter(shown).map((e) => {
    const sized = (c) => c.getBoundingClientRect().width > 0 && c.getBoundingClientRect().height > 0
    let box = e.closest('.xterm') || e
    while (box.parentElement && box.parentElement !== document.body && [...box.parentElement.children].filter(sized).length === 1) box = box.parentElement
    const a = e.getBoundingClientRect(), b = box.getBoundingClientRect()
    return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) / (b.width * b.height)
  })

  const seen = window.__pageJudge || {}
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
    raw_marks: marks,
    body_size: common ?? null,
    grey_steps: letters < 40 ? null : round(toneAt(0.95) / toneAt(0.05), 100),
    pale_words: tones.length ? round(sum(tones.filter((t) => t.contrast < t.enough), 'words') / sum(tones, 'words'), 100) : null,
    icon_sizes: icons.length < 3 ? null : new Set(icons).size,
    width_used: reach.length ? round(reach[Math.floor(reach.length / 2)], 100) : null,
    screen_fills: screens.length ? round(Math.min(...screens), 100) : null,
  }
})()`

/**
 * Gives `keys`. It moves the focus from control to control, so take pictures first. Press Tab once before: a browser
 * draws its ring only for somebody who uses the keyboard.
 */
export const KEYS = `(() => {${SEE}
  // A ring that fades in would be read before one can see it.
  const still = Object.assign(document.createElement('style'), { textContent: '*,*::before,*::after{transition:none!important;animation:none!important}' })
  document.head.append(still)
  const group = '[role=tablist],[role=listbox],[role=menu],[role=menubar],[role=radiogroup],[role=tree],[role=grid],[role=toolbar]'
  // In a group the arrows lead on from the one member that Tab reaches.
  const reached = (e) => e.tabIndex >= 0 || e.isContentEditable || [...(e.closest(group)?.querySelectorAll('*') || [])].some((m) => m.tabIndex >= 0)
  const named = (e) => /[\\p{L}\\p{N}]/u.test([nameOf(e), ...[...(e.labels || [])].map((l) => l.innerText), ...(e.getAttribute('aria-labelledby') || '').split(' ').map((id) => document.getElementById(id)?.innerText), e.querySelector('img[alt]')?.alt, e.querySelector('svg title')?.textContent].join(' '))
  const look = (e) => [e, e.parentElement, e.firstElementChild].filter(Boolean).flatMap((x) => [null, '::before', '::after'].map((part) => {
    const s = getComputedStyle(x, part)
    return [s.outlineStyle, s.outlineWidth, s.boxShadow, s.borderColor, s.backgroundColor, s.color, s.textDecorationLine, s.opacity].join()
  })).join()
  const open = controls.filter((e) => !e.disabled && e.getAttribute('aria-disabled') !== 'true')
  const hand = (e) => getComputedStyle(e).cursor === 'pointer'
  // What takes a press and is no control is out of the keyboard's reach.
  const posing = [...document.body.querySelectorAll('*')].filter((e) => hand(e) && !hand(e.parentElement) && !e.closest('label,${CONTROLS}') && !e.querySelector('${CONTROLS}') && shown(e) && clip(e.getBoundingClientRect(), e.parentElement))
  const good = open.filter((e) => {
    const before = look(e)
    e.focus({ preventScroll: true })
    // In a field the caret shows where one is.
    const typed = e.matches('textarea,[contenteditable=true],input:not([type=checkbox],[type=radio],[type=range],[type=button],[type=submit],[type=file],[type=color])')
    const fine = document.activeElement === e && reached(e) && named(e) && (typed || look(e) !== before)
    e.blur()
    return fine
  })
  still.remove()
  const all = open.length + posing.length
  return { keys: all < 3 ? null : round(good.length / all, 100) }
})()`

/** Gives `small_targets`, in a window as wide as a phone. A press counts where it lands, so room around a small sign counts too. */
export const TARGETS = `(() => {${SEE}
  const words = (e) => (e.innerText || '').trim().length
  const inLine = (e) => e.matches('a') && getComputedStyle(e).display === 'inline' && words(e.parentElement) > words(e) + 3
  const small = controls.filter((e) => !inLine(e)).map((e) => {
    const r = e.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2
    const lands = (dx, dy) => {
      if (x + dx < 0 || y + dy < 0 || x + dx >= innerWidth || y + dy >= innerHeight) return true
      const hit = document.elementFromPoint(x + dx, y + dy)
      return !!hit && (e.contains(hit) || hit.closest('label')?.control === e)
    }
    // Something else lies over it: then it is no target now.
    return lands(0, 0) ? !(lands(-21, 0) && lands(21, 0) && lands(0, -21) && lands(0, 21)) : null
  }).filter((s) => s !== null)
  return { small_targets: small.length < 3 ? null : round(small.filter(Boolean).length / small.length, 100) }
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

export async function keysOf(page: Page): Promise<Facts> {
  await page.keyboard.press('Tab')
  return (await page.evaluate(KEYS)) as Facts
}
export const targetsOf = (page: Page) => page.evaluate(TARGETS) as Promise<Facts>
