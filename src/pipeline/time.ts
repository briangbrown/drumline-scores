// ---------------------------------------------------------------------------
// America/Denver time helpers
//
// RMPA shows, retreats and cron schedules are all in Mountain time, and the
// season crosses the DST change in March. These helpers convert between UTC
// instants and Denver wall-clock values without depending on the host's
// timezone.
// ---------------------------------------------------------------------------

const DENVER = 'America/Denver'

const MONTHS = [
  'jan', 'feb', 'mar', 'apr', 'may', 'jun',
  'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
] as const

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

const PARTS_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: DENVER,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
})

type DenverParts = {
  date: string // YYYY-MM-DD
  hour: number
  minute: number
  weekday: number // 0 = Sunday
}

function denverParts(instant: Date): DenverParts {
  const parts = PARTS_FORMAT.formatToParts(instant)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? ''
  const weekdayName = get('weekday')
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: parseInt(get('hour'), 10),
    minute: parseInt(get('minute'), 10),
    weekday: WEEKDAYS.findIndex((w) => w === weekdayName),
  }
}

function denverDateOf(instant: Date): string {
  return denverParts(instant).date
}

/** Minutes Denver is ahead of UTC at `instant` (−420 in MST, −360 in MDT). */
function denverOffsetMinutes(instant: Date): number {
  const p = denverParts(instant)
  const [y, m, d] = p.date.split('-').map((s) => parseInt(s, 10))
  const wallAsUtc = Date.UTC(y, m - 1, d, p.hour, p.minute)
  const instantMinute = Math.floor(instant.getTime() / 60_000) * 60_000
  return Math.round((wallAsUtc - instantMinute) / 60_000)
}

/** The UTC instant for a Denver wall-clock time on `isoDate` (YYYY-MM-DD). */
function denverLocalToUtc(isoDate: string, hour: number, minute: number): Date {
  const [y, m, d] = isoDate.split('-').map((s) => parseInt(s, 10))
  const naive = Date.UTC(y, m - 1, d, hour, minute)
  // Two passes: the first guess uses the offset at the naive instant, the
  // second corrects it when the guess landed on the other side of a DST change.
  let utc = naive - denverOffsetMinutes(new Date(naive)) * 60_000
  utc = naive - denverOffsetMinutes(new Date(utc)) * 60_000
  return new Date(utc)
}

function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map((s) => parseInt(s, 10))
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/**
 * Parse the long date formats used by RMPA and CompetitionSuite into
 * YYYY-MM-DD: "Saturday, February 14, 2026", "March, 29 2025" (rmpa.org/scores),
 * "April 4, 2026". Returns null when no date is found.
 */
function parseLongDate(text: string): string | null {
  const match = text.match(/([A-Za-z]{3,})\.?,?\s+(\d{1,2}),?\s+(\d{4})/)
  if (!match) return null
  const monthIndex = MONTHS.findIndex((m) => match[1].toLowerCase().startsWith(m))
  if (monthIndex < 0) return null
  const day = parseInt(match[2], 10)
  if (day < 1 || day > 31) return null
  return `${match[3]}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Parse "5:28 PM" into 24-hour hour and minute. */
function parseClockTime(text: string): { hour: number; minute: number } | null {
  const match = text.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i)
  if (!match) return null
  let hour = parseInt(match[1], 10)
  const minute = parseInt(match[2], 10)
  const isPm = match[3].toUpperCase() === 'PM'
  if (hour < 1 || hour > 12 || minute > 59) return null
  if (isPm && hour !== 12) hour += 12
  if (!isPm && hour === 12) hour = 0
  return { hour, minute }
}

export {
  denverParts,
  denverDateOf,
  denverOffsetMinutes,
  denverLocalToUtc,
  addDays,
  parseLongDate,
  parseClockTime,
}
export type { DenverParts }
