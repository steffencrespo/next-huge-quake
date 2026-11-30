/**
 * Mock end-to-end run of quake_video on the real Temporal worker, with no paid or outward call.
 *
 *   npm run e2e:mock                    all scenarios (needs `sh scripts/session.sh start`; no other worker running)
 *   npm run e2e:mock -- mocke2epass     only the listed scenarios
 *
 * What it does:
 *   1. preflight: API up, no other worker of this project running;
 *   2. snapshots what must never change: video/publish/*.json (incl. state.json), the tree of video/out, video/public/audio;
 *   3. creates an isolated directory (QUAKE_MOCK_E2E_DIR or a new temp dir) and a local USGS fixture server;
 *   4. seeds a cached narration only for the scenarios that expect one: synthetic audio generated locally
 *      (src/e2e/synthetic_audio.ts) with captions that match the scripted narration;
 *   5. starts its own worker with QUAKE_MOCK_E2E=1 on catalog "mock_e2e" (the mock hook refuses anything less isolated);
 *   6. runs each scenario through the Output API on that catalog and asserts its outcome and its scripted LLM calls;
 *   7. stops the worker, removes its staged audio, and verifies every snapshot is unchanged.
 * The report and all artifacts stay in the isolated directory.
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_EVENT_IDS, GOOD_DRAFT, SCENARIOS, SCENARIO_PREFIX, seededSoundtrack, usgsFixtureFor, type Scenario } from './fixtures.js';
import { CALL_LOG_ENV, type MockCall } from './mock_model.js';
import { writeSyntheticNarration } from './synthetic_audio.js';
import { applyProposal } from '../journal/apply.js';
import { FIXTURE_DIR as JOURNAL_FIXTURE_DIR } from '../workflows/journal_update/__fixtures__/drafts.js';
import { DECOY, makeTempRepo } from '../workflows/journal_update/__fixtures__/temp_repo.js';
import { videoDir } from '../shared/run_cli.js';
import { isInside, realPathOf } from '../shared/mock_e2e.js';

export const MOCK_CATALOG = 'mock_e2e';
const PROJECT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..', '..' );
const VIDEO = videoDir();
const API = process.env.OUTPUT_API_URL ?? 'http://localhost:3001';
const WORKER_PATTERN = join( PROJECT, 'node_modules', '@outputai', 'core', 'src', 'worker', 'index.js' );
const sha256 = ( data: string | Buffer ) => createHash( 'sha256' ).update( data ).digest( 'hex' );
const sleep = ( ms: number ) => new Promise( r => setTimeout( r, ms ) );

// ---- snapshots of what must never change ------------------------------------------------------------------------------

function walk( dir: string, out: Record<string, string> = {}, base = dir ): Record<string, string> {
  if ( !existsSync( dir ) ) return out;
  for ( const entry of readdirSync( dir, { withFileTypes: true } ) ) {
    const full = join( dir, entry.name );
    if ( entry.isDirectory() ) walk( full, out, base );
    else { const st = statSync( full ); out[relative( base, full )] = `${st.size}:${st.mtimeMs}`; }
  }
  return out;
}
const publishHashes = () => Object.fromEntries( readdirSync( join( VIDEO, 'publish' ) ).filter( f => f.endsWith( '.json' ) )
  .map( f => [ f, sha256( readFileSync( join( VIDEO, 'publish', f ) ) ) ] ) );
/** Content hashes: the renderer re-stages shared music here on every render, so only a byte change counts. */
const audioHashes = () => Object.fromEntries( Object.keys( walk( join( VIDEO, 'public', 'audio' ) ) )
  .map( f => [ f, sha256( readFileSync( join( VIDEO, 'public', 'audio', f ) ) ) ] ) );
/** The canonical journal and the owner's untracked root-level copy: a mock run must leave both byte-identical. */
const journalHashes = () => Object.fromEntries( [ 'docs/EXPERIMENT_JOURNAL.md', 'EXPERIMENT_JOURNAL.md' ]
  .map( f => [ f, existsSync( join( VIDEO, '..', f ) ) ? sha256( readFileSync( join( VIDEO, '..', f ) ) ) : 'absent' ] ) );
const snapshot = () => ( { publish: publishHashes(), out: walk( join( VIDEO, 'out' ) ), publicAudio: audioHashes(), journals: journalHashes() } );
type Snapshot = ReturnType<typeof snapshot>;

function diff( label: string, before: Record<string, string>, after: Record<string, string>, ignore = ( _: string ) => false ): string[] {
  const keys = new Set( [ ...Object.keys( before ), ...Object.keys( after ) ] );
  return [ ...keys ].filter( k => !ignore( k ) && before[k] !== after[k] ).map( k => `${label}/${k}: ${before[k] ? after[k] ? 'changed' : 'deleted' : 'created'}` );
}

// ---- traces -------------------------------------------------------------------------------------------------------------

const TRACES = join( PROJECT, 'logs', 'runs' );
const traceFiles = () => Object.keys( walk( TRACES ) );

/**
 * Moves the traces this run wrote out of logs/runs (which keeps real traces only, for cost reports and the journal)
 * into the isolated directory. Only new files that name a mock workflow are moved.
 */
function moveMockTraces( before: string[], into: string ): string[] {
  const moved: string[] = [];
  for ( const rel of traceFiles().filter( f => !before.includes( f ) ) ) {
    const from = join( TRACES, rel );
    if ( !readFileSync( from, 'utf8' ).includes( `${MOCK_CATALOG}-` ) ) continue;
    const to = join( into, 'traces', rel );
    mkdirSync( dirname( to ), { recursive: true } );
    renameSync( from, to );
    moved.push( to );
  }
  return moved;
}

/** Output's own cost report over a trace file (no network): the line per model and the total. */
export function costReport( trace: string ): { text: string; calls: number; total: string | null } {
  const result = spawnSync( join( PROJECT, 'node_modules', '.bin', 'output' ), [ 'workflow', 'cost', 'x', trace ], { cwd: PROJECT, encoding: 'utf8' } );
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.replace( /\x1b\[[0-9;]*m/g, '' );
  const calls = [ ...text.matchAll( /│\s*(\d+) calls?\s*│/g ) ].map( m => +m[1] ).at( -1 ) ?? 0;
  return { text, calls, total: /TOTAL ESTIMATED COST[^$]*(\$[\d.]+)/.exec( text )?.[1] ?? null };
}

// ---- USGS fixture server ----------------------------------------------------------------------------------------------

function startUsgsFixtures( requests: string[] ): Promise<{ server: Server; url: string }> {
  const server = createServer( ( req, res ) => {
    const url = new URL( req.url ?? '/', 'http://127.0.0.1' );
    const eventId = url.searchParams.get( 'eventid' ) ?? '';
    requests.push( `${req.method} ${url.pathname}?${url.searchParams}` );
    if ( url.pathname !== '/query' || !eventId ) { res.writeHead( 400 ).end(); return; }
    if ( !FIXTURE_EVENT_IDS.includes( eventId ) ) { res.writeHead( 404 ).end(); return; }
    res.writeHead( 200, { 'content-type': 'application/json' } ).end( JSON.stringify( usgsFixtureFor( eventId ) ) );
  } );
  return new Promise( r => server.listen( 0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    r( { server, url: `http://127.0.0.1:${port}/query` } );
  } ) );
}

// ---- worker -------------------------------------------------------------------------------------------------------------

function workerEnv( usgsUrl: string, outDir: string, callLog: string, repoDir: string ): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for ( const k of Object.keys( env ) ) {
    if ( /^(ANTHROPIC|OPENAI|ELEVENLABS|AZURE|PERPLEXITY|GOOGLE_VERTEX|AWS_)/.test( k ) ) delete env[k];
  }
  return {
    ...env,
    QUAKE_MOCK_E2E: '1',
    OUTPUT_CATALOG_ID: MOCK_CATALOG,
    TEMPORAL_ADDRESS: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
    TEMPORAL_MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS: '1',
    USGS_QUERY_URL: usgsUrl,
    QUAKE_VIDEO_OUT_DIR: outDir,
    NHQ_REPO_DIR: repoDir,
    [CALL_LOG_ENV]: callLog,
    MONITOR_DRY_RUN: 'true',
    // Same tracing as the host worker, so the run also proves traces record usage and cost (moved out afterwards).
    OUTPUT_TRACE_LOCAL_ON: 'true',
    OUTPUT_TRACE_HTTP_VERBOSE: 'false'
  };
}

async function startWorker( env: NodeJS.ProcessEnv, logFile: string ): Promise<ChildProcess> {
  const log = createWriteStream( logFile );
  const child = spawn( join( PROJECT, 'node_modules', '.bin', 'output-worker' ), [], { cwd: PROJECT, env, stdio: [ 'ignore', 'pipe', 'pipe' ] } );
  let text = '';
  const onData = ( chunk: Buffer ) => { log.write( chunk ); text += chunk.toString(); };
  child.stdout!.on( 'data', onData );
  child.stderr!.on( 'data', onData );
  for ( let i = 0; i < 240; i++ ) {
    if ( /Running worker/.test( text ) ) {
      if ( !/mock LLM installed/.test( text ) ) { child.kill( 'SIGTERM' ); throw new Error( 'Worker started without the mock LLM hook. Stopped it.' ); }
      return child;
    }
    if ( child.exitCode !== null ) throw new Error( `Worker exited (${child.exitCode}) before it was ready. See ${logFile}` );
    await sleep( 500 );
  }
  child.kill( 'SIGTERM' );
  throw new Error( `Worker not ready after 120 s. See ${logFile}` );
}

async function stopWorker( child: ChildProcess ) {
  if ( child.exitCode !== null ) return;
  child.kill( 'SIGTERM' );
  for ( let i = 0; i < 60 && child.exitCode === null; i++ ) await sleep( 500 );
  if ( child.exitCode === null ) child.kill( 'SIGKILL' );
}

// ---- API --------------------------------------------------------------------------------------------------------------

async function api( path: string, body?: unknown ): Promise<any> {
  const res = await fetch( `${API}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify( body ) } : {} );
  const text = await res.text();
  if ( !res.ok ) throw new Error( `API ${path} -> ${res.status}: ${text.slice( 0, 300 )}` );
  return JSON.parse( text );
}

async function runScenario( s: Scenario, tag: string ): Promise<any> {
  const workflowId = `${MOCK_CATALOG}-quake_video-${s.eventId}-${tag}`;
  await api( '/workflow/start', { workflowName: 'quake_video', workflowId, catalog: MOCK_CATALOG, input: { eventId: s.eventId, asOfUtc: new Date().toISOString() } } );
  const deadline = Date.now() + ( s.seedNarration ? 20 : 5 ) * 60_000;
  while ( Date.now() < deadline ) {
    const { status } = await api( `/workflow/${workflowId}/status` );
    if ( status !== 'running' ) return { workflowId, ...( await api( `/workflow/${workflowId}/result` ) ) };
    await sleep( 2000 );
  }
  throw new Error( `${workflowId} still running after its time limit.` );
}

// ---- assertions -------------------------------------------------------------------------------------------------------

/** Real-path containment (symlinks resolved), shared with the worker-side guards. */
const inside = ( file: string, dir: string ) => { try { return isInside( file, dir ); } catch { return false; } };

export function checkScenario( s: Scenario, result: any, calls: MockCall[], isolated: string ): string[] {
  const problems: string[] = [];
  const e = s.expect;
  const out = result.output;
  if ( e.status === 'workflow_failed' ) {
    if ( result.status !== 'failed' ) problems.push( `expected the workflow to fail, got ${result.status}` );
    const message = `${result.error?.activityType ?? ''} ${result.error?.message ?? ''}`;
    if ( e.error && !e.error.test( message ) ) problems.push( `error ${JSON.stringify( message )} does not match ${e.error}` );
  } else {
    if ( result.status !== 'completed' ) problems.push( `expected a completed workflow, got ${result.status}: ${result.error?.message ?? ''}` );
    if ( out?.status !== e.status ) problems.push( `expected output status ${e.status}, got ${out?.status}` );
    if ( e.failedStage && out?.failedStage !== e.failedStage ) problems.push( `expected failedStage ${e.failedStage}, got ${out?.failedStage}` );
    if ( e.error && !e.error.test( out?.error ?? '' ) ) problems.push( `error ${JSON.stringify( out?.error )} does not match ${e.error}` );
    if ( e.reason && !e.reason.test( out?.reason ?? '' ) ) problems.push( `reason ${JSON.stringify( out?.reason )} does not match ${e.reason}` );
  }
  if ( e.status === 'ready_for_approval' ) {
    for ( const [ k, file ] of Object.entries( out?.outputs ?? {} ) ) {
      if ( !inside( String( file ), isolated ) ) problems.push( `output ${k} (${file}) is outside the isolated directory` );
      else if ( !existsSync( String( file ) ) ) problems.push( `output ${k} (${file}) does not exist` );
    }
    const stage = ( n: string ) => out?.stages?.find( ( x: any ) => x.name === n );
    if ( stage( 'narration' )?.status !== 'skipped' || !/^reused/.test( stage( 'narration' )?.detail ?? '' ) ) problems.push( 'narration was not reused from the seeded cache' );
    if ( !/to download 0\b/.test( stage( 'terrain' )?.detail ?? '' ) ) problems.push( `terrain did not run fully cached: ${stage( 'terrain' )?.detail}` );
    if ( out?.news?.headline !== GOOD_DRAFT.headline ) problems.push( 'news draft in the output is not the scripted one' );
  }
  const drafts = calls.filter( c => c.kind === 'draft' && c.eventId === s.eventId ).map( c => ( c as { attempt: number } ).attempt );
  if ( JSON.stringify( drafts ) !== JSON.stringify( e.llmCalls.drafts ) ) problems.push( `draft calls by attempt ${JSON.stringify( drafts )}, expected ${JSON.stringify( e.llmCalls.drafts )}` );
  return problems;
}

// ---- journal_update -----------------------------------------------------------------------------------------------------

const JOURNAL_DESCRIPTION = 'journal_update on the worker: draft 1 blocked (invented number), revision proposed; apply on approval; rerun and re-apply are no-ops';

async function startAndWait( workflowName: string, workflowId: string, input: unknown ): Promise<any> {
  await api( '/workflow/start', { workflowName, workflowId, catalog: MOCK_CATALOG, input } );
  for ( const deadline = Date.now() + 3 * 60_000; Date.now() < deadline; await sleep( 1000 ) ) {
    const { status } = await api( `/workflow/${workflowId}/status` );
    if ( status !== 'running' ) return { workflowId, ...( await api( `/workflow/${workflowId}/result` ) ) };
  }
  throw new Error( `${workflowId} still running after 3 minutes.` );
}

async function runJournalScenario( repo: ReturnType<typeof makeTempRepo>, tag: string, callLog: string ): Promise<{ problems: string[]; result: any }> {
  const problems: string[] = [];
  const input = { evidenceDirs: [ JOURNAL_FIXTURE_DIR ], date: '2026-11-30' };
  const callsNow = () => readFileSync( callLog, 'utf8' ).split( '\n' ).filter( Boolean ).map( l => JSON.parse( l ) ).filter( c => c.kind === 'journal' ).length;
  const journalBefore = repo.journal();
  const markersBefore = ( journalBefore.match( /journal_update fingerprint=/g ) ?? [] ).length;

  const first = await startAndWait( 'journal_update', `${MOCK_CATALOG}-journal_update-${tag}-1`, input );
  const out = first.output;
  if ( first.status !== 'completed' || out?.status !== 'proposed' ) problems.push( `expected a proposal, got ${first.status}/${out?.status}: ${JSON.stringify( first.error ?? out ).slice( 0, 300 )}` );
  if ( out?.attempts !== 2 ) problems.push( `expected 2 attempts (draft 1 has an invented number), got ${out?.attempts}` );
  if ( callsNow() !== 2 ) problems.push( `expected 2 journal LLM calls, got ${callsNow()}` );
  if ( out?.proposalDir && !inside( out.proposalDir, join( repo.root, 'quake-news-agent', 'state', 'journal' ) ) ) problems.push( `proposal written outside the repo copy: ${out.proposalDir}` );
  if ( repo.journal() !== journalBefore ) problems.push( 'the workflow changed the journal (it must only propose)' );

  if ( out?.status === 'proposed' ) {
    // The human approval step, done by the runner: dry run, then apply, against the repo copy only.
    const previous = process.env.NHQ_REPO_DIR;
    process.env.NHQ_REPO_DIR = repo.root;
    try {
      if ( applyProposal( out.proposalDir ).status !== 'dry_run' || repo.journal() !== journalBefore ) problems.push( 'dry run wrote the journal' );
      if ( applyProposal( out.proposalDir, { confirm: true } ).status !== 'applied' ) problems.push( 'apply did not apply' );
      if ( !repo.journal().includes( out.entryMarkdown ) ) problems.push( 'applied journal does not contain the proposed entry' );
      if ( applyProposal( out.proposalDir, { confirm: true } ).status !== 'already_applied' ) problems.push( 'a second apply was not refused as already applied' );
    } finally {
      if ( previous === undefined ) delete process.env.NHQ_REPO_DIR; else process.env.NHQ_REPO_DIR = previous;
    }
    const second = await startAndWait( 'journal_update', `${MOCK_CATALOG}-journal_update-${tag}-2`, input );
    if ( second.output?.status !== 'nothing_new' ) problems.push( `rerun on the same evidence should be nothing_new, got ${second.output?.status}` );
    if ( callsNow() !== 2 ) problems.push( 'the rerun made an LLM call (the fingerprint should stop it first)' );
    if ( ( repo.journal().match( /journal_update fingerprint=/g ) ?? [] ).length !== markersBefore + 1 ) problems.push( 'the journal did not gain exactly one generated entry' );
  }
  if ( repo.decoy() !== DECOY ) problems.push( 'the root-level journal copy was touched' );
  return { problems, result: first };
}

// ---- main -------------------------------------------------------------------------------------------------------------

async function main() {
  const only = process.argv.slice( 2 ).filter( a => !a.startsWith( '--' ) );
  const scenarios = only.length ? SCENARIOS.filter( s => only.includes( s.eventId ) ) : SCENARIOS;
  if ( !scenarios.length && !only.includes( 'journal' ) ) throw new Error( `No such scenario. Known: ${SCENARIOS.map( s => s.eventId ).join( ', ' )}` );

  // 1. preflight
  try { await fetch( `${API}/health`, { signal: AbortSignal.timeout( 3000 ) } ); } catch { throw new Error( `Output API not answering at ${API}: run "sh scripts/session.sh start" first.` ); }
  try { execFileSync( 'pgrep', [ '-f', WORKER_PATTERN ] ); throw new Error( 'A worker of this project is already running. Stop it first (renders share video/public/audio).' ); } catch ( e ) { if ( ( e as Error ).message.startsWith( 'A worker' ) ) throw e; }

  // 2. snapshots
  const before: Snapshot = snapshot();
  const tracesBefore = traceFiles();

  // 3. isolation
  const requested = process.env.QUAKE_MOCK_E2E_DIR;
  // A given directory must be new or empty: nothing pre-planted (such as a symlink into video/out) can be inside it.
  if ( requested && existsSync( requested ) && readdirSync( requested ).length ) throw new Error( `QUAKE_MOCK_E2E_DIR (${requested}) must be new or empty.` );
  if ( requested ) mkdirSync( requested, { recursive: true } );
  const isolated = realPathOf( requested ?? mkdtempSync( join( tmpdir(), 'nhq-mock-e2e-' ) ) );
  if ( inside( isolated, join( VIDEO, 'out' ) ) || inside( join( VIDEO, 'out' ), isolated ) ) throw new Error( 'The isolated directory overlaps video/out once symlinks are resolved.' );
  const outDir = join( isolated, 'out' );
  mkdirSync( outDir, { recursive: true } );
  const callLog = join( isolated, 'llm-calls.jsonl' );
  writeFileSync( callLog, '' );
  const usgsRequests: string[] = [];
  const { server, url: usgsUrl } = await startUsgsFixtures( usgsRequests );

  // 4. seeded narration (exact text hash, as generate_narration checks it)
  for ( const s of scenarios.filter( x => x.seedNarration ) ) {
    const audio = join( outDir, 'audio', s.eventId );
    mkdirSync( audio, { recursive: true } );
    const { captions, duration } = writeSyntheticNarration( VIDEO, join( isolated, `${s.eventId}-narration.wav` ), join( audio, 'narration.mp3' ) );
    writeFileSync( join( audio, 'soundtrack.json' ), JSON.stringify( seededSoundtrack( s.eventId, captions, duration ), null, 2 ) );
    writeFileSync( join( audio, 'narration.sha256' ), `${sha256( GOOD_DRAFT.narration )}\n` );
  }

  // journal_update runs against a throwaway repository copy (synthetic evidence, a copy of the journal, a decoy root copy).
  const journalRepo = makeTempRepo();
  console.log( `Mock E2E: ${scenarios.length} scenario(s) + journal_update. Isolated directory: ${isolated}; journal repo copy: ${journalRepo.root}` );
  const tag = new Date().toISOString().replace( /[^0-9]/g, '' ).slice( 0, 14 );
  const results: Array<{ scenario: string; description: string; passed: boolean; problems: string[]; result: any }> = [];
  let worker: ChildProcess | undefined;
  try {
    // 5. worker
    worker = await startWorker( workerEnv( usgsUrl, outDir, callLog, journalRepo.root ), join( isolated, 'worker.log' ) );
    console.log( 'Mock worker ready on catalog', MOCK_CATALOG );
    // 6. scenarios, one at a time (renders are serial)
    for ( const s of scenarios ) {
      const started = Date.now();
      const result = await runScenario( s, tag );
      const calls: MockCall[] = readFileSync( callLog, 'utf8' ).split( '\n' ).filter( Boolean ).map( l => JSON.parse( l ) );
      const problems = checkScenario( s, result, calls, isolated );
      results.push( { scenario: s.eventId, description: s.description, passed: problems.length === 0, problems, result } );
      console.log( `${problems.length ? 'FAIL' : 'ok  '} ${s.eventId}  (${Math.round( ( Date.now() - started ) / 1000 )} s)  ${s.description}${problems.map( p => `\n       - ${p}` ).join( '' )}` );
    }
    if ( !only.length || only.includes( 'journal' ) ) {
      const started = Date.now();
      const journal = await runJournalScenario( journalRepo, tag, callLog );
      results.push( { scenario: 'journal_update', description: JOURNAL_DESCRIPTION, passed: journal.problems.length === 0, problems: journal.problems, result: journal.result } );
      console.log( `${journal.problems.length ? 'FAIL' : 'ok  '} journal_update  (${Math.round( ( Date.now() - started ) / 1000 )} s)  ${JOURNAL_DESCRIPTION}${journal.problems.map( p => `\n       - ${p}` ).join( '' )}` );
    }
  } finally {
    // 7. teardown
    if ( worker ) await stopWorker( worker );
    server.close();
    for ( const f of readdirSync( join( VIDEO, 'public', 'audio' ) ) ) {
      if ( f.startsWith( SCENARIO_PREFIX ) && !before.publicAudio[f] ) rmSync( join( VIDEO, 'public', 'audio', f ) );
    }
  }

  const after = snapshot();
  const calls: MockCall[] = readFileSync( callLog, 'utf8' ).split( '\n' ).filter( Boolean ).map( l => JSON.parse( l ) );

  // Tracing: every mock workflow left a trace, Output's cost report reads it, and the scripted calls cost $0.
  const traces = moveMockTraces( tracesBefore, isolated );
  const passTrace = traces.find( t => readFileSync( t, 'utf8' ).includes( `${MOCK_CATALOG}-quake_video-mocke2epass-` ) );
  const cost = passTrace ? costReport( passTrace ) : null;
  const tracing: string[] = [];
  if ( !passTrace && scenarios.some( x => x.eventId === 'mocke2epass' ) ) tracing.push( 'no trace was written for the mocke2epass workflow (is OUTPUT_TRACE_LOCAL_ON honoured?)' );
  else if ( !cost || cost.calls < 2 || cost.total === null || Number( cost.total.slice( 1 ) ) !== 0 ) tracing.push( `cost report over ${passTrace} did not show the scripted calls at $0.00: ${cost?.text.slice( 0, 400 )}` );
  if ( traceFiles().some( f => !tracesBefore.includes( f ) && readFileSync( join( TRACES, f ), 'utf8' ).includes( `${MOCK_CATALOG}-` ) ) ) tracing.push( 'a mock trace is still in logs/runs' );
  const protections = [
    ...diff( 'video/publish', before.publish, after.publish ),
    ...diff( 'video/out', before.out, after.out ),
    ...diff( 'video/public/audio', before.publicAudio, after.publicAudio ),
    ...diff( 'repo', before.journals, after.journals )
  ];
  const usgsLeak = usgsRequests.filter( r => !/[?&]eventid=mocke2e[a-z0-9]+(&|$)/.test( r ) );
  if ( usgsLeak.length ) protections.push( `unexpected USGS fixture requests: ${usgsLeak.join( '; ' )}` );
  const report = {
    isolated, catalog: MOCK_CATALOG, usgsRequests, llmCalls: calls,
    tracing: { traces, passTrace, costCalls: cost?.calls ?? null, costTotal: cost?.total ?? null, problems: tracing },
    protections: protections.length ? protections : 'video/publish, video/out and video/public/audio unchanged',
    scenarios: results.map( ( { result, ...r } ) => ( { ...r, workflowId: result.workflowId, workflowStatus: result.status, output: result.output, error: result.error } ) )
  };
  writeFileSync( join( isolated, 'report.json' ), JSON.stringify( report, null, 2 ) );
  const expectedResults = scenarios.length + ( !only.length || only.includes( 'journal' ) ? 1 : 0 );
  const passed = results.every( r => r.passed ) && results.length === expectedResults && !protections.length && !tracing.length;
  console.log( tracing.length ? `TRACING FAILURES:\n  - ${tracing.join( '\n  - ' )}` : `Tracing: ${traces.length} trace(s) moved to ${join( isolated, 'traces' )}${cost ? `; cost report for mocke2epass: ${cost.calls} calls, ${cost.total}` : ''}.` );
  console.log( protections.length ? `PROTECTION FAILURES:\n  - ${protections.join( '\n  - ' )}` : 'Protections: video/publish, video/out and video/public/audio unchanged; USGS only served fixtures.' );
  console.log( `LLM calls (all scripted, $0): ${calls.length}. Report: ${join( isolated, 'report.json' )}` );
  console.log( passed ? 'MOCK E2E PASSED' : 'MOCK E2E FAILED' );
  process.exitCode = passed ? 0 : 1;
}

if ( process.argv[1] && resolve( process.argv[1] ) === fileURLToPath( import.meta.url ) ) {
  main().catch( error => { console.error( `Mock E2E aborted: ${error instanceof Error ? error.message : error}` ); process.exitCode = 1; } );
}
