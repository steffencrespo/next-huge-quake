/**
 * Deterministic verification of a drafted journal entry (the journal's equivalent of checkDraft). Nothing the
 * model writes reaches the journal unless it traces back to the evidence:
 *
 * - every evidence/observation claim needs at least one quote that appears verbatim in a collected evidence file;
 * - every number (two or more digits, decimals, amounts, percentages), hash, PR number, USGS event or video ID and
 *   URL in any field must appear in this run's evidence or the human context note (not merely in older entries);
 * - no raw HTML or comment markers (the fingerprint marker cannot be forged), no credential-like strings;
 * - the title must not repeat an existing entry, and referenced entries must exist;
 * - at most MAX_LEARNINGS learnings, with quotes of at most MAX_QUOTE_CHARS characters.
 *
 * A claim that fails is dropped (and reported). A failure in a field that cannot be dropped (title, status,
 * hypothesis, decision, pending) is a blocking problem: the workflow asks for one revision, then rejects.
 */
import { containsCredential, identifiers, parseJournal, sameTitle } from './journal.js';
import type { Claim, EntryDraft, EvidenceBundle, Verification } from './types.js';

export const MIN_QUOTE_CHARS = 12;
/** An entry records at most this many learnings (evidence plus observations); verified extras are dropped, in order. */
export const MAX_LEARNINGS = 8;
/** A quote proves one fact in a few words; a long excerpt is padding the journal does not need. */
export const MAX_QUOTE_CHARS = 300;
const norm = ( s: string ) => s.normalize( 'NFKC' ).replace( /[‘’]/g, '\'' ).replace( /[“”]/g, '"' ).replace( /[‐-―−]/g, '-' ).replace( /\s+/g, ' ' ).trim();

/** Numeric tokens: two or more digits, or any decimal; thousands separators and currency signs removed. */
export function numbers( text: string ): string[] {
  return [ ...text.matchAll( /(?<![\w.])\$?(\d[\d,]*(?:\.\d+)?)%?/g ) ]
    .map( m => m[1].replace( /,/g, '' ).replace( /\.$/, '' ) )
    .filter( n => n.length >= 2 || n.includes( '.' ) );
}
const urls = ( text: string ) => [ ...text.matchAll( /https?:\/\/[^\s)>\]`"']+/g ) ].map( m => m[0].replace( /[.,;:]$/, '' ) );
const hashes = ( text: string ) => [ ...text.matchAll( /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g ) ].map( m => m[0] );

export interface Corpus { text: string; numbers: Set<string>; ids: Set<string>; byFile: Map<string, string> }

/**
 * What a draft may draw facts from: this run's evidence files and the human context note. The existing journal is
 * deliberately excluded: it is full of earlier dates and figures, so a number "traced" to it proves nothing (found by
 * a test: an invented "29" passed because of journal dates like 2026-10-29).
 */
export function buildCorpus( bundle: EvidenceBundle, context?: string ): Corpus {
  const text = [ ...bundle.files.map( f => f.text ), context ?? '' ].join( '\n' );
  return {
    text: norm( text ),
    numbers: new Set( numbers( text ) ),
    ids: new Set( identifiers( text ) ),
    byFile: new Map( bundle.files.map( f => [ f.path, norm( f.text ) ] ) )
  };
}

/** Reasons the free text cannot be traced to the corpus (empty when it can). */
export function untraced( text: string, corpus: Corpus ): string[] {
  const problems: string[] = [];
  for ( const n of numbers( text ) ) if ( !corpus.numbers.has( n ) ) problems.push( `number ${n} is not in the evidence` );
  for ( const id of identifiers( text ) ) if ( !corpus.ids.has( id ) && !corpus.text.includes( id ) ) problems.push( `identifier ${id} is not in the evidence` );
  for ( const h of hashes( text ) ) if ( !corpus.text.includes( h ) ) problems.push( `hash ${h} is not in the evidence` );
  for ( const u of urls( text ) ) if ( !corpus.text.includes( u ) ) problems.push( `URL ${u} is not in the evidence` );
  if ( /<\s*[!a-z/]/i.test( text ) ) problems.push( 'contains raw HTML or a comment marker' );
  if ( containsCredential( text ) ) problems.push( 'contains a credential-like string' );
  return [ ...new Set( problems ) ];
}

function checkClaim( claim: Claim, corpus: Corpus ): string | null {
  if ( !claim.quotes.length ) return 'no supporting quote';
  for ( const q of claim.quotes ) {
    const file = corpus.byFile.get( q.file );
    if ( !file ) return `quote cites ${q.file}, which is not a collected evidence file`;
    const quote = norm( q.text );
    if ( quote.length < MIN_QUOTE_CHARS ) return `quote "${quote}" is too short to verify`;
    if ( quote.length > MAX_QUOTE_CHARS ) return `quote is longer than ${MAX_QUOTE_CHARS} characters; quote only the words that prove the fact`;
    if ( !file.includes( quote ) ) return `quote "${quote.slice( 0, 80 )}" does not appear verbatim in ${q.file}`;
  }
  const problems = untraced( claim.text, corpus );
  return problems.length ? problems.join( '; ' ) : null;
}

export function verifyDraft( draft: EntryDraft, bundle: EvidenceBundle, journal: string, context?: string ): Verification {
  const corpus = buildCorpus( bundle, context );
  const problems: string[] = [];
  const dropped: Verification['dropped'] = [];
  const keep = ( claims: Claim[], kind: string ) => claims.filter( c => {
    const why = checkClaim( c, corpus );
    if ( why ) dropped.push( { item: `${kind}: ${c.text}`, reason: why } );
    return !why;
  } );
  const verifiedEvidence = keep( draft.evidence, 'evidence' );
  const verifiedObservations = keep( draft.observations, 'observation' );
  // Cap at MAX_LEARNINGS without another paid call: keep the first verified ones (evidence first), drop the rest.
  const evidence = verifiedEvidence.slice( 0, MAX_LEARNINGS );
  const observations = verifiedObservations.slice( 0, Math.max( 0, MAX_LEARNINGS - evidence.length ) );
  for ( const c of [ ...verifiedEvidence.slice( evidence.length ), ...verifiedObservations.slice( observations.length ) ] ) {
    dropped.push( { item: c.text, reason: `over the limit of ${MAX_LEARNINGS} learnings per entry` } );
  }

  const fixed: Array<[ string, string ]> = [
    [ 'title', draft.title ], [ 'status', draft.status ], [ 'hypothesis', draft.hypothesis ], [ 'decision', draft.decision ],
    ...draft.pending.map( ( p, i ) => [ `pending ${i + 1}`, p ] as [ string, string ] )
  ];
  for ( const [ field, text ] of fixed ) {
    if ( !text.trim() && field !== 'hypothesis' ) problems.push( `${field} is empty` );
    for ( const p of untraced( text, corpus ) ) problems.push( `${field}: ${p}` );
  }
  if ( draft.title.length > 140 ) problems.push( 'title is longer than 140 characters' );
  if ( !evidence.length ) problems.push( 'no implementation/evidence claim could be verified against the evidence files' );
  const duplicate = sameTitle( journal, draft.title );
  if ( duplicate ) problems.push( `title repeats the existing entry "${duplicate}"` );

  const headings = new Set( parseJournal( journal ).entries.map( e => e.heading ) );
  const relatedEntries = draft.relatedEntries.filter( h => {
    if ( !headings.has( h.trim() ) ) dropped.push( { item: `related entry: ${h}`, reason: 'no such heading in the journal' } );
    return headings.has( h.trim() );
  } );

  return { passed: problems.length === 0, problems, dropped, draft: { ...draft, evidence, observations, relatedEntries } };
}
