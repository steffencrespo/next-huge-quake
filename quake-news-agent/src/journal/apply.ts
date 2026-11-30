/**
 * Applies a journal_update proposal to docs/EXPERIMENT_JOURNAL.md, only after human approval. No LLM, no commit.
 *
 *   npm run journal:apply -- <proposal dir>             dry run: checks everything, prints the diff, writes nothing
 *   npm run journal:apply -- <proposal dir> --confirm   writes the journal (atomic), then stops; you commit yourself
 *
 * Refuses unless: the proposal is inside quake-news-agent/state/journal/ and untampered (entry.md matches
 * proposal.json); the target is the canonical docs/EXPERIMENT_JOURNAL.md (a regular file, never the untracked
 * root-level copy or a symlink); the journal still has the hash the proposal was made from; and the result is exactly
 * one inserted block with the recorded hash. Running it again after a successful apply reports "already applied".
 */
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside } from '../shared/mock_e2e.js';
import { journalProposalsDir, repoRoot } from '../shared/repo_paths.js';
import {
  containsCredential, fingerprintsIn, insertEntry, insertionDiff, isPureInsertion, JOURNAL_PATH, sameTitle, sha256
} from '../workflows/journal_update/journal.js';
import { proposalSchema } from '../workflows/journal_update/types.js';

export type ApplyResult =
  | { status: 'dry_run'; diff: string; heading: string }
  | { status: 'applied'; diff: string; heading: string; journalSha256: string }
  | { status: 'already_applied'; heading: string };

export class ApplyRefused extends Error {}

export function applyProposal( proposalDir: string, { confirm = false, root = repoRoot() } = {} ): ApplyResult {
  const refuse = ( why: string ): never => { throw new ApplyRefused( why ); };
  const dir = resolve( proposalDir );
  if ( !existsSync( join( dir, 'proposal.json' ) ) ) refuse( `No proposal.json in ${dir}.` );
  if ( !isInside( dir, journalProposalsDir() ) ) refuse( `Proposals are applied only from ${journalProposalsDir()}.` );

  const parsed = proposalSchema.safeParse( JSON.parse( readFileSync( join( dir, 'proposal.json' ), 'utf8' ) ) );
  if ( !parsed.success ) refuse( 'proposal.json does not match the proposal format.' );
  const p = parsed.data!;
  if ( readFileSync( join( dir, 'entry.md' ), 'utf8' ) !== p.entryMarkdown ) refuse( 'entry.md differs from proposal.json; the proposal was edited. Rerun the workflow.' );
  if ( !p.entryMarkdown.startsWith( `## ${p.heading}\n<!-- journal_update fingerprint=${p.fingerprint} -->\n` ) ) refuse( 'The entry does not start with its heading and fingerprint marker.' );
  if ( fingerprintsIn( p.entryMarkdown ).length !== 1 ) refuse( 'The entry must carry exactly one fingerprint marker.' );
  if ( containsCredential( p.entryMarkdown ) ) refuse( 'The entry contains a credential-like string.' );

  const journalPath = join( root, JOURNAL_PATH );
  const stat = lstatSync( journalPath, { throwIfNoEntry: false } );
  if ( !stat?.isFile() ) refuse( `${JOURNAL_PATH} is missing or is not a regular file (symlinks are refused).` );
  if ( realpathSync( journalPath ) !== join( realpathSync( root ), JOURNAL_PATH ) ) refuse( `${JOURNAL_PATH} does not resolve to the canonical journal.` );

  const journal = readFileSync( journalPath, 'utf8' );
  if ( fingerprintsIn( journal ).includes( p.fingerprint ) ) return { status: 'already_applied', heading: p.heading };
  if ( sha256( journal ) !== p.journalSha256Before ) refuse( `${JOURNAL_PATH} changed since this proposal was made. Rerun the workflow for a fresh proposal.` );
  const existing = sameTitle( journal, p.heading.replace( /^\d{4}-\d{2}-\d{2}\s+—\s+/, '' ) );
  if ( existing ) refuse( `The journal already has an entry titled like this: "${existing}".` );

  const after = insertEntry( journal, p.entryMarkdown );
  if ( !isPureInsertion( journal, after ) || sha256( after ) !== p.journalSha256After ) refuse( 'The result would not be the recorded single insertion.' );
  const diff = insertionDiff( journal, after );
  if ( !confirm ) return { status: 'dry_run', diff, heading: p.heading };

  // Re-read right before writing, then replace atomically: a concurrent edit is never overwritten.
  if ( sha256( readFileSync( journalPath, 'utf8' ) ) !== p.journalSha256Before ) refuse( `${JOURNAL_PATH} changed while applying. Nothing was written.` );
  const tmp = `${journalPath}.journal-update.tmp`;
  writeFileSync( tmp, after );
  renameSync( tmp, journalPath );
  return { status: 'applied', diff, heading: p.heading, journalSha256: sha256( after ) };
}

if ( process.argv[1] && resolve( process.argv[1] ) === fileURLToPath( import.meta.url ) ) {
  const args = process.argv.slice( 2 );
  const dir = args.find( a => !a.startsWith( '--' ) );
  if ( !dir ) {
    console.error( 'usage: npm run journal:apply -- <quake-news-agent/state/journal/<proposal>> [--confirm]' );
    process.exit( 2 );
  }
  try {
    const r = applyProposal( dir, { confirm: args.includes( '--confirm' ) } );
    if ( r.status === 'already_applied' ) console.log( `Already applied: "${r.heading}". Nothing written.` );
    else {
      process.stdout.write( r.diff );
      console.log( r.status === 'applied' ?
        `\nApplied "${r.heading}" to ${JOURNAL_PATH}. Not committed: review it with git diff, then commit yourself.` :
        `\nDRY RUN: nothing written. Add --confirm to insert "${r.heading}".` );
    }
  } catch ( error ) {
    console.error( `Refused: ${( error as Error ).message}` );
    process.exit( 1 );
  }
}
