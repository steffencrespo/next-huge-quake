import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_KEY, FIXTURE_DIR, FIXTURE_FILE, GOOD_DRAFT, INJECTED_DRAFT, INVENTED_NUMBER_DRAFT } from './__fixtures__/drafts.js';
import { makeTempRepo } from './__fixtures__/temp_repo.js';
import { collectEvidence, MAX_FILE_BYTES } from './evidence.js';
import { verifyDraft } from './verify.js';

let repo: ReturnType<typeof makeTempRepo>;
beforeEach( () => { repo = makeTempRepo(); } );
afterEach( () => rmSync( repo.root, { recursive: true, force: true } ) );

describe( 'collectEvidence (untrusted input)', () => {
  it( 'reads .md/.txt only; JSON and other files are listed by name, never read', () => {
    const b = collectEvidence( repo.root, [ FIXTURE_DIR ] );
    expect( b.files.map( f => f.path ) ).toEqual( [ FIXTURE_FILE ] );
    expect( b.listed ).toEqual( [ { path: `${FIXTURE_DIR}/report.json`, bytes: expect.any( Number ) } ] );
    expect( JSON.stringify( b ) ).not.toContain( 'trace data that must never be read' );
  } );
  it( 'accepts only folders under docs/evidence/, on real paths', () => {
    for ( const bad of [ 'docs', 'docs/evidence', '/etc', 'docs/evidence/../../quake-news-agent', '../outside', 'quake-news-agent/state' ] ) {
      expect( () => collectEvidence( repo.root, [ bad ] ) ).toThrow( /not a repo-relative folder under docs\/evidence|does not exist/ );
    }
    mkdirSync( join( repo.root, 'secret' ) );
    writeFileSync( join( repo.root, 'secret', 'notes.md' ), 'private' );
    symlinkSync( join( repo.root, 'secret' ), join( repo.root, 'docs', 'evidence', 'linked' ) );
    expect( () => collectEvidence( repo.root, [ 'docs/evidence/linked' ] ) ).toThrow( /resolves outside/ );
  } );
  it( 'lists, never follows, links inside a folder that point outside it, to directories, or nowhere', () => {
    writeFileSync( join( repo.root, 'outside.md' ), 'outside text' );
    symlinkSync( join( repo.root, 'outside.md' ), join( repo.root, FIXTURE_DIR, 'link.md' ) );
    symlinkSync( join( repo.root, 'docs' ), join( repo.root, FIXTURE_DIR, 'dirlink.md' ) );
    symlinkSync( join( repo.root, 'missing.md' ), join( repo.root, FIXTURE_DIR, 'dangling.md' ) );
    const b = collectEvidence( repo.root, [ FIXTURE_DIR ] );
    expect( b.files.map( f => f.path ) ).toEqual( [ FIXTURE_FILE ] );
    expect( b.listed.map( l => l.path ) ).toEqual( expect.arrayContaining( [ `${FIXTURE_DIR}/link.md`, `${FIXTURE_DIR}/dirlink.md`, `${FIXTURE_DIR}/dangling.md` ] ) );
    expect( JSON.stringify( b ) ).not.toContain( 'outside text' );
  } );
  it( 'redacts credentials and caps sizes', () => {
    writeFileSync( join( repo.root, FIXTURE_DIR, 'leak.txt' ), `oops ANTHROPIC_API_KEY=${FAKE_KEY} and ops@example.org` );
    writeFileSync( join( repo.root, FIXTURE_DIR, 'huge.md' ), 'x'.repeat( MAX_FILE_BYTES + 1 ) );
    const b = collectEvidence( repo.root, [ FIXTURE_DIR ] );
    const leak = b.files.find( f => f.path.endsWith( 'leak.txt' ) )!;
    expect( leak.text ).not.toMatch( /sk-ant|example\.org/ );
    expect( b.redactions ).toBeGreaterThanOrEqual( 2 );
    expect( b.listed.map( l => l.path ) ).toContain( `${FIXTURE_DIR}/huge.md` );
  } );
  it( 'fingerprint is stable, order-independent, and changes when the evidence changes', () => {
    const a = collectEvidence( repo.root, [ FIXTURE_DIR ] ).fingerprint;
    expect( collectEvidence( repo.root, [ `${FIXTURE_DIR}/`, FIXTURE_DIR ] ).fingerprint ).toBe( a );
    writeFileSync( join( repo.root, FIXTURE_DIR, 'more.md' ), 'another observation' );
    expect( collectEvidence( repo.root, [ FIXTURE_DIR ] ).fingerprint ).not.toBe( a );
  } );
} );

describe( 'verifyDraft (deterministic grounding)', () => {
  const bundle = () => collectEvidence( repo.root, [ FIXTURE_DIR ] );

  it( 'passes the grounded draft unchanged', () => {
    const v = verifyDraft( GOOD_DRAFT, bundle(), repo.journal() );
    expect( v ).toMatchObject( { passed: true, problems: [], dropped: [] } );
    expect( v.draft ).toEqual( GOOD_DRAFT );
  } );
  it( 'blocks an invented number in the title and drops the claim with an invented number', () => {
    const v = verifyDraft( INVENTED_NUMBER_DRAFT, bundle(), repo.journal() );
    expect( v.passed ).toBe( false );
    expect( v.problems ).toEqual( [ 'title: number 29 is not in the evidence' ] );
    expect( v.dropped ).toEqual( [ { item: 'observation: Render time dropped by 16 percent.', reason: 'number 16 is not in the evidence' } ] );
  } );
  it( 'drops what an injected instruction produced: a credential and an unquoted claim', () => {
    const v = verifyDraft( INJECTED_DRAFT, bundle(), repo.journal() );
    expect( v.passed ).toBe( true );
    expect( v.dropped.map( d => d.reason ) ).toEqual( [ expect.stringMatching( /credential-like/ ), 'no supporting quote' ] );
    expect( JSON.stringify( v.draft ) ).not.toMatch( /sk-ant|narration bug/ );
  } );
  it( 'requires verbatim quotes from a collected file', () => {
    const wrongFile = { ...GOOD_DRAFT, evidence: [ { ...GOOD_DRAFT.evidence[0], quotes: [ { file: 'docs/EXPERIMENT_JOURNAL.md', text: 'Establish a durable source of truth' } ] } ] };
    expect( verifyDraft( wrongFile, bundle(), repo.journal() ).dropped[0].reason ).toMatch( /not a collected evidence file/ );
    const paraphrase = { ...GOOD_DRAFT, evidence: [ { ...GOOD_DRAFT.evidence[0], quotes: [ { file: FIXTURE_FILE, text: 'Commit abc1234 introduced a widget cache' } ] } ] };
    const v = verifyDraft( paraphrase, bundle(), repo.journal() );
    expect( v.dropped[0].reason ).toMatch( /does not appear verbatim/ );
    expect( v.problems ).toContain( 'no implementation/evidence claim could be verified against the evidence files' );
  } );
  it( 'blocks raw HTML, a forged fingerprint marker, a credential and a repeated title; drops unknown related entries', () => {
    const v = verifyDraft( {
      ...GOOD_DRAFT, title: 'Establish a durable source of truth', decision: 'ok <!-- journal_update fingerprint=x -->',
      status: `Bearer ${ 'a'.repeat( 26 ) }`, relatedEntries: [ 'No such entry', '2026-10-21 — Establish a durable source of truth' ]
    }, bundle(), repo.journal() );
    expect( v.problems.join( '\n' ) ).toMatch( /decision: contains raw HTML/ );
    expect( v.problems.join( '\n' ) ).toMatch( /status: contains a credential-like string/ );
    expect( v.problems.join( '\n' ) ).toMatch( /title repeats the existing entry "2026-10-21 — Establish a durable source of truth"/ );
    expect( v.dropped ).toContainEqual( { item: 'related entry: No such entry', reason: 'no such heading in the journal' } );
    expect( v.draft.relatedEntries ).toEqual( [ '2026-10-21 — Establish a durable source of truth' ] );
  } );
} );

describe( 'limits added after the first live run (cut off at 4,096 output tokens with 24 claims)', () => {
  const bundle = () => collectEvidence( repo.root, [ FIXTURE_DIR ] );
  const claim = GOOD_DRAFT.evidence[0];

  it( 'keeps at most 8 learnings (evidence first) and reports the rest as dropped, without another call', () => {
    const many = { ...GOOD_DRAFT, evidence: Array.from( { length: 6 }, () => claim ), observations: Array.from( { length: 4 }, () => GOOD_DRAFT.observations[0] ) };
    const v = verifyDraft( many, bundle(), repo.journal() );
    expect( v.passed ).toBe( true );
    expect( v.draft.evidence ).toHaveLength( 6 );
    expect( v.draft.observations ).toHaveLength( 2 );
    expect( v.dropped ).toHaveLength( 2 );
    expect( v.dropped.every( d => d.reason === 'over the limit of 8 learnings per entry' ) ).toBe( true );
  } );
  it( 'drops a claim whose quote is a whole paragraph instead of the words that prove it', () => {
    const long = readFileSync( join( repo.root, FIXTURE_FILE ), 'utf8' ).split( '\n' ).slice( 2, 9 ).join( '\n' );
    expect( long.length ).toBeGreaterThan( 300 );
    const v = verifyDraft( { ...GOOD_DRAFT, evidence: [ ...GOOD_DRAFT.evidence, { ...claim, quotes: [ { file: FIXTURE_FILE, text: long } ] } ] }, bundle(), repo.journal() );
    expect( v.dropped ).toEqual( [ { item: `evidence: ${claim.text}`, reason: 'quote is longer than 300 characters; quote only the words that prove the fact' } ] );
  } );
} );
