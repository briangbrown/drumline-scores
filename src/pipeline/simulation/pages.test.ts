import { describe, it, expect } from 'vitest'
import {
  buildCompetitionsPage,
  buildSchedulePage,
  buildScoresPage,
  correctedRecap,
  emptyRecap,
  partialRecap,
  scoresPageDate,
} from './pages'
import { readRecap } from './seasons'
import { parseScorePage } from '../scrapeScores'
import { parseCompetitionsPage, parseScheduleRetreats } from '../scrapeSchedule'
import { parseRecapHtml } from '../../parser'
import { validateShowData } from '../validate'

describe('simulated pages', () => {
  it('should build a scores page the real parser reads, newest first', () => {
    const html = buildScoresPage(2025, [
      { isoDate: '2025-03-28', eventName: 'RMPA State Championships', url: 'http://recaps.competitionsuite.com/a.htm' },
      { isoDate: '2025-03-29', eventName: 'RMPA State Championships', url: 'http://recaps.competitionsuite.com/b.htm' },
    ])
    const entries = parseScorePage(html)
    expect(entries.map((e) => e.date)).toEqual(['March, 29 2025', 'March, 28 2025'])
    expect(entries[0]).toMatchObject({ year: 2025, eventName: 'RMPA State Championships', recapUrl: 'http://recaps.competitionsuite.com/b.htm' })
  })

  it('should format dates the way rmpa.org/scores does', () => {
    expect(scoresPageDate('2026-02-14')).toBe('February, 14 2026')
  })

  it('should build a competitions page the real parser reads', () => {
    const html = buildCompetitionsPage([
      { isoDate: '2026-02-14', venue: 'Monarch HS', scheduleUrl: 'https://schedules.competitionsuite.com/x_standard.htm' },
      { isoDate: '2026-02-21', venue: 'Frederick & Co', scheduleUrl: null },
    ])
    expect(parseCompetitionsPage(html)).toEqual([
      { date: '2026-02-14', eventName: 'Monarch HS', scheduleUrl: 'https://schedules.competitionsuite.com/x_standard.htm' },
      { date: '2026-02-21', eventName: 'Frederick & Co', scheduleUrl: null },
    ])
  })

  it('should build a schedule page the real parser reads', () => {
    const html = buildSchedulePage([{ label: 'Regional A Retreat', time: '1:45 PM' }, { label: 'Full Retreat', time: '6:55 PM' }], '7:25 PM')
    expect(parseScheduleRetreats(html)).toEqual([
      { label: 'Regional A Retreat', localTime: '1:45 PM', isFinal: false },
      { label: 'Full Retreat', localTime: '6:55 PM', isFinal: true },
    ])
  })
})

describe('recap variants', () => {
  const html = readRecap('2026/february-28-2026_RMPA_Show_#3.html')
  const full = parseRecapHtml(html, 2026)

  it('should keep only Regional A divisions in a partial recap, with the same show id', () => {
    const partial = parseRecapHtml(partialRecap(html, (n) => n.includes('Regional A')), 2026)
    expect(partial.metadata.id).toBe(full.metadata.id)
    expect(partial.classes.map((c) => c.classDef.name).every((n) => n.includes('Regional A'))).toBe(true)
    expect(partial.classes.length).toBeGreaterThan(0)
    expect(partial.classes.length).toBeLessThan(full.classes.length)
    expect(validateShowData(partial, 2026).passed).toBe(true)
  })

  it('should produce a recap with no classes that fails validation', () => {
    const empty = parseRecapHtml(emptyRecap(html), 2026)
    expect(empty.classes).toHaveLength(0)
    expect(validateShowData(empty, 2026).passed).toBe(false)
  })

  it('should produce a valid correction with different data', () => {
    const corrected = parseRecapHtml(correctedRecap(html, 2026), 2026)
    expect(validateShowData(corrected, 2026).passed).toBe(true)
    expect(JSON.stringify(corrected)).not.toBe(JSON.stringify(full))
    expect(corrected.classes.length).toBe(full.classes.length)
  })

  it('should refuse to correct a recap with no ensemble locations', () => {
    expect(() => correctedRecap(emptyRecap(html), 2026)).toThrow()
  })
})
