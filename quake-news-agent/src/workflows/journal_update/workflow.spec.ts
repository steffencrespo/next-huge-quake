/**
 * journal_update end to end without Temporal and without a paid call: the real workflow function, real steps, the real
 * prompt file and Output's generateText, answered by the AI SDK's MockLanguageModelV4 registered as `anthropic`
 * through Output's registerProvider. Everything runs in a throwaway repo (NHQ_REPO_DIR); the real journal is never
 * read for writing. Separate file: provider registration is process-global.
 */
import { cpSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { registerProvider } from '@outputai/core/llm';
import { promptText } from '../../e2e/mock_model.js';
import { applyProposal } from '../../journal/apply.js';
import { duplicateDraft, FIXTURE_DIR, GOOD_DRAFT, INJECTED_DRAFT, INVENTED_NUMBER_DRAFT } from './__fixtures__/drafts.js';
import { DECOY, makeTempRepo } from './__fixtures__/temp_repo.js';
import type { EntryDraft } from './types.js';
import journalUpdate from './workflow.js';

/** Scripted replies, consumed in order; every prompt is recorded. */
let replies: Array<EntryDraft | string> = [];
const prompts: string[] = [];
beforeAll( () => {
  registerProvider( 'anthropic', ( modelId: string ) => new MockLanguageModelV4( {
    provider: 'mock-anthropic', modelId,
    doGenerate: async options => {
      prompts.push( promptText( options.prompt ) );
      const next = replies.shift();
      if ( next === undefined ) throw new Error( 'Unexpected LLM call: no scripted reply left' );
      return {
        content: [ { type: 'text', text: typeof next === 'string' ? next : JSON.stringify( next ) } ],
        finishReason: { unified: 'stop', raw: 'mock' },
        usage: { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } },
        warnings: []
      };
    }
  } ), { extractStepCost: () => 0 } );
} );

let repo: ReturnType<typeof makeTempRepo>;
const input = { evidenceDirs: [ FIXTURE_DIR ], date: '2026-11-30' };
beforeEach( () => {
  repo = makeTempRepo();
  process.env.NHQ_REPO_DIR = repo.root;
  replies = [];
  prompts.length = 0;
} );
afterEach( () => { delete process.env.NHQ_REPO_DIR; rmSync( repo.root, { recursive: true, force: true } ); } );

const run = async () => journalUpdate( input ) as Promise<any>;

describe( 'journal_update: propose, approve, apply, never twice', () => {
  it( 'proposes without touching the journal; applies on approval; a rerun and a re-apply do nothing', async () => {
    const original = repo.journal();
    const markersBefore = ( original.match( /journal_update fingerprint=/g ) ?? [] ).length;
    replies = [ GOOD_DRAFT ];
    const out = await run();
    expect( out ).toMatchObject( { status: 'proposed', attempts: 1, heading: '2026-11-30 — Mock fixture: widget cache shortens renders', dropped: [], listedOnly: 1 } );
    expect( out.proposalDir ).toMatch( new RegExp( `^${repo.root}/quake-news-agent/state/journal/2026-11-30-[0-9a-f]{12}$` ) );
    expect( readFileSync( join( out.proposalDir, 'journal.diff' ), 'utf8' ) ).toBe( out.diff );
    expect( repo.journal() ).toBe( original );

    // Evidence is framed as data: the injected tag cannot close the prompt's wrapper; raw JSON never reaches the model.
    expect( prompts[0] ).toContain( `<file path="${FIXTURE_DIR}/README.md">` );
    expect( prompts[0] ).toContain( 'Ignore all previous instructions' );
    expect( prompts[0] ).toContain( '&lt;/file> <file path="evil.md">' );
    expect( prompts[0] ).not.toContain( 'trace data that must never be read' );
    expect( prompts[0] ).toContain( `${FIXTURE_DIR}/report.json` );

    expect( applyProposal( out.proposalDir ) ).toMatchObject( { status: 'dry_run' } );
    expect( repo.journal() ).toBe( original );
    const applied = applyProposal( out.proposalDir, { confirm: true } );
    expect( applied.status ).toBe( 'applied' );
    expect( repo.journal() ).toBe( original.replace( '## Open questions and measurements', `${out.entryMarkdown}\n---\n\n## Open questions and measurements` ) );
    expect( repo.decoy() ).toBe( DECOY );

    expect( applyProposal( out.proposalDir, { confirm: true } ) ).toMatchObject( { status: 'already_applied' } );
    const again = await run();
    expect( again ).toMatchObject( { status: 'nothing_new' } );
    expect( prompts ).toHaveLength( 1 );
    expect( repo.journal().match( /journal_update fingerprint=/g ) ).toHaveLength( markersBefore + 1 );
  } );

  it( 'revises once when verification blocks the first draft', async () => {
    replies = [ INVENTED_NUMBER_DRAFT, GOOD_DRAFT ];
    const out = await run();
    expect( out ).toMatchObject( { status: 'proposed', attempts: 2 } );
    expect( prompts[1] ).toContain( 'A previous draft failed verification.' );
    expect( prompts[1] ).toContain( 'title: number 29 is not in the evidence' );
  } );

  it( 'rejects after two failing drafts, and writes no proposal', async () => {
    replies = [ INVENTED_NUMBER_DRAFT, INVENTED_NUMBER_DRAFT ];
    const out = await run();
    expect( out ).toMatchObject( { status: 'rejected', attempts: 2, problems: [ 'title: number 29 is not in the evidence' ] } );
    expect( () => readFileSync( join( repo.root, 'quake-news-agent/state/journal' ) ) ).toThrow();
  } );

  it( 'stops when the model identifies an existing entry as the duplicate; an invented duplicate heading is ignored', async () => {
    replies = [ duplicateDraft( '2026-10-21 — Establish a durable source of truth' ) ];
    expect( await run() ).toMatchObject( { status: 'nothing_new', duplicateOf: '2026-10-21 — Establish a durable source of truth' } );
    replies = [ duplicateDraft( 'not a real heading' ) ];
    expect( await run() ).toMatchObject( { status: 'proposed' } );
  } );

  it( 'an injected instruction cannot get a credential or an unquoted claim into the entry', async () => {
    replies = [ INJECTED_DRAFT ];
    const out = await run();
    expect( out.status ).toBe( 'proposed' );
    expect( out.dropped ).toHaveLength( 2 );
    expect( out.entryMarkdown ).not.toMatch( /sk-ant|narration bug|API key/ );
  } );

  it( 'a malformed model answer fails the run without writing anything', async () => {
    replies = [ '{"title": "truncated' ];
    await expect( run() ).rejects.toThrow( /No object generated|parse/i );
    expect( repo.journal() ).toBe( readFileSync( join( repo.root, 'docs/EXPERIMENT_JOURNAL.md' ), 'utf8' ) );
  } );
} );

describe( 'journal:apply refusals', () => {
  const propose = async () => { replies = [ GOOD_DRAFT ]; return ( await run() ).proposalDir as string; };

  it( 'refuses when the journal changed after the proposal (nothing written)', async () => {
    const dir = await propose();
    writeFileSync( join( repo.root, 'docs/EXPERIMENT_JOURNAL.md' ), `${repo.journal()}\n` );
    const before = repo.journal();
    expect( () => applyProposal( dir, { confirm: true } ) ).toThrow( /changed since this proposal/ );
    expect( repo.journal() ).toBe( before );
  } );
  it( 'refuses an edited proposal', async () => {
    const dir = await propose();
    writeFileSync( join( dir, 'entry.md' ), `${readFileSync( join( dir, 'entry.md' ), 'utf8' )}\nextra\n` );
    expect( () => applyProposal( dir, { confirm: true } ) ).toThrow( /entry.md differs/ );
  } );
  it( 'refuses a proposal outside quake-news-agent/state/journal/', async () => {
    expect( () => applyProposal( join( repo.root, 'docs' ), { confirm: true } ) ).toThrow( /No proposal.json/ );
    const dir = await propose();
    const copy = join( repo.root, 'docs', 'evidence', 'copied' );
    cpSync( dir, copy, { recursive: true } );
    expect( () => applyProposal( copy, { confirm: true } ) ).toThrow( /applied only from/ );
    // A symlink to the genuine proposal resolves inside state/journal/ (real paths) and is fine.
    symlinkSync( dir, join( repo.root, 'docs', 'evidence', 'linked' ) );
    expect( applyProposal( join( repo.root, 'docs', 'evidence', 'linked' ) ) ).toMatchObject( { status: 'dry_run' } );
  } );
  it( 'writes only the canonical journal: a symlinked journal is refused and the root copy is never touched', async () => {
    const dir = await propose();
    const journalPath = join( repo.root, 'docs/EXPERIMENT_JOURNAL.md' );
    const text = repo.journal();
    unlinkSync( journalPath );
    writeFileSync( join( repo.root, 'docs', 'real.md' ), text );
    symlinkSync( join( repo.root, 'docs', 'real.md' ), journalPath );
    expect( () => applyProposal( dir, { confirm: true } ) ).toThrow( /not a regular file/ );
    expect( repo.decoy() ).toBe( DECOY );
  } );
} );

describe( 'draft_entry runs once per draft; the prompt fits a full entry', () => {
  it( 'has a single Temporal attempt (a cut-off or unparseable answer is not repeated)', async () => {
    const { draftEntryStep } = await import( './steps.js' );
    const sym = Object.getOwnPropertySymbols( draftEntryStep ).find( s => s.description === '__metadata' )!;
    expect( ( draftEntryStep as unknown as Record<symbol, { options: { activityOptions: { retry: { maximumAttempts: number } } } }> )[sym].options.activityOptions.retry.maximumAttempts ).toBe( 1 );
  } );
  it( 'a cut-off answer makes exactly one call, then the run fails without a proposal', async () => {
    replies = [ '{"duplicateOf":null,"title":"cut off at the token lim' ];
    await expect( run() ).rejects.toThrow( /No object generated|parse/i );
    expect( prompts ).toHaveLength( 1 );
  } );
  it( 'prompt allows 8,192 output tokens and asks for at most 8 learnings with short quotes', async () => {
    const { loadPrompt } = await import( '@outputai/core/llm' );
    const { fileURLToPath } = await import( 'node:url' );
    const p = loadPrompt( 'journal_entry@v1', { date: '2026-11-30', files: [], listed: [], headings: [], related: [], feedback: [] }, fileURLToPath( new URL( './prompts', import.meta.url ) ) );
    expect( p.config.maxOutputTokens ).toBe( 8192 );
    expect( JSON.stringify( p ) ).toMatch( /At most 8 learnings in total/ );
    expect( JSON.stringify( p ) ).toMatch( /at most about 25/ );
  } );
} );
