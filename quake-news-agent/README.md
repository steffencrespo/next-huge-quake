# quake-news-agent

An [Output.ai](https://docs.output.ai/) workflow that turns USGS earthquake data into a validated English news draft. It produces a short article and a 15–30 second narration script for a future video.

This is milestone M1. Video generation, uploads, scheduling and deployment are not part of it.

## How it works

The workflow `quake_news` (`src/workflows/quake_news/`) runs these steps:

```
fetch_earthquake ──► write_news_draft ──► fact_check_draft ──► review_news_draft
   (USGS API)          (LLM, prompt         (deterministic,       (LLM-as-judge,
                        news_draft@v1)        hard gate)            advisory)
                             ▲                                          │
                             └──────── one retry with feedback ◄────────┘
```

1. **`fetch_earthquake`** queries the [USGS FDSN event service](https://earthquake.usgs.gov/fdsnws/event/1/), either by `eventId` or for the strongest earthquake ≥ `minMagnitude` in the last `days`. It normalizes the response into `QuakeFacts`. Missing optional USGS fields (depth, PAGER alert, tsunami flag, felt reports, review status, last update) become `null`.
2. **`write_news_draft`** has Claude write a headline, a dek, a 100–150 word article and a 40–80 word narration script. Claude is instructed to use only the USGS facts.
3. **`fact_check_draft`** checks the draft against the facts with deterministic code (rules below).
4. **`review_news_draft`** is an LLM-as-judge editorial review (`draft_review@v2`). The judge answers each criterion separately:
   - **Blocking:** `english`, `tone`, `grounding`, `pager`, `dyfi`.
   - **Advisory:** `structure`, `narration`.

   It lists every problem as a prioritised feedback item. The verdict is then derived in code (`consolidateReview` in `validation.ts`): the review passes only if the judge approved, **every blocking criterion was assessed and is true**, and no feedback item is `high` or `critical`. A missing criterion, or a feedback item with no priority, counts as blocking. Advisory findings are kept as suggestions and never block. A failed review sends its findings and its reasoning to the revision.

   Why: in live Run A (2026-11-29) the v1 judge returned `value: true` with an empty feedback list while its own reasoning described an inaccuracy. `grounding` treats a place name that is not in the USGS location (for example an unstated region or peninsula) as unsupported; rewording the location itself is fine.
5. If either check fails, the draft is regenerated once with the combined feedback (2 attempts at most).

`validation.passed` is `factCheck.passed && review.passed`. A passing LLM review can never override a deterministic failure.

## Results

The workflow returns one of two shapes:

```jsonc
// An earthquake was found
{
  "status": "draft",
  "facts": { "id": "us6000m0xl", "magnitude": 7.5, "place": "...", "timeUtc": "...", "status": "reviewed", "updatedUtc": "...", ... },
  "draft": { "headline": "...", "dek": "...", "article": "...", "narration": "..." },
  "validation": {
    "passed": true,
    "factCheck": { "passed": true, "contradictions": [], "unsupportedClaims": [], "missing": [], "shapeIssues": [], "wordCounts": { ... } },
    "review": { "passed": true, "confidence": 0.9, "reasoning": "...", "blocking": [], "advisory": [], "feedback": [] }
  },
  "attempts": [ { "attempt": 1, "passed": true, "factCheckPassed": true, "reviewPassed": true } ]
}

// No earthquake matched: a normal result, not an execution failure
{ "status": "no_candidate", "criteria": { "minMagnitude": 9.5, "startTimeUtc": "...", ... }, "reason": "..." }
```

Errors are reserved for real failures. HTTP 5xx and network errors are retried by Temporal. Malformed USGS payloads fail with a non-retryable `ValidationError`. An unknown `eventId` (USGS 404) returns `no_candidate`.

## Fact-check rules

These live in `validation.ts`. They check the headline, dek, article and narration.

| Category | Examples |
| --- | --- |
| **Contradictions** (a stated value conflicts with USGS) | Wrong magnitude (±0.05); wrong depth (±1 km; miles are converted); a date more than ±1 day from the UTC origin date (the USGS last-updated date is also accepted); a wrong weekday; a wrong `HH:MM UTC` time; a wrong PAGER color; a qualifier on the exact felt-report count ("nearly 1,911") |
| **Unsupported claims** (not in the USGS data) | Deaths, injuries, damage, losses, evacuations or rescues outside a PAGER sentence; PAGER impact stated as an outcome instead of a model estimate, or as both casualties and damage (the level reflects estimated fatalities *or* economic losses, whichever is higher); the felt count presented as people (it counts submitted reports); aftershock forecasts; claims that a tsunami or tsunami warning occurred; any tsunami mention when the USGS flag is not set; any number that can't be traced to a fact |
| **Missing** | Magnitude and location in both the article and the narration; the date and USGS attribution in the article; a "preliminary" caveat when the USGS status is not `reviewed` |
| **Shape** | Article 90–165 words (target 100–150); narration 40–80 words; headline ≤ 100 characters; dek ≤ 200 characters; narration contains no URLs or markup; text reads as English |

Equivalent formats are accepted:

- magnitude: `M7.5`, `magnitude 7.5`, `7.5-magnitude`
- dates: `Jan. 1`, `1 January 2024`, `2024-01-01`
- distance and depth: `10 km`, `10 kilometers`, `6 miles`
- place names: any case, with or without accents

Distances such as `35 km NE of Wajima` are not treated as depth.

## Setup

Prerequisites: Node.js ≥ 24.15 and Docker Desktop.

```bash
npm install
```

Set your Anthropic API key in one of two ways:

- Edit `.env`, which is git-ignored, and replace the `ANTHROPIC_API_KEY=credential:anthropic.api_key` line with `ANTHROPIC_API_KEY=<your key>`.
- Or keep that line and store the key in the encrypted credentials file with `npx output credentials edit`, under `anthropic.api_key`. `config/credentials.key` is git-ignored.

## Commands

```bash
npm test                     # unit tests (no network, no LLM calls)
npm run typecheck            # type-check sources and tests
npm run output:worker:build  # compile to dist/
npm run output:worker:check  # bundle-check the workflow for Temporal
npm run output:dev           # start local Temporal, Redis, Postgres, API, worker and UI
```

With the dev stack running:

```bash
npx output workflow run quake_news by_event_id         # 2024 Noto Peninsula, Japan (us6000m0xl)
npx output workflow run quake_news latest_significant  # strongest M5.5+ in the last 7 days
npx output workflow run quake_news no_candidate        # M9.5+ in the last day → no_candidate
npx output workflow debug <workflow-id>                # Temporal history as one JSON document (pipe to jq); LLM/HTTP detail and cost: npx output workflow cost <workflow-id>
```

### `quake_video` (M2.4d): event to rendered video

`quake_video` runs `quake_news` as a child workflow and, only if its validation passed, builds the video with the `video/` CLIs: spec, ElevenLabs narration with captions (one attempt; existing audio for the same text is reused), missing terrain tiles, and the MP4 with its credits. It stops with the video ready for human approval and publishes nothing. A failed validation, a deleted event or no candidate stops before any video stage.

Rendering needs the host (Chrome/GPU, `video/` files and `video/.env.local`), so the worker runs on the host and only the supporting services run in Docker:

```bash
C=node_modules/@outputai/cli/dist/assets/docker/docker-compose-dev.yml
docker compose -f $C --project-directory . --env-file .env up -d redis postgresql temporal temporal-ui
docker compose -f $C --project-directory . --env-file .env up -d --no-deps api
npm run output:worker:host    # worker on the host, one activity at a time (renders are serial)
```

Run it (this spends Anthropic and ElevenLabs credits). Use the deterministic workflow ID `quake_video-<eventId>`: Temporal rejects a second start while that run is in progress. A repeat after it finishes starts a new run, which asks Anthropic again but reuses the existing narration (no second ElevenLabs charge). A later USGS update to the same event needs a new video version and a new ID:

```bash
curl -s localhost:3001/workflow/start -H 'content-type: application/json' -d '{
  "workflowName": "quake_video", "workflowId": "quake_video-us6000u18k",
  "input": { "eventId": "us6000u18k", "asOfUtc": "2026-10-18T18:00:00.000Z" } }'
npx output workflow result quake_video-us6000u18k
npx output workflow run quake_video no_candidate   # free check: M9.5+ in the last day
```

The result has the event ID, `status` (`ready_for_approval`, `no_candidate`, `rejected` or `failed`), the output paths under `video/out/`, the validated text for the editor, and per-stage durations. `VIDEO_DIR` overrides the location of `video/` (default: the `video/` folder next to `quake-news-agent/`).

Status of `quake_video`: one fully real, unattended run has succeeded (Pakistan M5.7, `us6000u2y1`): real Anthropic, one ElevenLabs request, real terrain preparation and a real render, entirely through Temporal, ending `ready_for_approval` in about 4.3 minutes. Earlier Temporal checks of the rejection path, the single TTS attempt and serial execution used mocked Anthropic and stubbed video scripts. One successful run is not a track record: failure paths with real services (for example a narration over the length limit) have not been exercised.

### Manual operation (no always-on monitor)

For now nothing runs in the background: discovery and production are started by hand, once or twice a day, and the services are stopped when you finish. The continuous `quake_monitor` below stays in the repository for later hosting.

```bash
# 1. Discover (free: one USGS request; needs no Docker, Temporal or worker)
npm run discover                 # last 48 h; add  -- --hours 168  for a wider look
```
It lists M5.5+ earthquakes ranked by USGS significance with the monitor's own eligibility rules (M6.0+, or M5.5-5.9 with PAGER yellow or worse or significance >= 600; at least 2 minutes old; thresholds are the `MONITOR_*` settings). Events that already have a video (a package under `video/out/packages/` or a monitor record, matched by ID and aliases) are shown as `produced` and never recommended. The best few (at most `MONITOR_MAX_STARTS_PER_DAY`, default 2) are marked `SHORTLIST`. That number is only the shortlist size: it is a suggestion, not a spending cap, and nothing counts or enforces it. It starts nothing.

```bash
# 2. Approve a candidate yourself, then bring up the services (Docker Desktop must be open)
npm run session -- start         # Temporal, Postgres, Redis, UI and API in Docker
npm run session -- worker        # in its own terminal; Ctrl-C stops it; refuses a second worker

# 3. Produce the approved event (SPENDS: Anthropic requests and one ElevenLabs request; about 4-5 minutes)
npm run session -- produce us6000xxxx
npm run session -- result us6000xxxx    # paths, stage durations and the validated text; nothing is published

# 4. When finished
npm run session -- stop          # stops the worker and this project's Docker services (data is kept)
```
`produce` is the only step that spends money, and it only runs when you type it: there is no daily quota, so the discipline is yours. Before any paid work it makes a free check and refuses (spending nothing) if the event, under its own ID **or any alias USGS lists for it**, already has a video package, was started or finished by the monitor (`state/monitor.json`), or already has a `quake_video-<id>` workflow in Temporal; it also refuses when USGS or Temporal cannot be checked. You can run the check alone with `npm run discover -- --check <eventId>`. It then runs the existing `quake_video` workflow with the workflow ID `quake_video-<eventId>`. Review the video, then upload it by hand, with `credits.txt` and the production-technology credit in the description. `npm run session -- status` shows the services and the worker.

### `quake_monitor` (M5): automatic discovery

A long-lived workflow polls USGS every 5 minutes for M5.5+ earthquakes and, when enabled, starts `quake_video` for the best eligible new event. It never publishes. **It is a dry run by default** (`MONITOR_DRY_RUN` is on unless set to exactly `false`): it records what it would start and starts nothing.

Selection (all thresholds are `MONITOR_*` settings, see `.env.example`):
- eligible: M6.0 or more, or M5.5-5.9 with PAGER yellow/orange/red or USGS significance >= 600; origin between 2 minutes and 12 hours ago; preliminary data is accepted (M1 labels it and still validates the text);
- the best event of a poll is the one with the highest USGS significance, then magnitude;
- an event that is not eligible yet (no PAGER, too young) is re-evaluated at every poll while no workflow has started for it;
- once a workflow has started for an event, it is never started again automatically, whatever USGS updates, and a failed workflow is not restarted;
- on the very first poll, events older than 30 minutes are recorded as baseline and never started (no backlog);
- at most `MONITOR_MAX_STARTS_PER_DAY` (default 2) starts per UTC day and one `quake_video` at a time (the worker also runs one activity at a time, so renders never overlap).

State is `state/monitor.json` (git-ignored, atomic writes, a corrupt file stops the poll instead of being replaced). Each event is `observed`, `baseline`, `would_start`, `starting`, `started`, `ready_for_approval`, `rejected`, `no_candidate` or `failed`. A start is written to the state file before the workflow is started, and an unclear start response is checked against Temporal before anything is retried. Dry-run observations (`would_start`) stay startable when real mode is switched on.

```bash
# start (with the host worker running, see above); stop with terminate
curl -s localhost:3001/workflow/start -H 'content-type: application/json' \
  -d '{"workflowName":"quake_monitor","workflowId":"quake_monitor","input":{}}'
npx output workflow terminate quake_monitor
cat state/monitor.json        # what was seen, selected, started and the outcomes
```

Polling pauses while a video renders, because the worker runs one activity at a time. Paid autonomous operation has **not** been enabled: the monitor is a dry run until it is explicitly switched on with `MONITOR_DRY_RUN=false`, ideally after watching dry-run output on real data.

Traces: `npm run output:worker:host` (and so `session.sh worker`) runs with `OUTPUT_TRACE_LOCAL_ON=true` and `OUTPUT_TRACE_HTTP_VERBOSE=false`. Each run writes `logs/runs/<workflow>/<timestamp>_<id>.json`: prompts, responses, token usage and cost per LLM call, with no HTTP headers or bodies. `logs/` is git-ignored. Cost of a run, computed locally from its trace with Output's bundled prices:
```bash
npx output workflow cost <workflowId> logs/runs/quake_video/<trace file>.json --verbose
```
`config/costs.yml` must stay a valid YAML document (it ends with `models: {}` and `services: {}`). A comments-only file makes `output workflow cost` fail with "expected a document, but the input is empty". The Temporal UI is at http://localhost:8080.

## Tests

All tests run offline:

- USGS responses come from real API responses saved in `src/workflows/quake_news/__fixtures__/`. There is one single-event response, one search result, one empty search, and a variant with optional fields removed.
- HTTP is mocked through `@outputai/core/http`.
- The workflow test mocks the steps and the evaluator. It checks that a passing LLM review cannot rescue a failed fact check, and that exactly one retry happens.
- `src/e2e/mock_e2e.spec.ts` and `src/hooks/mock_llm.spec.ts` cover the mock E2E guards, the scripted model's routing, and the fixtures against the real fact check. They also run the real prompt files through Output's `generateText` into the mock provider.

## `journal_update`: evidence-based journal entries

Proposes one entry for `docs/EXPERIMENT_JOURNAL.md` from local evidence folders under `docs/evidence/`, and writes it only after a human approves the diff. In Claude Code, the `journal-update` skill (`.claude/skills/journal-update/`) runs the whole flow.

```text
collect_evidence ─► read_journal ─► draft_entry (1 LLM call) ─► verify_entry ─► write_proposal
   .md/.txt only     index, IDs,      journal_entry@v1,           deterministic:     quake-news-agent/state/journal/<date>-<id>/
   redacted          fingerprints     quotes per claim            quotes, numbers    entry.md, journal.diff, proposal.json
                                                                  (max 2 attempts)   (never the journal itself)
```

```bash
npx output workflow start journal_update --input src/workflows/journal_update/scenarios/pipeline_repair_2026_11.json
npx output workflow result <workflowId>
npm run journal:apply -- <proposalDir>             # dry run: checks and prints the diff
npm run journal:apply -- <proposalDir> --confirm   # writes the journal after approval; nothing is committed
```

Guarantees:
- **Untrusted evidence:**
  - Only folders under `docs/evidence/` are read, on real paths, so symlinks cannot escape.
  - Only `.md` and `.txt` files are read, up to 20 KB each and 40 KB in total. JSON, logs and traces are listed, never read.
  - Credential-like strings and e-mail addresses are redacted.
  - The prompt treats evidence as data, and the evidence cannot close the prompt's tags.
- **No invented facts:**
  - Every claim carries quotes that must appear verbatim in an evidence file.
  - Every number, hash, PR number, event ID and URL must appear in this run's evidence or in the human context note, not merely in older entries.
  - Labels follow the journal: `[repo]`, `[metric]`, `[reported]`, `[editorial]`. Unvalidated items go under "Follow-up (pending, not yet validated)".
  - Raw HTML, comment markers and credentials are refused.
- **No duplicates:**
  - Each entry carries an invisible `<!-- journal_update fingerprint=… -->` marker for its evidence set.
  - A rerun on the same evidence returns `nothing_new` before any LLM call. A repeated title or a model-reported duplicate is not proposed.
  - A second `journal:apply` reports "already applied".
- **Existing content kept:**
  - The entry is inserted before `## Open questions and measurements` with the usual `---` separator.
  - `journal:apply` refuses unless the result is exactly one inserted block, the journal is unchanged since the proposal, and the target is the canonical, non-symlinked file.
  - The untracked root-level `EXPERIMENT_JOURNAL.md` is never touched. Nothing is committed automatically.
- **Cost:** one or two Sonnet 4.6 calls, estimated at about $0.07 to $0.15 per entry. That is an estimate, not a cap; read the actual cost from the run's trace.

Tests run without a paid call:
- `journal.spec.ts`, `evidence.spec.ts`: the pure logic and the verifier.
- `workflow.spec.ts`: the real workflow, steps and prompt with a `MockLanguageModelV4`. It covers the full propose, apply, rerun and re-apply cycle, a revision, a rejection, duplicates, prompt injection and the apply refusals.
- The `journal_update` scenario of `npm run e2e:mock` runs it on the real Temporal worker against a throwaway repository copy.

## Mock end-to-end run (no paid calls)

`npm run e2e:mock` runs `quake_video` end to end on a real Temporal worker. It makes no Anthropic, ElevenLabs or YouTube request.

```bash
sh scripts/session.sh start      # Docker services and the Output API; no worker may be running
npm run e2e:mock                 # all scenarios, about 5 minutes (one render)
npm run e2e:mock -- mocke2epass  # only the listed scenarios
```

### How it stays free and isolated

`QUAKE_MOCK_E2E=1` turns mock mode on. It is off unless the value is exactly `1`. The runner starts its own worker with the flag set, and the worker refuses to start if any guard below is missing:

| Guard | Effect |
|---|---|
| Separate catalog, `mock_e2e` | Runs go to their own Temporal task queue, so a normal worker (catalog `main`) never takes them. A `mock*` catalog without the flag also refuses to start, so a paid worker cannot serve the mock queue. |
| Mock LLM hook (`src/hooks/mock_llm.ts`, `package.json` → `outputai.hookFiles`) | `registerProvider('anthropic', …)` replaces the provider with the AI SDK's official `MockLanguageModelV4`, at a reported cost of $0. The other built-in providers throw. API keys are removed from the worker process, and `ANTHROPIC_BASE_URL` points at a closed local port. LLM steps refuse to run if the flag is set but the hook is not installed. |
| Scripted, stateless answers (`src/e2e/mock_model.ts`) | A request's content picks its reply, so Temporal retries get the same answer. Anything unscripted throws. |
| Local USGS fixtures | `USGS_QUERY_URL` must be on 127.0.0.1. Every scenario uses the real USGS response for us6000m0xl (Noto 2024) under a synthetic ID, `mocke2e*`. |
| Isolated output root, `QUAKE_VIDEO_OUT_DIR` | Packages, audio and videos go to a new temporary directory, or to `QUAKE_MOCK_E2E_DIR`, which must be new or empty. Containment is checked on real paths, with symlinks resolved and dangling links refused: at worker start for the root, and before every write in `build_spec` and `render_video`. A symlink planted inside the isolated root therefore cannot redirect a write into `video/out`. |
| No ElevenLabs | Narration is reuse-only in mock mode. For the scenario that renders, the runner seeds a cache with synthetic audio: a deterministic WAV generated in `src/e2e/synthetic_audio.ts`, encoded by Remotion's bundled ffmpeg, with captions that match the scripted narration word for word, and silences where the captions put pauses. |
| Shared staging lock (`src/shared/staging_lock.ts`) | `prepare_terrain` and `render_video` rewrite the shared `video/public/terrain` and `video/public/audio`. They hold `video/cache/staging.lock` while they run, so a mock worker and a production worker take turns instead of overlapping. A lock left by a dead process is removed; a busy lock is waited for, up to 15 minutes. |
| No terrain download | Terrain runs `--offline`. |
| Protection check | Before and after the run, the runner compares `video/publish/*.json` (including `state.json`), every file under `video/out`, and the content of `video/public/audio`. Any difference fails the run. |

### Scenarios (`src/e2e/fixtures.ts`)

| Event | Path | Expected |
|---|---|---|
| `mocke2epass` | Draft passes; cached narration reused; terrain offline; Remotion render | `ready_for_approval`, with every output inside the isolated directory |
| `mocke2erevise` | Fact check rejects attempt 1 (wrong magnitude); the revision passes; no cached narration | `failed` at `narration`: stops before ElevenLabs |
| `mocke2ereject` | Both drafts contradict USGS | `rejected`; no video stage |
| `mocke2ereview` | Fact check passes; the editor review rejects both drafts | `rejected` |
| `mocke2emalformed` | The model returns invalid JSON | Structured output fails 3 times (activity retries); workflow `failed` |
| `mocke2eunknown` | The fixture server answers 404 | `no_candidate`; no LLM call |
| `journal_update` | On a throwaway repository copy with synthetic evidence: draft 1 has an invented number and is blocked; the revision is proposed, then applied by the runner. A rerun and a second apply do nothing | `proposed` after 2 attempts; exactly one entry; the real journal and the root-level copy unchanged |

The runner prints one line per scenario. It writes `report.json`, `worker.log` and `llm-calls.jsonl` (every scripted LLM request) to the isolated directory, and keeps that directory for inspection.

### Mock E2E vs live model quality

| Question | Answered by the mock E2E? | How it is answered |
|---|---|---|
| Does the Temporal worker discover, schedule and run every workflow and step? | Yes | `npm run e2e:mock` |
| Do structured output parsing, the fact check, the review and revision loop, rejection, and step retries behave as designed? | Yes, for the scripted drafts | `npm run e2e:mock`, plus unit tests |
| Do VideoSpec, cached narration, terrain, render and `ready_for_approval` work, and stay isolated from published files? | Yes, with synthetic audio | `npm run e2e:mock` |
| Is the Anthropic key valid? | **No** | The free `GET /v1/models` check |
| Does the real model write drafts that pass the fact check and read well? | **No**: the drafts are hand-written fixtures | A supervised paid run on a new event, then human review; offline evals on saved real outputs (`output workflow test --cached`) |
| Do the prompts still produce good output after a prompt or model change? | **No** | The same live run, compared with earlier real traces in `logs/runs/` |
| Does ElevenLabs narration sound right, and do its captions line up? | **No**: the audio is a synthetic tone | One supervised ElevenLabs run |

A green mock run means the plumbing works and is safe to run for real. It says nothing about what the model writes.

Prerequisite: the terrain tiles of the mock VideoSpec in `video/cache/terrain`. The run is offline and fails closed (`failed` at `terrain`, "N tiles are not cached") if any tile is missing. The cache is shared with production. To warm it once (free public AWS elevation tiles), run this from `video/`, using the `spec.json` a failed run left in its isolated directory:
```bash
npx tsx scripts/prepare-terrain.ts <isolated dir>/out/packages/mocke2epass/spec.json
```
