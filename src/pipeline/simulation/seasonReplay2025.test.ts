import { afterAll, describe, it, expect } from 'vitest'
import { SEASON_2025, buildSiteSpec } from './seasons'
import { BASELINE, DELAYED, checkReplay } from './replayChecks'
import { BASELINE_SCHEDULER, SEEDS, delayedScheduler, replaySeason } from './replayHarness'
import type { ReplayReport } from './replay'

// Replays the 2025 season, which ends with Friday Prelims straight into
// Saturday Finals. Prelims has mid-day partial results and a late full
// retreat (9:30 PM) whose recap lands after midnight, so the Friday session
// must match it to Friday's show and end before Saturday's session begins.

const reports: Array<ReplayReport> = []
afterAll(() => reports.forEach((r) => r.cleanup()))

const PRELIMS_ID = '2025-rmpa-state-championships-march-28'
const FINALS_ID = '2025-rmpa-state-championships-march-29'

describe('2025 season replay — baseline scheduler', async () => {
  const site = buildSiteSpec(SEASON_2025)
  const report = await replaySeason(SEASON_2025, site, BASELINE_SCHEDULER)
  reports.push(report)

  it('should satisfy every replay invariant', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
  })

  it('should import the Friday partial results mid-day', () => {
    const partial = report.versions.find((v) => v.url.includes('prelims') && v.label === 'partial')
    expect(partial?.classCountAtImport).toBeGreaterThan(0)
    expect(partial?.importedAt?.toISOString().slice(0, 10)).toBe('2025-03-28')
  })

  it('should import the after-midnight Prelims recap as Friday\'s show', () => {
    const final = report.versions.find((v) => v.url.includes('prelims') && v.label === 'final')
    // Published 12:10 AM MDT Saturday = 06:10 UTC.
    expect(final?.importedAt?.toISOString().slice(0, 10)).toBe('2025-03-29')
    const changes = report.commits.flatMap((c) => c.changes).filter((c) => c.hash === final?.hash)
    expect(changes.map((c) => c.showId)).toEqual([PRELIMS_ID])
  })

  it('should end Friday\'s session before Saturday\'s session starts', () => {
    const friday = report.sessions.filter((s) => s.eventDate === '2025-03-28' && s.outcome !== 'exit-later-trigger')
    const saturday = report.sessions.filter((s) => s.eventDate === '2025-03-29' && s.outcome !== 'exit-later-trigger')
    expect(friday.length).toBeGreaterThan(0)
    expect(saturday.length).toBeGreaterThan(0)
    const lastFriday = Math.max(...friday.map((s) => s.endedAt.getTime()))
    const firstSaturday = Math.min(...saturday.map((s) => s.startedAt.getTime()))
    expect(lastFriday).toBeLessThanOrEqual(firstSaturday)
  })

  it('should keep Prelims and Finals as two separate shows', () => {
    const season = report.store.readSeason(2025)
    const ids = season?.shows.map((s) => s.id) ?? []
    expect(ids).toContain(PRELIMS_ID)
    expect(ids).toContain(FINALS_ID)
  })

  it('should catch the Saturday-afternoon Prelims correction', () => {
    const correction = report.versions.find((v) => v.label === 'correction-at')
    expect(correction?.importedAt).not.toBeNull()
    expect(correction?.importedAt?.toISOString().slice(0, 10)).toBe('2025-03-29')
  })
})

describe('2025 season replay — late and dropped triggers', async () => {
  for (const seed of SEEDS) {
    const site = buildSiteSpec(SEASON_2025)
    const report = await replaySeason(SEASON_2025, site, delayedScheduler(seed))
    reports.push(report)

    it(`should satisfy every replay invariant (seed ${seed})`, () => {
      expect(checkReplay(report, site, DELAYED)).toEqual([])
    })
  }
})
