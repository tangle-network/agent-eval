/** Scripted dispatchers, one policy for each way of organizing the same work. */
import type { WorldActor } from '../../src/world'
import type { Organization, QueueAction, QueueView, Report, SiteId } from './model'
import { SITES } from './model'

type Desk = WorldActor<QueueAction, QueueView>
const LONG = 4

/** Reads one site at a time, so it rents. Moving a server away from a site it could not see did worse. */
const lead: Desk = ({ view, act }) => {
  const [here] = view.sites
  if (!here) return
  if (here.waiting > LONG + here.onTheWay * LONG) act({ do: 'rent', site: here.site })
  else if (here.waiting === 0 && here.rented > 0 && here.idle > 0)
    act({ do: 'release', site: here.site })
}

/** Reports its own queue, and nothing else. */
const desk: Desk = ({ view, act }) => {
  const [here] = view.sites
  if (here) {
    act({
      do: 'tell',
      to: 'manager',
      site: here.site,
      waiting: here.waiting,
      idle: here.idle,
      asks: here.waiting > LONG,
    })
  }
}

/** Decides from reports that are ten minutes old. It rents too: lending on old news did worse. */
const manager: Desk = ({ view, past, act }) => {
  const reports = [...view.inbox].sort((a, b) => b.waiting - a.waiting)
  const [worst] = reports
  if (!worst) return
  const sent = past
    .slice(-2)
    .flatMap(({ actions }) => actions)
    .filter((action) => action.do === 'rent' && action.site === worst.site).length
  if (worst.asks && worst.waiting > LONG * (1 + sent)) act({ do: 'rent', site: worst.site })
  else {
    const free = reports.find(({ waiting, idle }) => waiting === 0 && idle > 0)
    if (free) act({ do: 'release', site: free.site })
  }
}

/** Runs its own site, and lends a server to a peer that asks while it has one idle. */
const peer: Desk = ({ actor, view, past, act }) => {
  const here = view.sites[0]!
  const asking = view.inbox
    .filter(({ asks }: Report) => asks)
    .sort((a, b) => b.waiting - a.waiting)[0]
  if (here.waiting > LONG + here.onTheWay * LONG) {
    const asked = past.at(-1)?.actions.some((action) => action.do === 'tell')
    if (!asked) {
      for (const to of SITES) {
        if (to !== actor)
          act({
            do: 'tell',
            to,
            site: here.site,
            waiting: here.waiting,
            idle: here.idle,
            asks: true,
          })
      }
    }
    act({ do: 'rent', site: here.site })
  } else if (asking && here.waiting === 0 && here.idle > 1) {
    act({ do: 'move', site: here.site, to: asking.site })
  } else if (here.waiting === 0 && here.rented > 0 && here.idle > 0) {
    act({ do: 'release', site: here.site })
  }
}

export const desksOf: Record<Exclude<Organization, 'nobody'>, Record<string, Desk>> = {
  solo: { lead },
  manager: {
    manager,
    ...(Object.fromEntries(SITES.map((site) => [site, desk])) as Record<SiteId, Desk>),
  },
  peers: Object.fromEntries(SITES.map((site) => [site, peer])),
}
