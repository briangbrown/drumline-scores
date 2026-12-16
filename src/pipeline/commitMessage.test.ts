import { describe, it, expect } from 'vitest'
import { formatCommitText, latestPerShow } from './commitMessage'
import type { ShowChange } from './sync'

function change(partial: Partial<ShowChange>): ShowChange {
  return {
    kind: 'add',
    showId: 'show-1',
    eventName: 'RMPA Show #1',
    date: 'Saturday, February 14, 2026',
    sourceUrl: 'http://recaps.competitionsuite.com/a.htm',
    previousHash: null,
    hash: 'a'.repeat(64),
    classCount: 9,
    ...partial,
  }
}

describe('formatCommitText', () => {
  it('should title a single new show', () => {
    const { title, body } = formatCommitText([change({})])
    expect(title).toBe('chore(data): add scores for RMPA Show #1 (Saturday, February 14, 2026)')
    expect(body).toContain('Source: http://recaps.competitionsuite.com/a.htm')
    expect(body).toContain('Classes: 9')
    expect(body).toContain('Automated by: score-sync')
  })

  it('should show old and new hashes for an update', () => {
    const { title, body } = formatCommitText([change({ kind: 'update', previousHash: 'b'.repeat(64) })])
    expect(title).toContain('update scores for')
    expect(body).toContain(`Hash: ${'b'.repeat(12)} → ${'a'.repeat(12)}`)
  })

  it('should describe a source URL backfill without class counts', () => {
    const { title, body } = formatCommitText([change({ kind: 'source-url' })])
    expect(title).toContain('record source URL for scores for')
    expect(body).not.toContain('Classes:')
  })

  it('should count multiple shows in the title', () => {
    const { title, body } = formatCommitText([change({}), change({ showId: 'show-2', eventName: 'RMPA Show #2' })])
    expect(title).toBe('chore(data): 2 score updates')
    expect(body).toContain('RMPA Show #2')
  })
})

describe('latestPerShow', () => {
  it('should keep an add when a retried publish also carries a later update', () => {
    const merged = latestPerShow([change({}), change({ kind: 'update', previousHash: 'a'.repeat(64), hash: 'c'.repeat(64) })])
    expect(merged).toHaveLength(1)
    expect(merged[0].kind).toBe('add')
    expect(merged[0].previousHash).toBeNull()
    expect(merged[0].hash).toBe('c'.repeat(64))
  })

  it('should keep the latest update per show', () => {
    const merged = latestPerShow([
      change({ kind: 'update', hash: '1'.repeat(64) }),
      change({ kind: 'update', hash: '2'.repeat(64) }),
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0].hash).toBe('2'.repeat(64))
  })
})
