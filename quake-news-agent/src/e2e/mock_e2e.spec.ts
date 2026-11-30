/** Mock E2E building blocks without a worker: guards, scripted routing, fixtures against the real fact check. */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText, Output } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { EvaluationBooleanResult, FatalError } from '@outputai/core';
import { assertIsolatedTarget, assertLlmMode, isInside, markMockLlmInstalled, mockEnvironmentProblems, realPathOf } from '../shared/mock_e2e.js';
import { normalizeUsgsResponse } from '../workflows/quake_news/normalize.js';
import { checkDraft } from '../workflows/quake_news/validation.js';
import { toVideoPackage } from '../workflows/quake_news/videoPackage.js';
import { newsDraftSchema, type QuakeFacts } from '../workflows/quake_news/types.js';
import {
  FIXTURE_EVENT_IDS, GOOD_DRAFT, MALFORMED, REVIEW_REJECTED_DRAFT, REVIEWS, SCENARIOS, WRONG_MAGNITUDE_DRAFT, WRONG_MAGNITUDE_DRAFT_2, usgsFixtureFor
} from './fixtures.js';
import { mockGenerate, mockReplyText, REVISION_MARKER, type LanguageModelV4CallOptions } from './mock_model.js';
import { checkScenario } from './run.js';

const VIDEO = '/repo/video';
const good = {
  QUAKE_MOCK_E2E: '1', OUTPUT_CATALOG_ID: 'mock_e2e', USGS_QUERY_URL: 'http://127.0.0.1:4567/query', QUAKE_VIDEO_OUT_DIR: '/tmp/nhq-mock-e2e-1/out',
  NHQ_REPO_DIR: '/tmp/nhq-mock-e2e-1/repo'
};

describe( 'mock environment guard (fails closed)', () => {
  it( 'is inert when the flag is off, except that it reserves the mock catalog', () => {
    expect( mockEnvironmentProblems( {}, VIDEO ) ).toEqual( [] );
    expect( mockEnvironmentProblems( { OUTPUT_CATALOG_ID: 'main' }, VIDEO ) ).toEqual( [] );
    expect( mockEnvironmentProblems( { QUAKE_MOCK_E2E: 'true', OUTPUT_CATALOG_ID: 'main' }, VIDEO ) ).toEqual( [] ); // only exactly "1" enables it
    expect( mockEnvironmentProblems( { OUTPUT_CATALOG_ID: 'mock_e2e' }, VIDEO ).join() ).toMatch( /reserved for mock/ );
  } );
  it( 'accepts a fully isolated environment', () => {
    expect( mockEnvironmentProblems( good, VIDEO ) ).toEqual( [] );
  } );
  it( 'refuses the main catalog, a remote USGS, and any output root overlapping video/out', () => {
    expect( mockEnvironmentProblems( { ...good, OUTPUT_CATALOG_ID: 'main' }, VIDEO ).join() ).toMatch( /OUTPUT_CATALOG_ID/ );
    expect( mockEnvironmentProblems( { ...good, OUTPUT_CATALOG_ID: undefined }, VIDEO ).join() ).toMatch( /OUTPUT_CATALOG_ID/ );
    expect( mockEnvironmentProblems( { ...good, USGS_QUERY_URL: undefined }, VIDEO ).join() ).toMatch( /USGS_QUERY_URL/ );
    expect( mockEnvironmentProblems( { ...good, USGS_QUERY_URL: 'https://earthquake.usgs.gov/fdsnws/event/1/query' }, VIDEO ).join() ).toMatch( /USGS_QUERY_URL/ );
    expect( mockEnvironmentProblems( { ...good, QUAKE_VIDEO_OUT_DIR: undefined }, VIDEO ).join() ).toMatch( /QUAKE_VIDEO_OUT_DIR/ );
    expect( mockEnvironmentProblems( { ...good, QUAKE_VIDEO_OUT_DIR: 'relative/out' }, VIDEO ).join() ).toMatch( /absolute/ );
    expect( mockEnvironmentProblems( { ...good, QUAKE_VIDEO_OUT_DIR: join( VIDEO, 'out' ) }, VIDEO ).join() ).toMatch( /overlaps video\/out/ );
    expect( mockEnvironmentProblems( { ...good, QUAKE_VIDEO_OUT_DIR: join( VIDEO, 'out', 'mock' ) }, VIDEO ).join() ).toMatch( /overlaps/ );
    expect( mockEnvironmentProblems( { ...good, QUAKE_VIDEO_OUT_DIR: VIDEO }, VIDEO ).join() ).toMatch( /overlaps/ );
  } );
  it( 'refuses a mock run without a throwaway repository copy for journal_update', () => {
    expect( mockEnvironmentProblems( { ...good, NHQ_REPO_DIR: undefined }, VIDEO ).join() ).toMatch( /NHQ_REPO_DIR/ );
    expect( mockEnvironmentProblems( { ...good, NHQ_REPO_DIR: '/repo' }, VIDEO ).join() ).toMatch( /real repository/ );
  } );
} );

describe( 'isolation with symlinks and resolved paths (real filesystem)', () => {
  // tree: <t>/video/out (published), <t>/iso (isolated), plus symlinks between them
  let t: string;
  let video: string;
  const env = ( out: string ) => ( { ...good, QUAKE_VIDEO_OUT_DIR: out } );
  const setup = () => {
    t = realPathOf( mkdtempSync( join( tmpdir(), 'nhq-iso-' ) ) );
    video = join( t, 'video' );
    mkdirSync( join( video, 'out', 'videos' ), { recursive: true } );
    mkdirSync( join( t, 'iso', 'out' ), { recursive: true } );
  };
  afterEach( () => { if ( t ) rmSync( t, { recursive: true, force: true } ); } );

  it( 'resolves symlinks and not-yet-created parts', () => {
    setup();
    symlinkSync( join( video, 'out' ), join( t, 'alias' ) );
    expect( realPathOf( join( t, 'alias', 'videos', 'new', 'x' ) ) ).toBe( join( video, 'out', 'videos', 'new', 'x' ) );
    expect( isInside( join( t, 'alias', 'videos' ), join( video, 'out' ) ) ).toBe( true );
  } );
  it( 'refuses an output root that is a symlink into video/out, or below one', () => {
    setup();
    symlinkSync( join( video, 'out' ), join( t, 'alias' ) );
    expect( mockEnvironmentProblems( env( join( t, 'alias' ) ), video ).join() ).toMatch( /overlaps video\/out once symlinks are resolved/ );
    expect( mockEnvironmentProblems( env( join( t, 'alias', 'mock', 'out' ) ), video ).join() ).toMatch( /overlaps/ );
    expect( mockEnvironmentProblems( env( join( t, 'iso', 'out' ) ), video ) ).toEqual( [] );
  } );
  it( 'refuses an output root behind a dangling symlink', () => {
    setup();
    symlinkSync( join( t, 'missing' ), join( t, 'dangling' ) );
    expect( mockEnvironmentProblems( env( join( t, 'dangling', 'out' ) ), video ).join() ).toMatch( /cannot be resolved safely.*dangling/ );
  } );
  it( 'a symlink planted inside the isolated root cannot redirect a step write into video/out', () => {
    setup();
    const iso = join( t, 'iso', 'out' );
    symlinkSync( join( video, 'out', 'videos' ), join( iso, 'videos' ) );
    const on = { QUAKE_MOCK_E2E: '1' };
    expect( () => assertIsolatedTarget( join( iso, 'videos', 'mocke2epass' ), iso, video, on ) ).toThrow( /outside the isolated output root/ );
    expect( () => assertIsolatedTarget( join( iso, 'packages', 'mocke2epass' ), iso, video, on ) ).not.toThrow();
    expect( () => assertIsolatedTarget( join( iso, 'videos', 'mocke2epass' ), iso, video, {} ) ).not.toThrow(); // production: no-op
  } );
} );

describe( 'assertLlmMode', () => {
  afterEach( () => { delete ( globalThis as Record<symbol, unknown> )[Symbol.for( 'nhq.mockLlmInstalled' )]; } );
  it( 'flag on but no mock provider installed: refuses (would otherwise be a paid call)', () => {
    expect( () => assertLlmMode( { QUAKE_MOCK_E2E: '1' } ) ).toThrow( FatalError );
    expect( () => assertLlmMode( {} ) ).not.toThrow();
    markMockLlmInstalled();
    expect( () => assertLlmMode( { QUAKE_MOCK_E2E: '1' } ) ).not.toThrow();
  } );
} );

const facts = ( eventId = 'mocke2epass' ) => normalizeUsgsResponse( usgsFixtureFor( eventId ) ) as QuakeFacts;

describe( 'fixtures against the real deterministic fact check', () => {
  it( 'synthetic events keep the Noto facts under their own identity', () => {
    const f = facts();
    expect( f.id ).toBe( 'mocke2epass' );
    expect( f.url ).toBe( 'https://earthquake.usgs.gov/earthquakes/eventpage/mocke2epass' );
    expect( f.magnitude ).toBe( 7.5 );
    expect( FIXTURE_EVENT_IDS ).not.toContain( 'mocke2eunknown' );
    expect( SCENARIOS.every( s => /^mocke2e[a-z0-9]+$/.test( s.eventId ) ) ).toBe( true );
  } );
  it( 'the good draft and the review-rejected draft pass; the wrong-magnitude drafts fail', () => {
    expect( checkDraft( facts(), GOOD_DRAFT ).passed ).toBe( true );
    expect( checkDraft( facts(), REVIEW_REJECTED_DRAFT ).passed ).toBe( true );
    expect( checkDraft( facts(), WRONG_MAGNITUDE_DRAFT ).contradictions.join() ).toMatch( /7\.3/ );
    expect( checkDraft( facts(), WRONG_MAGNITUDE_DRAFT_2 ).passed ).toBe( false );
  } );
  it( 'the seeded narration hash is the hash the narration step will compute for the package', () => {
    const f = facts();
    const report = checkDraft( f, GOOD_DRAFT );
    const result = toVideoPackage( { status: 'draft', facts: f, draft: GOOD_DRAFT, attempts: [], validation: { passed: true, factCheck: report, review: { passed: true, confidence: 1, reasoning: null, blocking: [], advisory: [], feedback: [] } } }, { asOfUtc: '2026-11-28T00:00:00.000Z' } );
    expect( result.status ).toBe( 'ready' );
    const sha = ( t: string ) => createHash( 'sha256' ).update( t ).digest( 'hex' );
    expect( result.status === 'ready' && sha( result.package.narration ) ).toBe( sha( GOOD_DRAFT.narration ) );
  } );
} );

const jsonSchema = ( keys: string[] ) => ( { type: 'json' as const, schema: { type: 'object', properties: Object.fromEntries( keys.map( k => [ k, {} ] ) ) } } );
const call = ( text: string, keys: string[] ): LanguageModelV4CallOptions => ( {
  prompt: [ { role: 'system', content: 'sys' }, { role: 'user', content: [ { type: 'text', text } ] } ], responseFormat: jsonSchema( keys )
} ) as LanguageModelV4CallOptions;
const DRAFT_KEYS = [ 'headline', 'dek', 'article', 'narration' ];
const REVIEW_KEYS = [ 'value', 'confidence', 'reasoning', 'feedback' ];
const draftPrompt = ( id: string, revision = false ) => `- USGS event page: https://earthquake.usgs.gov/earthquakes/eventpage/${id}\n${revision ? `${REVISION_MARKER}\n- fix it` : ''}`;

describe( 'scripted model routing (stateless, fails closed)', () => {
  it( 'routes drafts by event ID and attempt', () => {
    expect( JSON.parse( mockReplyText( call( draftPrompt( 'mocke2erevise' ), DRAFT_KEYS ) ) ) ).toEqual( WRONG_MAGNITUDE_DRAFT );
    expect( JSON.parse( mockReplyText( call( draftPrompt( 'mocke2erevise', true ), DRAFT_KEYS ) ) ) ).toEqual( GOOD_DRAFT );
    expect( mockReplyText( call( draftPrompt( 'mocke2epass' ), DRAFT_KEYS ) ) ).toBe( mockReplyText( call( draftPrompt( 'mocke2epass' ), DRAFT_KEYS ) ) );
  } );
  it( 'routes reviews by the quoted headline', () => {
    expect( JSON.parse( mockReplyText( call( `Headline: ${GOOD_DRAFT.headline}\nDek: x`, REVIEW_KEYS ) ) ).value ).toBe( true );
    expect( JSON.parse( mockReplyText( call( `Headline: ${REVIEW_REJECTED_DRAFT.headline}\nDek: x`, REVIEW_KEYS ) ) ).value ).toBe( false );
    expect( Object.keys( REVIEWS ) ).toHaveLength( 4 );
  } );
  it( 'throws for anything unscripted instead of improvising', () => {
    expect( () => mockReplyText( call( draftPrompt( 'us6000m0xl' ), DRAFT_KEYS ) ) ).toThrow( /no scripted scenario/ );
    expect( () => mockReplyText( call( 'no url here', DRAFT_KEYS ) ) ).toThrow( /no scripted scenario/ );
    expect( () => mockReplyText( call( 'Headline: something else', REVIEW_KEYS ) ) ).toThrow( /no scripted review/ );
    expect( () => mockReplyText( call( 'x', [ 'summary' ] ) ) ).toThrow( /unrecognised response schema/ );
    expect( () => mockReplyText( { prompt: [ { role: 'user', content: [ { type: 'text', text: 'x' } ] } ] } as LanguageModelV4CallOptions ) ).toThrow( /no JSON response schema/ );
  } );
  it( 'malformed scenario returns text that is not JSON', () => {
    expect( SCENARIOS.find( s => s.eventId === 'mocke2emalformed' )!.drafts ).toEqual( [ MALFORMED, MALFORMED ] );
    expect( () => JSON.parse( mockReplyText( call( draftPrompt( 'mocke2emalformed' ), DRAFT_KEYS ) ) ) ).toThrow();
  } );
} );

describe( 'official AI SDK structured output over the scripted model', () => {
  const model = new MockLanguageModelV4( { provider: 'mock-anthropic', modelId: 'claude-sonnet-4-6', doGenerate: mockGenerate } );
  it( 'parses the scripted draft and review with the real schemas, at zero tokens', async () => {
    const draft = await generateText( { model, prompt: draftPrompt( 'mocke2epass' ), output: Output.object( { schema: newsDraftSchema } ) } );
    expect( draft.output ).toEqual( GOOD_DRAFT );
    expect( draft.usage.inputTokens ).toBe( 0 );
    const review = await generateText( { model, prompt: `Headline: ${GOOD_DRAFT.headline}`, output: Output.object( { schema: EvaluationBooleanResult.schema } ) } );
    expect( review.output ).toMatchObject( { value: true } );
  } );
  it( 'a malformed reply fails structured-output parsing', async () => {
    await expect( generateText( { model, prompt: draftPrompt( 'mocke2emalformed' ), output: Output.object( { schema: newsDraftSchema } ) } ) ).rejects.toThrow( /No object generated|parse|JSON/i );
  } );
} );

describe( 'runner assertions', () => {
  const pass = SCENARIOS[0];
  it( 'flags outputs outside the isolated directory and unexpected LLM calls', () => {
    const result = { status: 'completed', output: { status: 'ready_for_approval', outputs: { mp4: '/elsewhere/video.mp4' }, stages: [], news: GOOD_DRAFT } };
    const problems = checkScenario( pass, result, [ { kind: 'draft', eventId: pass.eventId, attempt: 1 }, { kind: 'draft', eventId: pass.eventId, attempt: 2 } ], '/tmp/iso' );
    expect( problems.join( '\n' ) ).toMatch( /outside the isolated directory/ );
    expect( problems.join( '\n' ) ).toMatch( /narration was not reused/ );
    expect( problems.join( '\n' ) ).toMatch( /draft calls by attempt \[1,2\], expected \[1\]/ );
  } );
} );
