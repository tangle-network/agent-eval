import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Browser, BrowserContext, Page } from 'playwright'
import { BREAKS, type Break } from './page-judge-breaks'
import {
  type Answer,
  ELSEWHERE,
  type Fact,
  type Facts,
  factsOf,
  keysOf,
  meanPresses,
  pressesTo,
  settled,
  targetsOf,
  WATCH,
} from './page-judge-probe'

/** The window a page is judged in besides the phone. */
export interface Frame {
  width: number
  height: number
  theme?: 'light' | 'dark'
}
export const FRAME: Frame = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844 }

/** Width of each column, the sheet's height, and the most columns. */
const SHEETS: Record<
  'first' | 'whole' | 'phone',
  (frame: Frame) => [width: number, height: number, columns: number]
> = {
  first: ({ width, height }) => [width, height, 1],
  whole: () => [640, 1700, 3],
  phone: () => [PHONE.width, PHONE.height, 2],
}
export type Sheet = keyof typeof SHEETS | 'opening'
/** The same page made unreadable, and the same page with its right side pushed out of the window. */
const SPOILS = { 'plant:blur': 'filter:blur(12px)', 'plant:cut': 'transform:translateX(30%)' }
export const PLANTS = Object.keys(SPOILS) as Array<keyof typeof SPOILS>

export const pictureFile = (contestant: string, sheet: Sheet) =>
  `${contestant.replace(/[^a-z0-9.-]+/gi, '-')}-${sheet}.jpg`

export const isAddress = (from: string) => /^https?:/.test(from)

/** What a repository's door says about a page it opened. */
export interface Door {
  address?: string
  /** What stands on the page once it is there. */
  ready?: string
  /** For each of the page's questions, how to recognise its answer and what to press for it. */
  answers?: Record<string, Answer>
}
/**
 * A repository's own way into a page that needs more than an address: it prepares the browser context, for example with
 * recorded answers of the server, so that nobody signs in.
 */
export type OpenDoor = (visit: {
  context: BrowserContext
  address: string
  page: string
  contestant: string
}) => Promise<Door | undefined>

export async function loadDoor(file: string): Promise<OpenDoor> {
  const door = (await import(pathToFileURL(resolve(file)).href)).default
  if (typeof door !== 'function') throw new Error(`${file} has no default export that opens a page`)
  return door
}

interface Visit {
  page: string
  contestant: string
  door?: OpenDoor
  broken?: Break
  /** Keep what the window shows while the page opens. */
  opening?: boolean
  frame: Frame
}
const onPhone = (visit: Visit): Visit => ({ ...visit, frame: { ...visit.frame, ...PHONE } })

/** The pictures of a page that differ while it opens: the first, the last and up to three between them. */
async function filmOf(page: Page, done: () => boolean): Promise<Buffer[]> {
  const kept: Buffer[] = []
  for (let after = 0; after < 2; ) {
    if (done()) after += 1
    const frame = await page.screenshot({ type: 'jpeg', quality: 80 }).catch(() => null)
    const last = kept.at(-1)
    // A turning wheel changes a picture by a few bytes, something new on the page by more.
    if (frame && (!last || Math.abs(frame.length - last.length) > 0.02 * last.length))
      kept.push(frame)
    await page.waitForTimeout(150)
  }
  if (kept.length <= 5) return kept
  return [0, 1, 2, 3, 4].map((i) => kept[Math.round((i * (kept.length - 1)) / 4)]!)
}

/** Opens an address in a frame, gives `read` the page once it stands, and closes it. */
async function visit<T>(
  browser: Browser,
  from: string,
  { page: id, contestant, door, broken, opening, frame }: Visit,
  read: (
    page: Page,
    open: { door?: Door; film: Buffer[]; again: () => Promise<Page> },
  ) => Promise<T>,
): Promise<T> {
  const { width, height, theme } = frame
  const phone = width === PHONE.width
  const fault: { before?: string; after?: string } = broken ? BREAKS[broken] : {}
  const contexts: BrowserContext[] = []
  /** A first visit, with nothing left of an earlier one. */
  const enter = async () => {
    await contexts.pop()?.close()
    const context = await browser.newContext({
      viewport: { width, height },
      ...(theme ? { colorScheme: theme } : {}),
      isMobile: phone,
      hasTouch: phone,
      reducedMotion: 'reduce',
      // A page may refuse styles that are not its own, and the fault would then be missing from its copy.
      bypassCSP: !!broken,
    })
    contexts.push(context)
    await context.addInitScript(WATCH)
    if (fault.before) await context.addInitScript(fault.before)
    // A company's page needs no door of ours.
    const own = /^ref:/.test(contestant)
      ? undefined
      : await door?.({ context, address: from, page: id, contestant })
    const page = await context.newPage()
    const stand = async () => {
      const response = await page.goto(own?.address ?? from, {
        waitUntil: 'load',
        timeout: 240_000,
      })
      if (!response?.ok()) throw new Error(`${from} answered ${response?.status()}`)
      if (own?.ready) await page.waitForSelector(own.ready, { timeout: 240_000 })
      await page.waitForTimeout(fault.before ? 13_500 : 1000)
      await settled(page)
      if (fault.after) {
        await page.evaluate(fault.after)
        await page.waitForTimeout(500)
      }
    }
    return { own, page, stand }
  }
  try {
    const { own, page, stand } = await enter()
    let there = false
    const opened = stand().finally(() => {
      there = true
    })
    const film = opening ? await filmOf(page, () => there) : []
    await opened
    const again = async () => {
      const next = await enter()
      await next.stand()
      return next.page
    }
    return await read(page, { ...(own ? { door: own } : {}), film, again })
  } finally {
    await contexts.pop()?.close()
  }
}

/** The whole page, or for a program that scrolls inside its window, its first screens under each other. */
async function wholeOf(page: Page): Promise<Buffer> {
  const { width, height: screen } = page.viewportSize()!
  const height = Math.min(await page.evaluate('document.documentElement.scrollHeight'), 7000)
  // Pages load pictures as they are scrolled to.
  for (let y = 0; y < height; y += 700) {
    await page.evaluate(`scrollTo(0, ${y})`)
    await page.waitForTimeout(120)
  }
  await page.evaluate('scrollTo(0, 0)')
  await page.waitForTimeout(300)
  const inner = height > screen + 40 ? 0 : Number(await page.evaluate(INNER))
  if (!inner) return page.screenshot({ fullPage: true, clip: { x: 0, y: 0, width, height } })
  const screens = [await page.screenshot()]
  for (let i = 1; i <= Math.min(inner, 3); i++) {
    await page.evaluate('window.__judgeScroll(1)')
    await page.waitForTimeout(300)
    screens.push(await page.screenshot())
  }
  await page.evaluate('window.__judgeScroll(-99)')
  return pasted(page.context().browser()!, screens, { width, height: screen * screens.length })
}
/** How many more screens the page's own scrolling part holds; `__judgeScroll` moves it. */
const INNER = `(() => {
  const parts = [...document.querySelectorAll('body *')].filter((e) => e.clientHeight > innerHeight / 2 && e.clientWidth > innerWidth / 3 && e.scrollHeight > e.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(e).overflowY))
  const part = parts.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]
  window.__judgeScroll = (by) => part?.scrollTo(0, by < 0 ? 0 : part.scrollTop + by * (part.clientHeight - 60))
  return part ? Math.ceil((part.scrollHeight - part.clientHeight) / (part.clientHeight - 60)) : 0
})()`

const dataUrl = (picture: Buffer) =>
  `data:image/${picture[0] === 0xff ? 'jpeg' : 'png'};base64,${picture.toString('base64')}`

/** Pictures in one: under each other, or with `columns` side by side in rows. */
async function pasted(
  browser: Browser,
  pictures: Buffer[],
  {
    width,
    height,
    columns = 1,
    gap = 0,
  }: {
    width: number
    height: number
    columns?: number
    gap?: number
  },
): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width, height } })
  try {
    const each = (width - gap * (columns - 1)) / columns
    await page.setContent(
      `<body style="margin:0;background:#888;display:flex;flex-wrap:wrap;gap:${gap}px">${pictures
        .map((p) => `<img src="${dataUrl(p)}" style="display:block;width:${each}px">`)
        .join('')}`,
      { waitUntil: 'load' },
    )
    return await page.screenshot({ type: 'jpeg', quality: 84 })
  } finally {
    await page.close()
  }
}

function pictureAt(from: string, { width }: Frame): Buffer | null {
  const file = from.replaceAll('{width}', String(width))
  const phone = width === PHONE.width
  if (existsSync(file) && (!phone || file !== from)) return readFileSync(file)
  if (phone) return null
  throw new Error(`no picture at ${file}`)
}

async function sheet(
  browser: Browser,
  picture: Buffer,
  kind: keyof typeof SHEETS,
  frame: Frame,
  spoil: string,
  file: string,
) {
  const [width, height, most] = SHEETS[kind](frame)
  const page = await browser.newPage({ viewport: { width: most * (width + 14) - 14, height } })
  try {
    const url = dataUrl(picture)
    const column = (i: number) =>
      `<div style="width:${width}px;height:${height}px;overflow:hidden"><div style="margin-top:${
        -i * height
      }px;overflow:hidden;background:#fff"><img src="${url}" style="display:block;width:${width}px;${spoil}"></div></div>`
    await page.setContent(
      `<body style="margin:0;background:#888;display:flex;gap:14px">${Array.from(
        { length: most },
        (_, i) => column(i),
      ).join('')}`,
      { waitUntil: 'load' },
    )
    const tall = Number(await page.evaluate('document.images[0].offsetHeight'))
    const columns = Math.min(most, Math.max(1, Math.ceil(tall / height)))
    const clip = { x: 0, y: 0, width: columns * (width + 14) - 14, height }
    writeFileSync(file, await page.screenshot({ type: 'jpeg', quality: 84, clip }))
  } finally {
    await page.close()
  }
}

export interface Taken {
  sheets: Sheet[]
  contestants: string[]
  /** What a program measured on each page it could open, the broken copies of today's page among them. */
  facts: Record<string, Facts>
  /** Presses to each answer, for the contestants a door gave answers for. */
  presses: Record<string, Record<string, number | null>>
}

/**
 * Writes each contestant's first screen, whole page and phone into `dir`, and broken copies of `original`: two spoiled
 * pictures, or the faults in `broken`, made in the page itself. Without a phone picture of every contestant it writes
 * none, so that no reader scores some of them on it. With `opening` the only picture is what each page shows while it
 * opens. With `program` a program also reads every page that is an address, and today's page with each of those faults.
 */
export async function takePictures(
  browser: Browser,
  sources: Record<string, string>,
  original: string,
  dir: string,
  ask: {
    page: string
    door?: OpenDoor
    frame?: Frame
    broken?: Break[]
    opening?: boolean
    /** What a program reads for each line it scores, and the fault of that line's broken copy. */
    program?: Array<{ fact: Fact; broken: Break }>
  },
): Promise<Taken> {
  const { page: id, door, frame = FRAME, broken, opening = false, program } = ask
  const facts: Taken['facts'] = {}
  const presses: Taken['presses'] = {}
  const taken = new Map<string, { wide: Buffer; phone: Buffer | null }>()
  const all: Array<[string, string, Break?]> = Object.entries(sources)
  for (const fault of broken ?? []) all.push([`plant:${fault}`, sources[original]!, fault])

  for (const [name, from, fault] of all) {
    if (!isAddress(from)) {
      taken.set(name, { wide: pictureAt(from, frame)!, phone: pictureAt(from, PHONE) })
      continue
    }
    // A broken copy is made from a company's page, so our door stays shut for it too.
    const contestant = fault ? original : name
    const how = { page: id, contestant, door, broken: fault, opening, frame }
    const measured = !!program && !fault
    const wide = await visit(browser, from, how, async (page, open) => {
      if (measured) facts[name] = await factsOf(page)
      const picture = opening ? open.film : await wholeOf(page)
      if (measured && !opening) Object.assign(facts[name]!, await keysOf(page))
      if (measured && open.door?.answers) {
        // Reading the keys moved the focus through the whole page, so the presses begin on a fresh one.
        presses[name] = await pressesTo(await open.again(), open.door.answers, open.again)
        facts[name]!.presses = meanPresses(presses[name])
      }
      return picture
    })
    if (Array.isArray(wide)) {
      const picture = await pasted(browser, wide, { width: 2188, height: 914, columns: 3, gap: 14 })
      taken.set(name, { wide: picture, phone: null })
      continue
    }
    const phone = await visit(browser, from, onPhone(how), async (page) => {
      const picture = await wholeOf(page)
      if (measured) Object.assign(facts[name]!, await targetsOf(page))
      return picture
    })
    taken.set(name, { wide, phone })
  }
  const today = sources.live ?? sources[original]!
  const lines = (program ?? []).filter(({ fact }) => !ELSEWHERE.includes(fact))
  for (const fault of isAddress(today) ? new Set(lines.map((l) => l.broken)) : []) {
    const name = `plant:${fault}`
    const spoils = (fact: Fact) => lines.some((l) => l.fact === fact && l.broken === fault)
    const contestant = sources.live ? 'live' : original
    const how = { page: id, contestant, door, broken: fault, frame }
    await visit(browser, today, how, async (page, open) => {
      facts[name] = await factsOf(page, 'before' in BREAKS[fault])
      if (spoils('keys')) Object.assign(facts[name], await keysOf(page))
      if (!spoils('presses') || !open.door?.answers) return
      // The answers are gone from this copy, so a look at its first screen is enough.
      const looks = Object.entries(open.door.answers).map(([q, a]) => [
        q,
        { ...a, press: [], drawn: false },
      ])
      presses[name] = await pressesTo(page, Object.fromEntries(looks), open.again)
      facts[name].presses = meanPresses(presses[name])
    })
    if (spoils('small_targets'))
      Object.assign(facts[name]!, await visit(browser, today, onPhone(how), targetsOf))
  }

  if (opening) {
    for (const [name, { wide }] of taken)
      writeFileSync(`${dir}/${pictureFile(name, 'opening')}`, wide)
    return { sheets: ['opening'], contestants: [...taken.keys()], facts, presses }
  }
  const phones = [...taken.values()].every(({ phone }) => phone)
  const sheets: Array<keyof typeof SHEETS> = phones
    ? ['first', 'whole', 'phone']
    : ['first', 'whole']
  const contestants = [...taken.keys(), ...(broken ? [] : PLANTS)]
  for (const name of contestants) {
    const { wide, phone } = taken.get(name) ?? taken.get(original)!
    const spoil = SPOILS[name as keyof typeof SPOILS] ?? ''
    for (const kind of sheets)
      await sheet(
        browser,
        kind === 'phone' ? phone! : wide,
        kind,
        frame,
        spoil,
        `${dir}/${pictureFile(name, kind)}`,
      )
  }
  return { sheets, contestants, facts, presses }
}
