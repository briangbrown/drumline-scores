/**
 * Import CLI tool — parse CompetitionSuite HTML recaps into structured JSON.
 *
 * Usage:
 *   npx tsx src/import.ts <html-file> [--year 2025] [--output data/2025/] [--dry-run]
 *
 * This is a Node CLI script, not bundled in the client.
 */

import { readFileSync } from 'node:fs'
import { resolve, basename } from 'node:path'
import { parseRecapHtml, getClassAbbreviation } from './parser'
import { importShowData, loadRegistry, registerEnsembles } from './pipeline/importShow'
import type { UnknownEnsemble } from './pipeline/importShow'

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

type CliArgs = {
  htmlFile: string
  year: number
  outputDir: string
  dryRun: boolean
  registryPath: string
  sourceUrl: string | null
}

function parseArgs(args: Array<string>): CliArgs {
  const positional: Array<string> = []
  let year: number | null = null
  let outputDir: string | null = null
  let dryRun = false
  let registryPath = 'public/data/ensembles.json'
  let sourceUrl: string | null = null

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--year' && i + 1 < args.length) {
      year = parseInt(args[++i], 10)
    } else if (arg === '--output' && i + 1 < args.length) {
      outputDir = args[++i]
    } else if (arg === '--registry' && i + 1 < args.length) {
      registryPath = args[++i]
    } else if (arg === '--source-url' && i + 1 < args.length) {
      sourceUrl = args[++i]
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (!arg.startsWith('--')) {
      positional.push(arg)
    }
  }

  if (positional.length === 0) {
    console.error('Usage: npx tsx src/import.ts <html-file> [--year 2025] [--output public/data/2025/] [--source-url <url>] [--dry-run]')
    process.exit(1)
  }

  const htmlFile = positional[0]

  // Infer year from filename if not provided
  if (!year) {
    const yearMatch = basename(htmlFile).match(/\b(20\d{2})\b/)
    year = yearMatch ? parseInt(yearMatch[1], 10) : new Date().getFullYear()
  }

  if (!outputDir) {
    outputDir = `public/data/${year}`
  }

  return { htmlFile, year, outputDir, dryRun, registryPath, sourceUrl }
}

// ---------------------------------------------------------------------------
// Main import logic
// ---------------------------------------------------------------------------

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const htmlPath = resolve(args.htmlFile)

  console.log(`Importing: ${htmlPath}`)
  console.log(`Year: ${args.year}`)
  console.log(`Output: ${args.outputDir}`)
  if (args.dryRun) console.log('DRY RUN — no files will be written')

  // Read and parse HTML
  const html = readFileSync(htmlPath, 'utf-8')
  const showData = parseRecapHtml(html, args.year)

  console.log(`\nParsed: ${showData.metadata.eventName}`)
  console.log(`  Date: ${showData.metadata.date}`)
  console.log(`  Round: ${showData.metadata.round}`)
  console.log(`  Classes: ${showData.classes.length}`)

  for (const cls of showData.classes) {
    console.log(`  - ${cls.classDef.name} (${getClassAbbreviation(cls.classDef.name)}): ${cls.ensembles.length} ensembles`)
  }

  let unknownEnsembles: Array<UnknownEnsemble>
  if (args.dryRun) {
    // Match against a throwaway copy of the registry so nothing is written
    unknownEnsembles = registerEnsembles(loadRegistry(resolve(args.registryPath)), showData)
  } else {
    const result = importShowData({
      showData,
      html,
      year: args.year,
      outputDir: args.outputDir,
      registryPath: args.registryPath,
      sourceUrl: args.sourceUrl,
      importedAt: new Date(),
    })
    unknownEnsembles = result.unknownEnsembles
    console.log(`\nWrote: ${result.showFilePath}`)
    console.log(`Wrote: ${result.seasonPath}`)
    console.log(`Wrote: ${resolve(args.registryPath)}`)
  }

  if (unknownEnsembles.length > 0) {
    console.log(`\n⚠ New ensembles added to registry (${unknownEnsembles.length}):`)
    for (const ue of unknownEnsembles) {
      console.log(`  + ${ue.name} (${ue.location || 'no location'})`)
    }
  }

  console.log('\nDone!')
}

// Run
main()
