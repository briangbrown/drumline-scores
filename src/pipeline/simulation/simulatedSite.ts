import { buildCompetitionsPage, buildSchedulePage, buildScoresPage } from './pages'
import type { ScheduleRetreat } from './pages'
import type { Clock, SourceSite } from '../sync'

// ---------------------------------------------------------------------------
// Simulated rmpa.org + CompetitionSuite
//
// Serves whatever the timeline says is published at the clock's current time.
// ---------------------------------------------------------------------------

type Interval = { from: Date; to: Date }

type RecapVersion = {
  at: Date
  label: string
  /** null: the URL returns 404 from this time on. */
  html: string | null
}

type SimRecap = {
  url: string
  isoDate: string
  /** Event name as listed on rmpa.org/scores. */
  eventName: string
  /** When the link first appears on the scores page (content may lag). */
  listedFrom: Date
  versions: Array<RecapVersion>
  /** Link removed from the scores page and URL returns 404 (State week). */
  hidden: Array<Interval>
}

type RetreatSet = { at: Date; retreats: Array<ScheduleRetreat>; concludes: string }

type SimEvent = {
  isoDate: string
  venue: string
  scheduleUrl: string | null
  schedulePublishedAt: Date
  /** Retreat times as published, latest applicable set wins (delays). */
  retreatSets: Array<RetreatSet>
}

type Outage = { target: 'scores' | 'all'; from: Date; to: Date }

type SimSiteSpec = {
  year: number
  recaps: Array<SimRecap>
  events: Array<SimEvent>
  outages: Array<Outage>
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`)
    this.status = status
  }
}

function within(now: number, interval: Interval): boolean {
  return now >= interval.from.getTime() && now < interval.to.getTime()
}

function latestAt<T extends { at: Date }>(items: Array<T>, now: number): T | null {
  let latest: T | null = null
  for (const item of items) {
    if (item.at.getTime() <= now && (!latest || item.at.getTime() >= latest.at.getTime())) latest = item
  }
  return latest
}

function isHidden(recap: SimRecap, now: number): boolean {
  return recap.hidden.some((h) => within(now, h))
}

function recapContentAt(recap: SimRecap, now: number): string | null {
  if (isHidden(recap, now)) return null
  return latestAt(recap.versions, now)?.html ?? null
}

function isListedAt(recap: SimRecap, now: number): boolean {
  return now >= recap.listedFrom.getTime() && !isHidden(recap, now)
}

function createSimulatedSite(spec: SimSiteSpec, clock: Clock): SourceSite {
  const checkOutage = (target: 'scores' | 'other', url: string): void => {
    const now = clock.now().getTime()
    const down = spec.outages.some((o) => within(now, o) && (o.target === 'all' || target === 'scores'))
    if (down) throw new HttpError(503, url)
  }

  return {
    async fetchScoresPage() {
      checkOutage('scores', 'rmpa.org/scores')
      const now = clock.now().getTime()
      const listed = spec.recaps
        .filter((r) => isListedAt(r, now))
        .map((r) => ({ isoDate: r.isoDate, eventName: r.eventName, url: r.url }))
      return buildScoresPage(spec.year, listed)
    },

    async fetchRecap(url) {
      checkOutage('other', url)
      const recap = spec.recaps.find((r) => r.url === url)
      const html = recap ? recapContentAt(recap, clock.now().getTime()) : null
      if (html === null) throw new HttpError(404, url)
      return html
    },

    async fetchCompetitionsPage() {
      checkOutage('other', 'rmpa.org/competitions')
      const now = clock.now().getTime()
      return buildCompetitionsPage(spec.events.map((e) => ({
        isoDate: e.isoDate,
        venue: e.venue,
        scheduleUrl: e.scheduleUrl && now >= e.schedulePublishedAt.getTime() ? e.scheduleUrl : null,
      })))
    },

    async fetchSchedule(url) {
      checkOutage('other', url)
      const now = clock.now().getTime()
      const event = spec.events.find((e) => e.scheduleUrl === url)
      const set = event && now >= event.schedulePublishedAt.getTime() ? latestAt(event.retreatSets, now) : null
      if (!set) throw new HttpError(404, url)
      return buildSchedulePage(set.retreats, set.concludes)
    },
  }
}

export { createSimulatedSite, recapContentAt, isListedAt, HttpError }
export type { Interval, RecapVersion, SimRecap, RetreatSet, SimEvent, Outage, SimSiteSpec }
