/**
 * Score Sync CLI
 *
 * One entry point for the score pipeline:
 *   npx tsx src/pipeline/cli/sync.ts             one sync pass (daily catch-up)
 *   npx tsx src/pipeline/cli/sync.ts --session   show-night session
 *
 * Options (flags or environment variables, as set by score-sync.yml):
 *   --session    / SYNC_SESSION=1   run a show-night session
 *   --dry-run    / SYNC_DRY_RUN=1   print commits and issues instead of creating them
 *   --now <ISO>  / SYNC_NOW=<ISO>   pretend the run starts at this time (testing)
 *
 * See docs/designs/SCORE_SYNC_REDESIGN.md.
 */

import { createDiskStore } from '../store'
import { createGitPublisher, createDryRunPublisher } from '../publish'
import { formatIssueBody, issueTitle, reportFailureOnce } from '../reportIssue'
import { runSession, runSyncOnce } from '../sync'
import { denverDateOf } from '../time'
import type { Clock, IssueReporter, SourceSite, SyncDeps } from '../sync'

const SCORES_URL = 'https://www.rmpa.org/scores'
// Was /competitions before RMPA moved to Wix in 2026.
const COMPETITIONS_URL = 'https://www.rmpa.org/competition'
const USER_AGENT = 'drumline-scores score sync (+https://github.com/briangbrown/drumline-scores)'
const FETCH_TIMEOUT_MS = 30_000

function flag(name: string, envName: string): boolean {
  return process.argv.includes(name) || process.env[envName] === '1'
}

function option(name: string, envName: string): string | null {
  const index = process.argv.indexOf(name)
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1]
  const value = process.env[envName]
  return value ? value : null
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

function createClock(startAt: string | null): Clock {
  let offsetMs = 0
  if (startAt) {
    const target = Date.parse(startAt)
    if (isNaN(target)) throw new Error(`--now is not a valid time: ${startAt}`)
    offsetMs = target - Date.now()
  }
  return {
    now: () => new Date(Date.now() + offsetMs),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

const site: SourceSite = {
  fetchScoresPage: () => fetchText(SCORES_URL),
  fetchRecap: fetchText,
  fetchCompetitionsPage: () => fetchText(COMPETITIONS_URL),
  fetchSchedule: fetchText,
}

function createIssueReporter(isDryRun: boolean): IssueReporter {
  return {
    async fileOnce(failure) {
      if (isDryRun) {
        log(`[dry run] Would file issue "${issueTitle(failure)}"\n${formatIssueBody(failure)}`)
        return
      }
      const filed = reportFailureOnce(failure)
      log(filed ? `Filed issue: ${issueTitle(failure)}` : `Issue already open: ${issueTitle(failure)}`)
    },
  }
}

async function main(): Promise<void> {
  const isSession = flag('--session', 'SYNC_SESSION')
  const isDryRun = flag('--dry-run', 'SYNC_DRY_RUN')
  const clock = createClock(option('--now', 'SYNC_NOW'))

  const deps: SyncDeps = {
    clock,
    site,
    store: createDiskStore({
      dataDir: 'public/data',
      scoresDir: 'data/scores',
      registryPath: 'public/data/ensembles.json',
    }),
    publisher: isDryRun ? createDryRunPublisher(log) : createGitPublisher({ now: clock.now, log }),
    issues: createIssueReporter(isDryRun),
    log,
  }

  log(`Score sync: ${isSession ? 'session' : 'single pass'}${isDryRun ? ' (dry run)' : ''}, now ${clock.now().toISOString()}`)

  if (isSession) {
    const report = await runSession(deps)
    log(`Session finished: ${report.outcome}, ${report.passes} pass(es)`)
    return
  }

  const year = parseInt(denverDateOf(clock.now()).slice(0, 4), 10)
  const result = await runSyncOnce(deps, year)
  if (result.changes.length > 0 && !result.published) {
    throw new Error('Changes were imported but could not be published')
  }
  log(`Done: ${result.changes.length} change(s), ${result.failures.length} failure(s), ${result.fetchErrors.length} fetch error(s)`)
}

main().catch((err) => {
  console.error('[Score Sync] Fatal error:', err)
  process.exit(1)
})
