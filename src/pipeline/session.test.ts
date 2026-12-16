import { describe, it, expect } from 'vitest'
import {
  SESSION_TIMING,
  computeSessionWindow,
  decideStart,
  extendWindow,
  hasFinalScores,
  isRecentEntry,
  isSessionDone,
} from './session'
import { denverLocalToUtc } from './time'
import type { SeasonMetadata } from '../types'

const MINUTE = 60_000
const at = (iso: string): Date => new Date(iso)

function seasonWith(shows: Array<{ date: string; lastImportedUtc?: string }>): SeasonMetadata {
  return {
    year: 2026,
    classes: [],
    shows: shows.map((s, i) => ({ id: `show-${i}`, eventName: `Show ${i}`, round: '', ...s })),
  }
}

describe('computeSessionWindow', () => {
  it('should open 15 min before a single retreat and close 3 h after it', () => {
    const retreat = denverLocalToUtc('2026-02-14', 17, 28)
    const window = computeSessionWindow('2026-02-14', [retreat])
    expect(window.start.getTime()).toBe(retreat.getTime() - 15 * MINUTE)
    expect(window.end.getTime()).toBe(retreat.getTime() + 180 * MINUTE)
    expect(window.finalRetreat).toEqual(retreat)
    expect(window.source).toBe('schedule')
  })

  it('should open at the mid-day retreat and close after the final retreat on split shows', () => {
    const early = denverLocalToUtc('2026-02-28', 13, 45)
    const final = denverLocalToUtc('2026-02-28', 18, 55)
    const window = computeSessionWindow('2026-02-28', [final, early])
    expect(window.start.getTime()).toBe(early.getTime() - 15 * MINUTE)
    expect(window.finalRetreat).toEqual(final)
  })

  it('should cross midnight for a late Friday retreat', () => {
    const window = computeSessionWindow('2025-03-28', [denverLocalToUtc('2025-03-28', 21, 30)])
    expect(window.end.toISOString()).toBe(denverLocalToUtc('2025-03-29', 0, 30).toISOString())
  })

  it('should use the 4:00–11:30 PM fallback when no retreats are known', () => {
    const window = computeSessionWindow('2026-02-14', [])
    expect(window.source).toBe('fallback')
    expect(window.finalRetreat).toBeNull()
    expect(window.start).toEqual(denverLocalToUtc('2026-02-14', 16, 0))
    expect(window.end).toEqual(denverLocalToUtc('2026-02-14', 23, 30))
  })
})

describe('decideStart', () => {
  const window = computeSessionWindow('2026-02-14', [denverLocalToUtc('2026-02-14', 17, 28)])

  it('should exit when the window opens more than 3 h from now', () => {
    expect(decideStart(window, denverLocalToUtc('2026-02-14', 11, 47))).toBe('exit-later-trigger')
  })

  it('should poll when the window opens within 3 h', () => {
    expect(decideStart(window, denverLocalToUtc('2026-02-14', 15, 47))).toBe('poll')
  })

  it('should poll when the window is already open', () => {
    expect(decideStart(window, denverLocalToUtc('2026-02-14', 18, 47))).toBe('poll')
  })

  it('should sync once when the window has closed', () => {
    expect(decideStart(window, denverLocalToUtc('2026-02-14', 23, 0))).toBe('sync-once')
  })
})

describe('extendWindow', () => {
  const original = computeSessionWindow('2026-02-28', [denverLocalToUtc('2026-02-28', 18, 55)])

  it('should move the end later when the retreat is delayed', () => {
    const delayed = computeSessionWindow('2026-02-28', [denverLocalToUtc('2026-02-28', 20, 25)])
    const next = extendWindow(original, delayed)
    expect(next.end).toEqual(delayed.end)
    expect(next.finalRetreat).toEqual(delayed.finalRetreat)
    expect(next.start).toEqual(original.start)
  })

  it('should never shrink the window when the retreat moves earlier', () => {
    const earlier = computeSessionWindow('2026-02-28', [denverLocalToUtc('2026-02-28', 17, 0)])
    expect(extendWindow(original, earlier)).toBe(original)
  })
})

describe('hasFinalScores', () => {
  const window = computeSessionWindow('2026-02-28', [denverLocalToUtc('2026-02-28', 13, 45), denverLocalToUtc('2026-02-28', 18, 55)])

  it('should be false when only the mid-day partial has been imported', () => {
    const season = seasonWith([{ date: 'Saturday, February 28, 2026', lastImportedUtc: '2026-02-28T21:10:00Z' }])
    expect(hasFinalScores(season, window)).toBe(false)
  })

  it('should be true once a recap for the date changed after the final retreat', () => {
    const season = seasonWith([{ date: 'Saturday, February 28, 2026', lastImportedUtc: '2026-03-01T02:30:00Z' }])
    expect(hasFinalScores(season, window)).toBe(true)
  })

  it('should ignore imports for other dates', () => {
    const season = seasonWith([{ date: 'Saturday, February 21, 2026', lastImportedUtc: '2026-03-01T02:30:00Z' }])
    expect(hasFinalScores(season, window)).toBe(false)
  })

  it('should be false with no season or no import time', () => {
    expect(hasFinalScores(null, window)).toBe(false)
    expect(hasFinalScores(seasonWith([{ date: 'Saturday, February 28, 2026' }]), window)).toBe(false)
    expect(hasFinalScores(seasonWith([{ date: 'Saturday, February 28, 2026', lastImportedUtc: 'garbage' }]), window)).toBe(false)
  })

  it('should anchor on the window start when the fallback window is in use', () => {
    const fallback = computeSessionWindow('2026-02-14', [])
    const season = seasonWith([{ date: 'Saturday, February 14, 2026', lastImportedUtc: fallback.start.toISOString() }])
    expect(hasFinalScores(season, fallback)).toBe(true)
  })

  it('should match a recap imported after midnight to the previous day', () => {
    const friday = computeSessionWindow('2025-03-28', [denverLocalToUtc('2025-03-28', 21, 30)])
    const season = seasonWith([{ date: 'Friday, March 28, 2025', lastImportedUtc: denverLocalToUtc('2025-03-29', 0, 12).toISOString() }])
    expect(hasFinalScores(season, friday)).toBe(true)
  })
})

describe('isSessionDone', () => {
  const final = denverLocalToUtc('2026-02-14', 17, 28)
  const window = computeSessionWindow('2026-02-14', [final])
  const importedAt = new Date(final.getTime() + 35 * MINUTE)
  const season = seasonWith([{ date: 'Saturday, February 14, 2026', lastImportedUtc: importedAt.toISOString() }])

  it('should keep polling until the settle period after the final retreat has passed', () => {
    expect(isSessionDone(season, window, new Date(final.getTime() + 60 * MINUTE))).toBe(false)
  })

  it('should finish once settled and quiet', () => {
    expect(isSessionDone(season, window, new Date(final.getTime() + SESSION_TIMING.settleAfterFinalMs))).toBe(true)
  })

  it('should keep polling while tonight\'s results are still changing', () => {
    const recent = seasonWith([{ date: 'Saturday, February 14, 2026', lastImportedUtc: new Date(final.getTime() + 85 * MINUTE).toISOString() }])
    expect(isSessionDone(recent, window, new Date(final.getTime() + 95 * MINUTE))).toBe(false)
    expect(isSessionDone(recent, window, new Date(final.getTime() + 105 * MINUTE))).toBe(true)
  })

  it('should not finish without final scores', () => {
    expect(isSessionDone(seasonWith([]), window, at('2026-02-15T05:00:00Z'))).toBe(false)
  })
})

describe('isRecentEntry', () => {
  it('should include the last week and the next day', () => {
    expect(isRecentEntry('2026-03-28', '2026-04-04')).toBe(true)
    expect(isRecentEntry('2026-04-05', '2026-04-04')).toBe(true)
    expect(isRecentEntry('2026-03-27', '2026-04-04')).toBe(false)
  })

  it('should include entries whose date cannot be parsed', () => {
    expect(isRecentEntry(null, '2026-04-04')).toBe(true)
  })
})
