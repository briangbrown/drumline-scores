import { afterAll, describe, it, expect } from 'vitest'
import { SEASON_2025, SEASON_2026, buildSiteSpec, finalRetreat, localTime, readRecap, recapUrl } from './seasons'
import { emptyRecap, partialRecap } from './pages'
import { BASELINE, checkReplay } from './replayChecks'
import { BASELINE_SCHEDULER, replaySeason } from './replayHarness'
import type { CheckOptions } from './replayChecks'
import type { ReplayReport, SchedulerOptions } from './replay'
import type { SeasonPlan, ShowPlan } from './seasons'
import type { SimSiteSpec } from './simulatedSite'

// ---------------------------------------------------------------------------
// Fault scenarios
//
// Each scenario replays one weekend of 2026 with a single change to the
// published timeline, then checks the same invariants as the season replays
// plus what that fault should (and should not) cause.
// ---------------------------------------------------------------------------

const MINUTE = 60_000
const reports: Array<ReplayReport> = []
afterAll(() => reports.forEach((r) => r.cleanup()))

function showPlan(key: string): ShowPlan {
  const plan = SEASON_2026.shows.find((s) => s.key === key)
  if (!plan) throw new Error(`No 2026 show ${key}`)
  return plan
}

/** A season holding only the given shows, replayed over their weekend(s). */
function weekend(shows: Array<ShowPlan>, from: string, to: string): SeasonPlan {
  return { year: 2026, from, to, unpublish: null, shows }
}

const SHOW_1 = showPlan('show-1')
const SHOW_3 = showPlan('show-3')
const ONE_WEEKEND = weekend([SHOW_1], '2026-02-12', '2026-02-17')

async function run(season: SeasonPlan, mutate: (site: SimSiteSpec) => void, extra: { scheduler?: SchedulerOptions; publishFailures?: number } = {}): Promise<{ report: ReplayReport; site: SimSiteSpec }> {
  const site = buildSiteSpec(season)
  mutate(site)
  const report = await replaySeason(season, site, extra.scheduler ?? BASELINE_SCHEDULER, { publishFailures: extra.publishFailures })
  reports.push(report)
  return { report, site }
}

function only<T>(items: Array<T>): T {
  if (items.length !== 1) throw new Error(`Expected exactly one item, got ${items.length}`)
  return items[0]
}

const expecting = (overrides: Partial<CheckOptions>): CheckOptions => ({ ...BASELINE, ...overrides })

describe('fault: scores never posted', async () => {
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    s.recaps = []
  })

  it('should file exactly one "Scores not posted" issue and commit nothing', () => {
    expect(checkReplay(report, site, expecting({ expectIssues: ['Scores not posted'] }))).toEqual([])
    expect(report.commits).toEqual([])
    expect(only(report.issues).at.toISOString().slice(0, 10)).toBe('2026-02-15')
  })
})

describe('fault: broken (empty) recap, fixed 40 minutes later', async () => {
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    const recap = s.recaps[0]
    const final = recap.versions[0]
    recap.versions = [
      { at: final.at, label: 'broken', html: emptyRecap(readRecap(SHOW_1.file)) },
      { at: new Date(final.at.getTime() + 40 * MINUTE), label: 'final', html: final.html },
    ]
  })

  it('should file one validation issue, never import the broken page, then import the fix', () => {
    const problems = checkReplay(report, site, expecting({ requireEveryVersion: false, expectIssues: ['Validation failure'] }))
    expect(problems).toEqual([])
    expect(report.versions.find((v) => v.label === 'broken')?.importedAt).toBeNull()
    expect(report.versions.find((v) => v.label === 'final')?.importedAt).not.toBeNull()
  })
})

describe('fault: link posted before the recap page exists', async () => {
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    const recap = s.recaps[0]
    recap.listedFrom = new Date(recap.versions[0].at.getTime() - 20 * MINUTE)
  })

  it('should keep polling through the 404 and import once the page appears', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(report.issues).toEqual([])
  })
})

describe('fault: retreat delayed on the day', async () => {
  // Published at 3:00 PM: the full retreat moves from 5:28 PM to 8:10 PM, and
  // scores post 25 minutes after the new time.
  const delayedRetreat = localTime(SHOW_1.isoDate, '8:10 PM')
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    s.events[0].retreatSets.push({ at: localTime(SHOW_1.isoDate, '3:00 PM'), retreats: [{ label: 'Full Retreat', time: '8:10 PM' }], concludes: '8:10 PM' })
    s.recaps[0].versions[0].at = new Date(delayedRetreat.getTime() + 25 * MINUTE)
    s.recaps[0].listedFrom = s.recaps[0].versions[0].at
  })

  it('should extend the session and import without filing an issue', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(report.issues).toEqual([])
    const session = report.sessions.find((x) => x.outcome === 'done')
    expect(session?.window?.finalRetreat?.toISOString()).toBe(delayedRetreat.toISOString())
  })
})

describe('fault: no schedule published', async () => {
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    s.events[0].scheduleUrl = null
  })

  it('should use the fallback window and still import within one poll', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(report.sessions.some((x) => x.window?.source === 'fallback')).toBe(true)
  })
})

describe('fault: only partial results ever posted', async () => {
  const season = weekend([SHOW_3], '2026-02-26', '2026-03-03')
  const { report, site } = await run(season, (s) => {
    s.recaps[0].versions = s.recaps[0].versions.filter((v) => v.label === 'partial')
  })

  it('should keep the partial results and file one "Scores not posted" issue', () => {
    expect(checkReplay(report, site, expecting({ expectIssues: ['Scores not posted'] }))).toEqual([])
    expect(report.versions[0].classCountAtImport).toBe(3)
  })
})

describe('fault: rmpa.org down for 30 minutes after the retreat', async () => {
  const final = finalRetreat(SHOW_1)
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    s.outages.push({ target: 'all', from: final, to: new Date(final.getTime() + 60 * MINUTE) })
  })

  it('should ride out the outage and import as soon as the site returns', () => {
    const options = expecting({ sessionLatencyMs: 40 * MINUTE })
    expect(checkReplay(report, site, options)).toEqual([])
    expect(report.issues).toEqual([])
  })
})

describe('fault: publish fails once', async () => {
  const { report, site } = await run(ONE_WEEKEND, () => {}, { publishFailures: 1 })

  it('should retry the publish on the next pass without re-importing', () => {
    const twoPolls = 2 * (BASELINE.sessionLatencyMs ?? 0)
    expect(checkReplay(report, site, expecting({ sessionLatencyMs: twoPolls }))).toEqual([])
    expect(report.commits).toHaveLength(1)
  })
})

describe('fault: recap moved to a new URL', async () => {
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    const original = s.recaps[0]
    const movedAt = new Date(original.versions[0].at.getTime() + 24 * 60 * MINUTE)
    original.hidden.push({ from: movedAt, to: new Date('2027-01-01T00:00:00Z') })
    s.recaps.push({ ...original, url: recapUrl(2026, 'show-1-moved'), listedFrom: movedAt, versions: [{ ...original.versions[0], at: movedAt, label: 'moved' }], hidden: [] })
  })

  it('should keep one show and record the new URL without re-importing content', () => {
    const season = report.store.readSeason(2026)
    expect(season?.shows).toHaveLength(1)
    expect(season?.shows[0].sourceUrl).toBe(recapUrl(2026, 'show-1-moved'))
    const kinds = report.commits.flatMap((c) => c.changes.map((x) => x.kind))
    expect(kinds).toEqual(['add', 'source-url'])
    expect(report.issues).toEqual([])
    // The hidden original is never treated as a deletion.
    expect(site.recaps).toHaveLength(2)
  })
})

describe('fault: every trigger starts 60 minutes late', async () => {
  const { report, site } = await run(ONE_WEEKEND, () => {}, { scheduler: { seed: null, maxDelayMin: 0, dropOne: false, fixedSessionDelayMin: 60 } })

  it('should still import within one poll of publication', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
  })
})

describe('fault: two recaps on one date (virtual results before live)', async () => {
  const { report, site } = await run(ONE_WEEKEND, (s) => {
    const live = s.recaps[0]
    const virtualAt = new Date(live.versions[0].at.getTime() - 25 * MINUTE)
    const html = partialRecap(readRecap(SHOW_1.file), (name) => /Regional A/i.test(name))
      .replace(/RMPA Show #1/g, 'RMPA Show #1 Virtual')
    s.recaps.unshift({ url: recapUrl(2026, 'show-1-virtual'), isoDate: live.isoDate, eventName: 'RMPA Show #1 Virtual', listedFrom: virtualAt, versions: [{ at: virtualAt, label: 'virtual', html }], hidden: [] })
  })

  it('should import both as separate shows and not end the session on the first', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(report.store.readSeason(2026)?.shows).toHaveLength(2)
  })
})

describe('fault: split retreat with no mid-day scores', async () => {
  const season = weekend([{ ...SHOW_3, hasPartial: false }], '2026-02-26', '2026-03-03')
  const { report, site } = await run(season, () => {})

  it('should keep polling past the first retreat and import the full recap once', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(only(report.commits).changes.map((c) => c.kind)).toEqual(['add'])
  })
})

describe('fault: back-to-back Friday and Saturday shows, both with split retreats', async () => {
  const prelims = SEASON_2025.shows.find((s) => s.key === 'prelims')
  const finals = SEASON_2025.shows.find((s) => s.key === 'finals')
  if (!prelims || !finals) throw new Error('2025 season plan changed')
  const splitFinals: ShowPlan = { ...finals, retreats: [{ label: 'Regional A Retreat', time: '1:15 PM' }, ...finals.retreats], hasPartial: true }
  const season: SeasonPlan = { year: 2025, from: '2025-03-26', to: '2025-04-01', unpublish: null, shows: [{ ...prelims, corrections: [] }, splitFinals] }
  const { report, site } = await run(season, () => {})

  it('should import both partials and both finals as separate shows', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(report.versions.map((v) => v.label)).toEqual(['partial', 'final', 'partial', 'final'])
    expect(report.store.readSeason(2025)?.shows).toHaveLength(2)
  })
})

describe('fault: Prelims and Finals on the same day (2019)', async () => {
  const show = (key: string, file: string, time: string): ShowPlan => ({
    key, file, isoDate: '2019-04-06', venue: 'State HS', scoresEventName: 'RMPA State Championships',
    retreats: [{ label: 'Full Retreat', time }], hasPartial: false, finalDelayMin: 25, corrections: [],
  })
  const season: SeasonPlan = {
    year: 2019, from: '2019-04-04', to: '2019-04-09', unpublish: null,
    shows: [
      show('prelims', '2019/2019-04-06_RMPA_State_Championships.html', '1:30 PM'),
      show('finals', '2019/2019-04-06_RMPA_State_Championships_2.html', '9:00 PM'),
    ],
  }
  const { report, site } = await run(season, (s) => {
    // One competitions-page entry covers both rounds; its last retreat is Finals.
    s.events = [{ ...s.events[0], retreatSets: [{ ...s.events[0].retreatSets[0], retreats: [{ label: 'Prelims Retreat', time: '1:30 PM' }, { label: 'Finals Retreat', time: '9:00 PM' }], concludes: '9:00 PM' }] }]
  })

  it('should import both rounds and not stop polling after Prelims', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
    expect(report.store.readSeason(2019)?.shows).toHaveLength(2)
  })
})
