import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { importShowData } from './importShow'
import { parseLongDate } from './time'
import type { ShowStore } from './sync'
import type { SeasonMetadata, ShowData } from '../types'

// ---------------------------------------------------------------------------
// Disk-backed show store
//
// Production points this at public/data and data/scores; the replay tests
// point it at a temporary directory.
// ---------------------------------------------------------------------------

type DiskStorePaths = {
  /** Holds `<year>/season.json` and `<year>/<show-id>.json` (public/data). */
  dataDir: string
  /** Holds archived recap HTML as `<year>/<date>_<event>.html` (data/scores). */
  scoresDir: string
  /** The ensemble registry (public/data/ensembles.json). */
  registryPath: string
}

/** Archive filename in the historical `YYYY-MM-DD_Event_Name.html` format. */
function recapFileName(showData: ShowData): string {
  const isoDate = parseLongDate(showData.metadata.date) ?? `${showData.metadata.year}-00-00`
  const name = showData.metadata.eventName
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `${isoDate}_${name || showData.metadata.id}.html`
}

function createDiskStore(paths: DiskStorePaths): ShowStore {
  const seasonPath = (year: number): string => join(paths.dataDir, String(year), 'season.json')

  function readSeason(year: number): SeasonMetadata | null {
    const path = seasonPath(year)
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf-8'))
  }

  return {
    readSeason,

    readShowClassCount(year, showId) {
      const path = join(paths.dataDir, String(year), `${showId}.json`)
      if (!existsSync(path)) return null
      const show: ShowData = JSON.parse(readFileSync(path, 'utf-8'))
      return show.classes.length
    },

    importShow({ showData, html, sourceUrl, year, importedAt }) {
      const htmlDir = join(paths.scoresDir, String(year))
      mkdirSync(htmlDir, { recursive: true })
      writeFileSync(join(htmlDir, recapFileName(showData)), html, 'utf-8')
      importShowData({
        showData,
        html,
        year,
        outputDir: join(paths.dataDir, String(year)),
        registryPath: paths.registryPath,
        sourceUrl,
        importedAt,
      })
    },

    recordSourceUrl(year, showId, sourceUrl) {
      const season = readSeason(year)
      const show = season?.shows.find((s) => s.id === showId)
      if (!season || !show) return
      show.sourceUrl = sourceUrl
      writeFileSync(seasonPath(year), JSON.stringify(season, null, 2))
    },
  }
}

export { createDiskStore, recapFileName }
export type { DiskStorePaths }
