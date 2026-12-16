import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseRecapHtml } from '../../parser'
import { SESSION_TIMING } from '../session'
import type { ReplayReport, VersionRecord } from './replay'
import type { SimSiteSpec } from './simulatedSite'

// ---------------------------------------------------------------------------
// Replay checks
//
// The invariants every replay must satisfy, returned as readable problem
// strings so a failing test says what went wrong and when.
// ---------------------------------------------------------------------------

type CheckOptions = {
  /** Every published version must be imported (baseline), not just the latest. */
  requireEveryVersion: boolean
  /** Max latency for versions published while a session is polling. */
  sessionLatencyMs: number | null
  /** Max latency for any version, e.g. waiting for the next daily catch-up. */
  anyLatencyMs: number
  /** Labels exempt from `sessionLatencyMs` (published outside session windows). */
  outsideSessionLabels: Array<string>
  expectIssues: Array<string>
}

const BASELINE: CheckOptions = {
  requireEveryVersion: true,
  sessionLatencyMs: SESSION_TIMING.pollIntervalMs,
  anyLatencyMs: 6 * 3_600_000,
  outsideSessionLabels: ['correction-at'],
  expectIssues: [],
}

/** With late and dropped triggers: the latest data must still arrive by the next day's catch-up. */
const DELAYED: CheckOptions = {
  requireEveryVersion: false,
  sessionLatencyMs: null,
  anyLatencyMs: 20 * 3_600_000,
  outsideSessionLabels: [],
  expectIssues: [],
}

function iso(d: Date): string {
  return d.toISOString()
}

function latestVersions(report: ReplayReport): Array<VersionRecord> {
  const latest = new Map<string, VersionRecord>()
  for (const v of report.versions) {
    const current = latest.get(v.url)
    if (!current || v.publishedAt.getTime() >= current.publishedAt.getTime()) latest.set(v.url, v)
  }
  return [...latest.values()]
}

function checkReplay(report: ReplayReport, site: SimSiteSpec, options: CheckOptions): Array<string> {
  const problems: Array<string> = [...report.violations]
  const year = site.year
  const season = report.store.readSeason(year)

  // Imports and latency
  const latest = new Set(latestVersions(report))
  for (const v of report.versions) {
    const name = `${v.url.split('/').pop()} ${v.label}`
    if (!v.importedAt) {
      if (options.requireEveryVersion || latest.has(v)) problems.push(`${name} (published ${iso(v.publishedAt)}) was never imported`)
      continue
    }
    const latency = v.importedAt.getTime() - v.publishedAt.getTime()
    if (latency > options.anyLatencyMs) problems.push(`${name} took ${Math.round(latency / 60_000)} min to import`)
    if (options.sessionLatencyMs !== null && !options.outsideSessionLabels.includes(v.label) && latency > options.sessionLatencyMs) {
      problems.push(`${name} took ${Math.round(latency / 1000)} s during a session (limit ${options.sessionLatencyMs / 1000} s)`)
    }
  }

  // Partial results are a strict, non-empty subset; full results replace them.
  for (const v of report.versions.filter((x) => x.label === 'partial' && x.classCountAtImport !== null)) {
    const final = report.versions.find((x) => x.url === v.url && x.label === 'final')
    const finalHtml = site.recaps.find((r) => r.url === v.url)?.versions.find((x) => x.label === 'final')?.html
    if (!finalHtml) continue
    const fullClasses = parseRecapHtml(finalHtml, year).classes.length
    if (!v.classCountAtImport || v.classCountAtImport >= fullClasses) {
      problems.push(`${v.url} partial import had ${v.classCountAtImport} classes (full: ${fullClasses})`)
    }
    if (final?.classCountAtImport !== null && final?.classCountAtImport !== undefined && final.classCountAtImport !== fullClasses) {
      problems.push(`${v.url} final import had ${final.classCountAtImport} classes (expected ${fullClasses})`)
    }
  }

  // Final data equals a clean import of the latest content of each recap.
  for (const recap of site.recaps) {
    const lastHtml = [...recap.versions].reverse().find((x) => x.html !== null)?.html
    if (!lastHtml) continue
    const expected = parseRecapHtml(lastHtml, year)
    const path = join(report.dataDir, String(year), `${expected.metadata.id}.json`)
    let actual = ''
    try {
      actual = readFileSync(path, 'utf-8')
    } catch {
      problems.push(`${expected.metadata.id}.json missing at the end of the replay`)
      continue
    }
    if (actual !== JSON.stringify(expected, null, 2)) problems.push(`${expected.metadata.id}.json differs from a clean import of its latest recap`)
    const entry = season?.shows.find((s) => s.id === expected.metadata.id)
    if (entry?.sourceUrl !== recap.url) problems.push(`${expected.metadata.id} has sourceUrl ${entry?.sourceUrl}, expected ${recap.url}`)
  }

  // Nothing happens while the season is unpublished.
  for (const recap of site.recaps) {
    for (const hidden of recap.hidden) {
      const inside = (d: Date): boolean => d.getTime() >= hidden.from.getTime() && d.getTime() < hidden.to.getTime()
      for (const c of report.commits.filter((x) => inside(x.at))) problems.push(`commit during unpublish at ${iso(c.at)}`)
      for (const i of report.issues.filter((x) => inside(x.at))) problems.push(`issue during unpublish at ${iso(i.at)}: ${i.title}`)
    }
  }
  // After a republish only genuinely new content is committed.
  const republishTimes = [...new Set(site.recaps.flatMap((r) => r.hidden.map((h) => h.to.getTime())))]
  for (const at of republishTimes) {
    const unchangedUrls = new Set(site.recaps.filter((r) => r.hidden.some((h) => h.to.getTime() === at) && !r.versions.some((x) => x.at.getTime() >= at)).map((r) => r.url))
    for (const c of report.commits.filter((x) => x.at.getTime() >= at)) {
      for (const change of c.changes.filter((x) => unchangedUrls.has(x.sourceUrl))) {
        problems.push(`republish re-committed unchanged ${change.showId} at ${iso(c.at)}`)
      }
    }
  }

  // One commit-change per imported version; no-op commits never happen.
  const contentChanges = report.commits.flatMap((c) => c.changes).filter((c) => c.kind !== 'source-url').length
  const importedVersions = report.versions.filter((v) => v.importedAt).length
  if (contentChanges !== importedVersions) problems.push(`${contentChanges} content changes committed for ${importedVersions} imported versions`)

  // Sessions stay within their limits.
  for (const s of report.sessions) {
    const runtime = s.endedAt.getTime() - s.startedAt.getTime()
    if (runtime > SESSION_TIMING.maxRuntimeMs) problems.push(`session ${s.eventDate} ran ${Math.round(runtime / 60_000)} min`)
  }

  const issueTypes = report.issues.map((i) => i.failure.failureType).sort()
  if (JSON.stringify(issueTypes) !== JSON.stringify([...options.expectIssues].sort())) {
    problems.push(`issues ${JSON.stringify(report.issues.map((i) => i.title))}, expected types ${JSON.stringify(options.expectIssues)}`)
  }

  return problems
}

export { checkReplay, latestVersions, BASELINE, DELAYED }
export type { CheckOptions }
