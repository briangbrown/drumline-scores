import { afterAll, describe, it, expect } from 'vitest'
import { SEASON_2026, buildSiteSpec, finalRetreat } from './seasons'
import { BASELINE, DELAYED, checkReplay } from './replayChecks'
import { BASELINE_SCHEDULER, SEEDS, delayedScheduler, replaySeason } from './replayHarness'
import type { ReplayReport } from './replay'

// Replays the 2026 season: mid-day partial results (Show #3, Prelims),
// corrections during and after sessions, an off-week, the DST change, and the
// State-week unpublish followed by the republish with Finals.

const reports: Array<ReplayReport> = []
afterAll(() => reports.forEach((r) => r.cleanup()))

describe('2026 season replay — baseline scheduler', async () => {
  const site = buildSiteSpec(SEASON_2026)
  const report = await replaySeason(SEASON_2026, site, BASELINE_SCHEDULER)
  reports.push(report)

  it('should satisfy every replay invariant', () => {
    expect(checkReplay(report, site, BASELINE)).toEqual([])
  })

  it('should import every show, partial and correction exactly once', () => {
    const labels = report.versions.map((v) => `${v.url.split('-').pop()} ${v.label}`)
    expect(labels).toHaveLength(12)
    expect(report.versions.every((v) => v.importedAt !== null)).toBe(true)
  })

  it('should publish mid-day partial results before the full results', () => {
    for (const key of ['show-3', 'prelims']) {
      const partial = report.versions.find((v) => v.url.includes(key) && v.label === 'partial')
      const final = report.versions.find((v) => v.url.includes(key) && v.label === 'final')
      expect(partial?.classCountAtImport).toBe(3)
      expect(final?.classCountAtImport).toBe(10)
      expect(partial?.importedAt?.getTime()).toBeLessThan(final?.importedAt?.getTime() ?? 0)
    }
  })

  it('should leave State week completely quiet and only add Finals on republish', () => {
    const prelims = SEASON_2026.shows.find((s) => s.key === 'prelims')
    const finals = SEASON_2026.shows.find((s) => s.key === 'finals')
    if (!prelims || !finals) throw new Error('season plan changed')
    const quietFrom = finalRetreat(prelims).getTime() + 3 * 86_400_000
    const republish = report.commits.filter((c) => c.at.getTime() >= quietFrom)
    expect(republish).toHaveLength(1)
    expect(republish[0].changes.map((c) => c.showId)).toEqual(['2026-rmpa-championships-april-4'])
  })

  it('should catch the next-day correction with the daily catch-up', () => {
    const correction = report.versions.find((v) => v.label === 'correction-at')
    expect(correction?.importedAt?.toISOString()).toBe('2026-03-08T18:23:00.000Z')
  })

  it('should run no session on the off-week beyond one sync pass', () => {
    const offWeek = report.sessions.filter((s) => s.eventDate === '2026-03-14')
    expect(offWeek.length).toBeGreaterThan(0)
    expect(offWeek.every((s) => s.outcome === 'no-event' && s.passes === 1)).toBe(true)
  })

  it('should never commit on a day nothing was published', () => {
    const publishDays = new Set(report.versions.map((v) => v.importedAt?.toISOString().slice(0, 10)))
    for (const c of report.commits) expect(publishDays.has(c.at.toISOString().slice(0, 10))).toBe(true)
  })
})

describe('2026 season replay — late and dropped triggers', async () => {
  for (const seed of SEEDS) {
    const site = buildSiteSpec(SEASON_2026)
    const report = await replaySeason(SEASON_2026, site, delayedScheduler(seed))
    reports.push(report)

    it(`should satisfy every replay invariant (seed ${seed})`, () => {
      expect(checkReplay(report, site, DELAYED)).toEqual([])
    })
  }
})
