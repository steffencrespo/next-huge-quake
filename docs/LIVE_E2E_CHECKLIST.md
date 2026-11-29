# Live E2E validation checklist: quake_video (branch fix/playlist-reconcile-output-0.18)

Prepared 2026-11-29. The live run proves what the mock E2E cannot: that the Anthropic key works, that the real model writes drafts that pass the fact check, and (in run B) real ElevenLabs narration. Nothing here uploads, schedules or publishes. YouTube stays manual and out of scope.

Base: commits `d2cb9ff` (playlist reconcile), `b85d1ef` (Output.ai 0.18.1), `9b80544` (mock E2E). The mock E2E passed 6/6 on 2026-11-29.

## 0. Preconditions (free)

- [ ] On branch `fix/playlist-reconcile-output-0.18`, with `npm run output:worker:build` done in `quake-news-agent/`.
- [ ] Docker Desktop is open. Services: `npm run session -- start` (from `quake-news-agent/`).
- [ ] No worker is running: `npm run session -- status` shows `worker: not running`.
- [ ] No staging lock is held: `ls video/cache/staging.lock` reports no such file.
- [ ] Record the protections to compare afterwards (run from the repo root):
  ```bash
  shasum video/publish/*.json video/out/videos/ci41581136/video.mp4 > /tmp/nhq-live-before.sha
  ```
- [ ] The monitor stays off. There are no `quake_monitor` runs; do not start one, and leave `MONITOR_DRY_RUN` unset (dry run is the default).
- [ ] Fast Track (`quake_publish`) is not on this branch. Nothing in `quake-news-agent` can call YouTube.

## 1. Credential (you do this; never paste the key into chat or a shell command)

- [ ] In the Claude Console, create an API key in a workspace with a low monthly spend limit (for example $5), and revoke any key it replaces. Do not judge a key by its prefix: key formats vary (the key validated on 2026-11-29 does not start with `sk-ant-api03-`). Only the authentication check below decides whether a key is valid.
- [ ] Open `quake-news-agent/.env` in an editor (`open -e quake-news-agent/.env`). Replace the value on the `ANTHROPIC_API_KEY=` line: one line, no quotes.
- [ ] Free authentication check (no generation; prints only the HTTP status, expect `200`):
  ```bash
  cd quake-news-agent && ( unset ANTHROPIC_BASE_URL; set -a; . ./.env; set +a; curl -s -o /dev/null -w '%{http_code}\n' https://api.anthropic.com/v1/models -H "x-api-key: $ANTHROPIC_API_KEY" -H 'anthropic-version: 2023-06-01' )
  ```
- [ ] Stop here if it is not `200`.
- [ ] `video/.env.local` (ElevenLabs) is not changed. Run A cannot reach it, and run B uses it once.

## 2. Event selection (free)

- [ ] `npm run discover -- --hours 48` (or `--hours 168`). Pick a `SHORTLIST` event. As of 2026-11-29 22:47 UTC: `us6000ue3p` (M6.7 near Yelizovo, Russia) and `us6000ucvm` (M6.5 Vanuatu region).
- [ ] Never use `ci41581136` or any event under `video/out/packages/`. Their default output folders are published or reviewed files.
- [ ] `npm run discover -- --check <eventId>` must pass: no package, no monitor record, no Temporal run, aliases included.
- [ ] Use a different event for run B than for run A. Run A leaves a package and a `quake_video-<id>` run behind, so `produce` refuses to reuse that ID.

## 3. Run A: Anthropic only (stops before ElevenLabs)

- [ ] Start the worker in its own terminal (a normal one, not a Claude Code shell), with the reuse-only switch:
  ```bash
  cd quake-news-agent && QUAKE_VIDEO_NARRATION_REUSE_ONLY=1 npm run session -- worker
  ```
  The log must show `Hook file loaded` and must **not** show `mock LLM installed`.
- [ ] `npm run session -- produce <eventA>`, then `npm run session -- result <eventA>`.
- [ ] Expected: the news draft passes validation and `build_spec` writes `video/out/packages/<eventA>/`. Then `failed` at `narration`, with "stopped before ElevenLabs, nothing was requested or charged".
- [ ] Review the validated draft (headline, article, narration) yourself. That review is the quality gate the mock cannot give.
- [ ] If the draft is rejected (`rejected`, "did not pass validation"), keep the trace (`logs/runs/`). That is a model-quality finding, not a plumbing failure.
- [ ] Stop the worker (Ctrl-C).

## 4. Run B: full production (one ElevenLabs request; needs your separate go-ahead)

- [ ] Start the worker **without** the switch: `npm run session -- worker`.
- [ ] `npm run session -- produce <eventB>`, then `npm run session -- result <eventB>`.
- [ ] Expected stages, in order: `quake_news` ok, `build_spec` ok, `narration` ok (one ElevenLabs request, single attempt, no retry), `terrain` ok (free public AWS tiles), `render` ok (about 3 minutes, one at a time under the staging lock). Final status `ready_for_approval`, with the MP4 at `video/out/videos/<eventB>/video.mp4`.
- [ ] Watch and listen to the video. Check that captions line up with the speech and that the attribution is in `credits.txt`.

## 5. After each run: side-effect check (free)

- [ ] `shasum -c /tmp/nhq-live-before.sha`: everything `OK`. The run never touches published files.
- [ ] `git status`: only expected new files under the git-ignored `video/out/` and `logs/runs/`. No tracked file changes.
- [ ] `ls video/cache/staging.lock` reports no such file (the lock was released).
- [ ] No YouTube command was run. `video/publish/state.json` is unchanged; the line above proves it.
- [ ] `npm run session -- stop` when finished.

## Estimated cost

| Run | Anthropic (Sonnet 4.6, $3 / $15 per MTok) | ElevenLabs | Other |
|---|---|---|---|
| A | about $0.02 (2 calls) to $0.05 (with one revision); worst case estimated at about $0.33 if every retry happens (an estimate, not a cap) | 0 | free USGS, local Temporal |
| B | the same as A | one request: about 310–380 characters (past narrations measured 313–379), so about 310–380 credits (about half on Flash/Turbo models) | free terrain tiles, local render |

These are estimates, not guarantees: token figures come from 13 earlier real runs in `logs/runs/quake_news/`, and actual cost depends on the model's output length and on retries. Nothing in the pipeline stops spending at these amounts. To see the actual cost of a run, use `npx output workflow cost <workflowId> <trace file>`. A 401 or 4xx from Anthropic costs nothing.

## Abort

- Ctrl-C in the worker terminal stops it; the run fails and nothing is published.
- `npx output workflow stop quake_video-<id>` (or terminate) stops a run.
- A spend limit on the Console workspace is the only real cap on spend. The figures under "Estimated cost" are estimates from earlier runs and the configured output limits, not limits the pipeline enforces.

## Evidence for `journal_update`

Save each run's `result` output, its stage durations and the reviewed draft under `docs/evidence/<date>-live-e2e/`. They become inputs for the next milestone, the `journal_update` workflow, which is not implemented yet.
