/**
 * Playlist eventual-consistency recovery. No network: a scripted fake API stands in for YouTube, `sleep` is instant, and
 * publish/state.json lives in a temporary NHQ_VIDEO_DIR so persistence across "crashes" and reruns is real.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHash, loadManifest, type Manifest } from './manifest.js';
import { ensurePlaylistMembership, READBACK_DELAYS_MS, REINSERT_MIN_AGE_MS, releaseStaleInsert, type PlaylistApi, type PlaylistItem } from './playlist.js';
import { playlistPreflight, uploadPreflight } from './publish.js';
import { loadState, saveRecord, type UploadRecord } from './state.js';
import { ApiError } from './youtube.js';

// Any real network call fails the test: nothing here may reach YouTube.
beforeAll( () => { vi.stubGlobal( 'fetch', () => { throw new Error( 'network is disabled in playlist tests' ); } ); } );
afterAll( () => { vi.unstubAllGlobals(); } );

/** Loaded before any test points NHQ_VIDEO_DIR at a temp dir (manifests resolve through it too). */
const CHILE = loadManifest( 'chile1960' );
const ID = 'test-video';
const PL = 'PLPsR74lIhWgI';
const VID = 'vid123';
const item = ( id = 'item1' ): PlaylistItem => ( { id, videoId: VID, playlistId: PL } );

/** Fake YouTube: `reads` is consumed one entry per find() call (the last entry repeats); every call is recorded. */
function fakeApi( reads: PlaylistItem[][], insert: () => Promise<PlaylistItem> = async () => item() ) {
  const calls: string[] = [];
  let i = 0;
  const api: PlaylistApi = {
    find: async () => { calls.push( 'find' ); return reads[ Math.min( i++, reads.length - 1 ) ]; },
    insert: async () => { calls.push( 'insert' ); return insert(); },
  };
  return { api, calls, inserts: () => calls.filter( c => c === 'insert' ).length, finds: () => calls.filter( c => c === 'find' ).length };
}

const slept: number[] = [];
const run = ( api: PlaylistApi, delaysMs?: number[] ) =>
  ensurePlaylistMembership( { id: ID, playlistId: PL, videoId: VID, api, rerun: `playlist ${ ID } --confirm`, delaysMs, sleep: async ms => { slept.push( ms ); } } );
const rec = (): UploadRecord => loadState()[ ID ];

describe( 'playlist membership recovery', () => {
  let dir: string;
  beforeEach( () => {
    dir = mkdtempSync( join( tmpdir(), 'nhq-playlist-' ) );
    mkdirSync( join( dir, 'publish' ) );
    process.env.NHQ_VIDEO_DIR = dir;
    slept.length = 0;
    saveRecord( ID, { status: 'uploaded', videoId: VID, contentHash: 'h', fileSize: 1 } );
  } );
  afterEach( () => { delete process.env.NHQ_VIDEO_DIR; rmSync( dir, { recursive: true, force: true } ); } );

  it( 'A: membership already exists -> no insert', async () => {
    const f = fakeApi( [ [ item( 'existing' ) ] ] );
    expect( await run( f.api ) ).toEqual( { itemId: 'existing', inserted: false, readBacks: 1 } );
    expect( f.calls ).toEqual( [ 'find' ] );
    expect( rec() ).toMatchObject( { status: 'playlisted', playlistItemId: 'existing' } );
    expect( rec().playlistInsert ).toBeUndefined();
  } );

  it( 'B: insert -> immediate membership -> success', async () => {
    const f = fakeApi( [ [], [ item() ] ] );
    expect( await run( f.api ) ).toEqual( { itemId: 'item1', inserted: true, readBacks: 2 } );
    expect( f.calls ).toEqual( [ 'find', 'insert', 'find' ] );
    expect( rec() ).toMatchObject( { status: 'playlisted', playlistItemId: 'item1' } );
    expect( rec().playlistInsert ).toBeUndefined();
  } );

  it( 'C: insert -> several empty read-backs -> membership appears -> success (the ~20 s LA lag)', async () => {
    // Empty initial read, then 4 empty read-backs (2+3+5+8 = 18 s), visible on the 5th (after 30 s cumulative).
    const f = fakeApi( [ [], [], [], [], [], [ item() ] ] );
    expect( await run( f.api ) ).toEqual( { itemId: 'item1', inserted: true, readBacks: 6 } );
    expect( f.inserts() ).toBe( 1 );
    expect( slept ).toEqual( READBACK_DELAYS_MS.slice( 0, 5 ) );
    expect( slept.reduce( ( a, b ) => a + b, 0 ) ).toBeGreaterThan( 20000 );
    expect( rec().status ).toBe( 'playlisted' );
  } );

  it( 'D: insert acknowledged -> read-back window expires -> recoverable state retained, clear message', async () => {
    const f = fakeApi( [ [] ] );
    await expect( run( f.api ) ).rejects.toThrow( /still not visible after 8 read-backs \(~80 s\).*will NOT insert again/s );
    expect( f.inserts() ).toBe( 1 );
    expect( f.finds() ).toBe( 1 + READBACK_DELAYS_MS.length );
    expect( rec().status ).toBe( 'uploaded' );
    expect( rec().playlistInsert ).toMatchObject( { status: 'acknowledged', itemId: 'item1' } );
    // Persisted on disk, not just in memory: a crash or new process sees it.
    expect( JSON.parse( readFileSync( join( dir, 'publish', 'state.json' ), 'utf8' ) )[ ID ].playlistInsert.status ).toBe( 'acknowledged' );
  } );

  it( 'E: rerun after D -> no second insert; reconciliation succeeds', async () => {
    await expect( run( fakeApi( [ [] ] ).api ) ).rejects.toThrow( /will NOT insert again/ );
    const rerun = fakeApi( [ [], [], [ item() ] ] );
    expect( await run( rerun.api ) ).toEqual( { itemId: 'item1', inserted: false, readBacks: 3 } );
    expect( rerun.inserts() ).toBe( 0 );
    expect( rec() ).toMatchObject( { status: 'playlisted', playlistItemId: 'item1' } );
    expect( rec().playlistInsert ).toBeUndefined();
  } );

  it( 'E2: a rerun that still sees nothing keeps failing safely and never inserts', async () => {
    await expect( run( fakeApi( [ [] ] ).api ) ).rejects.toThrow();
    const rerun = fakeApi( [ [] ] );
    await expect( run( rerun.api ) ).rejects.toThrow( /will NOT insert again/ );
    expect( rerun.inserts() ).toBe( 0 );
    expect( rec().playlistInsert?.status ).toBe( 'acknowledged' );
  } );

  it( 'F: duplicate memberships -> hard failure, before and after an insert, state untouched', async () => {
    const before = fakeApi( [ [ item( 'a' ), item( 'b' ) ] ] );
    await expect( run( before.api ) ).rejects.toThrow( /2 memberships.*a, b.*human/ );
    expect( before.inserts() ).toBe( 0 );
    expect( rec().status ).toBe( 'uploaded' );

    const after = fakeApi( [ [], [], [ item( 'a' ), item( 'b' ) ] ] );
    await expect( run( after.api ) ).rejects.toThrow( /2 memberships/ );
    expect( after.inserts() ).toBe( 1 );
    expect( rec().status ).toBe( 'uploaded' );
    expect( rec().playlistInsert?.status ).toBe( 'acknowledged' );
  } );

  it( 'an insert whose response is lost (network error) is recorded as requested; the rerun only reads back', async () => {
    const lost = fakeApi( [ [] ], async () => { throw new TypeError( 'fetch failed' ); } );
    await expect( run( lost.api ) ).rejects.toThrow( /outcome unknown.*will NOT insert again/s );
    expect( rec().playlistInsert ).toMatchObject( { status: 'requested' } );
    const rerun = fakeApi( [ [], [ item() ] ] );
    expect( await run( rerun.api ) ).toMatchObject( { inserted: false } );
    expect( rerun.inserts() ).toBe( 0 );
  } );

  it( 'a 5xx is treated as unknown (kept); a definite 4xx rejection clears the intent so a rerun may insert', async () => {
    await expect( run( fakeApi( [ [] ], async () => { throw new ApiError( 'backend', 503 ); } ).api ) ).rejects.toThrow( /outcome unknown/ );
    expect( rec().playlistInsert?.status ).toBe( 'requested' );

    saveRecord( ID, { status: 'uploaded', playlistInsert: undefined } );
    await expect( run( fakeApi( [ [] ], async () => { throw new ApiError( 'quotaExceeded', 403 ); } ).api ) ).rejects.toThrow( /quotaExceeded/ );
    expect( rec().playlistInsert ).toBeUndefined();
    const retry = fakeApi( [ [], [ item() ] ] );
    expect( await run( retry.api ) ).toMatchObject( { inserted: true } );
    expect( retry.inserts() ).toBe( 1 );
  } );

  it( 'crash after the intent is persisted but before the request is sent: reruns never insert and name the safe recovery', async () => {
    // What a crash between saveRecord(requested) and api.insert() leaves on disk.
    saveRecord( ID, { status: 'uploaded', playlistInsert: { status: 'requested', requestedAt: '2026-11-28T20:00:00.000Z' } } );
    for ( let attempt = 0; attempt < 3; attempt++ ) {
      const rerun = fakeApi( [ [] ] );
      await expect( run( rerun.api ) ).rejects.toThrow( /will NOT insert again.*--reinsert --confirm.*do not edit publish\/state\.json/s );
      expect( rerun.inserts() ).toBe( 0 );
    }
    expect( rec().playlistInsert ).toMatchObject( { status: 'requested' } );
    expect( rec().status ).toBe( 'uploaded' );
  } );

  it( 'ambiguous statuses (408, 409, 500, 502, 503) keep the intent: a rerun never inserts a second time', async () => {
    for ( const status of [ 408, 409, 500, 502, 503 ] ) {
      saveRecord( ID, { status: 'uploaded', playlistInsert: undefined } );
      await expect( run( fakeApi( [ [] ], async () => { throw new ApiError( 'ambiguous', status ); } ).api ) ).rejects.toThrow( /outcome unknown/ );
      expect( rec().playlistInsert?.status ).toBe( 'requested' );
      const rerun = fakeApi( [ [], [ item() ] ] );
      expect( await run( rerun.api ) ).toMatchObject( { inserted: false } );
      expect( rerun.inserts() ).toBe( 0 );
    }
  } );

  it( 'definite refusals (400, 401, 403, 404, 429) clear the intent', async () => {
    for ( const status of [ 400, 401, 403, 404, 429 ] ) {
      saveRecord( ID, { status: 'uploaded', playlistInsert: undefined } );
      await expect( run( fakeApi( [ [] ], async () => { throw new ApiError( 'refused', status ); } ).api ) ).rejects.toThrow( /refused/ );
      expect( rec().playlistInsert ).toBeUndefined();
    }
  } );

  it( 'a mismatching insert response is recorded (never repeated) and fails loudly', async () => {
    const f = fakeApi( [ [] ], async () => ( { id: 'x', videoId: 'other', playlistId: PL } ) );
    await expect( run( f.api ) ).rejects.toThrow( /does not match.*will not be repeated/ );
    expect( rec().playlistInsert ).toMatchObject( { status: 'acknowledged', itemId: 'x' } );
    const rerun = fakeApi( [ [] ] );
    await expect( run( rerun.api ) ).rejects.toThrow();
    expect( rerun.inserts() ).toBe( 0 );
  } );

  it( 'keeps a scheduled or published status when verifying membership', async () => {
    saveRecord( ID, { status: 'published' } );
    await run( fakeApi( [ [ item() ] ] ).api );
    expect( rec().status ).toBe( 'published' );
  } );

  it( 'refuses when state does not record this video', async () => {
    saveRecord( ID, { status: 'uploaded', videoId: 'someoneElse' } );
    const f = fakeApi( [ [] ] );
    await expect( run( f.api ) ).rejects.toThrow( /does not record video/ );
    expect( f.calls ).toEqual( [] );
  } );
} );

describe( 'guarded release of an unresolved insert (playlist --reinsert --confirm)', () => {
  let dir: string;
  const requestedAt = '2026-11-28T20:00:00.000Z';
  const old = new Date( Date.parse( requestedAt ) + REINSERT_MIN_AGE_MS );
  const release = ( api: PlaylistApi, now: Date ) => releaseStaleInsert( { id: ID, playlistId: PL, videoId: VID, api, now } );
  beforeEach( () => {
    dir = mkdtempSync( join( tmpdir(), 'nhq-release-' ) );
    mkdirSync( join( dir, 'publish' ) );
    process.env.NHQ_VIDEO_DIR = dir;
    saveRecord( ID, { status: 'uploaded', videoId: VID, contentHash: 'h', fileSize: 1, playlistInsert: { status: 'requested', requestedAt } } );
  } );
  afterEach( () => { delete process.env.NHQ_VIDEO_DIR; rmSync( dir, { recursive: true, force: true } ); } );

  it( 'refuses while the record is younger than the minimum age, without reading YouTube or changing state', async () => {
    const f = fakeApi( [ [] ] );
    await expect( release( f.api, new Date( old.getTime() - 1 ) ) ).rejects.toThrow( /too recent/ );
    expect( f.calls ).toEqual( [] );
    expect( rec().playlistInsert?.status ).toBe( 'requested' );
  } );
  it( 'old record and zero memberships: released, then exactly one new insert, itself recorded', async () => {
    expect( await release( fakeApi( [ [] ] ).api, old ) ).toBe( 'released' );
    expect( rec().playlistInsert ).toBeUndefined();
    const next = fakeApi( [ [], [] ] );
    await expect( run( next.api ) ).rejects.toThrow( /still not visible/ );
    expect( next.inserts() ).toBe( 1 );
    expect( rec().playlistInsert?.status ).toBe( 'acknowledged' );
    // The new record protects against a second insert in turn.
    const again = fakeApi( [ [] ] );
    await expect( run( again.api ) ).rejects.toThrow();
    expect( again.inserts() ).toBe( 0 );
  } );
  it( 'membership present: nothing released, a normal run reconciles without inserting', async () => {
    expect( await release( fakeApi( [ [ item() ] ] ).api, old ) ).toBe( 'present' );
    expect( rec().playlistInsert?.status ).toBe( 'requested' );
    const f = fakeApi( [ [ item() ] ] );
    expect( await run( f.api ) ).toMatchObject( { inserted: false } );
    expect( f.inserts() ).toBe( 0 );
  } );
  it( 'duplicate memberships: hard error, record kept', async () => {
    await expect( release( fakeApi( [ [ item( 'a' ), item( 'b' ) ] ] ).api, old ) ).rejects.toThrow( /2 memberships/ );
    expect( rec().playlistInsert?.status ).toBe( 'requested' );
  } );
  it( 'an acknowledged record ages from its acknowledgement, and no record means nothing to release', async () => {
    const ackAt = new Date( old.getTime() + 60000 ).toISOString();
    saveRecord( ID, { status: 'uploaded', playlistInsert: { status: 'acknowledged', requestedAt, itemId: 'i', acknowledgedAt: ackAt } } );
    await expect( release( fakeApi( [ [] ] ).api, old ) ).rejects.toThrow( /too recent/ );
    saveRecord( ID, { status: 'uploaded', playlistInsert: undefined } );
    expect( await release( fakeApi( [ [] ] ).api, old ) ).toBe( 'nothing-recorded' );
  } );
} );

describe( 'G: upload guards are unchanged', () => {
  const m = (): Manifest => { const x = { ...CHILE, approval: undefined }; return { ...x, approval: { status: 'approved', approvedAt: 'now', contentHash: contentHash( x ) } }; };

  it( 'an interrupted upload still resumes from its saved session', () => {
    const a = m();
    const r = uploadPreflight( a, { chile1960: { status: 'uploading', uploadUrl: 'u', contentHash: contentHash( a ), fileSize: 1, updatedAt: '' } }, [] );
    expect( r.problems ).toEqual( [] );
    expect( r.warnings.join() ).toMatch( /RESUMED/ );
  } );
  it( 'an uploaded video is never uploaded again; the message points at the playlist command', () => {
    const a = m();
    const r = uploadPreflight( a, { chile1960: { status: 'uploaded', videoId: 'abc', contentHash: contentHash( a ), fileSize: 1, updatedAt: '', playlistInsert: { status: 'acknowledged', requestedAt: '', itemId: 'i' } } }, [] );
    expect( r.problems.join() ).toMatch( /Already uploaded.*Not uploading again.*playlist chile1960 --confirm/ );
  } );
  it( 'playlist preflight needs an uploaded, approved, unchanged manifest and flags a recorded insert', () => {
    const a = m();
    expect( playlistPreflight( a, {} ).problems.join() ).toMatch( /not uploaded/ );
    expect( playlistPreflight( a, { chile1960: { status: 'uploading', uploadUrl: 'u', contentHash: contentHash( a ), fileSize: 1, updatedAt: '' } } ).problems.join() ).toMatch( /not uploaded/ );
    const up = { status: 'uploaded', videoId: 'abc', contentHash: contentHash( a ), fileSize: 1, updatedAt: '' } as const;
    expect( playlistPreflight( a, { chile1960: up } ) ).toEqual( { problems: [], warnings: [] } );
    expect( playlistPreflight( { ...a, approval: undefined }, { chile1960: up } ).problems.join() ).toMatch( /not approved/ );
    expect( playlistPreflight( a, { chile1960: { ...up, contentHash: 'other' } } ).problems.join() ).toMatch( /differs/ );
    expect( playlistPreflight( a, { chile1960: { ...up, playlistInsert: { status: 'requested', requestedAt: '' } } } ).warnings.join() ).toMatch( /never repeated/ );
  } );
} );
