import { execFileSync } from 'node:child_process'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type IssueFailure = {
  failureType: string
  eventName: string
  date: string
  sourceUrl: string | null
  gate: string | null
  errors: Array<string>
  suggestedAction: string
}

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

function formatIssueBody(failure: IssueFailure): string {
  const errorList = failure.errors.map((e) => `- ${e}`).join('\n')
  return `## What happened
${failure.failureType}

## Details
- **Event:** ${failure.eventName}
- **Date:** ${failure.date}
- **Source URL:** ${failure.sourceUrl ?? 'N/A'}
- **Failed gate:** ${failure.gate ?? 'N/A'}

## Errors
${errorList}

## Action needed
${failure.suggestedAction}

---
*Filed automatically by the score ingestion pipeline.*`
}

function issueTitle(failure: IssueFailure): string {
  return `[Score Pipeline] ${failure.failureType} — ${failure.eventName} (${failure.date})`
}

function openPipelineIssueTitles(): Array<string> {
  const out = execFileSync('gh', [
    'issue', 'list', '--label', 'score-pipeline', '--state', 'open', '--limit', '200',
    '--json', 'title', '--jq', '.[].title',
  ], { encoding: 'utf-8' })
  return out.split('\n').map((t) => t.trim()).filter((t) => t.length > 0)
}

/**
 * File an issue unless an open score-pipeline issue already has the same
 * title. A session polls every few minutes, so without this one broken recap
 * would file dozens of identical issues.
 */
function reportFailureOnce(failure: IssueFailure): boolean {
  if (openPipelineIssueTitles().includes(issueTitle(failure))) return false
  reportFailure(failure)
  return true
}

function reportFailure(failure: IssueFailure): void {
  const title = issueTitle(failure)
  const body = formatIssueBody(failure)
  const labels = ['score-pipeline']

  if (failure.failureType.toLowerCase().includes('validation')) labels.push('validation-failure')
  if (failure.failureType.includes('not posted')) labels.push('missing-scores')
  if (failure.failureType.includes('ensemble')) labels.push('new-ensemble')

  const assignee = process.env['PIPELINE_ISSUE_ASSIGNEE'] ?? ''

  const args = [
    'issue', 'create',
    '--title', title,
    '--label', labels.join(','),
    '--body', body,
  ]
  if (assignee) args.push('--assignee', assignee)

  execFileSync('gh', args, { stdio: 'inherit' })
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export { formatIssueBody, issueTitle, reportFailure, reportFailureOnce }
export type { IssueFailure }
