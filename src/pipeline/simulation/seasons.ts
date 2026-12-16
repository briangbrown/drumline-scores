import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { addDays, denverLocalToUtc, parseClockTime } from '../time'
import { correctedRecap, partialRecap } from './pages'
import type { ScheduleRetreat } from './pages'
import type { RecapVersion, SimEvent, SimRecap, SimSiteSpec } from './simulatedSite'

// ---------------------------------------------------------------------------
// Season plans for the replay tests
//
// Each plan replays a past season's committed recaps (data/scores/<year>/)
// on the dates they happened, with retreat times from the 2026 schedule
// survey (AUTO_SCORE_PIPELINE.md) or, for 2025, chosen to stress the edges.
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MINUTE = 60_000

type CorrectionPlan =
  | { kind: 'cooldown' } // final + 50 min, while the session is still settling
  | { kind: 'at'; isoDate: string; time: string } // a specific later time

type ShowPlan = {
  key: string
  file: string
  isoDate: string
  venue: string
  /** Event name as listed on rmpa.org/scores. */
  scoresEventName: string
  /** Earliest first; the last one is the final retreat. */
  retreats: Array<ScheduleRetreat>
  /** Publish Regional A results after the first (mid-day) retreat. */
  hasPartial: boolean
  /** Minutes after the final retreat that the full recap appears. */
  finalDelayMin: number
  corrections: Array<CorrectionPlan>
}

type SeasonPlan = {
  year: number
  shows: Array<ShowPlan>
  /** State week: hide every earlier recap after `afterKey`, republish with `beforeKey`. */
  unpublish: { afterKey: string; beforeKey: string } | null
  /** Denver dates the scheduler replays. */
  from: string
  to: string
}

/** Retreat 1:45 PM style label + time for the schedule page. */
function retreat(label: string, time: string): ScheduleRetreat {
  return { label, time }
}

function show(partial: Partial<ShowPlan> & Pick<ShowPlan, 'key' | 'file' | 'isoDate' | 'venue' | 'scoresEventName' | 'retreats'>): ShowPlan {
  return { hasPartial: false, finalDelayMin: 35, corrections: [], ...partial }
}

const SEASON_2026: SeasonPlan = {
  year: 2026,
  from: '2026-02-01',
  to: '2026-04-30',
  unpublish: { afterKey: 'prelims', beforeKey: 'finals' },
  shows: [
    show({ key: 'show-1', file: '2026/february-14-2026_RMPA_Show_#1.html', isoDate: '2026-02-14', venue: 'Monarch HS', scoresEventName: 'RMPA Show #1', retreats: [retreat('Full Retreat', '5:28 PM')] }),
    show({ key: 'show-2', file: '2026/february-21-2026_RMPA_Show_#2.html', isoDate: '2026-02-21', venue: 'Frederick HS', scoresEventName: 'RMPA Show #2', retreats: [retreat('Full Retreat', '5:18 PM')], corrections: [{ kind: 'cooldown' }] }),
    show({ key: 'show-3', file: '2026/february-28-2026_RMPA_Show_#3.html', isoDate: '2026-02-28', venue: 'Lakewood HS', scoresEventName: 'RMPA Show #3', retreats: [retreat('Regional A Retreat', '1:45 PM'), retreat('Full Retreat', '6:55 PM')], hasPartial: true }),
    show({ key: 'show-4', file: '2026/march-7-2026_RMPA_Show_#4.html', isoDate: '2026-03-07', venue: 'Legacy HS', scoresEventName: 'RMPA Show #4', retreats: [retreat('Full Retreat', '6:49 PM')], corrections: [{ kind: 'at', isoDate: '2026-03-08', time: '10:00 AM' }] }),
    show({ key: 'show-5', file: '2026/march-21-2026_RMPA_Show_#5.html', isoDate: '2026-03-21', venue: 'Longmont HS', scoresEventName: 'RMPA Show #5', retreats: [retreat('Full Retreat', '4:56 PM')], corrections: [{ kind: 'cooldown' }] }),
    show({ key: 'prelims', file: '2026/march-28-2026_RMPA_Championships.html', isoDate: '2026-03-28', venue: 'Mountain Range HS', scoresEventName: 'RMPA Championships', retreats: [retreat('Regional A Retreat', '12:45 PM'), retreat('Full Retreat', '7:16 PM')], hasPartial: true }),
    show({ key: 'finals', file: '2026/april-4-2026_RMPA_Championships.html', isoDate: '2026-04-04', venue: 'Denver Coliseum', scoresEventName: 'RMPA Championships', retreats: [retreat('Full Retreat', '8:07 PM')], finalDelayMin: 45 }),
  ],
}

const SEASON_2025: SeasonPlan = {
  year: 2025,
  from: '2025-02-01',
  to: '2025-04-30',
  unpublish: null,
  shows: [
    show({ key: 'show-1', file: '2025/2025-02-08_Regular_Season_Show_1.html', isoDate: '2025-02-08', venue: 'Show 1 HS', scoresEventName: 'Regular Season Show #1', retreats: [retreat('Full Retreat', '5:30 PM')] }),
    show({ key: 'show-2', file: '2025/2025-02-15_Regular_Season_Show_2.html', isoDate: '2025-02-15', venue: 'Show 2 HS', scoresEventName: 'Regular Season Show #2', retreats: [retreat('Full Retreat', '5:30 PM')] }),
    show({ key: 'show-3', file: '2025/2025-02-22_Regular_Season_Show_3.html', isoDate: '2025-02-22', venue: 'Show 3 HS', scoresEventName: 'Regular Season Show #3', retreats: [retreat('Full Retreat', '5:30 PM')] }),
    show({ key: 'show-4', file: '2025/2025-03-01_Regular_Season_Show_4.html', isoDate: '2025-03-01', venue: 'Show 4 HS', scoresEventName: 'Regular Season Show #4', retreats: [retreat('Full Retreat', '5:30 PM')] }),
    show({ key: 'show-5', file: '2025/2025-03-08_Regular_Season_Show_5.html', isoDate: '2025-03-08', venue: 'Show 5 HS', scoresEventName: 'Regular Season Show #5', retreats: [retreat('Full Retreat', '5:30 PM')] }),
    show({ key: 'show-6', file: '2025/2025-03-22_Regular_Season_Show_6.html', isoDate: '2025-03-22', venue: 'Show 6 HS', scoresEventName: 'Regular Season Show #6', retreats: [retreat('Full Retreat', '5:30 PM')] }),
    // Friday Prelims with a late final retreat; the full recap lands after
    // midnight, inside the 3-hour window, so the session crosses midnight.
    show({ key: 'prelims', file: '2025/2025-03-28_RMPA_State_Championships.html', isoDate: '2025-03-28', venue: 'Prelims HS', scoresEventName: 'RMPA State Championships', retreats: [retreat('Regional A Retreat', '2:00 PM'), retreat('Full Retreat', '9:30 PM')], hasPartial: true, finalDelayMin: 160, corrections: [{ kind: 'at', isoDate: '2025-03-29', time: '3:00 PM' }] }),
    show({ key: 'finals', file: '2025/2025-03-29_RMPA_State_Championships.html', isoDate: '2025-03-29', venue: 'Finals Arena', scoresEventName: 'RMPA State Championships', retreats: [retreat('Full Retreat', '8:00 PM')] }),
  ],
}

function localTime(isoDate: string, time: string): Date {
  const parsed = parseClockTime(time)
  if (!parsed) throw new Error(`Bad time "${time}"`)
  return denverLocalToUtc(isoDate, parsed.hour, parsed.minute)
}

function recapUrl(year: number, key: string): string {
  return `http://recaps.competitionsuite.com/sim-${year}-${key}.htm`
}

function scheduleUrl(year: number, key: string): string {
  return `https://schedules.competitionsuite.com/sim-${year}-${key}_standard.htm`
}

function readRecap(file: string): string {
  return readFileSync(resolve(REPO_ROOT, 'data/scores', file), 'utf-8')
}

function retreatTimes(plan: ShowPlan): Array<Date> {
  return plan.retreats.map((r) => localTime(plan.isoDate, r.time))
}

function finalRetreat(plan: ShowPlan): Date {
  const times = retreatTimes(plan)
  return times[times.length - 1]
}

/** The 2026 Regional A divisions are the ones that retreat mid-day. */
const isRegionalA = (divisionName: string): boolean => /Regional A/i.test(divisionName)

function buildVersions(plan: ShowPlan, year: number): Array<RecapVersion> {
  const html = readRecap(plan.file)
  const times = retreatTimes(plan)
  const final = finalRetreat(plan)
  const versions: Array<RecapVersion> = []

  if (plan.hasPartial) {
    versions.push({ at: new Date(times[0].getTime() + 25 * MINUTE), label: 'partial', html: partialRecap(html, isRegionalA) })
  }
  const finalAt = new Date(final.getTime() + plan.finalDelayMin * MINUTE)
  versions.push({ at: finalAt, label: 'final', html })

  for (const correction of plan.corrections) {
    const at = correction.kind === 'cooldown'
      ? new Date(final.getTime() + 50 * MINUTE)
      : localTime(correction.isoDate, correction.time)
    versions.push({ at, label: `correction-${correction.kind}`, html: correctedRecap(html, year) })
  }
  return versions.sort((a, b) => a.at.getTime() - b.at.getTime())
}

function buildSiteSpec(season: SeasonPlan): SimSiteSpec {
  const recaps: Array<SimRecap> = season.shows.map((plan) => {
    const versions = buildVersions(plan, season.year)
    return {
      url: recapUrl(season.year, plan.key),
      isoDate: plan.isoDate,
      eventName: plan.scoresEventName,
      listedFrom: versions[0].at,
      versions,
      hidden: [],
    }
  })

  if (season.unpublish) {
    const afterIndex = season.shows.findIndex((s) => s.key === season.unpublish?.afterKey)
    const before = season.shows.find((s) => s.key === season.unpublish?.beforeKey)
    if (afterIndex < 0 || !before) throw new Error('Unpublish keys not found')
    const after = season.shows[afterIndex]
    const from = new Date(finalRetreat(after).getTime() + 3 * 24 * 60 * MINUTE)
    const to = new Date(finalRetreat(before).getTime() + before.finalDelayMin * MINUTE)
    for (let i = 0; i <= afterIndex; i++) recaps[i].hidden.push({ from, to })
  }

  const events: Array<SimEvent> = season.shows.map((plan) => ({
    isoDate: plan.isoDate,
    venue: plan.venue,
    scheduleUrl: scheduleUrl(season.year, plan.key),
    schedulePublishedAt: localTime(addDays(plan.isoDate, -10), '9:00 AM'),
    retreatSets: [{
      at: localTime(addDays(plan.isoDate, -10), '9:00 AM'),
      retreats: plan.retreats,
      concludes: plan.retreats[plan.retreats.length - 1].time,
    }],
  }))

  return { year: season.year, recaps, events, outages: [] }
}

export {
  SEASON_2025,
  SEASON_2026,
  REPO_ROOT,
  buildSiteSpec,
  finalRetreat,
  localTime,
  readRecap,
  recapUrl,
  retreatTimes,
}
export type { CorrectionPlan, SeasonPlan, ShowPlan }
