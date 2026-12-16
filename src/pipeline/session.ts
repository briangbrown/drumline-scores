import { addDays, denverLocalToUtc, parseLongDate } from './time'
import type { SeasonMetadata } from '../types'

// ---------------------------------------------------------------------------
// Session timing
//
// A show-night session waits for the retreat window, polls until tonight's
// final scores are in and have settled, then exits. All of the decisions are
// pure functions of the clock, the retreat times and season.json so they can
// be unit-tested and replayed on a virtual clock.
// ---------------------------------------------------------------------------

const MINUTE = 60_000

const SESSION_TIMING = {
  /** Time between sync passes while a session is polling. */
  pollIntervalMs: 150_000,
  /** Sessions stop here, safely under GitHub's 6-hour job limit. */
  maxRuntimeMs: (5 * 60 + 40) * MINUTE,
  /**
   * Exit at once if the window opens further out than this: a later
   * show-night trigger (3–4 hours apart) will cover it.
   */
  earlyExitMs: 3 * 60 * MINUTE,
  /** Start polling this long before the first retreat. */
  windowLeadMs: 15 * MINUTE,
  /** Give up waiting for final scores this long after the final retreat. */
  windowTailMs: 3 * 60 * MINUTE,
  /**
   * Keep polling at least this long after the final retreat, so a second
   * recap on the same date (live + virtual, prelims + finals) isn't missed.
   */
  settleAfterFinalMs: 90 * MINUTE,
  /** Exit once nothing for tonight has changed for this long. */
  quietMs: 20 * MINUTE,
  /** Re-read the schedule this often to pick up delays. */
  scheduleRefreshMs: 30 * MINUTE,
} as const

/** Used when the schedule is missing or has no retreat rows. */
const FALLBACK_WINDOW = {
  start: { hour: 16, minute: 0 },
  end: { hour: 23, minute: 30 },
} as const

type SessionWindow = {
  eventDate: string
  start: Date
  end: Date
  /** The final retreat, or null when the fallback window is in use. */
  finalRetreat: Date | null
  source: 'schedule' | 'fallback'
}

type StartDecision = 'exit-later-trigger' | 'sync-once' | 'poll'

function computeSessionWindow(eventDate: string, retreats: Array<Date>): SessionWindow {
  if (retreats.length === 0) {
    return {
      eventDate,
      start: denverLocalToUtc(eventDate, FALLBACK_WINDOW.start.hour, FALLBACK_WINDOW.start.minute),
      end: denverLocalToUtc(eventDate, FALLBACK_WINDOW.end.hour, FALLBACK_WINDOW.end.minute),
      finalRetreat: null,
      source: 'fallback',
    }
  }
  const times = retreats.map((r) => r.getTime())
  const first = Math.min(...times)
  const last = Math.max(...times)
  return {
    eventDate,
    start: new Date(first - SESSION_TIMING.windowLeadMs),
    end: new Date(last + SESSION_TIMING.windowTailMs),
    finalRetreat: new Date(last),
    source: 'schedule',
  }
}

function decideStart(window: SessionWindow, now: Date): StartDecision {
  if (now.getTime() >= window.end.getTime()) return 'sync-once'
  if (window.start.getTime() - now.getTime() > SESSION_TIMING.earlyExitMs) return 'exit-later-trigger'
  return 'poll'
}

/** Moving a retreat later extends the window; a window never shrinks mid-session. */
function extendWindow(current: SessionWindow, refreshed: SessionWindow): SessionWindow {
  if (refreshed.end.getTime() <= current.end.getTime()) return current
  return { ...current, end: refreshed.end, finalRetreat: refreshed.finalRetreat ?? current.finalRetreat }
}

/** The instant after which an import counts as tonight's final scores. */
function finalAnchor(window: SessionWindow): Date {
  return window.finalRetreat ?? window.start
}

/** Import times of season shows whose recap date is `eventDate`. */
function importsForDate(season: SeasonMetadata | null, eventDate: string): Array<number> {
  if (!season) return []
  const times: Array<number> = []
  for (const show of season.shows) {
    if (parseLongDate(show.date) !== eventDate || !show.lastImportedUtc) continue
    const t = Date.parse(show.lastImportedUtc)
    if (!isNaN(t)) times.push(t)
  }
  return times
}

/** True once a recap for the event date has been imported after the final retreat. */
function hasFinalScores(season: SeasonMetadata | null, window: SessionWindow): boolean {
  const anchor = finalAnchor(window).getTime()
  return importsForDate(season, window.eventDate).some((t) => t >= anchor)
}

/**
 * A session is done when final scores are in, the settle period after the
 * final retreat has passed, and nothing for tonight has changed recently.
 * Reads season.json rather than session memory, so a later session started
 * by another trigger reaches the same answer.
 */
function isSessionDone(season: SeasonMetadata | null, window: SessionWindow, now: Date): boolean {
  if (!hasFinalScores(season, window)) return false
  const nowMs = now.getTime()
  if (nowMs < finalAnchor(window).getTime() + SESSION_TIMING.settleAfterFinalMs) return false
  const latest = Math.max(...importsForDate(season, window.eventDate))
  return nowMs - latest >= SESSION_TIMING.quietMs
}

/** Scores-page entries worth fetching during a session: recent shows only. */
function isRecentEntry(entryDate: string | null, eventDate: string): boolean {
  if (entryDate === null) return true
  return entryDate >= addDays(eventDate, -7) && entryDate <= addDays(eventDate, 1)
}

export {
  SESSION_TIMING,
  FALLBACK_WINDOW,
  computeSessionWindow,
  decideStart,
  extendWindow,
  hasFinalScores,
  isSessionDone,
  isRecentEntry,
}
export type { SessionWindow, StartDecision }
