# Score Sync Redesign — Design Document

**Status:** Implemented (December 2026). See [Implementation notes](#implementation-notes) for where the code differs from the original proposal.
**Replaces:** the multi-workflow pipeline described in [`AUTO_SCORE_PIPELINE.md`](AUTO_SCORE_PIPELINE.md)

## Summary

Replace the five score-pipeline workflows (schedule watcher, dynamic-cron score poller, Sunday reconciliation, daily fallback, season lifecycle) with **one workflow** and **one sync script**.

On show nights, a single long-running job polls `rmpa.org/scores` every 2–3 minutes from the first retreat until the final recap is imported. Every other day during the season, one short run catches late posts and corrections. Nothing rewrites workflow files, nothing enables or disables workflows, and there is no committed poll state.

Because the repository is **public**, GitHub-hosted runner minutes are free. The old design's main constraint (minimise billable minutes) no longer applies, so we can trade runner time for simplicity and responsiveness.

---

## Why change it

### Audit findings (2026 season)

The pipeline went live on April 2, 2026, so it ran against one real show night (State Finals, April 4) plus four weeks of daily checks.

#### 1. Scheduled runs were late or missing

GitHub Actions cron is best-effort. Observed start times compared with the schedule:

| Workflow | Scheduled (MT) | Actual start |
|---|---|---|
| Schedule Watcher | 2:00 PM | 35–55 min late |
| Sunday Reconciliation | 12:00 PM | 28–36 min late |
| Score Fallback | 12:00 PM | 61–108 min late |
| Score Poller (Finals, retreat 8:07 PM) | every 5 min from 8:07 PM | **none of the slots before 8:26 PM fired**; the import came from a manual `workflow_dispatch` at 8:26 PM. One stray scheduled run fired at 11:57 PM, after its window had been removed. |

A design that depends on a precise cron slot firing within minutes of a retreat cannot meet the responsiveness goal on GitHub Actions.

#### 2. Every show is re-imported every day

`pollScores.ts`, `fallback.ts` and `reconcile.ts` look up the stored hash by `sourceUrl`, but they call `src/import.ts` **without `--source-url`**. `season.json` therefore never stores a URL, every lookup misses, and every recap is treated as `new`. Each run re-imports the whole season and bumps `lastImportedUtc`, which produced a no-op data PR (and a Cloudflare deploy) every weekday — #142 through #162.

#### 3. Failures never reach anyone

`reportIssue.ts` exports `reportFailure()`, but nothing calls it. All three CLIs print the formatted issue body to the job log and continue. Validation failures and "scores not posted" timeouts are invisible unless someone reads the logs.

#### 4. The poller does not match recaps to retreats

- Any new or changed recap marks **every** pending retreat as imported, whichever show it belongs to.
- Once bug 2 is fixed, any *unchanged* older recap also marks every pending retreat as imported, which would stop polling before tonight's recap appears.
- The validation-failure path compares `retreat.date` (`"2026-04-04"`) with `entry.date.split(',')[0]` (`"April"`), which never matches.

#### 5. Scheduled workflows go dormant off-season

In a public repository, GitHub disables scheduled workflows after 60 days with no repository activity. `weekly-report.yml` is already in `disabled_inactivity`. The design relies on `season-lifecycle.yml` firing on January 25 after a quiet off-season, which this rule can prevent. The April 30, 2026 lifecycle run also failed (logs have expired; the likely cause is `gh workflow disable` erroring on the poller, which had already disabled itself), and the season workflows were disabled by hand.

#### 6. Docs and code disagree

| Doc says | Code does |
|---|---|
| Fallback re-checks the last 7 days; reconciliation re-checks this weekend | Both re-check every recap for the season. The two CLIs are near-identical copies. |
| Failures open a GitHub issue | Failures are only logged (finding 3). |
| Gate 6 runs the test suite and build | No pipeline workflow runs tests or the build. |
| Data is committed directly to `main` | Each workflow opens a PR and squash-merges it with `PIPELINE_PAT`. |
| `commit.ts` handles git operations | `commit.ts` is unused; the git steps are inline shell in four workflows. |

### Complexity being carried

- 5 workflow files, 4 of which repeat the same checkout / install / commit-PR-merge block.
- A workflow (`score-poller.yml`) whose `on.schedule` block is rewritten at runtime by two other processes, using marker comments and a three-entry cron split per retreat (`pollerCron.ts`, 173 lines plus 395 lines of tests).
- Committed runtime state (`data/poll-state.json`) that must be reset each season.
- A PAT that needs `actions: write` and `workflows: write` on top of `contents: write`.

---

## Goals

1. **Responsive:** new or changed scores are live within about 5 minutes of being posted on show nights.
2. **Cheap:** $0 while the repo is public; still reasonable if it ever goes private.
3. **Simple:** one workflow, one entry-point script, no self-modifying workflows, no committed runtime state.
4. **Correct and quiet:** commit only when data actually changes; open an issue when something needs a human.

## Non-goals

- Sub-minute latency. Two to three minutes is enough for this audience.
- A backend or always-on service (ruled out by `CLAUDE.md`). See [Alternatives](#alternatives-considered).

---

## Design

### Overview

```
score-sync.yml  (one workflow, static crons, months 2–4 only)
│
├─ Show-night triggers (Fri + Sat, 3 per day)
│    └─ sync.ts --session
│         ├─ No show today → one sync pass, exit
│         └─ Show today → wait for window, loop sync every 2–3 min, exit when done
│
├─ Daily trigger (every day)
│    └─ sync.ts           → one sync pass, exit
│
└─ Monthly keepalive (year-round)
     └─ re-enable this workflow via API so it is never disabled for inactivity
```

### Workflow: `.github/workflows/score-sync.yml`

```yaml
name: 'Pipeline: Score Sync'

on:
  schedule:
    # Show-night sessions, Fri + Sat, Feb–Apr. Off-the-hour minutes reduce
    # GitHub's top-of-hour scheduling delay.
    - cron: '47 11,15,18 * 2-4 5,6'
      timezone: America/Denver
    # Daily catch-up for late posts and corrections, Feb–Apr.
    - cron: '23 12 * 2-4 *'
      timezone: America/Denver
    # Keepalive, year-round: 1st of each month.
    - cron: '11 9 1 * *'
      timezone: America/Denver
  workflow_dispatch:
    inputs:
      mode:
        type: choice
        options: [once, session]
        default: once
      dry_run:
        type: boolean
        default: false
      now:
        description: 'Pretend the run starts at this ISO time (testing only)'
        type: string
        default: ''

concurrency:
  group: score-sync
  cancel-in-progress: false

jobs:
  sync:
    if: github.event.schedule != '11 9 1 * *'
    runs-on: ubuntu-latest
    timeout-minutes: 350
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@v5
        with:
          token: ${{ secrets.PIPELINE_PAT }}
      - uses: actions/setup-node@v5
        with: { node-version: '24', cache: npm }
      - run: npm ci
      - run: npx tsx src/pipeline/cli/sync.ts
        env:
          GH_TOKEN: ${{ secrets.PIPELINE_PAT }}
          PIPELINE_ISSUE_ASSIGNEE: ${{ secrets.PIPELINE_ISSUE_ASSIGNEE }}
          # Inputs go through env, not the command line, so free text in
          # `now` can never be interpreted by the shell.
          SYNC_SESSION: ${{ (github.event.schedule == '47 11,15,18 * 2-4 5,6' || inputs.mode == 'session') && '1' || '' }}
          SYNC_DRY_RUN: ${{ inputs.dry_run && '1' || '' }}
          SYNC_NOW: ${{ inputs.now }}

  keepalive:
    if: github.event.schedule == '11 9 1 * *'
    runs-on: ubuntu-latest
    permissions:
      actions: write
    steps:
      - run: gh api -X PUT "repos/$GITHUB_REPOSITORY/actions/workflows/score-sync.yml/enable"
        env:
          GH_TOKEN: ${{ github.token }}
```

Notes:

- **Season gating is the cron month field (`2-4`).** No lifecycle workflow, no enable/disable, no issue to remind anyone. To extend the season (e.g. a May makeup show), use `workflow_dispatch` or widen the month range.
- **`concurrency` with `cancel-in-progress: false`** means a later show-night trigger waits for a running session instead of overlapping it. GitHub keeps at most one pending run per group, so triggers can't pile up.
- **The keepalive job** calls the workflow-enable API on itself, which resets the 60-day inactivity timer without a commit. It uses `GITHUB_TOKEN` with `actions: write`, not the PAT.

### Script: `src/pipeline/cli/sync.ts`

One entry point replaces `pollScores.ts`, `fallback.ts`, `reconcile.ts` and `watchSchedule.ts`.

#### Sync pass (shared by every mode)

```
syncOnce(year):
  entries ← parseScorePage(fetch rmpa.org/scores) filtered to year
  season  ← read public/data/<year>/season.json
  changed ← []
  for entry in entries:
    html ← fetch entry.recapUrl          (on error: log, record, continue)
    hash ← hashContent(html)
    known ← season show with sourceUrl == entry.recapUrl
    if known and known.sourceHash == hash: continue        # unchanged, touch nothing
    show ← parseRecapHtml(html, year)
    result ← validateShowData(show, year, season)
    if not result.passed:
      reportFailure(...)  (deduplicated, see below); continue
    write data/scores/<year>/<YYYY-MM-DD>_<Event_Name>.html
    run import.ts <file> --year <year> --source-url <entry.recapUrl>
    changed.push(entry)
  if changed is not empty: publish(changed)
  return changed
```

Changes from today:

- **`--source-url` is always passed**, so the hash lookup works and unchanged shows are skipped (fixes finding 2).
- **Unchanged shows are not touched.** `lastImportedUtc` only changes when the data changes, so a quiet day produces no commit, PR or deploy.
- **Failures call `reportFailure()`** (fixes finding 3). Before filing, search open issues with the `score-pipeline` label for the same title, and skip if one exists, so a session that sees the same broken recap 60 times files one issue.
- **HTML filenames use the historical `YYYY-MM-DD_Event_Name.html` format.** Today the pipeline writes `april-4-2026_…`, which doesn't match `data/scores/` naming or `backfillHashes.ts`.

#### Session mode (`--session`, show nights)

```
session():
  today ← current date in America/Denver
  event ← today's event from rmpa.org/competitions (parseCompetitionsPage)
  if no event today:
    syncOnce(); exit

  retreats ← parseScheduleRetreats(event schedule), converted to UTC
  if retreats found:
    windowStart ← first retreat − 15 min
    windowEnd   ← final retreat + 3 h
  else:
    windowStart ← 4:00 PM MT; windowEnd ← 11:30 PM MT     # schedule missing or unparseable

  if windowStart > now + 3 h: syncOnce(); exit     # a later trigger will cover it
  if windowEnd < now: syncOnce(); exit             # window already over
  sleep until windowStart

  loop every 150 s until (now ≥ windowEnd) or (runtime ≥ 5 h 40 m):
    changed ← syncOnce()
    if a recap dated today was imported after the final retreat,
       now ≥ final retreat + 90 min, and nothing for today changed in 20 min:
      exit
    every 30 min: re-read the schedule; move windowEnd later if the retreat moved

  if windowEnd reached and no recap dated today was imported:
    reportFailure("Scores not posted within 3 hours of retreat")
```

- **Recaps are matched to tonight's show by date** (the `rmpa.org/scores` entry date versus today in America/Denver), not by "any recap changed" (fixes finding 4).
- **All state lives in memory for the session.** Long-lived state is `season.json` (URL plus hash per show), which is already committed with the data. `data/poll-state.json` goes away.
- **Split-retreat shows need no special case.** The partial recap is imported when it appears; the final recap is a hash change on the same URL and is re-imported.
- **Re-reading the schedule** replaces the Thursday/Friday/Saturday watcher runs for catching weather delays.

#### Trigger timing

Three show-night triggers (11:47 AM, 3:47 PM, 6:47 PM MT) cover the observed retreat range (12:45 PM Regional A to 8:07 PM finals), even if each fires up to an hour late:

- **Early Regional A retreat (12:45–1:45 PM):** the 11:47 trigger opens a session; the run limit ends it mid-evening, and the 3:47 or 6:47 trigger continues through the final retreat.
- **Typical show (final retreat 5–7 PM):** the 11:47 trigger syncs once and exits (window more than 3 h away); the 3:47 trigger sleeps until the window and polls through the evening.
- **Late finals (8:07 PM retreat):** the 6:47 trigger covers it, finishing by about 11:30 PM.

A session limits itself to 5 h 40 m, under GitHub's 6-hour job limit. `timeout-minutes: 350` is the hard stop.

### Publishing changes

`publish(changed)` moves the commit-PR-merge block, repeated in four workflows today, into TypeScript (replacing the unused `commit.ts`):

1. Create branch `chore/score-sync-<timestamp>`, stage `public/data/`, `data/scores/`, and `public/data/ensembles.json`.
2. Commit with the add/update message format from `AUTO_SCORE_PIPELINE.md` (event names, source URL, old → new hash).
3. Push, open the PR, `gh pr merge --squash --delete-branch` (as today).
4. `git checkout main && git pull --ff-only`, so the next loop iteration starts from the merged state.

Using `execFileSync` with argument arrays, as today, keeps third-party strings out of the shell.

`PIPELINE_PAT` then needs **`contents: write` and `pull-requests: write` only**. The `actions` and `workflows` permissions can be removed.

### Validation

Gates 1–5, 7 and 8 stay as they are in `validate.ts`. Gate 6 (tests and build) is dropped from the docs rather than added to the loop: Cloudflare Pages already builds every merge to `main`, and a full test run every 150 seconds would slow polling for no new safety.

---

## Cost

| | Runner time per season (est.) | Cost (public repo) | Cost if private |
|---|---|---|---|
| Show-night sessions (~10 nights × ~6 h) | ~3,600 min | $0 | Mostly covered by the free tier (2,000 min/month), spread over Feb–Apr |
| Non-show Fri/Sat triggers (~16 days × 3 × ~1 min) | ~50 min | $0 | negligible |
| Daily catch-up (~89 days × ~1 min) | ~90 min | $0 | negligible |
| Keepalive (12 × ~10 s, billed 1 min) | 12 min | $0 | negligible |
| **Total** | **~3,750 min** | **$0** | ~1,250 min/month in season |

The old design estimated ~330 billed minutes per season. The new one uses about 10× more runner time, all of it free while the repo is public. If the repo ever goes private, the poll interval and the window length are the two knobs to turn.

---

## What gets deleted

| Removed | Replaced by |
|---|---|
| `.github/workflows/schedule-watcher.yml` | session mode reads the schedule itself |
| `.github/workflows/score-poller.yml` | session mode |
| `.github/workflows/sunday-reconciliation.yml` | daily catch-up |
| `.github/workflows/score-fallback.yml` | daily catch-up |
| `.github/workflows/season-lifecycle.yml` | cron month field + keepalive |
| `src/pipeline/pollerCron.ts` + tests | — |
| `src/pipeline/pollState.ts` + tests, `data/poll-state.json` | in-memory session state; `season.json` |
| `src/pipeline/cli/pollScores.ts`, `fallback.ts`, `reconcile.ts`, `watchSchedule.ts` | `src/pipeline/cli/sync.ts` |
| `src/pipeline/commit.ts` (unused) | `src/pipeline/publish.ts` |

Kept: `scrapeScores.ts`, `scrapeSchedule.ts`, `contentHash.ts`, `validate.ts`, `reportIssue.ts`, `urlValidation.ts`, `import.ts`.

See [Testing plan](#testing-plan) for how the replacement is tested.

---

## Testing plan

The old pipeline could only be exercised on a real show night, and it was exercised on one. The new pipeline must be testable at any time of year, in seconds, against a full season. The plan has four layers: unit tests for the pure logic, a **season replay** that publishes a past season's recaps on a virtual clock, fault scenarios layered on that replay, and a short live check before the first real show night.

### Testability seams

`sync.ts` stays a thin CLI. The logic lives in a module, `src/pipeline/sync.ts` (the CLI is `src/pipeline/cli/sync.ts`), that takes its side effects as arguments:

```typescript
type SyncDeps = {
  clock: { now: () => Date; sleep: (ms: number) => Promise<void> }
  site: {
    fetchScoresPage: () => Promise<string>
    fetchRecap: (url: string) => Promise<string>
    fetchCompetitionsPage: () => Promise<string>
    fetchSchedule: (url: string) => Promise<string>
  }
  store: { readSeason: (year: number) => SeasonMetadata | null; importRecap: (html: string, url: string, year: number) => void }
  publisher: { publish: (changes: Array<ShowChange>) => Promise<void> }
  issues: { fileOnce: (failure: IssueFailure) => Promise<void> }
}

function runSyncOnce(deps: SyncDeps, year: number): Promise<SyncResult>
function runSession(deps: SyncDeps, options: SessionOptions): Promise<SessionReport>
```

Production passes real `fetch`, the real clock, `import.ts`, the git/`gh` publisher and `reportFailure`. Tests pass fakes. The CLI is the only file excluded from coverage; `src/pipeline/sync.ts` and the simulation code are covered.

Two flags make the real CLI rehearsable off-season:

- `--now <ISO time>` pretends the run starts at that time (the clock still advances normally from there).
- `--dry-run` runs everything except the publisher and the issue reporter, which print what they would do: the files changed, commit message, PR title, and issue title and body.

### Layer 1: unit tests (pure logic)

| Function | Cases |
|---|---|
| Session window | single retreat; split retreat (window opens at the early retreat); no retreats found (4:00–11:30 PM fallback); window more than 90 min away (exit); window already closed (single sync, exit); a late Friday retreat whose window crosses midnight; retreat dates either side of the DST change (Mar 8, 2026) |
| Recap-to-show matching | scores-page date formats (`March, 29 2025`, `April 4, 2026`); a recap dated yesterday is not tonight's; a recap seen after midnight still belongs to the previous day's event; **two recaps on one date** (2019 Prelims + Finals, 2022 live + virtual) — the session waits for the final-retreat recap, not just the first one |
| Change decision | known URL + same hash → skip; known URL + new hash → update; unknown URL → add; unknown URL whose date and venue match an existing show → update in place (Gate 5) |
| Session exit | final recap imported → cool-down → exit; a correction during the cool-down is imported; 5 h 40 m runtime cap ends the session even mid-cool-down |
| Issue dedupe | same title already open → no new issue; closed issue with the same title → new issue |

Existing tests for `scrapeScores`, `scrapeSchedule`, `contentHash` and `validate` stay. `integration.test.ts` is ported to call `runSyncOnce` with fakes; the cases that only exercise `pollState` or `pollerCron` are deleted along with those modules.

### Layer 2: season replay

The core of the plan. A Vitest suite (`src/pipeline/simulation/seasonReplay.test.ts`) replays the **2026 season** against the new pipeline on a virtual clock, from February 1 to April 30, in a few seconds. A second replay of **2025** covers Friday and back-to-back shows (see below).

2026 is the right source season because it has every case the pipeline must handle:

| Date (2026) | Event | Retreats (MT) | What it exercises |
|---|---|---|---|
| Sat Feb 14 | Show #1 | 5:28 PM | first show of the season; empty `season.json` |
| Sat Feb 21 | Show #2 | 5:18 PM | steady state |
| Sat Feb 28 | Show #3 | 1:45 PM (Regional A), 6:55 PM | **mid-day partial publication** |
| Sat Mar 7 | Show #4 | 6:49 PM | last show before DST (MST) |
| Sat Mar 14 | — | — | **off-week**: triggers fire, no show |
| Sat Mar 21 | Show #5 | 4:56 PM | first show after DST (MDT) |
| Sat Mar 28 | Prelims | 12:45 PM (Regional A), 7:16 PM | **mid-day partial**, then **State-week unpublish** |
| Sat Apr 4 | Finals | 8:07 PM | **republish** of the whole season plus Finals; latest retreat |

#### Second replay: 2025 (Friday and back-to-back shows)

Every 2026 show was on a Saturday. Other seasons were not:

| Season | Non-Saturday or back-to-back shows |
|---|---|
| 2019 | Prelims and Finals on the **same day** (Apr 6): two recaps, one date |
| 2021 | Show #1, Prelims and Finals on **Fridays** |
| 2022 | Virtual Finals on **Friday Apr 15**, live Finals on Saturday Apr 16; two recaps on the same date for Shows #2 and #4 |
| 2023 | Virtual Show #3 on **Friday Mar 17**, live Show #3 on Saturday Mar 18 |
| 2025 | Prelims on **Friday Mar 28**, Finals on **Saturday Mar 29** |

So the suite also replays **2025** from the committed `data/scores/2025/` files, which covers the riskiest pattern: a Friday show immediately followed by a Saturday show.

| Date (2025) | Event | Retreats (MT, synthetic) | What it exercises |
|---|---|---|---|
| Sat Feb 8 – Sat Mar 8 | Shows #1–#5 | 5:30 PM | five consecutive Saturdays; Show #5 is the last before DST (Mar 9) |
| Sat Mar 15 | — | — | off-week |
| Sat Mar 22 | Show #6 | 5:30 PM | first show after DST |
| **Fri Mar 28** | Prelims | 2:00 PM (Regional A), 9:30 PM | a **Friday** session; a final retreat late enough that the window (to 12:30 AM) **crosses midnight** |
| **Sat Mar 29** | Finals | 8:00 PM | a Saturday session the **day after** a session; Friday's late corrections still in flight |

2025 has no schedule pages in the repo, so the retreat times are synthetic. The 9:30 PM Prelims retreat is deliberately late to force the midnight crossing. There is no State-week unpublish in the 2025 replay (one day separates Prelims and Finals); the 2026 replay covers that.

Extra assertions for the 2025 replay:

- **Friday triggers fire sessions** and the Prelims recap is imported on Friday night.
- **Midnight crossing.** A recap posted at 12:10 AM Saturday is matched to Friday's Prelims (by the event date on the scores page, not the clock date), and the Friday session doesn't mistake it for Saturday's Finals.
- **Back-to-back sessions.** The Friday session ends before Saturday's 11:47 AM trigger, so the `concurrency` group never blocks Saturday's session. A Prelims correction posted Saturday afternoon is imported by Saturday's session or the daily catch-up, and the Finals import is unaffected.

#### Simulated source site

`SimulatedSite` implements `site` from a timeline. At any virtual time it serves:

- **`rmpa.org/scores`:** an HTML page, built in the same `<ul>` structure the real page uses, listing the recap links that are "published" at that moment.
- **Recap URLs:** the recap HTML published at that moment for that URL. Each show gets a stable fake CompetitionSuite URL (`https://recaps.competitionsuite.com/sim-<show-id>.htm`) so the same URL can carry partial, full and corrected content over time. Unpublished URLs return 404.
- **`rmpa.org/competitions` and schedule pages:** built from the dates and retreat times above, published 10 days before each show.

The recap content comes from the committed `data/scores/2026/*.html` files. Three variants are derived from each file at test time:

| Variant | How it's made | Used for |
|---|---|---|
| **Final** | the committed file, unchanged | full results |
| **Partial** | the committed file with every division removed except Regional A (divisions are delimited by `header-division-name` headings) | mid-day publication on Show #3 and Prelims |
| **Corrected** | the committed file with one ensemble's location text changed | a correction: new hash, valid data, small diff |

#### Publication timeline

| Virtual time | Change to the site |
|---|---|
| Show date − 10 days, 9:00 AM | schedule page published |
| Early retreat + 25 min (split shows) | recap URL appears on the scores page with **Partial** content |
| Final retreat + 35 min | recap content becomes **Final** (same URL) |
| Final retreat + 50 min | Show #2 and Show #5 only: content becomes **Corrected**, inside the cool-down |
| Next day, 10:00 AM | Show #4 only: content becomes **Corrected**, after the session has ended (daily catch-up must find it) |
| Prelims final retreat + 3 days | **State-week unpublish**: every 2026 link removed from the scores page; recap URLs return 404 |
| Finals retreat + 45 min | **Republish**: all 2026 links back (Shows #1–#5, Prelims), plus Finals with **Final** content |

#### Simulated scheduler

A `SimulatedScheduler` fires the workflow's cron entries (the three show-night triggers and the daily catch-up, read from `score-sync.yml` so the test breaks if they drift) and applies GitHub's behaviour:

- each trigger starts after a **seeded random delay of 0–60 minutes**;
- one seeded show-night trigger per run is **dropped entirely**;
- the `concurrency` group is honoured: a trigger that fires while a session runs waits, and only the newest pending trigger is kept.

The suite runs with a fixed list of seeds (e.g. 10) so a failure is reproducible, plus one seed with zero delay and no drops as the baseline.

Fake `publisher` and `issues` record every commit and issue in memory. `store` imports into a temporary directory seeded with an empty 2026 `season.json`.

#### Invariants checked after every simulated sync pass

1. **Never deletes.** The set of show IDs in `season.json` only grows, and no show JSON file disappears, including through State week.
2. **Partial publication is safe.** After the partial import, the show JSON contains only the Regional A classes and passes validation. After the final import, it has every class, and no class from the partial is missing.
3. **Depublication is a no-op.** From the unpublish until the republish there are no commits, no issues, and no fetch errors reported as failures.
4. **Republish is cheap.** After the republish, only Finals is added. Unchanged shows produce no commits and no `lastImportedUtc` changes.
5. **Quiet when nothing changes.** The number of commits equals the number of content changes in the timeline (first publish, partial → final, each correction). Off-week and non-show triggers produce zero commits.
6. **Session limits.** No session runs longer than 5 h 40 m. Each show-night session ends within cool-down + one poll interval after its final recap is imported, or at the window end.

#### Assertions at the end of the run

- **Final data matches a clean import.** Every show JSON and the 2026 `season.json` (ignoring `lastImportedUtc` and with the fake URLs) is identical to importing each final recap once with `import.ts`. Show #2, #4 and #5 match the **Corrected** variant.
- **Latency.** With the baseline seed, every publication inside a session window is imported within **one poll interval (150 s) plus one pass**. With delayed seeds, it is imported within the same bound once a session is running, and the report shows the worst case.
- **Catch-up.** The Show #4 next-day correction is imported by the daily catch-up the same day.
- **Issues.** The baseline run files **zero** issues.

### Layer 3: fault scenarios

Each scenario reuses the 2026 replay with one change to the timeline or the fakes, and asserts a specific outcome.

| Scenario | Change | Expected |
|---|---|---|
| Scores never posted | Show #2's recap is never published | exactly **one** "scores not posted" issue at window end; nothing else affected |
| Broken recap | Show #4's first publication is a truncated file that fails validation, replaced by the Final 20 min later | one validation issue (not one per poll); the Final is imported when it appears |
| Link before content | Show #5's link appears 10 min before the recap URL stops returning 404 | fetch errors are logged and retried; no issue; import when content appears |
| Retreat delayed | Show #3's schedule moves its final retreat 90 min later at 3:00 PM on the day | session re-reads the schedule and extends its window; final recap still imported |
| No schedule | Show #1 has no schedule link | fallback window (4:00–11:30 PM) is used; import still happens |
| Partial only | Prelims' Final never replaces the Partial | partial data stays published; one "scores not posted" issue for the final retreat |
| Site down | `rmpa.org/scores` returns 503 for 30 min after the Show #5 retreat | passes fail softly and retry; import happens when the site recovers; no issue |
| Publish fails | the fake publisher throws once on the Show #1 import | the change is retried on the next pass; no duplicate commit |
| URL change | Prelims republishes under a new URL after State week | Gate 5 matches date and venue; existing show updated, no duplicate |
| All triggers late | every show-night trigger delayed 60 min | all shows still imported; worst-case latency reported |
| Two recaps, one date | 2026 Finals also publishes a second recap (a "virtual" event) on Apr 4, 25 min before the live one | both imported as separate shows; the session keeps polling until the live Finals recap appears |
| Same-day Prelims + Finals | 2025 Prelims moved to Saturday Mar 29 at 1:00 PM, Finals at 8:00 PM (the 2019 pattern) | one session covers both; Prelims is imported mid-afternoon and does not end the session |

### Layer 4: live checks

The replay proves the logic; these confirm the real network, `gh` and workflow wiring.

1. **Off-season dry runs, before merging the workflow.** Run the CLI locally and from `workflow_dispatch`:
   - `sync.ts --dry-run`: real `rmpa.org/scores`; with `sourceUrl` backfilled, expect "no changes".
   - `sync.ts --session --dry-run --now 2026-03-28T11:47:00-06:00`: real competitions page if it still lists 2026; otherwise this exercises the "no event" path.
2. **Publish path.** One `workflow_dispatch` in `once` mode, with a deliberately stale hash for one 2026 show in `season.json`, so the run re-imports it and goes through branch → PR → merge → pull for real. The resulting PR should contain only the expected files.
3. **First 2027 weekend.** On the first Friday or Saturday of the 2027 season, run `mode: session` with `--dry-run` by hand before the first scheduled session, and read the log: event found, retreat times parsed, window computed.

### CI

Layers 1–3 run in `npm test` and the coverage workflow. The season replay must stay fast (target under 10 seconds) so it runs on every PR; the virtual clock makes this possible because `sleep` returns immediately after advancing time.

---

## Implementation notes

What the code does where it differs from, or adds to, the sections above.

- **Modules:** `cli/sync.ts` (entry point and real fetch/publish wiring), `sync.ts` (sync pass and session loop, all I/O injected), `session.ts` (window and done rules), `time.ts` (America/Denver conversions), `store.ts` (disk store), `importShow.ts` (import logic shared with `src/import.ts`), `publish.ts` (git + `gh`), `commitMessage.ts`. The simulation lives in `src/pipeline/simulation/`.
- **Early exit is 3 hours, not 90 minutes,** and every early exit still runs one sync pass. Show-night triggers are 3–4 hours apart, so a 90-minute threshold left gaps; the extra pass catches corrections to earlier shows, such as Friday Prelims fixed on Saturday afternoon (found by the 2025 replay).
- **Done rule:** a recap with tonight's date imported after the final retreat, at least 90 minutes past the final retreat, and 20 minutes with no change to tonight's shows. The 90-minute settle keeps the session alive for a second same-date recap (virtual plus live, or Prelims plus Finals on one day).
- **Shows are keyed by the parsed show id,** not by URL. A recap whose hash is already known but whose URL is new only records the URL (`source-url` change, no re-import). This also backfills 2026 URLs on the first live pass, so migration step 1 was not needed.
- **Recent scope:** during a session only recaps dated from 7 days before to 1 day after the event are re-fetched, plus any URL not yet seen. The daily catch-up and manual runs fetch everything.
- **Shrink guard:** a recap with fewer classes than the stored show is not imported; a "Recap lost classes" issue is filed instead.
- **Validation changes:** Gate 1 rejects a recap with no classes. Gate 5 (duplicate date) is now a warning, because two shows on one date are legitimate.
- **Publish failures** leave the import in place; the next pass publishes it. A single run (not a session) fails if it ends with unpublished changes.
- **Issues** are deduplicated against open `score-pipeline` issues by title (`reportFailureOnce`).
- **RMPA's site moved to Wix (2026).** The competitions list is now `www.rmpa.org/competition`; `parseCompetitionsPage` reads both layouts. Only entries with a Schedule button count as RMPA shows (the WGI regional listed alongside has none). A page that lists no events for the season is treated as unreadable, so the session falls back rather than skipping the night. As of December 2026 the Schedule buttons have no links and the new scores page lists no recaps, so the scores-page parser is unverified against the new site until the first 2027 recap is posted.

## Migration

1. ~~**Backfill `sourceUrl`**~~ Not needed (see Implementation notes).
   Original step: **Backfill `sourceUrl`** into `public/data/2026/season.json` (extend `backfillHashes.ts` to match `rmpa.org/scores` entries by date). Without it, the first sync re-imports every 2026 show once — harmless, but noisy.
2. **Land `sync.ts`, `publish.ts` and `score-sync.yml`** in one PR, with the unit tests, both season replays and the fault scenarios from the [Testing plan](#testing-plan) passing. Then run the Layer 4 live checks.
3. **Delete the old workflows and modules** in the same PR, or a follow-up once a dispatch run has passed.
4. **Update docs:** rewrite `AUTO_SCORE_PIPELINE.md` to describe this design (or replace it with this file), update `src/pipeline/README.md` and `docs/ARCHITECTURE.md`.
Steps 2–4 are done. Step 5 and the Layer 4 live checks remain.

5. **Narrow `PIPELINE_PAT`** to `contents` and `pull-requests` (manual step for the repo owner).

The first real test is the first show night of the 2027 season. A dry run on a February 2027 Friday with `mode: session` would exercise the schedule parsing before then.

---

## Alternatives considered

### Keep dynamic cron, fix the bugs

Fixes findings 2–4 but not finding 1: the polling slots still depend on GitHub firing a cron within minutes, which didn't happen on the one night it was tested. Keeps all of the self-modifying workflow machinery.

### Static frequent cron (`*/5` on show nights), one short run each

Simpler than today and still free, but each run is subject to the same scheduling delays and drops. A long-running session needs only one trigger to land, and late triggers are harmless.

### External scheduler (Cloudflare Worker cron)

The site already deploys on Cloudflare. A Worker cron fires to the minute, could fetch `rmpa.org/scores` every 2 minutes, and send a `repository_dispatch` only when the page changes. This gives the best latency and the fewest GitHub runs, but adds a second platform, a GitHub token stored in Cloudflare, and code that lives outside this repo's test and deploy flow. It moves toward the backend that `CLAUDE.md` rules out. Worth revisiting only if 2–3 minutes isn't fast enough.

---

## Open questions

| Question | Proposal |
|---|---|
| Is a 150-second poll of `rmpa.org/scores` acceptable to RMPA? | Fetch one page per poll with a descriptive User-Agent, and only fetch recap pages for entries dated within the last 7 days during sessions. |
| Should sessions also run on Thursdays or Sundays? | No shows on those days in 2015–2026. Friday shows did happen (2021, 2022, 2023, 2025) and are covered by the Friday triggers. The daily catch-up covers any outlier. |
| Should data still go through PR + auto-merge? | Yes, for now. A ruleset bypass for a GitHub App would allow direct pushes, but the PR trail is useful and costs about 20 seconds per import. |
