# Score Sync — Operator Guide

One workflow, `score-sync.yml`, finds new and corrected RMPA recaps on `rmpa.org/scores`, validates them, imports them, and merges the data to `main` through an auto-merged PR. Cloudflare Pages then deploys it.

For the design and its rationale, see [`docs/designs/SCORE_SYNC_REDESIGN.md`](../../docs/designs/SCORE_SYNC_REDESIGN.md). The earlier multi-workflow pipeline is described in [`AUTO_SCORE_PIPELINE.md`](../../docs/designs/AUTO_SCORE_PIPELINE.md) for history only.

---

## Season checklist

There is nothing to switch on or off. The workflow's crons only fire February–April, and a monthly keepalive stops GitHub from disabling it during the off-season.

- **Before the season:** check that `rmpa.org/competition` lists the new season's events. Optionally run a dry run (below) on the first show weekend.
- **After RMPA posts the first recap:** check that `rmpa.org/scores` still links CompetitionSuite recaps. RMPA moved its site to Wix in 2026, and the new scores page had no recaps yet in December 2026, so the scores-page parser (`scrapeScores.ts`) has not been checked against it. If the first show night files a "Scores not posted" issue while scores are visible on the site, this is the likely cause.
- **After the season:** review and close any open `score-pipeline` issues.
- A new season's `public/data/<year>/season.json` is created automatically by the first import.

### Required secrets

| Secret | Used for |
|---|---|
| `PIPELINE_PAT` | Checkout, pushing the data branch, creating and merging the PR, filing issues. A fine-grained token scoped to this repository with **`contents: write`**, **`pull-requests: write`** and **`issues: write`**. The `actions` and `workflows` permissions the old pipeline needed are no longer required. |
| `PIPELINE_ISSUE_ASSIGNEE` | Optional. GitHub login to assign pipeline issues to. |

The keepalive job uses the built-in `GITHUB_TOKEN`.

---

## How it works

### Triggers

All crons are in `America/Denver` time, so DST needs no handling.

| Trigger | Cron | What runs |
|---|---|---|
| Show night | `47 11,15,18 * 2-4 5,6` — 11:47 AM, 3:47 PM, 6:47 PM, Fri + Sat, Feb–Apr | `sync.ts --session` |
| Daily catch-up | `23 12 * 2-4 *` — 12:23 PM daily, Feb–Apr | `sync.ts` (one pass) |
| Keepalive | `11 9 1 * *` — 9:11 AM on the 1st of each month | re-enables the workflow via the API |
| Manual | Actions → Score Sync → Run workflow | `mode` (`once` / `session`), `dry_run`, `now` |

Runs share the concurrency group `score-sync` and queue rather than cancel, so two runs never write at once.

### Sync pass

1. Fetch `rmpa.org/scores` and list this season's recaps.
2. Fetch each recap and hash it. If the hash matches the stored `sourceHash`, skip it.
3. Parse and validate. On failure, file an issue (once per title while it stays open) and move on.
4. If the recap has fewer classes than the stored show, don't import it; file a "Recap lost classes" issue.
5. Otherwise save the HTML to `data/scores/<year>/YYYY-MM-DD_Event_Name.html` and import it.
6. If anything changed, publish: branch `chore/score-sync-<timestamp>` → PR → squash merge.

A quiet day produces no commit. A recap that disappears from `rmpa.org/scores` (as during State week) is never treated as a deletion.

### Show-night session

1. Read today's event from `rmpa.org/competition` and its retreat times from the linked CompetitionSuite schedule. No event → one pass, exit. If the page can't be read, or lists no events for the season (a layout change), assume there may be a show and use the fallback window.
2. Window = first retreat − 15 min to final retreat + 3 h. If there's no CompetitionSuite schedule link (as on the Wix page so far), 4:00–11:30 PM.
3. If the window opens more than 3 h from now, run one pass and exit; a later trigger covers it.
4. Otherwise wait for the window, then run a pass every 150 seconds. Re-read the schedule every 30 minutes to follow delays.
5. Exit once tonight's final scores are in, at least 90 minutes have passed since the final retreat, and nothing changed for 20 minutes.
6. If the window ends without final scores, file a "Scores not posted" issue.

Sessions stop themselves after 5 h 40 m (GitHub's job limit is 6 h). Mid-day partial results are imported when they appear and replaced when the full recap is posted at the same URL.

### Key files

| File | Purpose |
|---|---|
| `.github/workflows/score-sync.yml` | The only pipeline workflow |
| `public/data/<year>/season.json` | Show list with `sourceUrl` and `sourceHash` per show — the only pipeline state |
| `public/data/<year>/<show-id>.json` | Per-show score data |
| `data/scores/<year>/*.html` | Archived source HTML |

---

## Dry runs and manual runs

**Actions → Score Sync → Run workflow:**

- `mode: once`, `dry_run: true` — one pass against the live sites; prints what would be imported, committed and filed, and changes nothing.
- `mode: session`, `dry_run: true`, `now: 2027-02-13T15:47:00-07:00` — runs a session as if it were that time (useful on a real show day to check schedule parsing).

Locally:

```bash
npx tsx src/pipeline/cli/sync.ts --dry-run
npx tsx src/pipeline/cli/sync.ts --session --dry-run --now 2027-02-13T15:47:00-07:00
```

---

## Troubleshooting

### "Validation failure" issue

The issue lists the gate and the errors. Common causes: a new class that doesn't match the caption structure (check the era definition), unexpected ensemble name characters, or caption totals that don't add up. Fix the cause, or import by hand (below). Close the issue so a recurrence files a new one.

### "Scores not posted" issue

No final recap for tonight's show within 3 hours of the final retreat. Check `rmpa.org/scores`: the show may have been delayed or cancelled, or results posted late. The daily catch-up imports late results automatically.

### "Recap lost classes" issue

A recap now has fewer classes than the stored show, which usually means a partially re-posted recap. The stored data is kept. Once the full recap is back, the next pass imports it; close the issue.

### Scores were posted but not picked up

1. Open the workflow run for that evening. The log prints the session window, each pass, and why the session ended.
2. Run the workflow manually with `mode: once`.

### Manual import

```bash
curl -o "data/scores/<year>/<YYYY-MM-DD_Event_Name>.html" "<recap-url>"
npx tsx src/import.ts "data/scores/<year>/<YYYY-MM-DD_Event_Name>.html" --year <year> --source-url "<recap-url>"
```

Passing `--source-url` lets the sync recognise the show later instead of importing it again.

---

## Code

```
src/pipeline/
├── sync.ts            # Sync pass + session loop (all I/O injected)
├── session.ts         # Session window, early exit and done rules
├── time.ts            # America/Denver date and time helpers
├── store.ts           # Reads season.json, writes recap HTML + imports
├── importShow.ts      # Import logic shared with src/import.ts
├── publish.ts         # git + gh publisher (branch → PR → merge)
├── commitMessage.ts   # Commit/PR title and body
├── scrapeScores.ts    # Parse rmpa.org/scores
├── scrapeSchedule.ts  # Parse rmpa.org/competitions + schedules
├── contentHash.ts     # SHA-256 change detection
├── validate.ts        # Validation gates
├── reportIssue.ts     # GitHub issue filing (deduplicated)
├── simulation/        # Virtual clock, simulated sites, season replays, fault scenarios
└── cli/
    ├── sync.ts            # Workflow entry point
    └── backfillHashes.ts  # One-time hash backfill (historical)
```

The season replays (`simulation/seasonReplay2026.test.ts`, `seasonReplay2025.test.ts`) and fault scenarios (`simulation/faults.test.ts`) run the real sync code against past seasons published on a virtual timeline, in a few seconds, as part of `npm test`.
