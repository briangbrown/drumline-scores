import { load } from 'cheerio'
import { parseRecapHtml } from '../../parser'

// ---------------------------------------------------------------------------
// HTML builders for the simulated rmpa.org and CompetitionSuite pages, in the
// same structure the real pages use (see data/test-fixtures/), plus recap
// variants derived from real recaps.
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const

const WEEKDAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** "2025-03-29" → "March, 29 2025", the format rmpa.org/scores uses. */
function scoresPageDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map((s) => parseInt(s, 10))
  return `${MONTH_NAMES[m - 1]}, ${d} ${y}`
}

type ScoresPageEntry = { isoDate: string; eventName: string; url: string }

function buildScoresPage(year: number, entries: Array<ScoresPageEntry>): string {
  const sorted = [...entries].sort((a, b) => b.isoDate.localeCompare(a.isoDate))
  const items = sorted
    .map((e) => `<li class="list-group-item"><a href="${escapeHtml(e.url)}">${scoresPageDate(e.isoDate)}</a> ${escapeHtml(e.eventName)}</li>`)
    .join('\n')
  return `<html><body><ul class="list-group">
<li class="list-group-item active">${year}</li>
${items}
</ul></body></html>`
}

type CompetitionsPageEvent = { isoDate: string; venue: string; scheduleUrl: string | null }

function buildCompetitionsPage(events: Array<CompetitionsPageEvent>): string {
  const blocks = events.map((e, i) => {
    const [y, m, d] = e.isoDate.split('-').map((s) => parseInt(s, 10))
    const weekday = WEEKDAY_ABBR[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
    const shortDate = `${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}/${String(y % 100).padStart(2, '0')} ${weekday}`
    const scheduleLink = e.scheduleUrl
      ? `<div class="col-md-2 col-4"><p><a href="${escapeHtml(e.scheduleUrl)}" target="_blank">Schedule</a></p></div>`
      : ''
    return `<div class="row"><div class="col-md-12 col-12"><p><small><em>${shortDate}</em></small><br>
<a href="/competitions/event/${i + 1}" class="view-info comp-${i + 1}"><span class="larger">${escapeHtml(e.venue)}</span></a></p></div></div>
<div class="row">${scheduleLink}</div>`
  })
  return `<html><body>${blocks.join('\n')}</body></html>`
}

type ScheduleRetreat = { label: string; time: string }

function buildSchedulePage(retreats: Array<ScheduleRetreat>, concludesTime: string): string {
  const rows = [...retreats, { label: 'Retreat Concludes', time: concludesTime }]
    .map((r) => `<div class="schedule-row schedule-row--custom"><div class="schedule-row__custom">${escapeHtml(r.label)}</div><div class="schedule-row__time">${escapeHtml(r.time)}</div></div>`)
    .join('\n')
  return `<html><body>${rows}</body></html>`
}

// ---------------------------------------------------------------------------
// Recap variants
// ---------------------------------------------------------------------------

/** Remove every division whose name doesn't satisfy `keep` (mid-day partial results). */
function partialRecap(html: string, keep: (divisionName: string) => boolean): string {
  const $ = load(html)
  $('.header-division-name').each((_i, el) => {
    if (!keep($(el).text().trim())) $(el).closest('table').remove()
  })
  return $.html()
}

/** Remove every division: a recap page that is up but has no scores yet. */
function emptyRecap(html: string): string {
  return partialRecap(html, () => false)
}

/**
 * A small, valid correction: one ensemble's location text changes. The hash
 * and the parsed data change; every score stays consistent.
 */
function correctedRecap(html: string, year: number): string {
  const show = parseRecapHtml(html, year)
  const location = show.classes.flatMap((c) => c.ensembles).map((e) => e.location).find((l) => l.length > 0)
  if (!location) throw new Error('No ensemble location to correct')
  const needle = escapeHtml(location)
  const index = html.indexOf(needle)
  if (index < 0) throw new Error(`Location "${location}" not found verbatim in the recap`)
  return `${html.slice(0, index)}${needle} (corrected)${html.slice(index + needle.length)}`
}

export {
  scoresPageDate,
  buildScoresPage,
  buildCompetitionsPage,
  buildSchedulePage,
  partialRecap,
  emptyRecap,
  correctedRecap,
}
export type { ScoresPageEntry, CompetitionsPageEvent, ScheduleRetreat }
