import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashContent } from '../contentHash'
import { issueTitle } from '../reportIssue'
import { createDiskStore } from '../store'
import { runSession, runSyncOnce } from '../sync'
import { denverDateOf, denverLocalToUtc } from '../time'
import { expandCron, readWorkflowSchedule } from './cron'
import { createSimulatedSite } from './simulatedSite'
import { createVirtualClock } from './virtualClock'
import type { IssueFailure } from '../reportIssue'
import type { PassResult, SessionReport, ShowChange, ShowStore, SyncDeps } from '../sync'
import type { SimSiteSpec } from './simulatedSite'

// ---------------------------------------------------------------------------
// Season replay
//
// Fires the workflow's cron triggers over a season the way GitHub does —
// late, sometimes not at all, one run at a time per concurrency group — and
// runs the real sync code against a simulated site on a virtual clock.
// ---------------------------------------------------------------------------

type TriggerKind = 'session' | 'sync'

type Trigger = { kind: TriggerKind; scheduledAt: Date; firesAt: Date }

type SchedulerOptions = {
  /** null = no delays and no drops (baseline). */
  seed: number | null
  maxDelayMin: number
  /** Drop one show-night trigger chosen by the seed. */
  dropOne: boolean
  /** Add this many minutes to every show-night trigger. */
  fixedSessionDelayMin: number
}

type ReplayOptions = {
  site: SimSiteSpec
  workflowYaml: string
  /** Denver dates, inclusive. */
  from: string
  to: string
  scheduler: SchedulerOptions
  /** Throw from the first N publishes. */
  publishFailures?: number
  registrySource: string
}

type CommitRecord = { at: Date; changes: Array<ShowChange> }
type IssueRecord = { at: Date; title: string; failure: IssueFailure }

type VersionRecord = {
  url: string
  label: string
  publishedAt: Date
  hash: string
  importedAt: Date | null
  classCountAtImport: number | null
}

type ReplayReport = {
  commits: Array<CommitRecord>
  issues: Array<IssueRecord>
  sessions: Array<SessionReport>
  triggers: Array<Trigger & { startedAt: Date | null }>
  passes: Array<PassResult>
  violations: Array<string>
  versions: Array<VersionRecord>
  dataDir: string
  store: ShowStore
  cleanup: () => void
}

/** Small seeded PRNG (mulberry32) so failures are reproducible. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function planTriggers(workflowYaml: string, from: string, to: string, options: SchedulerOptions): Array<Trigger> {
  const schedule = readWorkflowSchedule(workflowYaml)
  const random = options.seed === null ? () => 0 : createRandom(options.seed)
  const triggers: Array<Trigger> = []

  const add = (kind: TriggerKind, crons: Array<string>): void => {
    for (const cron of crons) {
      for (const at of expandCron(cron, from, to)) {
        const delayMin = options.seed === null ? 0 : random() * options.maxDelayMin
        const fixedMin = kind === 'session' ? options.fixedSessionDelayMin : 0
        triggers.push({ kind, scheduledAt: at, firesAt: new Date(at.getTime() + (delayMin + fixedMin) * 60_000) })
      }
    }
  }
  add('session', schedule.sessionCrons)
  add('sync', schedule.syncCrons)

  if (options.seed !== null && options.dropOne) {
    const sessions = triggers.filter((t) => t.kind === 'session')
    const dropped = sessions[Math.floor(random() * sessions.length)]
    triggers.splice(triggers.indexOf(dropped), 1)
  }
  return triggers.sort((a, b) => a.firesAt.getTime() - b.firesAt.getTime())
}

async function runReplay(options: ReplayOptions): Promise<ReplayReport> {
  const root = mkdtempSync(join(tmpdir(), 'score-replay-'))
  const dataDir = join(root, 'public-data')
  const registryPath = join(root, 'ensembles.json')
  copyFileSync(options.registrySource, registryPath)

  const year = options.site.year
  const clock = createVirtualClock(denverLocalToUtc(options.from, 0, 0))
  const store = createDiskStore({ dataDir, scoresDir: join(root, 'scores'), registryPath })
  const site = createSimulatedSite(options.site, clock)

  const commits: Array<CommitRecord> = []
  const issues: Array<IssueRecord> = []
  const sessions: Array<SessionReport> = []
  const passes: Array<PassResult> = []
  const violations: Array<string> = []
  let publishFailuresLeft = options.publishFailures ?? 0

  const versions: Array<VersionRecord> = options.site.recaps.flatMap((recap) =>
    recap.versions.flatMap((v) => v.html === null ? [] : [{
      url: recap.url,
      label: v.label,
      publishedAt: v.at,
      hash: hashContent(v.html),
      importedAt: null,
      classCountAtImport: null,
    }]),
  )

  let knownShowIds = new Set<string>()

  const onPass = (result: PassResult): void => {
    passes.push(result)
    const season = store.readSeason(year)
    const ids = new Set(season?.shows.map((s) => s.id) ?? [])

    // Invariant: never delete a show or its data file.
    for (const id of knownShowIds) {
      if (!ids.has(id)) violations.push(`${result.at.toISOString()}: show ${id} disappeared from season.json`)
      if (!existsSync(join(dataDir, String(year), `${id}.json`))) violations.push(`${result.at.toISOString()}: ${id}.json was deleted`)
    }
    knownShowIds = new Set([...knownShowIds, ...ids])

    for (const version of versions) {
      if (version.importedAt || version.publishedAt.getTime() > result.at.getTime()) continue
      const show = season?.shows.find((s) => s.sourceUrl === version.url)
      if (show && show.sourceHash === version.hash) {
        version.importedAt = result.at
        version.classCountAtImport = store.readShowClassCount(year, show.id)
      }
    }
  }

  const deps: SyncDeps = {
    clock,
    site,
    store,
    publisher: {
      async publish(changes) {
        if (publishFailuresLeft > 0) {
          publishFailuresLeft--
          throw new Error('simulated publish failure')
        }
        commits.push({ at: clock.now(), changes: [...changes] })
      },
    },
    issues: {
      async fileOnce(failure) {
        const title = issueTitle(failure)
        if (issues.some((i) => i.title === title)) return
        issues.push({ at: clock.now(), title, failure })
      },
    },
    log: () => {},
  }

  const planned = planTriggers(options.workflowYaml, options.from, options.to, options.scheduler)
  const triggers: Array<Trigger & { startedAt: Date | null }> = planned.map((t) => ({ ...t, startedAt: null }))

  const run = async (trigger: Trigger & { startedAt: Date | null }): Promise<void> => {
    clock.advanceTo(trigger.firesAt)
    trigger.startedAt = clock.now()
    if (trigger.kind === 'session') {
      sessions.push(await runSession(deps, onPass))
    } else {
      await runSyncOnce(deps, parseInt(denverDateOf(clock.now()).slice(0, 4), 10), onPass)
    }
  }

  // GitHub concurrency (cancel-in-progress: false): one run at a time, and
  // while one runs only the newest pending trigger is kept.
  let next = 0
  while (next < triggers.length) {
    let current: (Trigger & { startedAt: Date | null }) | null = triggers[next++]
    while (current) {
      await run(current)
      let pending: (Trigger & { startedAt: Date | null }) | null = null
      while (next < triggers.length && triggers[next].firesAt.getTime() <= clock.now().getTime()) {
        pending = triggers[next++]
      }
      current = pending
    }
  }

  return {
    commits,
    issues,
    sessions,
    triggers,
    passes,
    violations,
    versions,
    dataDir,
    store,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

export { runReplay, planTriggers, createRandom }
export type {
  ReplayOptions,
  ReplayReport,
  SchedulerOptions,
  Trigger,
  TriggerKind,
  CommitRecord,
  IssueRecord,
  VersionRecord,
}
