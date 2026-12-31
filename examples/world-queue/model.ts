/**
 * Three sites with their own queues, a few spare servers and one budget. Who
 * may look, act and talk is part of the state, so one lead, a manager with
 * three desks and three peers face the same jobs under the same limits.
 */
import type { WorldDraw, WorldModel } from '../../src/world'

export type SiteId = 'north' | 'east' | 'south'
export const SITES: readonly SiteId[] = ['north', 'east', 'south']
export type Organization = 'solo' | 'manager' | 'peers' | 'nobody'

export interface Job {
  at: number
  /** Time one server needs for it. */
  takes: number
}

export interface Site {
  coming: Job[]
  waiting: Job[]
  running: Array<Job & { done: number }>
  servers: number
  rented: number
  /** When servers on their way become useful. */
  arriving: number[]
}

export interface Report {
  from: string
  to: string
  sentAt: number
  site: SiteId
  waiting: number
  idle: number
  asks: boolean
}

export interface QueueState {
  now: number
  ends: number
  organization: Organization
  sites: Record<string, Site>
  budget: number
  spare: number
  post: Report[]
  inbox: Record<string, Report[]>
  /** What the last request of an actor came to. */
  answers: Record<string, string>
  record: {
    waits: number[]
    spans: number[]
    spent: number
    messages: number
    turns: number
    clashes: number
  }
}

export type QueueAction =
  | { do: 'rent'; site: SiteId }
  | { do: 'release'; site: SiteId }
  | { do: 'move'; site: SiteId; to: SiteId }
  | { do: 'tell'; to: string; site: SiteId; waiting: number; idle: number; asks: boolean }

export interface QueueView {
  now: number
  ends: number
  /** Live figures of the sites this actor can see. */
  sites: Array<{
    site: SiteId
    waiting: number
    idle: number
    servers: number
    rented: number
    onTheWay: number
  }>
  /** Reports that arrived since its last turn. */
  inbox: Report[]
  mayAct: readonly SiteId[]
  budget: number
  lastAnswer: string | null
}

const STEP = 10
const RENT_DELAY = 20
const MOVE_DELAY = 10
const PRICE = 1

const DESKS: Record<Organization, readonly string[]> = {
  solo: ['lead'],
  manager: ['manager', ...SITES],
  peers: SITES,
  nobody: [],
}

export interface QueueOptions {
  organization: Organization
  /** Minutes the day lasts. Default 480. */
  ends?: number
  /** Recorded or fitted jobs, one list per site. Default: drawn from the seed. */
  jobs?: (draw: WorldDraw) => Record<string, Job[]>
  servers?: number
  spare?: number
  budget?: number
}

export function queueWorld(options: QueueOptions): WorldModel<QueueState, QueueAction, QueueView> {
  const { organization, ends = 480, servers = 3, spare = 5, budget = 120, jobs } = options
  return {
    id: 'three-queues',
    version: `1, ${organization}, ${ends} long, ${servers} servers, ${spare} spare, budget ${budget}`,
    assumptions: [
      jobs
        ? 'The jobs were supplied: see the calibration for what they were fitted to.'
        : 'The jobs are invented: a steady flow at each site and one surge, at a time drawn from the seed.',
      'Jobs are served in the order they came, by any free server of their site.',
      `A rented server is useful after ${RENT_DELAY} minutes and a moved one after ${MOVE_DELAY}. One that moves mid-job still finishes it, which flatters moves by up to one job.`,
      'Everyone may change one thing in ten minutes. One lead reads one site at a time, the site with the longest queue.',
      'A message takes ten minutes. A manager knows only what the desks tell it.',
    ],
    start: (draw) => ({
      now: 0,
      ends,
      organization,
      sites: Object.fromEntries(
        Object.entries(jobs?.(draw) ?? surges(draw, ends)).map(([site, coming]) => [
          site,
          { coming, waiting: [], running: [], servers, rented: 0, arriving: [] },
        ]),
      ),
      budget,
      spare,
      post: [],
      inbox: {},
      answers: {},
      record: { waits: [], spans: [], spent: 0, messages: 0, turns: 0, clashes: 0 },
    }),

    next: (state) => (state.now >= state.ends ? null : { at: state.now, actors: due(state) }),

    view: (state, actor) => ({
      now: state.now,
      ends: state.ends,
      sites: visible(state, actor).map((site) => ({ site, ...figures(state, site) })),
      inbox: state.inbox[actor] ?? [],
      mayAct: mayAct(state, actor),
      budget: state.budget,
      lastAnswer: state.answers[actor] ?? null,
    }),

    refuse(state, actor, action, earlier) {
      if (action.do === 'tell') {
        if (action.to === actor || !DESKS[organization].includes(action.to)) {
          return `there is no '${action.to}' to tell`
        }
        if (!visible(state, actor).includes(action.site)) return `you cannot see ${action.site}`
        return earlier.some((made) => made.do === 'tell' && made.to === action.to)
          ? 'one message each in ten minutes'
          : null
      }
      if (!mayAct(state, actor).includes(action.site))
        return `${action.site} is not yours to change`
      if (earlier.some((made) => made.do !== 'tell')) return 'one change in ten minutes'
      const site = state.sites[action.site]!
      if (action.do === 'release') return site.rented > 0 ? null : 'nothing there is rented'
      if (action.do === 'rent') return state.budget > 0 ? null : 'the budget is spent'
      if (action.do !== 'move') return 'nobody can do that here'
      if (!Object.hasOwn(state.sites, action.to) || action.to === action.site)
        return 'move it to another site'
      return site.servers > 1 ? null : 'a site keeps one server'
    },

    step(state, { at, actions }) {
      state.record.turns += due(state).length
      for (const actor of due(state)) delete state.inbox[actor]
      for (const { actor, action } of actions) settle(state, actor, action)
      const until = Math.min(state.ends, organization === 'nobody' ? state.ends : at + STEP)
      for (const site of Object.values(state.sites)) serve(state, site, until)
      payRent(state, until - at)
      for (const report of state.post) (state.inbox[report.to] ??= []).push(report)
      state.post = []
      state.now = until
      return state
    },

    outcome(state) {
      const { waits, spans, spent, messages, turns, clashes } = state.record
      const open = Object.values(state.sites).flatMap(({ waiting, running }) => [
        ...waiting,
        ...running,
      ])
      // An unfinished job counts for the time it has already taken, not for nothing.
      const all = [...spans, ...open.map((job) => state.now - job.at)]
      return {
        meanMinutes: mean(all),
        p95Wait: quantile(waits, 0.95),
        finished: spans.length,
        unfinished: open.length,
        spent,
        messages,
        turns,
        clashes,
      }
    },

    draw: drawQueues,
  }
}

/** Jobs of an invented day. Which jobs come never depends on what anyone does. */
function surges(draw: WorldDraw, ends: number): Record<string, Job[]> {
  return Object.fromEntries(
    SITES.map((site) => {
      const luck = draw('jobs', site)
      const surge = 60 + luck() * (ends - 180)
      const jobs: Job[] = []
      for (let at = 0; ; ) {
        const rate = at >= surge && at < surge + 70 ? 0.6 : 0.24
        at += -Math.log(1 - luck()) / rate
        if (at >= ends) return [site, jobs]
        const normal = Math.sqrt(-2 * Math.log(1 - luck())) * Math.cos(2 * Math.PI * luck())
        jobs.push({ at, takes: 8 * Math.exp(0.6 * normal) })
      }
    }),
  )
}

/** A bell, not a poll: nobody is asked anything while there is nothing to decide. */
function due(state: QueueState): string[] {
  const busy = (site: SiteId) => {
    const { waiting, rented } = figures(state, site)
    return waiting > 0 || rented > 0
  }
  return DESKS[state.organization].filter((actor) => {
    if (state.inbox[actor]?.length) return true
    return actor === 'manager' ? false : (actor === 'lead' ? SITES : [actor as SiteId]).some(busy)
  })
}

function visible(state: QueueState, actor: string): SiteId[] {
  if (actor === 'manager') return []
  if (actor !== 'lead') return [actor as SiteId]
  const pressing = (site: SiteId) => figures(state, site).waiting * 10 + figures(state, site).rented
  return [[...SITES].sort((a, b) => pressing(b) - pressing(a))[0]!]
}

function mayAct({ organization }: QueueState, actor: string): readonly SiteId[] {
  if (actor === 'lead' || actor === 'manager') return SITES
  return organization === 'peers' ? [actor as SiteId] : []
}

function figures(state: QueueState, name: SiteId) {
  const site = state.sites[name]!
  return {
    waiting: site.waiting.length,
    idle: Math.max(0, site.servers - site.running.length),
    servers: site.servers,
    rented: site.rented,
    onTheWay: site.arriving.length,
  }
}

function settle(state: QueueState, actor: string, action: QueueAction): void {
  if (action.do === 'tell') {
    const { do: _, ...report } = action
    state.post.push({ ...report, from: actor, sentAt: state.now })
    state.record.messages += 1
    return
  }
  const site = state.sites[action.site]!
  if (action.do === 'release') {
    site.rented -= 1
    // One still on its way is turned round before one that is serving.
    if (site.arriving.length > 0) site.arriving.pop()
    else site.servers -= 1
    state.spare += 1
    state.answers[actor] = `released one at ${action.site}`
  } else if (action.do === 'rent') {
    if (state.spare === 0) {
      state.record.clashes += 1
      state.answers[actor] = 'no spare server was left'
      return
    }
    state.spare -= 1
    site.rented += 1
    site.arriving.push(state.now + RENT_DELAY)
    state.answers[actor] = `rented one for ${action.site}`
  } else {
    const target = state.sites[action.to]!
    site.servers -= 1
    if (site.rented > 0) {
      site.rented -= 1
      target.rented += 1
    }
    target.arriving.push(state.now + MOVE_DELAY)
    state.answers[actor] = `moved one to ${action.to}`
  }
}

/** Everything that happens at one site until `until`, event by event. */
function serve(state: QueueState, site: Site, until: number): void {
  for (;;) {
    const at = Math.min(
      site.coming[0]?.at ?? Number.POSITIVE_INFINITY,
      ...site.running.map(({ done }) => done),
      ...site.arriving,
    )
    if (!(at <= until)) return
    site.servers += site.arriving.filter((ready) => ready <= at).length
    site.arriving = site.arriving.filter((ready) => ready > at)
    for (const job of site.running) if (job.done <= at) state.record.spans.push(at - job.at)
    site.running = site.running.filter(({ done }) => done > at)
    while (site.coming[0] && site.coming[0].at <= at) site.waiting.push(site.coming.shift()!)
    while (site.waiting.length > 0 && site.running.length < site.servers) {
      const job = site.waiting.shift()!
      state.record.waits.push(at - job.at)
      site.running.push({ ...job, done: at + job.takes })
    }
  }
}

function payRent(state: QueueState, minutes: number): void {
  const rented = Object.values(state.sites).reduce((sum, site) => sum + site.rented, 0)
  const due = Math.min(state.budget, (rented * minutes * PRICE) / STEP)
  state.budget -= due
  state.record.spent += due
  if (state.budget > 0) return
  for (const site of Object.values(state.sites)) {
    state.spare += site.rented
    const turned = Math.min(site.rented, site.arriving.length)
    site.arriving.splice(site.arriving.length - turned, turned)
    site.servers -= site.rented - turned
    site.rented = 0
  }
}

export const mean = (values: readonly number[]) =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length

export function quantile(values: readonly number[], share: number): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? null
}

function drawQueues(state: QueueState): string {
  const rows = Object.entries(state.sites).map(([name, site], row) => {
    const y = 96 + row * 124
    const servers = Array.from({ length: site.servers }, (_, index) => {
      const busy = index < site.running.length
      return `<rect x="${150 + (index % 6) * 34}" y="${y + Math.floor(index / 6) * 34}" width="28" height="28" rx="5" fill="${busy ? '#2f7f79' : '#fff'}" stroke="#2f7f79" stroke-width="2"/>`
    })
    const coming = site.arriving.map(
      (_, index) =>
        `<rect x="${150 + index * 34}" y="${y + 70}" width="28" height="16" rx="4" fill="none" stroke="#2f7f79" stroke-width="2" stroke-dasharray="4 3"/>`,
    )
    const waiting = site.waiting.slice(0, 60).map((job, index) => {
      const age = Math.min(1, (state.now - job.at) / 45)
      return `<circle cx="${400 + (index % 20) * 25}" cy="${y + 12 + Math.floor(index / 20) * 25}" r="9" fill="hsl(${Math.round(44 - age * 32)} 82% ${Math.round(58 - age * 12)}%)"/>`
    })
    return `<text x="32" y="${y + 20}" class="site">${name}</text><text x="32" y="${y + 40}" class="note">${site.waiting.length} waiting</text>${servers.join('')}${coming.join('')}${waiting.join('')}<path d="M32 ${y + 100}h896" stroke="#d8d4c8"/>`
  })
  const mail = state.post.length + Object.values(state.inbox).flat().length
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 480" font-family="ui-sans-serif,system-ui,sans-serif"><style>text{fill:#22302e;font-size:14px}.site{font-size:19px;font-weight:600}.note{fill:#5d6966}</style><rect width="960" height="480" fill="#f7f4ea"/>
<text x="32" y="40" class="site">Minute ${Math.round(state.now)} of ${state.ends}</text><text x="928" y="40" text-anchor="end">${Math.round(state.budget)} budget left, ${state.spare} spare servers, ${mail} messages arriving</text>
<text x="150" y="76" class="note">Servers, filled when busy</text><text x="400" y="76" class="note">Queue, redder the longer a job has waited</text>${rows.join('')}</svg>`
}
