import { describe, it, expect } from 'vitest'
import {
  addDays,
  denverDateOf,
  denverLocalToUtc,
  denverOffsetMinutes,
  denverParts,
  parseClockTime,
  parseLongDate,
} from './time'

describe('denverLocalToUtc', () => {
  it('should apply MST (UTC−7) before the March DST change', () => {
    expect(denverLocalToUtc('2026-03-07', 18, 49).toISOString()).toBe('2026-03-08T01:49:00.000Z')
  })

  it('should apply MDT (UTC−6) after the March DST change', () => {
    expect(denverLocalToUtc('2026-03-21', 16, 56).toISOString()).toBe('2026-03-21T22:56:00.000Z')
  })

  it('should handle times on the DST change day itself', () => {
    // 2026-03-08: clocks jump 2:00 → 3:00 AM; noon is MDT.
    expect(denverLocalToUtc('2026-03-08', 12, 0).toISOString()).toBe('2026-03-08T18:00:00.000Z')
    expect(denverLocalToUtc('2026-03-08', 1, 0).toISOString()).toBe('2026-03-08T08:00:00.000Z')
  })

  it('should round-trip through denverParts', () => {
    const utc = denverLocalToUtc('2025-03-28', 21, 30)
    expect(denverParts(utc)).toEqual({ date: '2025-03-28', hour: 21, minute: 30, weekday: 5 })
  })
})

describe('denverDateOf', () => {
  it('should return the Denver date when UTC has already rolled over', () => {
    expect(denverDateOf(new Date('2026-04-05T02:07:00Z'))).toBe('2026-04-04')
  })
})

describe('denverOffsetMinutes', () => {
  it('should be −420 in winter and −360 in summer', () => {
    expect(denverOffsetMinutes(new Date('2026-02-01T12:00:00Z'))).toBe(-420)
    expect(denverOffsetMinutes(new Date('2026-07-01T12:00:00Z'))).toBe(-360)
  })
})

describe('addDays', () => {
  it('should cross month and year boundaries', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
  })
})

describe('parseLongDate', () => {
  it('should parse the rmpa.org/scores format', () => {
    expect(parseLongDate('March, 29 2025')).toBe('2025-03-29')
  })

  it('should parse the CompetitionSuite recap format', () => {
    expect(parseLongDate('Saturday, February 14, 2026')).toBe('2026-02-14')
  })

  it('should parse abbreviated months', () => {
    expect(parseLongDate('Apr. 4, 2026')).toBe('2026-04-04')
  })

  it('should return null when there is no date', () => {
    expect(parseLongDate('Regular Season Show #1')).toBeNull()
    expect(parseLongDate('Smarch 4, 2026')).toBeNull()
    expect(parseLongDate('March 40, 2026')).toBeNull()
  })
})

describe('parseClockTime', () => {
  it('should convert to 24-hour time', () => {
    expect(parseClockTime('5:28 PM')).toEqual({ hour: 17, minute: 28 })
    expect(parseClockTime('12:45 PM')).toEqual({ hour: 12, minute: 45 })
    expect(parseClockTime('12:10 AM')).toEqual({ hour: 0, minute: 10 })
    expect(parseClockTime('9:00 am')).toEqual({ hour: 9, minute: 0 })
  })

  it('should return null for invalid times', () => {
    expect(parseClockTime('TBD')).toBeNull()
    expect(parseClockTime('13:00 PM')).toBeNull()
    expect(parseClockTime('5:75 PM')).toBeNull()
  })
})
