import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock( '../../shared/run_cli.js', async () => {
  const actual = await vi.importActual<typeof import( '../../shared/run_cli.js' )>( '../../shared/run_cli.js' );
  return { ...actual, runVideoScript: vi.fn() };
} );

const { runVideoScript } = await import( '../../shared/run_cli.js' );
const steps = await import( './steps.js' );

const NARRATION = 'The validated narration.';
let video: string;
beforeEach( () => {
  vi.clearAllMocks();
  video = mkdtempSync( join( tmpdir(), 'video-' ) );
  process.env.VIDEO_DIR = video;
} );
afterEach( () => {
  rmSync( video, { recursive: true, force: true } );
  delete process.env.VIDEO_DIR;
} );

const audioDir = () => join( video, 'out', 'audio', 'us6000u18k' );
const writeAudio = ( hash: string ) => {
  mkdirSync( audioDir(), { recursive: true } );
  writeFileSync( join( audioDir(), 'narration.mp3' ), 'mp3' );
  writeFileSync( join( audioDir(), 'soundtrack.json' ), '{}' );
  writeFileSync( join( audioDir(), 'narration.sha256' ), `${hash}\n` );
};
const sha = ( text: string ) => createHash( 'sha256' ).update( text ).digest( 'hex' );

describe( 'generate_narration (paid)', () => {
  it( 'makes no ElevenLabs request when artifacts for the same text exist', async () => {
    writeAudio( sha( NARRATION ) );
    const result = await steps.generateNarration( { eventId: 'us6000u18k', narration: NARRATION } );
    expect( runVideoScript ).not.toHaveBeenCalled();
    expect( result.detail ).toMatch( /^reused/ );
  } );

  it( 'generates when the text changed, once, and records the text hash', async () => {
    writeAudio( sha( 'older narration' ) );
    vi.mocked( runVideoScript ).mockResolvedValue( 'ok' );
    await steps.generateNarration( { eventId: 'us6000u18k', narration: NARRATION } );
    expect( runVideoScript ).toHaveBeenCalledTimes( 1 );
    expect( vi.mocked( runVideoScript ).mock.calls[0][1] ).toContain( '--generate' );
    expect( readFileSync( join( audioDir(), 'narration.sha256' ), 'utf8' ).trim() ).toBe( sha( NARRATION ) );
  } );

  it( 'with the reuse-only switch, stops before ElevenLabs when no cached narration matches', async () => {
    vi.stubEnv( steps.NARRATION_REUSE_ONLY_ENV, '1' );
    try {
      await expect( steps.generateNarration( { eventId: 'us6000u18k', narration: `${NARRATION} changed` } ) ).rejects.toThrow( /stopped before ElevenLabs/ );
      expect( runVideoScript ).not.toHaveBeenCalled();
      writeAudio( sha( NARRATION ) );
      expect( ( await steps.generateNarration( { eventId: 'us6000u18k', narration: NARRATION } ) ).detail ).toMatch( /^reused/ );
      expect( runVideoScript ).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  } );

  it( 'turns a CLI failure into a non-retryable error', async () => {
    vi.mocked( runVideoScript ).mockRejectedValue( new Error( 'ElevenLabs returned HTTP 401' ) );
    await expect( steps.generateNarration( { eventId: 'us6000u18k', narration: NARRATION } ) ).rejects.toThrow( 'HTTP 401' );
    expect( runVideoScript ).toHaveBeenCalledTimes( 1 );
  } );
} );

describe( 'render_video', () => {
  it( 'returns the paths from the CLI JSON line', async () => {
    vi.mocked( runVideoScript ).mockResolvedValue( 'noise\n{"eventId":"us6000u18k","mp4":"/v/video.mp4","credits":"/v/credits.txt"}\n' );
    const result = await steps.renderVideo( { eventId: 'us6000u18k' } );
    expect( result ).toMatchObject( { mp4: '/v/video.mp4', credits: '/v/credits.txt' } );
    // --out names the CLI's own default explicitly, so the step and the CLI always agree on the folder.
    expect( vi.mocked( runVideoScript ).mock.calls[0][1] ).toEqual( [
      join( video, 'out', 'packages', 'us6000u18k', 'spec.json' ), join( audioDir(), 'soundtrack.json' ), `--out=${join( video, 'out', 'videos', 'us6000u18k' )}`
    ] );
  } );
} );

describe( 'output root and mock E2E mode', () => {
  afterEach( () => { vi.unstubAllEnvs(); } );

  it( 'QUAKE_VIDEO_OUT_DIR moves every stage, and the CLIs are told the same folders', async () => {
    const isolated = mkdtempSync( join( tmpdir(), 'iso-' ) );
    vi.stubEnv( 'QUAKE_VIDEO_OUT_DIR', isolated );
    try {
      expect( steps.eventPaths( 'x1' ) ).toEqual( { packageDir: join( isolated, 'packages', 'x1' ), audioDir: join( isolated, 'audio', 'x1' ), videoDir: join( isolated, 'videos', 'x1' ) } );
      vi.mocked( runVideoScript ).mockResolvedValue( 'ok' );
      const { normalizeUsgsResponse } = await import( '../quake_news/normalize.js' );
      const { usgsFixtureFor } = await import( '../../e2e/fixtures.js' );
      const event = normalizeUsgsResponse( usgsFixtureFor( 'x1' ) )!;
      await steps.buildSpec( { videoPackage: { provenance: 'usgs-live', approachFrom: 'east', asOfUtc: '2026-11-28T00:00:00.000Z', event, narration: NARRATION } as never } );
      expect( vi.mocked( runVideoScript ).mock.calls[0][1] ).toEqual( [ join( isolated, 'packages', 'x1', 'package.json' ), `--out=${join( isolated, 'packages', 'x1' )}` ] );
      vi.mocked( runVideoScript ).mockResolvedValue( '{"mp4":"m","credits":"c"}' );
      await steps.renderVideo( { eventId: 'x1' } );
      expect( vi.mocked( runVideoScript ).mock.calls[1][1].at( -1 ) ).toBe( `--out=${join( isolated, 'videos', 'x1' )}` );
    } finally {
      rmSync( isolated, { recursive: true, force: true } );
    }
  } );

  it( 'terrain and render hold the cross-worker staging lock while their script runs, and release it', async () => {
    const lock = join( video, 'cache', 'staging.lock' );
    const held: unknown[] = [];
    vi.mocked( runVideoScript ).mockImplementation( async () => { held.push( JSON.parse( readFileSync( lock, 'utf8' ) ).label ); return '{"mp4":"m","credits":"c"}'; } );
    await steps.prepareTerrain( { eventId: 'x1' } );
    await steps.renderVideo( { eventId: 'x1' } );
    expect( held ).toEqual( [ 'prepare_terrain x1', 'render_video x1' ] );
    const { existsSync } = await import( 'node:fs' );
    expect( existsSync( lock ) ).toBe( false );
    vi.mocked( runVideoScript ).mockRejectedValue( new Error( 'render crashed' ) );
    await expect( steps.renderVideo( { eventId: 'x1' } ) ).rejects.toThrow( 'render crashed' );
    expect( existsSync( lock ) ).toBe( false );
  } );

  it( 'terrain runs --offline only in mock mode', async () => {
    vi.mocked( runVideoScript ).mockResolvedValue( 'cached 3 (1 MB); to download 0 (about 0.0 MB)' );
    await steps.prepareTerrain( { eventId: 'x1' } );
    expect( vi.mocked( runVideoScript ).mock.calls[0][1] ).not.toContain( '--offline' );
    vi.stubEnv( 'QUAKE_MOCK_E2E', '1' );
    await steps.prepareTerrain( { eventId: 'x1' } );
    expect( vi.mocked( runVideoScript ).mock.calls[1][1][0] ).toBe( '--offline' );
  } );

  it( 'mock mode forces reuse-only narration: no cache means a stop before ElevenLabs', async () => {
    vi.stubEnv( 'QUAKE_MOCK_E2E', '1' );
    await expect( steps.generateNarration( { eventId: 'us6000u18k', narration: NARRATION } ) ).rejects.toThrow( /Mock E2E mode is set.*stopped before ElevenLabs/ );
    expect( runVideoScript ).not.toHaveBeenCalled();
  } );
} );
