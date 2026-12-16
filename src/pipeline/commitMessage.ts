import type { ShowChange } from './sync'

// ---------------------------------------------------------------------------
// Commit / PR text for published score changes
// ---------------------------------------------------------------------------

type CommitText = {
  title: string
  body: string
}

const KIND_VERB = {
  add: 'add',
  update: 'update',
  'source-url': 'record source URL for',
} as const

function shortHash(hash: string | null): string {
  return hash ? hash.slice(0, 12) : 'none'
}

function describeChange(change: ShowChange): string {
  const lines = [
    `${KIND_VERB[change.kind]} ${change.eventName} (${change.date})`,
    `  Source: ${change.sourceUrl}`,
  ]
  if (change.kind !== 'source-url') lines.push(`  Classes: ${change.classCount}`)
  if (change.kind === 'update') lines.push(`  Hash: ${shortHash(change.previousHash)} → ${shortHash(change.hash)}`)
  return lines.join('\n')
}

/** Collapse repeated changes to one show (e.g. retried publishes) to the latest. */
function latestPerShow(changes: Array<ShowChange>): Array<ShowChange> {
  const byShow = new Map<string, ShowChange>()
  for (const change of changes) {
    const previous = byShow.get(change.showId)
    byShow.set(change.showId, previous && previous.kind === 'add' && change.kind === 'update'
      ? { ...change, kind: 'add', previousHash: null }
      : change)
  }
  return [...byShow.values()]
}

function formatCommitText(changes: Array<ShowChange>): CommitText {
  const merged = latestPerShow(changes)
  const title = merged.length === 1
    ? `chore(data): ${KIND_VERB[merged[0].kind]} scores for ${merged[0].eventName} (${merged[0].date})`
    : `chore(data): ${merged.length} score updates`
  const body = [...merged.map(describeChange), '', 'Automated by: score-sync'].join('\n')
  return { title, body }
}

export { formatCommitText, latestPerShow }
export type { CommitText }
