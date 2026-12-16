import { parseScorePage, filterByYear } from './scrapeScores'
import { parseCompetitionsPage, parseScheduleRetreats } from './scrapeSchedule'
import { hashContent } from './contentHash'
import { validateShowData } from './validate'
import { parseRecapHtml } from '../parser'
import { denverDateOf, denverLocalToUtc, parseClockTime, parseLongDate } from './time'
import {
  SESSION_TIMING,
  computeSessionWindow,
  decideStart,
  extendWindow,
  hasFinalScores,
  isRecentEntry,
  isSessionDone,
} from './session'
import type { SessionWindow } from './session'
import type { RecapEntry } from './scrapeScores'
import type { CompetitionEvent } from './scrapeSchedule'
import type { IssueFailure } from './reportIssue'
import type { SeasonMetadata, ShowData } from '../types'

// ---------------------------------------------------------------------------
// Score sync
//
// One sync pass: read rmpa.org/scores, fetch each recap, and import anything
// new or changed. A session repeats passes through a show night's retreat
// window. Every side effect comes in through `SyncDeps` so the same code runs
// in production and in the season replay tests.
// ---------------------------------------------------------------------------

type Clock = {
  now: () => Date
  sleep: (ms: number) => Promise<void>
}

type SourceSite = {
  fetchScoresPage: () => Promise<string>
  fetchRecap: (url: string) => Promise<string>
  fetchCompetitionsPage: () => Promise<string>
  fetchSchedule: (url: string) => Promise<string>
}

type ImportRequest = {
  showData: ShowData
  html: string
  sourceUrl: string
  year: number
  importedAt: Date
}

type ShowStore = {
  readSeason: (year: number) => SeasonMetadata | null
  /** Number of classes in the published show JSON, or null if there is none. */
  readShowClassCount: (year: number, showId: string) => number | null
  importShow: (request: ImportRequest) => void
  /** Record a recap URL for a show whose content is already up to date. */
  recordSourceUrl: (year: number, showId: string, sourceUrl: string) => void
}

type ShowChangeKind = 'add' | 'update' | 'source-url'

type ShowChange = {
  kind: ShowChangeKind
  showId: string
  eventName: string
  date: string
  sourceUrl: string
  previousHash: string | null
  hash: string
  classCount: number
}

type Publisher = {
  publish: (changes: Array<ShowChange>) => Promise<void>
}

type IssueReporter = {
  /** File an issue unless an open one with the same title already exists. */
  fileOnce: (failure: IssueFailure) => Promise<void>
}

type SyncDeps = {
  clock: Clock
  site: SourceSite
  store: ShowStore
  publisher: Publisher
  issues: IssueReporter
  log: (message: string) => void
}

type SyncScope = { kind: 'all' } | { kind: 'recent'; eventDate: string }

type PassResult = {
  at: Date
  changes: Array<ShowChange>
  published: boolean
  failures: Array<IssueFailure>
  fetchErrors: Array<string>
}

type SyncPassHook = (result: PassResult) => void

// ---------------------------------------------------------------------------
// Sync pass
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function validationFailure(entry: RecapEntry, gate: string, errors: Array<string>): IssueFailure {
  return {
    failureType: 'Validation failure',
    eventName: entry.eventName,
    date: entry.date,
    sourceUrl: entry.recapUrl,
    gate,
    errors,
    suggestedAction: 'Review the validation errors. The pipeline keeps retrying, so a corrected recap is imported automatically.',
  }
}

/**
 * Creates a syncer that remembers changes it could not publish, so a failed
 * publish is retried on the next pass instead of being lost.
 */
function createSyncer(deps: SyncDeps, onPass?: SyncPassHook) {
  let unpublished: Array<ShowChange> = []

  async function syncEntry(entry: RecapEntry, year: number, season: SeasonMetadata | null, result: PassResult): Promise<void> {
    const known = season?.shows.find((s) => s.sourceUrl === entry.recapUrl) ?? null

    let html: string
    try {
      html = await deps.site.fetchRecap(entry.recapUrl)
    } catch (err) {
      result.fetchErrors.push(`${entry.recapUrl}: ${errorMessage(err)}`)
      return
    }

    const hash = hashContent(html)
    if (known && known.sourceHash === hash) return

    let showData: ShowData
    try {
      showData = parseRecapHtml(html, year)
    } catch (err) {
      result.failures.push(validationFailure(entry, 'Parse', [errorMessage(err)]))
      return
    }

    const validation = validateShowData(showData, year, season ?? undefined)
    if (!validation.passed) {
      const failed = validation.gates.filter((g) => !g.passed)
      result.failures.push(validationFailure(entry, failed[0].name, failed.flatMap((g) => g.errors)))
      return
    }

    const showId = showData.metadata.id
    const existing = season?.shows.find((s) => s.id === showId) ?? null
    const classCount = showData.classes.length
    const base = {
      showId,
      eventName: showData.metadata.eventName,
      date: showData.metadata.date,
      sourceUrl: entry.recapUrl,
      previousHash: existing?.sourceHash ?? null,
      hash,
      classCount,
    }

    // Same content under a URL we hadn't recorded (first run after the
    // redesign, or a show re-published under a new URL): record the URL only.
    if (existing && existing.sourceHash === hash) {
      if (existing.sourceUrl !== entry.recapUrl) {
        deps.store.recordSourceUrl(year, showId, entry.recapUrl)
        result.changes.push({ ...base, kind: 'source-url' })
      }
      return
    }

    // Never replace published results with fewer classes (e.g. a recap
    // that regressed to a mid-day partial). A human should look at it.
    const publishedClasses = deps.store.readShowClassCount(year, showId)
    if (publishedClasses !== null && classCount < publishedClasses) {
      result.failures.push({
        failureType: 'Recap lost classes',
        eventName: entry.eventName,
        date: entry.date,
        sourceUrl: entry.recapUrl,
        gate: null,
        errors: [`Published data has ${publishedClasses} classes; the recap now has ${classCount}.`],
        suggestedAction: 'Check the recap. If the change is intended, import it manually.',
      })
      return
    }

    deps.store.importShow({ showData, html, sourceUrl: entry.recapUrl, year, importedAt: deps.clock.now() })
    result.changes.push({ ...base, kind: existing ? 'update' : 'add' })
  }

  async function pass(year: number, scope: SyncScope): Promise<PassResult> {
    const result: PassResult = { at: deps.clock.now(), changes: [], published: false, failures: [], fetchErrors: [] }

    let entries: Array<RecapEntry> = []
    try {
      entries = filterByYear(parseScorePage(await deps.site.fetchScoresPage()), year)
    } catch (err) {
      result.fetchErrors.push(`scores page: ${errorMessage(err)}`)
    }

    // Absence from the scores page is never a reason to remove data: RMPA
    // unpublishes the whole season during State week.
    for (const entry of entries) {
      const season = deps.store.readSeason(year)
      const isKnown = season?.shows.some((s) => s.sourceUrl === entry.recapUrl) ?? false
      if (scope.kind === 'recent' && isKnown && !isRecentEntry(parseLongDate(entry.date), scope.eventDate)) continue
      await syncEntry(entry, year, season, result)
    }

    unpublished = [...unpublished, ...result.changes]
    if (unpublished.length > 0) {
      try {
        await deps.publisher.publish(unpublished)
        unpublished = []
        result.published = true
      } catch (err) {
        deps.log(`Publish failed, will retry next pass: ${errorMessage(err)}`)
      }
    }

    for (const failure of result.failures) {
      try {
        await deps.issues.fileOnce(failure)
      } catch (err) {
        deps.log(`Could not file issue: ${errorMessage(err)}`)
      }
    }

    for (const change of result.changes) {
      deps.log(`${change.kind}: ${change.eventName} (${change.date}) — ${change.classCount} classes`)
    }
    for (const fetchError of result.fetchErrors) deps.log(`fetch failed: ${fetchError}`)

    onPass?.(result)
    return result
  }

  return { pass, hasUnpublished: () => unpublished.length > 0 }
}

async function runSyncOnce(deps: SyncDeps, year: number, onPass?: SyncPassHook): Promise<PassResult> {
  return createSyncer(deps, onPass).pass(year, { kind: 'all' })
}

// ---------------------------------------------------------------------------
// Show-night session
// ---------------------------------------------------------------------------

type EventPlan = {
  events: Array<CompetitionEvent>
  retreats: Array<Date>
}

type SessionOutcome =
  | 'no-event'
  | 'exit-later-trigger'
  | 'window-closed'
  | 'done'
  | 'window-ended'
  | 'runtime-cap'

type SessionReport = {
  outcome: SessionOutcome
  eventDate: string
  window: SessionWindow | null
  passes: number
  startedAt: Date
  endedAt: Date
}

async function loadEventPlan(deps: SyncDeps, eventDate: string): Promise<EventPlan | null> {
  let events: Array<CompetitionEvent>
  try {
    const all = parseCompetitionsPage(await deps.site.fetchCompetitionsPage())
    // No events at all for this season means the page layout changed (RMPA
    // rebuilt its site in 2026), not that there is no show: treat it as
    // unreadable so the session falls back instead of skipping the night.
    if (!all.some((e) => e.date.slice(0, 4) === eventDate.slice(0, 4))) {
      deps.log(`Competitions page lists no ${eventDate.slice(0, 4)} events; treating it as unreadable`)
      return null
    }
    events = all.filter((e) => e.date === eventDate)
  } catch (err) {
    deps.log(`Could not read the competitions page: ${errorMessage(err)}`)
    return null
  }

  const retreats: Array<Date> = []
  for (const event of events) {
    if (!event.scheduleUrl) continue
    try {
      for (const retreat of parseScheduleRetreats(await deps.site.fetchSchedule(event.scheduleUrl))) {
        const time = parseClockTime(retreat.localTime)
        if (time) retreats.push(denverLocalToUtc(eventDate, time.hour, time.minute))
      }
    } catch (err) {
      deps.log(`Could not read the schedule for ${event.eventName}: ${errorMessage(err)}`)
    }
  }
  return { events, retreats }
}

async function runSession(deps: SyncDeps, onPass?: SyncPassHook): Promise<SessionReport> {
  const { clock, log } = deps
  const startedAt = clock.now()
  const eventDate = denverDateOf(startedAt)
  const year = parseInt(eventDate.slice(0, 4), 10)
  const syncer = createSyncer(deps, onPass)
  let passes = 0

  const finish = (outcome: SessionOutcome, window: SessionWindow | null): SessionReport => {
    log(`Session ${eventDate}: ${outcome} after ${passes} pass(es)`)
    return { outcome, eventDate, window, passes, startedAt, endedAt: clock.now() }
  }

  const plan = await loadEventPlan(deps, eventDate)
  // If the competitions page can't be read, assume there may be a show and
  // use the fallback window rather than miss one.
  if (plan && plan.events.length === 0) {
    await syncer.pass(year, { kind: 'all' })
    passes++
    return finish('no-event', null)
  }

  let window = computeSessionWindow(eventDate, plan?.retreats ?? [])
  log(`Session ${eventDate}: window ${window.start.toISOString()} → ${window.end.toISOString()} (${window.source})`)

  const decision = decideStart(window, clock.now())
  // Both early exits still sync once: a pass takes seconds, and it picks up
  // corrections to earlier shows (e.g. Friday Prelims fixed Saturday afternoon).
  if (decision === 'exit-later-trigger') {
    await syncer.pass(year, { kind: 'all' })
    passes++
    return finish('exit-later-trigger', window)
  }
  if (decision === 'sync-once') {
    await syncer.pass(year, { kind: 'all' })
    passes++
    return finish('window-closed', window)
  }

  const waitMs = window.start.getTime() - clock.now().getTime()
  if (waitMs > 0) await clock.sleep(waitMs)

  const deadline = startedAt.getTime() + SESSION_TIMING.maxRuntimeMs
  let lastScheduleRead = clock.now().getTime()

  for (;;) {
    await syncer.pass(year, { kind: 'recent', eventDate })
    passes++
    const now = clock.now()
    const season = deps.store.readSeason(year)

    if (isSessionDone(season, window, now) && !syncer.hasUnpublished()) return finish('done', window)

    if (now.getTime() >= window.end.getTime()) {
      if (!hasFinalScores(season, window)) {
        const eventName = plan?.events.map((e) => e.eventName).join(' / ') || 'Show night'
        await deps.issues.fileOnce({
          failureType: 'Scores not posted',
          eventName,
          date: eventDate,
          sourceUrl: null,
          gate: null,
          errors: [
            window.finalRetreat
              ? `No recap dated ${eventDate} changed between the final retreat (${window.finalRetreat.toISOString()}) and ${window.end.toISOString()}.`
              : `No recap dated ${eventDate} appeared before ${window.end.toISOString()} (no retreat times were found).`,
          ],
          suggestedAction: 'Check rmpa.org/scores. The daily catch-up will import the recap once it is posted.',
        })
      }
      return finish('window-ended', window)
    }

    if (now.getTime() >= deadline) return finish('runtime-cap', window)

    if (now.getTime() - lastScheduleRead >= SESSION_TIMING.scheduleRefreshMs) {
      lastScheduleRead = now.getTime()
      const refreshed = await loadEventPlan(deps, eventDate)
      if (refreshed && refreshed.retreats.length > 0) {
        const next = extendWindow(window, computeSessionWindow(eventDate, refreshed.retreats))
        if (next !== window) log(`Retreat moved; window now ends ${next.end.toISOString()}`)
        window = next
      }
    }

    const sleepMs = Math.min(SESSION_TIMING.pollIntervalMs, Math.max(0, deadline - now.getTime()))
    await clock.sleep(Math.max(sleepMs, 1_000))
  }
}

export { createSyncer, runSyncOnce, runSession, loadEventPlan }
export type {
  Clock,
  SourceSite,
  ImportRequest,
  ShowStore,
  ShowChange,
  ShowChangeKind,
  Publisher,
  IssueReporter,
  SyncDeps,
  SyncScope,
  PassResult,
  SyncPassHook,
  SessionOutcome,
  SessionReport,
}
