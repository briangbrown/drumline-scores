import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { createDiskStore, recapFileName } from './store'
import { registerEnsembles, updateSeason } from './importShow'
import { hashContent } from './contentHash'
import { parseRecapHtml } from '../parser'
import type { EnsembleRegistry, SeasonMetadata, ShowData } from '../types'

const REPO = resolve(import.meta.dirname, '../..')
const SHOW_1 = readFileSync(join(REPO, 'data/scores/2026/february-14-2026_RMPA_Show_#1.html'), 'utf-8')

describe('createDiskStore', () => {
  let root: string
  let store: ReturnType<typeof createDiskStore>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'store-test-'))
    copyFileSync(join(REPO, 'public/data/ensembles.json'), join(root, 'ensembles.json'))
    store = createDiskStore({ dataDir: join(root, 'data'), scoresDir: join(root, 'scores'), registryPath: join(root, 'ensembles.json') })
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('should return null before anything is imported', () => {
    expect(store.readSeason(2026)).toBeNull()
    expect(store.readShowClassCount(2026, 'nope')).toBeNull()
  })

  it('should write the show, season entry and archived HTML on import', () => {
    const showData = parseRecapHtml(SHOW_1, 2026)
    const importedAt = new Date('2026-02-15T01:03:00Z')
    store.importShow({ showData, html: SHOW_1, sourceUrl: 'http://recaps.competitionsuite.com/x.htm', year: 2026, importedAt })

    const season = store.readSeason(2026)
    expect(season?.shows).toHaveLength(1)
    expect(season?.shows[0]).toMatchObject({
      id: showData.metadata.id,
      sourceUrl: 'http://recaps.competitionsuite.com/x.htm',
      sourceHash: hashContent(SHOW_1),
      lastImportedUtc: importedAt.toISOString(),
    })
    expect(store.readShowClassCount(2026, showData.metadata.id)).toBe(showData.classes.length)
    expect(existsSync(join(root, 'scores/2026/2026-02-14_RMPA_Show_1.html'))).toBe(true)
  })

  it('should record a source URL without changing the import time', () => {
    const showData = parseRecapHtml(SHOW_1, 2026)
    store.importShow({ showData, html: SHOW_1, sourceUrl: 'http://recaps.competitionsuite.com/old.htm', year: 2026, importedAt: new Date('2026-02-15T01:03:00Z') })
    store.recordSourceUrl(2026, showData.metadata.id, 'http://recaps.competitionsuite.com/new.htm')
    const show = store.readSeason(2026)?.shows[0]
    expect(show?.sourceUrl).toBe('http://recaps.competitionsuite.com/new.htm')
    expect(show?.lastImportedUtc).toBe('2026-02-15T01:03:00.000Z')
  })

  it('should ignore a source URL for an unknown show or season', () => {
    store.recordSourceUrl(2026, 'missing', 'http://recaps.competitionsuite.com/x.htm')
    expect(store.readSeason(2026)).toBeNull()
  })
})

describe('recapFileName', () => {
  it('should use the YYYY-MM-DD_Event_Name.html convention', () => {
    expect(recapFileName(parseRecapHtml(SHOW_1, 2026))).toBe('2026-02-14_RMPA_Show_1.html')
  })

  it('should fall back to the show id when the event name has no safe characters', () => {
    const showData: ShowData = {
      metadata: { id: 'odd-show', eventName: '###', venue: '', date: 'no date', round: '', year: 2026 },
      classes: [],
    }
    expect(recapFileName(showData)).toBe('2026-00-00_odd-show.html')
  })
})

describe('registerEnsembles', () => {
  it('should add unknown ensembles to the registry', () => {
    const registry: EnsembleRegistry = { ensembles: [] }
    const unknown = registerEnsembles(registry, parseRecapHtml(SHOW_1, 2026))
    expect(unknown.length).toBeGreaterThan(0)
    expect(registry.ensembles).toHaveLength(unknown.length)
  })
})

describe('updateSeason', () => {
  it('should update an existing show in place and keep shows sorted by date', () => {
    const season: SeasonMetadata = {
      year: 2026,
      classes: [],
      shows: [{ id: 'b', eventName: 'B', date: 'Saturday, February 21, 2026', round: '' }],
    }
    updateSeason(season, { id: 'a', eventName: 'A', date: 'Saturday, February 14, 2026', round: '' }, [])
    updateSeason(season, { id: 'b', eventName: 'B2', date: 'Saturday, February 21, 2026', round: '' }, [])
    expect(season.shows.map((s) => s.id)).toEqual(['a', 'b'])
    expect(season.shows[1].eventName).toBe('B2')
  })
})
