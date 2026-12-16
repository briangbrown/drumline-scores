import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { matchEnsemble, createEnsembleEntry, addAlias, normalizeLocation } from '../ensemble-registry'
import { hashContent } from './contentHash'
import type { EnsembleRegistry, SeasonMetadata, ClassDef, SeasonShow, ShowData } from '../types'

// ---------------------------------------------------------------------------
// Show import — shared by the import CLI and the score sync
//
// Writes the per-show JSON, merges the show into season.json and adds new
// ensembles to the registry. The caller supplies the import timestamp so the
// sync can run on a virtual clock in tests.
// ---------------------------------------------------------------------------

type UnknownEnsemble = { name: string; location: string }

type SourceTracking = {
  sourceUrl?: string
  sourceHash?: string
  lastImportedUtc?: string
}

type ImportShowOptions = {
  showData: ShowData
  html: string
  year: number
  outputDir: string
  registryPath: string
  sourceUrl: string | null
  importedAt: Date
}

type ImportShowResult = {
  showFilePath: string
  seasonPath: string
  sourceHash: string
  unknownEnsembles: Array<UnknownEnsemble>
}

function loadRegistry(path: string): EnsembleRegistry {
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, 'utf-8'))
  }
  return { ensembles: [] }
}

function loadOrCreateSeason(path: string, year: number): SeasonMetadata {
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, 'utf-8'))
  }
  return { year, shows: [], classes: [] }
}

/** Match every ensemble against the registry, adding new names and aliases. */
function registerEnsembles(registry: EnsembleRegistry, showData: ShowData): Array<UnknownEnsemble> {
  const unknownEnsembles: Array<UnknownEnsemble> = []
  for (const cls of showData.classes) {
    for (const ensemble of cls.ensembles) {
      const result = matchEnsemble(registry, ensemble.ensembleName, ensemble.location)

      if (result.confidence === 'unknown') {
        registry.ensembles.push(createEnsembleEntry(ensemble.ensembleName, ensemble.location))
        unknownEnsembles.push({ name: ensemble.ensembleName, location: ensemble.location })
      } else if (result.entry && result.confidence === 'fuzzy') {
        addAlias(result.entry, ensemble.ensembleName)
        if (!result.entry.city && ensemble.location) {
          const parts = normalizeLocation(ensemble.location).split(',').map((p) => p.trim())
          result.entry.city = parts[0] ?? ''
          result.entry.state = parts[1] ?? ''
        }
      }
    }
  }
  return unknownEnsembles
}

function updateSeason(
  season: SeasonMetadata,
  metadata: { id: string; eventName: string; date: string; round: string },
  classDefs: Array<ClassDef>,
  source?: SourceTracking,
): void {
  const existingShow = season.shows.find((s) => s.id === metadata.id)
  const showEntry: SeasonShow = {
    id: metadata.id,
    eventName: metadata.eventName,
    date: metadata.date,
    round: metadata.round,
    ...(source?.sourceUrl ? { sourceUrl: source.sourceUrl } : {}),
    ...(source?.sourceHash ? { sourceHash: source.sourceHash } : {}),
    ...(source?.lastImportedUtc ? { lastImportedUtc: source.lastImportedUtc } : {}),
  }

  if (existingShow) {
    Object.assign(existingShow, showEntry)
  } else {
    season.shows.push(showEntry)
  }

  // Merge class definitions (add any new classes)
  for (const cls of classDefs) {
    if (!season.classes.find((c) => c.id === cls.id)) {
      season.classes.push(cls)
    }
  }

  // Sort shows by date (parse the human-readable date for correct ordering)
  season.shows.sort((a, b) => {
    const da = new Date(a.date).getTime()
    const db = new Date(b.date).getTime()
    if (!isNaN(da) && !isNaN(db)) return da - db
    return a.date.localeCompare(b.date)
  })
}

function importShowData(options: ImportShowOptions): ImportShowResult {
  const { showData, html, year, outputDir, sourceUrl, importedAt } = options

  const registryPath = resolve(options.registryPath)
  const registry = loadRegistry(registryPath)
  const unknownEnsembles = registerEnsembles(registry, showData)

  mkdirSync(resolve(outputDir), { recursive: true })

  const showFilePath = resolve(outputDir, `${showData.metadata.id}.json`)
  writeFileSync(showFilePath, JSON.stringify(showData, null, 2))

  const seasonPath = resolve(outputDir, 'season.json')
  const season = loadOrCreateSeason(seasonPath, year)
  const sourceHash = hashContent(html)
  updateSeason(season, showData.metadata, showData.classes.map((c) => c.classDef), {
    sourceUrl: sourceUrl ?? undefined,
    sourceHash,
    lastImportedUtc: importedAt.toISOString(),
  })
  writeFileSync(seasonPath, JSON.stringify(season, null, 2))

  // Sort ensembles by canonical name for stability
  registry.ensembles.sort((a, b) => a.canonicalName.localeCompare(b.canonicalName))
  writeFileSync(registryPath, JSON.stringify(registry, null, 2))

  return { showFilePath, seasonPath, sourceHash, unknownEnsembles }
}

export { importShowData, loadRegistry, loadOrCreateSeason, registerEnsembles, updateSeason }
export type { ImportShowOptions, ImportShowResult, UnknownEnsemble }
