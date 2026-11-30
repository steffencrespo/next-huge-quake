/** Pure journal logic, against the committed docs/EXPERIMENT_JOURNAL.md (read only). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FAKE_KEY, GOOD_DRAFT } from './__fixtures__/drafts.js';
import { REAL_JOURNAL } from './__fixtures__/temp_repo.js';
import {
  ANCHOR, containsCredential, fingerprintsIn, identifiers, indexJournal, insertEntry, insertionDiff, isPureInsertion,
  parseJournal, redact, renderEntry, sameTitle
} from './journal.js';

const journal = readFileSync( REAL_JOURNAL, 'utf8' );
const FP = 'a'.repeat( 64 );
const entry = renderEntry( '2026-11-30', GOOD_DRAFT, FP, [ 'docs/evidence/mock-journal-fixture' ] );

describe( 'parse and index the real journal', () => {
  it( 'finds the dated entries before the open-questions section and nothing after it', () => {
    const { entries, anchorOffset } = parseJournal( journal );
    expect( entries.length ).toBeGreaterThan( 20 );
    expect( entries[0].heading ).toBe( '2026-10-21 — Establish a durable source of truth' );
    expect( entries.some( e => /^2026-11-28 — Breaking news: Los Angeles M5.0/.test( e.heading ) ) ).toBe( true );
    expect( entries.at( -1 )!.end ).toBe( anchorOffset );
    expect( journal.slice( anchorOffset ) ).toMatch( new RegExp( `^${ANCHOR}` ) );
  } );
  it( 'indexes identifiers and picks the latest plus evidence-related entries', () => {
    const idx = indexJournal( journal, 'The LA Short itPWSOzLfp4 and USGS ci41581136; Japan us7000tuku.' );
    const la = idx.entries.find( e => /Los Angeles M5.0/.test( e.heading ) )!;
    expect( la.ids ).toEqual( expect.arrayContaining( [ 'ci41581136', 'itPWSOzLfp4' ] ) );
    expect( idx.related.map( r => r.heading ).some( h => /Japan M6.0/.test( h ) ) ).toBe( true );
    // Entries applied by journal_update carry one fingerprint marker each.
    expect( idx.fingerprints ).toEqual( fingerprintsIn( journal ) );
    expect( identifiers( 'PR #78, https://github.com/x/y/pull/77, `04dffba`, youtu.be/itPWSOzLfp4' ) ).toEqual( [ '#77', '#78', '04dffba', 'itPWSOzLfp4' ] );
  } );
  it( 'recognises a repeated title, ignoring the date and punctuation', () => {
    expect( sameTitle( journal, 'Establish a durable source of truth' ) ).toBe( '2026-10-21 — Establish a durable source of truth' );
    expect( sameTitle( journal, 'establish a DURABLE source of truth!' ) ).not.toBeNull();
    expect( sameTitle( journal, GOOD_DRAFT.title ) ).toBeNull();
  } );
} );

describe( 'render and insert', () => {
  it( 'renders the journal format with labels, a single fingerprint marker and sources', () => {
    expect( entry.split( '\n' ).slice( 0, 2 ) ).toEqual( [ '## 2026-11-30 — Mock fixture: widget cache shortens renders', `<!-- journal_update fingerprint=${FP} -->` ] );
    expect( entry ).toContain( '- **[repo]** Commit `abc1234` added the widget cache.' );
    expect( entry ).toContain( '- **[metric]** The cache test suite passed 42/42 tests.' );
    expect( entry ).toContain( '**Follow-up (pending, not yet validated):**\n1. Validate the cache on a live run.' );
    expect( entry ).toContain( '**Sources:** `docs/evidence/mock-journal-fixture` (local evidence, not in Git)' );
    expect( fingerprintsIn( entry ) ).toEqual( [ FP ] );
  } );
  it( 'keeps model text on one line: it cannot start a heading or a separator', () => {
    const sneaky = renderEntry( '2026-11-30', { ...GOOD_DRAFT, decision: 'ok\n## Fake heading\n---' }, FP, [] );
    expect( sneaky ).not.toMatch( /^## Fake heading$/m );
    expect( sneaky ).not.toMatch( /^---$/m );
  } );
  it( 'inserts before "Open questions" with the --- separator and changes no existing byte', () => {
    const after = insertEntry( journal, entry );
    expect( isPureInsertion( journal, after ) ).toBe( true );
    expect( after.indexOf( entry ) ).toBeLessThan( after.indexOf( ANCHOR ) );
    expect( after ).toContain( `${entry}\n---\n\n${ANCHOR}` );
    expect( after.slice( 0, after.indexOf( entry ) ) ).toBe( journal.slice( 0, parseJournal( journal ).anchorOffset ) );
    const diff = insertionDiff( journal, after );
    expect( diff.split( '\n' ).filter( l => l.startsWith( '-' ) && !l.startsWith( '---' ) ) ).toEqual( [] );
    expect( diff ).toContain( '+## 2026-11-30 — Mock fixture: widget cache shortens renders' );
  } );
  it( 'detects anything that is not a single pure insertion', () => {
    const after = insertEntry( journal, entry );
    expect( isPureInsertion( journal, after.replace( 'Establish a durable', 'Establish a lasting' ) ) ).toBe( false );
    expect( isPureInsertion( journal, journal ) ).toBe( false );
    expect( () => insertEntry( journal.replace( `---\n\n${ANCHOR}`, ANCHOR ), entry ) ).toThrow( /Expected "---"/ );
    expect( () => insertEntry( `${journal}\n${ANCHOR}\n`, entry ) ).toThrow( /exactly one/ );
  } );
} );

describe( 'credentials', () => {
  it( 'redacts and detects credential-like strings, e-mail addresses included', () => {
    const r = redact( `key ${FAKE_KEY} and ANTHROPIC_API_KEY=whatever and me@example.com` );
    expect( r.count ).toBe( 3 );
    expect( r.text ).not.toMatch( /sk-ant|whatever|example\.com/ );
    expect( containsCredential( 'Bearer abcdefghijklmnop1234' ) ).toBe( true );
    expect( containsCredential( 'The key check returned HTTP 200.' ) ).toBe( false );
    expect( containsCredential( journal ) ).toBe( false );
  } );
} );
