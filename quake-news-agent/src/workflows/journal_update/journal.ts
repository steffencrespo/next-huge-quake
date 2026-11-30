/**
 * Pure logic for docs/EXPERIMENT_JOURNAL.md: index, render, insert, diff. No I/O, so the workflow steps and the
 * apply script (src/journal/apply.ts) use exactly the same rules.
 *
 * Insertion keeps every existing byte: the new entry goes immediately before "## Open questions and measurements",
 * followed by the "---" separator the recent entries use. Each generated entry carries an HTML comment with the
 * fingerprint of its evidence set, invisible when rendered; a second run or a second apply finds it and stops.
 */
import { createHash } from 'node:crypto';
import type { EntryDraft, JournalIndex } from './types.js';

export const JOURNAL_PATH = 'docs/EXPERIMENT_JOURNAL.md';
export const ANCHOR = '## Open questions and measurements';
const MARKER_RE = /<!-- journal_update fingerprint=([a-f0-9]{64}) -->/g;

export const sha256 = ( text: string | Buffer ) => createHash( 'sha256' ).update( text ).digest( 'hex' );

/** Credential-like strings. Evidence is redacted with these; a proposal containing any is refused. */
export const CREDENTIAL_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9]{2,}[-_][A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /x-api-key\s*[:=]\s*\S{8,}/gi,
  /\b(?:ANTHROPIC|OPENAI|ELEVENLABS)_API_KEY\s*=\s*\S+/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
];

export function redact( text: string ): { text: string; count: number } {
  let count = 0;
  let out = text;
  for ( const re of CREDENTIAL_PATTERNS ) {
    out = out.replace( re, () => { count++; return '[REDACTED]'; } );
  }
  return { text: out, count };
}
export const containsCredential = ( text: string ) => CREDENTIAL_PATTERNS.some( re => new RegExp( re.source, re.flags.replace( 'g', '' ) ).test( text ) );

/** Identifiers that tie an entry to evidence: PRs, commits, USGS events, YouTube IDs, workflow IDs. */
export function identifiers( text: string ): string[] {
  const ids = new Set<string>();
  for ( const m of text.matchAll( /(?:#|pull\/)(\d{1,5})\b/g ) ) ids.add( `#${m[1]}` );
  for ( const m of text.matchAll( /\b(?:us|ci|nc|ak|hv|uw|nn|pr|mb|at|pt|us7)[0-9]{4,}[a-z0-9]{0,6}\b/g ) ) ids.add( m[0] );
  for ( const m of text.matchAll( /`([0-9a-f]{7,40})`/g ) ) ids.add( m[1].slice( 0, 7 ) );
  for ( const m of text.matchAll( /youtu\.be\/([A-Za-z0-9_-]{11})/g ) ) ids.add( m[1] );
  return [ ...ids ].sort();
}

export interface ParsedEntry { heading: string; start: number; end: number; text: string }

/** Splits the journal into `## ` sections. The header (title, purpose) and the trailing sections are not entries. */
export function parseJournal( journal: string ): { entries: ParsedEntry[]; anchorOffset: number } {
  const anchorMatches = [ ...journal.matchAll( new RegExp( `^${ANCHOR.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' )}$`, 'gm' ) ) ];
  if ( anchorMatches.length !== 1 ) throw new Error( `The journal must contain exactly one "${ANCHOR}" heading (found ${anchorMatches.length}).` );
  const anchorOffset = anchorMatches[0].index!;
  const headings = [ ...journal.matchAll( /^## (\d{4}-\d{2}-\d{2}.*)$/gm ) ].filter( m => m.index! < anchorOffset );
  const entries = headings.map( ( m, i ) => {
    const start = m.index!;
    const end = i + 1 < headings.length ? headings[i + 1].index! : anchorOffset;
    return { heading: m[1].trim(), start, end, text: journal.slice( start, end ) };
  } );
  return { entries, anchorOffset };
}

export const fingerprintsIn = ( journal: string ) => [ ...journal.matchAll( MARKER_RE ) ].map( m => m[1] );

const normalizeTitle = ( s: string ) => s.toLowerCase().replace( /[^a-z0-9]+/g, ' ' ).trim();
export const headingFor = ( date: string, title: string ) => `${date} — ${title.trim()}`;

/** Index the model sees: every heading with its identifiers, plus full text of the latest and related entries. */
export function indexJournal( journal: string, evidenceText: string, latest = 2, maxRelated = 4 ): JournalIndex {
  const { entries } = parseJournal( journal );
  const evidenceIds = new Set( identifiers( evidenceText ) );
  const refs = entries.map( e => ( { heading: e.heading, ids: identifiers( e.text ) } ) );
  const relatedIdx = new Set<number>( entries.map( ( _, i ) => i ).slice( -latest ) );
  refs.forEach( ( r, i ) => { if ( relatedIdx.size < latest + maxRelated && r.ids.some( id => evidenceIds.has( id ) ) ) relatedIdx.add( i ); } );
  return {
    sha256: sha256( journal ),
    entries: refs,
    related: [ ...relatedIdx ].sort( ( a, b ) => a - b ).map( i => ( { heading: entries[i].heading, text: entries[i].text.trim() } ) ),
    fingerprints: fingerprintsIn( journal )
  };
}

/** Existing entry with the same normalized title, if any. */
export function sameTitle( journal: string, title: string ): string | null {
  const wanted = normalizeTitle( title );
  const hit = parseJournal( journal ).entries.find( e => normalizeTitle( e.heading.replace( /^\d{4}-\d{2}-\d{2}(?:\s+(?:to|and)\s+\d{4}-\d{2}-\d{2})?\s+—\s+/, '' ) ) === wanted );
  return hit?.heading ?? null;
}

const LABEL_TEXT = { repo: 'repo', metric: 'metric', reported: 'reported', editorial: 'editorial' } as const;
const oneLine = ( s: string ) => s.replace( /\s*\n\s*/g, ' ' ).trim();

/** Markdown in the journal's lightweight format. Model text is inserted as plain lines; nothing it returns is raw HTML. */
export function renderEntry( date: string, draft: EntryDraft, fingerprint: string, sources: string[] ): string {
  const lines: string[] = [
    `## ${headingFor( date, oneLine( draft.title ) )}`,
    `<!-- journal_update fingerprint=${fingerprint} -->`,
    '',
    `**Status:** ${oneLine( draft.status )}`,
    '',
    `**Hypothesis:** ${oneLine( draft.hypothesis )}`,
    '',
    '**Implementation / evidence:**',
    ...draft.evidence.map( c => `- **[${LABEL_TEXT[c.label]}]** ${oneLine( c.text )}` )
  ];
  if ( draft.observations.length ) {
    lines.push( '', '**Observation:**', ...draft.observations.map( c => `- **[${LABEL_TEXT[c.label]}]** ${oneLine( c.text )}` ) );
  }
  lines.push( '', `**Decision / learning:** ${oneLine( draft.decision )}` );
  if ( draft.pending.length ) {
    lines.push( '', '**Follow-up (pending, not yet validated):**', ...draft.pending.map( ( p, i ) => `${i + 1}. ${oneLine( p )}` ) );
  }
  if ( draft.relatedEntries.length ) {
    lines.push( '', `**Related entries:** ${draft.relatedEntries.map( h => `"${oneLine( h )}"` ).join( '; ' )}` );
  }
  lines.push( '', `**Sources:** ${sources.map( s => `\`${s}\`` ).join( ', ' )} (local evidence, not in Git)` );
  return `${lines.join( '\n' )}\n`;
}

/** The journal with `entry` inserted before the anchor, followed by the "---" separator. Every other byte is kept. */
export function insertEntry( journal: string, entry: string ): string {
  const { anchorOffset } = parseJournal( journal );
  const before = journal.slice( 0, anchorOffset );
  if ( !/\n---\n\n$/.test( before ) ) throw new Error( `Expected "---" and a blank line right before "${ANCHOR}".` );
  return `${before}${entry.replace( /\n*$/, '\n' )}\n---\n\n${journal.slice( anchorOffset )}`;
}

/** True when `after` is exactly `before` with one contiguous block inserted (no existing byte changed or removed). */
export function isPureInsertion( before: string, after: string ): boolean {
  if ( after.length <= before.length ) return false;
  let head = 0;
  while ( head < before.length && before[head] === after[head] ) head++;
  const inserted = after.length - before.length;
  return before.slice( head ) === after.slice( head + inserted );
}

/** Unified diff of a pure insertion, with 3 lines of context. */
export function insertionDiff( before: string, after: string, path = JOURNAL_PATH ): string {
  const a = before.split( '\n' );
  const b = after.split( '\n' );
  let i = 0;
  while ( i < a.length && a[i] === b[i] ) i++;
  const added = b.length - a.length;
  const ctxStart = Math.max( 0, i - 3 );
  const tailEnd = Math.min( a.length, i + 3 );
  const out = [ `--- a/${path}`, `+++ b/${path}`, `@@ -${ctxStart + 1},${tailEnd - ctxStart} +${ctxStart + 1},${tailEnd - ctxStart + added} @@` ];
  for ( let k = ctxStart; k < i; k++ ) out.push( ` ${a[k]}` );
  for ( let k = i; k < i + added; k++ ) out.push( `+${b[k]}` );
  for ( let k = i; k < tailEnd; k++ ) out.push( ` ${a[k]}` );
  return `${out.join( '\n' )}\n`;
}
