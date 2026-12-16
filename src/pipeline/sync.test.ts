import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, expect } from 'vitest'
import { createSyncer, runSession, runSyncOnce } from './sync'
import { createDiskStore } from './store'
import { createSimulatedSite } from './simulation/simulatedSite'
import { createVirtualClock } from './simulation/virtualClock'
import { emptyRecap, partialRecap } from './simulation/pages'
import { REPO_ROOT, readRecap } from './simulation/seasons'
import { hashContent } from './contentHash'
import { issueTitle } from './reportIssue'
import { parseRecapHtml } from '../parser'
import { denverLocalToUtc } from './time'
import type { IssueFailure } from './reportIssue'
import type { ShowChange, SourceSite, SyncDeps } from './sync'
import type { SimSiteSpec, RecapVersion } from './simulation/simulatedSite'

const SHOW_3 = readRecap('2026/february-28-2026_RMPA_Show_#3.html')
const SHOW_2 = readRecap('2026/february-21-2026_RMPA_Show_#2.html')
const URL_3 = 'http://recaps.competitionsuite.com/show-3.htm'
const URL_2 = 'http://recaps.competitionsuite.com/show-2.htm'
const SCHEDULE_3 = 'https://schedules.competitionsuite.com/show-3_standard.htm'
const T0 = new Date('2026-02-01T00:00:00Z')

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Harness = {
  deps: SyncDeps
  spec: SimSiteSpec
  clock: ReturnType<typeof createVirtualClock>
  published: Array<Array<ShowChange>>
  issues: Array<IssueFailure>
  logs: Array<string>
  fetchedRecaps: Array<string>
  failPublishes: (n: number) => void
}

function harness(start: Date = T0): Harness {
  const root = mkdtempSync(join(tmpdir(), 'sync-test-'))
  roots.push(root)
  copyFileSync(join(REPO_ROOT, 'public/data/ensembles.json'), join(root, 'ensembles.json'))
  const clock = createVirtualClock(start)
  const spec: SimSiteSpec = { year: 2026, recaps: [], events: [], outages: [] }
  const realSite = createSimulatedSite(spec, clock)
  const fetchedRecaps: Array<string> = []
  const site: SourceSite = {
    ...realSite,
    fetchRecap: (url) => {
      fetchedRecaps.push(url)
      return realSite.fetchRecap(url)
    },
  }
  const published: Array<Array<ShowChange>> = []
  const issues: Array<IssueFailure> = []
  const logs: Array<string> = []
  let publishFailures = 0
  const deps: SyncDeps = {
    clock,
    site,
    store: createDiskStore({ dataDir: join(root, 'data'), scoresDir: join(root, 'scores'), registryPath: join(root, 'ensembles.json') }),
    publisher: {
      async publish(changes) {
        if (publishFailures > 0) {
          publishFailures--
          throw new Error('push rejected')
        }
        published.push([...changes])
      },
    },
    issues: {
      async fileOnce(failure) {
        if (!issues.some((i) => issueTitle(i) === issueTitle(failure))) issues.push(failure)
      },
    },
    log: (m) => logs.push(m),
  }
  return { deps, spec, clock, published, issues, logs, fetchedRecaps, failPublishes: (n) => { publishFailures = n } }
}

function addRecap(h: Harness, url: string, isoDate: string, versions: Array<RecapVersion>): void {
  h.spec.recaps.push({ url, isoDate, eventName: 'RMPA Show', listedFrom: versions[0]?.at ?? T0, versions, hidden: [] })
}

const v = (at: Date, html: string | null, label = 'v'): RecapVersion => ({ at, html, label })

describe('sync pass', () => {
  it('should import a new recap and publish it', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, SHOW_3)])
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.changes.map((c) => c.kind)).toEqual(['add'])
    expect(result.published).toBe(true)
    const show = h.deps.store.readSeason(2026)?.shows[0]
    expect(show).toMatchObject({ sourceUrl: URL_3, sourceHash: hashContent(SHOW_3), lastImportedUtc: T0.toISOString() })
  })

  it('should do nothing when the recap is unchanged', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, SHOW_3)])
    await runSyncOnce(h.deps, 2026)
    h.clock.advanceTo(new Date(T0.getTime() + 86_400_000))
    const second = await runSyncOnce(h.deps, 2026)
    expect(second.changes).toEqual([])
    expect(h.published).toHaveLength(1)
    expect(h.deps.store.readSeason(2026)?.shows[0].lastImportedUtc).toBe(T0.toISOString())
  })

  it('should re-import when the recap changes (partial → final)', async () => {
    const h = harness()
    const later = new Date(T0.getTime() + 3_600_000)
    addRecap(h, URL_3, '2026-02-28', [v(T0, partialRecap(SHOW_3, (n) => n.includes('Regional A'))), v(later, SHOW_3)])
    const first = await runSyncOnce(h.deps, 2026)
    h.clock.advanceTo(later)
    const second = await runSyncOnce(h.deps, 2026)
    expect(first.changes[0]).toMatchObject({ kind: 'add', classCount: 3 })
    expect(second.changes[0]).toMatchObject({ kind: 'update', classCount: 10, previousHash: first.changes[0].hash })
  })

  it('should only record the URL for a show imported before URLs were stored', async () => {
    const h = harness()
    const showData = parseRecapHtml(SHOW_3, 2026)
    h.deps.store.importShow({ showData, html: SHOW_3, sourceUrl: '', year: 2026, importedAt: new Date('2026-03-01T02:30:00Z') })
    addRecap(h, URL_3, '2026-02-28', [v(T0, SHOW_3)])
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.changes.map((c) => c.kind)).toEqual(['source-url'])
    const show = h.deps.store.readSeason(2026)?.shows[0]
    expect(show?.sourceUrl).toBe(URL_3)
    expect(show?.lastImportedUtc).toBe('2026-03-01T02:30:00.000Z')
    // Second pass: the URL is known now, so nothing changes.
    expect((await runSyncOnce(h.deps, 2026)).changes).toEqual([])
  })

  it('should treat a recap moved to a new URL as the same show', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, SHOW_3)])
    await runSyncOnce(h.deps, 2026)
    h.spec.recaps[0].url = 'http://recaps.competitionsuite.com/moved.htm'
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.changes.map((c) => c.kind)).toEqual(['source-url'])
    expect(h.deps.store.readSeason(2026)?.shows).toHaveLength(1)
  })

  it('should refuse to replace results with fewer classes and file an issue', async () => {
    const h = harness()
    const later = new Date(T0.getTime() + 3_600_000)
    addRecap(h, URL_3, '2026-02-28', [v(T0, SHOW_3), v(later, partialRecap(SHOW_3, (n) => n.includes('Regional A')))])
    await runSyncOnce(h.deps, 2026)
    h.clock.advanceTo(later)
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.changes).toEqual([])
    expect(h.issues.map((i) => i.failureType)).toEqual(['Recap lost classes'])
    expect(h.deps.store.readShowClassCount(2026, parseRecapHtml(SHOW_3, 2026).metadata.id)).toBe(10)
  })

  it('should file one issue for a recap that fails validation, however many passes see it', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, emptyRecap(SHOW_3))])
    await runSyncOnce(h.deps, 2026)
    await runSyncOnce(h.deps, 2026)
    expect(h.issues).toHaveLength(1)
    expect(h.issues[0]).toMatchObject({ failureType: 'Validation failure', gate: 'Schema Validation', sourceUrl: URL_3 })
    expect(h.deps.store.readSeason(2026)).toBeNull()
  })

  it('should treat a missing recap page as a soft fetch error', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, null)])
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.fetchErrors).toHaveLength(1)
    expect(result.failures).toEqual([])
    expect(h.issues).toEqual([])
  })

  it('should treat the scores page being down as a soft fetch error', async () => {
    const h = harness()
    h.spec.outages.push({ target: 'scores', from: T0, to: new Date(T0.getTime() + 60_000) })
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.fetchErrors[0]).toContain('scores page')
  })

  it('should retry a failed publish on the next pass', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, SHOW_3)])
    h.failPublishes(1)
    const syncer = createSyncer(h.deps)
    const first = await syncer.pass(2026, { kind: 'all' })
    expect(first.published).toBe(false)
    expect(syncer.hasUnpublished()).toBe(true)
    const second = await syncer.pass(2026, { kind: 'all' })
    expect(second.changes).toEqual([])
    expect(second.published).toBe(true)
    expect(h.published).toEqual([first.changes])
    expect(h.logs.some((l) => l.includes('Publish failed'))).toBe(true)
  })

  it('should skip known older recaps in a session pass but check them in a full pass', async () => {
    const h = harness()
    addRecap(h, URL_2, '2026-02-21', [v(T0, SHOW_2)])
    await runSyncOnce(h.deps, 2026)
    h.fetchedRecaps.length = 0
    await createSyncer(h.deps).pass(2026, { kind: 'recent', eventDate: '2026-03-07' })
    expect(h.fetchedRecaps).toEqual([])
    await createSyncer(h.deps).pass(2026, { kind: 'recent', eventDate: '2026-02-28' })
    expect(h.fetchedRecaps).toEqual([URL_2])
  })

  it('should keep going when filing an issue fails', async () => {
    const h = harness()
    addRecap(h, URL_3, '2026-02-28', [v(T0, emptyRecap(SHOW_3))])
    h.deps.issues = { fileOnce: async () => { throw new Error('gh down') } }
    const result = await runSyncOnce(h.deps, 2026)
    expect(result.failures).toHaveLength(1)
    expect(h.logs.some((l) => l.includes('Could not file issue'))).toBe(true)
  })

  it('should call the pass hook with each result', async () => {
    const h = harness()
    const seen: Array<number> = []
    await runSyncOnce(h.deps, 2026, (r) => seen.push(r.changes.length))
    expect(seen).toEqual([0])
  })
})

describe('session', () => {
  const showDay = '2026-02-28'
  const final = denverLocalToUtc(showDay, 18, 55)

  function showNight(start: Date): Harness {
    const h = harness(start)
    h.spec.events.push({
      isoDate: showDay,
      venue: 'Lakewood HS',
      scheduleUrl: SCHEDULE_3,
      schedulePublishedAt: T0,
      retreatSets: [{ at: T0, retreats: [{ label: 'Full Retreat', time: '6:55 PM' }], concludes: '7:25 PM' }],
    })
    return h
  }

  it('should run one pass and exit when there is no show today', async () => {
    const h = showNight(denverLocalToUtc('2026-02-27', 15, 47))
    const report = await runSession(h.deps)
    expect(report.outcome).toBe('no-event')
    expect(report.passes).toBe(1)
  })

  it('should leave an evening show to a later trigger', async () => {
    const h = showNight(denverLocalToUtc(showDay, 11, 47))
    expect((await runSession(h.deps)).outcome).toBe('exit-later-trigger')
  })

  it('should run one pass when the window has already closed', async () => {
    const h = showNight(denverLocalToUtc('2026-02-28', 23, 50))
    const report = await runSession(h.deps)
    expect(report.outcome).toBe('window-closed')
    expect(report.passes).toBe(1)
  })

  it('should import tonight\'s scores and finish once they settle', async () => {
    const h = showNight(denverLocalToUtc(showDay, 15, 47))
    addRecap(h, URL_3, showDay, [v(new Date(final.getTime() + 35 * 60_000), SHOW_3)])
    const report = await runSession(h.deps)
    expect(report.outcome).toBe('done')
    expect(h.published).toHaveLength(1)
    expect(report.endedAt.getTime()).toBeGreaterThanOrEqual(final.getTime() + 90 * 60_000)
    expect(h.issues).toEqual([])
  })

  it('should file one "scores not posted" issue when the window ends without final scores', async () => {
    const h = showNight(denverLocalToUtc(showDay, 18, 47))
    const report = await runSession(h.deps)
    expect(report.outcome).toBe('window-ended')
    expect(h.issues.map((i) => i.failureType)).toEqual(['Scores not posted'])
    expect(h.issues[0].errors[0]).toContain('final retreat')
  })

  it('should stop at the runtime cap', async () => {
    const h = harness(denverLocalToUtc(showDay, 11, 47))
    h.spec.events.push({
      isoDate: showDay,
      venue: 'Lakewood HS',
      scheduleUrl: SCHEDULE_3,
      schedulePublishedAt: T0,
      retreatSets: [{ at: T0, retreats: [{ label: 'Regional A Retreat', time: '12:45 PM' }, { label: 'Full Retreat', time: '7:16 PM' }], concludes: '7:40 PM' }],
    })
    const report = await runSession(h.deps)
    expect(report.outcome).toBe('runtime-cap')
    expect(report.endedAt.getTime() - report.startedAt.getTime()).toBeLessThanOrEqual((5 * 60 + 40) * 60_000)
  })

  it('should use the fallback window when the competitions page is down', async () => {
    const start = denverLocalToUtc(showDay, 18, 47)
    const h = showNight(start)
    h.spec.outages.push({ target: 'all', from: start, to: new Date(start.getTime() + 60_000) })
    const report = await runSession(h.deps)
    expect(report.window?.source).toBe('fallback')
    expect(h.logs.some((l) => l.includes('Could not read the competitions page'))).toBe(true)
    expect(h.issues[0].errors[0]).toContain('no retreat times')
  })

  it('should use the fallback window when the competitions page lists nothing for the season', async () => {
    const h = showNight(denverLocalToUtc(showDay, 18, 47))
    // A layout the parser doesn't recognise: a show night must not be skipped.
    h.deps.site = { ...h.deps.site, fetchCompetitionsPage: async () => '<html><body><p>New site coming soon</p></body></html>' }
    const report = await runSession(h.deps)
    expect(report.window?.source).toBe('fallback')
    expect(h.logs.some((l) => l.includes('lists no 2026 events'))).toBe(true)
  })

  it('should use the fallback window when the schedule page can\'t be read', async () => {
    const h = showNight(denverLocalToUtc(showDay, 15, 47))
    h.spec.events[0].schedulePublishedAt = new Date('2027-01-01T00:00:00Z')
    h.spec.events[0].scheduleUrl = SCHEDULE_3
    const realFetch = h.deps.site.fetchCompetitionsPage
    // Competitions page still links the schedule, but the schedule 404s.
    h.deps.site = { ...h.deps.site, fetchCompetitionsPage: async () => (await realFetch()).replace('<div class="row"></div>', `<div class="row"><a href="${SCHEDULE_3}">Schedule</a></div>`) }
    const report = await runSession(h.deps)
    expect(report.window?.source).toBe('fallback')
    expect(h.logs.some((l) => l.includes('Could not read the schedule'))).toBe(true)
  })

  it('should extend the window when the retreat is delayed during the session', async () => {
    const h = showNight(denverLocalToUtc(showDay, 18, 47))
    h.spec.events[0].retreatSets.push({ at: denverLocalToUtc(showDay, 19, 0), retreats: [{ label: 'Full Retreat', time: '8:25 PM' }], concludes: '8:55 PM' })
    const delayedFinal = denverLocalToUtc(showDay, 20, 25)
    addRecap(h, URL_3, showDay, [v(new Date(delayedFinal.getTime() + 35 * 60_000), SHOW_3)])
    const report = await runSession(h.deps)
    expect(report.outcome).toBe('done')
    expect(report.window?.finalRetreat).toEqual(delayedFinal)
    expect(h.logs.some((l) => l.includes('Retreat moved'))).toBe(true)
    expect(h.issues).toEqual([])
  })
})
