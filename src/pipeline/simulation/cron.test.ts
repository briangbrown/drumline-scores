import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { expandCron, parseCron, readWorkflowSchedule } from './cron'
import { denverParts } from '../time'

const WORKFLOW = readFileSync(resolve(import.meta.dirname, '../../../.github/workflows/score-sync.yml'), 'utf-8')

describe('parseCron', () => {
  it('should parse lists, ranges and steps', () => {
    const fields = parseCron('*/20 11,15,18 * 2-4 5,6')
    expect(fields.minutes).toEqual([0, 20, 40])
    expect(fields.hours).toEqual([11, 15, 18])
    expect(fields.daysOfMonth).toBeNull()
    expect([...(fields.months ?? [])]).toEqual([2, 3, 4])
    expect([...(fields.daysOfWeek ?? [])]).toEqual([5, 6])
  })

  it('should reject unsupported expressions', () => {
    expect(() => parseCron('* * *')).toThrow()
    expect(() => parseCron('61 * * * *')).toThrow()
    expect(() => parseCron('L * * * *')).toThrow()
  })

  it('should treat a stepped single value as a range to the maximum', () => {
    expect(parseCron('50/5 * * * *').minutes).toEqual([50, 55])
  })
})

describe('expandCron', () => {
  it('should fire Fri/Sat show-night triggers in Denver time across DST', () => {
    const times = expandCron('47 11,15,18 * 2-4 5,6', '2026-03-06', '2026-03-14')
    // Fri 6, Sat 7, Fri 13, Sat 14 × 3 triggers
    expect(times).toHaveLength(12)
    for (const t of times) {
      const p = denverParts(t)
      expect(p.minute).toBe(47)
      expect([11, 15, 18]).toContain(p.hour)
      expect([5, 6]).toContain(p.weekday)
    }
    expect(times[0].toISOString()).toBe('2026-03-06T18:47:00.000Z') // MST
    expect(times[11].toISOString()).toBe('2026-03-15T00:47:00.000Z') // MDT
  })

  it('should not fire outside the month range', () => {
    expect(expandCron('23 12 * 2-4 *', '2026-05-01', '2026-05-31')).toHaveLength(0)
  })

  it('should match either day field when both are restricted', () => {
    // 1st of the month OR Mondays, in February 2026 (Feb 1 is a Sunday).
    const days = expandCron('0 9 1 * 1', '2026-02-01', '2026-02-28').map((t) => denverParts(t).date)
    expect(days).toEqual(['2026-02-01', '2026-02-02', '2026-02-09', '2026-02-16', '2026-02-23'])
  })

  it('should match a day-of-month restriction alone', () => {
    expect(expandCron('11 9 1 * *', '2026-01-01', '2026-12-31')).toHaveLength(12)
  })
})

describe('readWorkflowSchedule', () => {
  it('should classify the crons in score-sync.yml', () => {
    expect(readWorkflowSchedule(WORKFLOW)).toEqual({
      sessionCrons: ['47 11,15,18 * 2-4 5,6'],
      syncCrons: ['23 12 * 2-4 *'],
      keepaliveCrons: ['11 9 1 * *'],
    })
  })

  it('should treat every cron as a plain sync when no expressions name them', () => {
    expect(readWorkflowSchedule("on:\n  schedule:\n    - cron: '0 1 * * *'\n")).toEqual({
      sessionCrons: [],
      syncCrons: ['0 1 * * *'],
      keepaliveCrons: [],
    })
  })
})
