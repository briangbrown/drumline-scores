import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runReplay } from './replay'
import { REPO_ROOT } from './seasons'
import type { ReplayReport, SchedulerOptions } from './replay'
import type { SeasonPlan } from './seasons'
import type { SimSiteSpec } from './simulatedSite'

// ---------------------------------------------------------------------------
// Shared setup for the replay test files
// ---------------------------------------------------------------------------

const WORKFLOW_YAML = readFileSync(join(REPO_ROOT, '.github/workflows/score-sync.yml'), 'utf-8')
const REGISTRY = join(REPO_ROOT, 'public/data/ensembles.json')

/** Seeds for the delayed-scheduler runs; fixed so failures are reproducible. */
const SEEDS = [11, 23, 37, 41] as const

const BASELINE_SCHEDULER: SchedulerOptions = { seed: null, maxDelayMin: 0, dropOne: false, fixedSessionDelayMin: 0 }

function delayedScheduler(seed: number): SchedulerOptions {
  return { seed, maxDelayMin: 60, dropOne: true, fixedSessionDelayMin: 0 }
}

async function replaySeason(
  season: SeasonPlan,
  site: SimSiteSpec,
  scheduler: SchedulerOptions,
  extra: { from?: string; to?: string; publishFailures?: number } = {},
): Promise<ReplayReport> {
  return runReplay({
    site,
    workflowYaml: WORKFLOW_YAML,
    from: extra.from ?? season.from,
    to: extra.to ?? season.to,
    scheduler,
    registrySource: REGISTRY,
    publishFailures: extra.publishFailures,
  })
}

export { WORKFLOW_YAML, SEEDS, BASELINE_SCHEDULER, delayedScheduler, replaySeason }
