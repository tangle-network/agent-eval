import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { Browser } from 'playwright'

/** Width of the source picture, then of each column, the sheet's height, and the most columns. */
const SHEETS = {
  first: [1440, 1440, 900, 1],
  whole: [1440, 640, 1700, 3],
  phone: [390, 390, 844, 2],
} as const
export type Sheet = keyof typeof SHEETS
const HEIGHTS = { 1440: 900, 390: 844 } as const
/** The same page made unreadable, and the same page with its right side pushed out of the window. */
const BREAKS = { 'plant:blur': 'filter:blur(12px)', 'plant:cut': 'transform:translateX(30%)' }
export const PLANTS = Object.keys(BREAKS) as Array<keyof typeof BREAKS>

export const pictureFile = (contestant: string, sheet: Sheet) =>
  `${contestant.replace(/[^a-z0-9.-]+/gi, '-')}-${sheet}.jpg`

async function source(browser: Browser, from: string, width: 1440 | 390): Promise<Buffer | null> {
  if (!/^https?:/.test(from)) {
    const file = from.replaceAll('{width}', String(width))
    if (existsSync(file) && (width === 1440 || file !== from)) return readFileSync(file)
    if (width === 390) return null
    throw new Error(`no picture at ${file}`)
  }
  const phone = width === 390
  const viewport = { width, height: HEIGHTS[width] }
  const context = await browser.newContext({
    viewport,
    isMobile: phone,
    hasTouch: phone,
    reducedMotion: 'reduce',
  })
  try {
    const page = await context.newPage()
    const response = await page.goto(from, { waitUntil: 'load', timeout: 45_000 })
    if (!response?.ok()) throw new Error(`${from} answered ${response?.status()}`)
    await page.waitForTimeout(1500)
    const height = Math.min(await page.evaluate('document.documentElement.scrollHeight'), 7000)
    // Pages load pictures as they are scrolled to.
    for (let y = 0; y < height; y += 700) {
      await page.evaluate(`scrollTo(0, ${y})`)
      await page.waitForTimeout(120)
    }
    await page.evaluate('scrollTo(0, 0)')
    await page.waitForTimeout(300)
    return await page.screenshot({ fullPage: true, clip: { x: 0, y: 0, width, height } })
  } finally {
    await context.close()
  }
}

async function sheet(browser: Browser, picture: Buffer, kind: Sheet, style: string, file: string) {
  const [, width, height, most] = SHEETS[kind]
  const page = await browser.newPage({ viewport: { width: most * (width + 14) - 14, height } })
  try {
    const url = `data:image/${picture[0] === 0xff ? 'jpeg' : 'png'};base64,${picture.toString('base64')}`
    const column = (i: number) =>
      `<div style="width:${width}px;height:${height}px;overflow:hidden"><div style="margin-top:${-i * height}px;overflow:hidden;background:#fff"><img src="${url}" style="display:block;width:${width}px;${style}"></div></div>`
    await page.setContent(
      `<body style="margin:0;background:#888;display:flex;gap:14px">${Array.from({ length: most }, (_, i) => column(i)).join('')}`,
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

/**
 * Writes each contestant's first screen, whole page and phone, and the two broken copies of `original`, into `dir`.
 * Without a phone picture of every contestant it writes none, so that no reader scores some of them on it.
 */
export async function takePictures(
  browser: Browser,
  sources: Record<string, string>,
  original: string,
  dir: string,
): Promise<{ sheets: Sheet[]; contestants: string[] }> {
  const taken = new Map<string, { wide: Buffer; phone: Buffer | null }>()
  for (const [name, from] of Object.entries(sources)) {
    const wide = (await source(browser, from, 1440))!
    taken.set(name, { wide, phone: await source(browser, from, 390) })
  }
  const phones = [...taken.values()].every(({ phone }) => phone)
  const sheets: Sheet[] = phones ? ['first', 'whole', 'phone'] : ['first', 'whole']
  const contestants = [...taken.keys(), ...PLANTS]
  for (const name of contestants) {
    const { wide, phone } = taken.get(name) ?? taken.get(original)!
    const style = BREAKS[name as keyof typeof BREAKS] ?? ''
    for (const kind of sheets) {
      const picture = kind === 'phone' ? phone! : wide
      await sheet(browser, picture, kind, style, `${dir}/${pictureFile(name, kind)}`)
    }
  }
  return { sheets, contestants }
}
