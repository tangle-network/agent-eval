/** The bathhouse as a floor plan: the same state the guests act on, drawn. */
import type { BathhouseState, Guest, PoolId } from './model'

const WIDE = 960
const HIGH = 640
const esc = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Where each pool sits, its shape, and where its queue forms. */
const PLAN: Record<PoolId, { x: number; y: number; shape: string; queue: [number, number] }> = {
  cedar: { x: 190, y: 170, shape: '<circle r="88"/>', queue: [100, 292] },
  stone: {
    x: 452,
    y: 160,
    shape:
      '<path d="M-112 8C-118 -50 -60 -84 2 -80C70 -82 116 -44 110 6C106 62 52 84 -8 80C-66 82 -106 60 -112 8Z"/>',
    queue: [372, 292],
  },
  salt: {
    x: 716,
    y: 150,
    shape: '<rect x="-86" y="-66" width="172" height="132" rx="14"/>',
    queue: [640, 292],
  },
  plunge: { x: 872, y: 316, shape: '<circle r="46"/>', queue: [800, 402] },
}
const SKIN = ['#e9b48c', '#c98a5e', '#8f5a3c', '#f1c9a5', '#6f4630', '#d9a074']
const CLOTH = [
  '#d1495b',
  '#edae49',
  '#3f88c5',
  '#7a9e4b',
  '#9b5de5',
  '#f28f3b',
  '#2a9d8f',
  '#e07a9b',
]

export function drawBathhouse(state: BathhouseState): string {
  const names = Object.keys(state.guests)
  const minute = state.now % 1440
  const open = minute >= 18 * 60
  const at = new Map<string, [number, number]>()
  const seat = (name: string, x: number, y: number) => at.set(name, [Math.round(x), Math.round(y)])

  for (const [pool, { x, y, queue }] of Object.entries(PLAN) as Array<
    [PoolId, (typeof PLAN)[PoolId]]
  >) {
    const bathers = names.filter((name) => state.guests[name]!.where === pool)
    bathers.forEach((name, index) => {
      const turn = (index / Math.max(1, bathers.length)) * Math.PI * 2 + Math.PI
      const reach = bathers.length === 1 ? 0 : 42
      seat(name, x + Math.cos(turn) * reach, y + Math.sin(turn) * reach)
    })
    state.queue
      .filter((entry) => entry.pool === pool)
      .forEach(({ guest }, index) => {
        seat(guest, queue[0] + index * 40, queue[1])
      })
  }
  names
    .filter((name) => state.guests[name]!.where === 'lounge' && !state.guests[name]!.waiting)
    .forEach((name, index) => {
      seat(name, 150 + (index % 9) * 70, 396 + Math.floor(index / 9) * 48)
    })

  const pools = Object.entries(PLAN).map(([id, { x, y, shape }]) => {
    const pool = state.pools[id as PoolId]
    const wrong = pool.water !== pool.posted
    return `<g transform="translate(${x} ${y})" fill="${water(pool.water)}" stroke="${id === 'cedar' ? '#8a5a35' : '#b9b2a2'}" stroke-width="10">${shape}</g>
<g transform="translate(${x} ${y})" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="2"><path d="M-34 -14q10 -8 20 0t20 0t20 0M-22 16q10 -8 20 0t20 0"/></g>
<text x="${x}" y="${y + (id === 'plunge' ? 74 : 112)}" text-anchor="middle" class="room">${esc(pool.label)}</text>
<text x="${x}" y="${y + (id === 'plunge' ? 91 : 129)}" text-anchor="middle" class="small">${pool.posted}° on the board${wrong ? `, ${pool.water}° in the water` : ''}</text>`
  })

  const homes = names.map((name, index) => {
    const pitch = (WIDE - 40) / names.length
    const x = 20 + pitch * (index + 0.5)
    const guest = state.guests[name]!
    const lit = guest.where === 'home'
    const roof = guest.heard ? '#a5573f' : '#4a4f55'
    return `<path d="M${r(x - 17)} 588v-22l17 -13l17 13v22z" fill="#2c3338"/><path d="M${r(x - 21)} 568l21 -17l21 17" fill="none" stroke="${roof}" stroke-width="4"/><rect x="${r(x - 5)}" y="570" width="10" height="11" fill="${lit ? '#ffd98a' : '#171b1e'}"/><text x="${r(x)}" y="606" text-anchor="middle" class="home">${esc(name)}</text>`
  })
  const letters = state.post.map(({ from, to }) => {
    const pitch = (WIDE - 40) / names.length
    const x = (name: string) => r(20 + pitch * (names.indexOf(name) + 0.5))
    return `<path d="M${x(from)} 546Q${r((x(from) + x(to)) / 2)} 486 ${x(to)} 546" fill="none" stroke="#ffd98a" stroke-width="2" stroke-dasharray="3 5"/>`
  })

  const people = [...at].map(([name, [x, y]]) =>
    person(name, state.guests[name]!, names.indexOf(name), x, y),
  )
  const placed: Box[] = []
  const bubbles = state.latest.flatMap(({ from, text }) => {
    const [x, y] = at.get(from) ?? [0, 0]
    return x === 0 ? [] : [bubble(text, x, y - 24, placed)]
  })
  const reached = names.filter((name) => state.guests[name]!.heard).length
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDE} ${HIGH}" font-family="ui-sans-serif,system-ui,sans-serif">
<style>text{fill:#2b2a27;font-size:13px}.room{font-size:16px;font-weight:600}.small{fill:#6b675e}.home{fill:#c9cfd2;font-size:11px}.sky{fill:#f4efe2;font-size:15px}.name{font-size:12px;font-weight:600}</style>
<rect width="${WIDE}" height="${HIGH}" fill="${open ? '#1f2a33' : '#3b5563'}"/>
<path d="M24 48h912v438h-912z" fill="#efe7d6"/><path d="M24 344h760v142h-760z" fill="#e2d3b8"/>
<path d="M24 48h912v438h-912zM24 344h96m60 0h170m60 0h210m60 0h104" fill="none" stroke="#6d5a43" stroke-width="7"/>
<path d="M440 486h90" stroke="#e2d3b8" stroke-width="9"/>
<text x="24" y="32" class="sky">Day ${Math.floor(state.now / 1440) + 1} of ${state.days}, ${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}. ${open ? 'Open.' : 'Morning, letters arrive.'}</text>
<text x="936" y="32" text-anchor="end" class="sky">${reached} of ${names.length} have heard of the baths</text>
${pools.join('')}<text x="44" y="374" class="room">Lounge</text>
<path d="M0 588h960v52h-960z" fill="#151b20"/>${letters.join('')}${homes.join('')}
<text x="480" y="628" text-anchor="middle" class="home">A red roof has heard of the baths. A dashed line is a letter on its way.</text>
${people.join('')}${bubbles.join('')}</svg>`
}

function person(name: string, guest: Guest, index: number, x: number, y: number): string {
  const felt = guest.memories.at(-1)?.felt
  const mouth =
    felt === 'lovely' ? 'M-6 4q6 7 12 0' : felt === 'poor' ? 'M-6 8q6 -7 12 0' : 'M-5 6h10'
  return `<g transform="translate(${x} ${y})"><circle r="17" fill="${CLOTH[index % CLOTH.length]}"/><circle r="13" fill="${SKIN[index % SKIN.length]}"/><g fill="none" stroke="#2b2a27" stroke-width="2" stroke-linecap="round"><path d="M-5 -3v1M5 -3v1"/><path d="${mouth}"/></g><text y="31" text-anchor="middle" class="name">${esc(name)}</text></g>`
}

interface Box {
  left: number
  top: number
  width: number
  high: number
}

/** Set above the speaker, and moved up while it would cover another. */
function bubble(text: string, x: number, y: number, placed: Box[]): string {
  const lines = wrap(text, 30).slice(0, 3)
  const width = Math.max(...lines.map((line) => line.length)) * 6.9 + 20
  const high = lines.length * 16 + 12
  const left = Math.max(8, Math.min(WIDE - width - 8, x - width / 2))
  let top = y - high
  for (const box of placed) {
    const beside = left > box.left + box.width || left + width < box.left
    if (!beside && top < box.top + box.high && top + high > box.top) top = box.top - high - 4
  }
  top = Math.max(4, top)
  placed.push({ left, top, width, high })
  return `<rect x="${r(left)}" y="${r(top)}" width="${r(width)}" height="${high}" rx="9" fill="#fffdf6" stroke="#6d5a43" stroke-width="1.5"/>${lines.map((line, index) => `<text x="${r(left + 10)}" y="${r(top + 19 + index * 16)}">${esc(line)}</text>`).join('')}`
}

function wrap(text: string, width: number): string[] {
  const lines = ['']
  for (const word of text.split(/\s+/)) {
    if (`${lines.at(-1)} ${word}`.length > width && lines.at(-1)) lines.push(word)
    else lines[lines.length - 1] = `${lines.at(-1)} ${word}`.trim()
  }
  return lines.length > 3 ? [...lines.slice(0, 2), `${lines[2]}…`] : lines
}

/** Cold is blue, warm is green-gold. */
function water(degrees: number): string {
  const warm = Math.max(0, Math.min(1, (degrees - 14) / 27))
  return `hsl(${Math.round(205 - warm * 35)} ${Math.round(62 - warm * 14)}% ${Math.round(48 + warm * 14)}%)`
}

const r = (value: number) => Math.round(value)
