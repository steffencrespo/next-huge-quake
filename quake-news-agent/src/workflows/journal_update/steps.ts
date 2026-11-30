import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FatalError, step, z } from '@outputai/core';
import { generateText, aiSdk } from '@outputai/core/llm';
import { assertLlmMode } from '../../shared/mock_e2e.js';
import { journalProposalsDir, repoRoot } from '../../shared/repo_paths.js';
import { collectEvidence } from './evidence.js';
import {
  containsCredential, headingFor, indexJournal, insertEntry, insertionDiff, isPureInsertion, JOURNAL_PATH, renderEntry, sha256
} from './journal.js';
import {
  entryDraftSchema, evidenceBundleSchema, journalIndexSchema, journalUpdateInputSchema, verificationSchema
} from './types.js';
import { verifyDraft } from './verify.js';

const readJournal = () => readFileSync( join( repoRoot(), JOURNAL_PATH ), 'utf8' );
/** The journal must not change between indexing and writing the proposal. */
const journalAt = ( expectedSha: string ) => {
  const journal = readJournal();
  if ( sha256( journal ) !== expectedSha ) throw new FatalError( `${JOURNAL_PATH} changed during this run; start it again.` );
  return journal;
};
/** Evidence and journal text cannot close the prompt's own <file>/<entry>/<context> wrappers. */
const fence = ( text: string ) => text.replace( /<\/(file|entry|context)/gi, '&lt;/$1' );

export const collectEvidenceStep = step( {
  name: 'collect_evidence',
  description: 'Read the .md/.txt evidence under docs/evidence/ (allowlisted, size-capped, credentials redacted)',
  inputSchema: journalUpdateInputSchema,
  outputSchema: evidenceBundleSchema,
  fn: async input => {
    try {
      return collectEvidence( repoRoot(), input.evidenceDirs );
    } catch ( error ) {
      throw new FatalError( ( error as Error ).message );
    }
  },
  options: { activityOptions: { startToCloseTimeout: '1m', retry: { maximumAttempts: 1 } } }
} );

export const readJournalStep = step( {
  name: 'read_journal',
  description: 'Index docs/EXPERIMENT_JOURNAL.md: headings, identifiers, fingerprints, latest and related entries',
  inputSchema: z.object( { evidenceText: z.string() } ),
  outputSchema: journalIndexSchema,
  fn: async ( { evidenceText } ) => {
    try {
      return indexJournal( readJournal(), evidenceText );
    } catch ( error ) {
      throw new FatalError( ( error as Error ).message );
    }
  },
  options: { activityOptions: { startToCloseTimeout: '1m', retry: { maximumAttempts: 1 } } }
} );

export const draftEntryStep = step( {
  name: 'draft_entry',
  description: 'Draft one journal entry from the evidence (structured output, quotes for every claim)',
  inputSchema: z.object( {
    input: journalUpdateInputSchema,
    bundle: evidenceBundleSchema,
    index: journalIndexSchema,
    feedback: z.array( z.string() )
  } ),
  outputSchema: entryDraftSchema,
  fn: async ( { input, bundle, index, feedback } ) => {
    assertLlmMode();
    const { output } = await generateText( {
      prompt: 'journal_entry@v1',
      variables: {
        date: input.date,
        titleHint: input.titleHint ?? '',
        context: fence( input.context ?? '' ),
        files: bundle.files.map( f => ( { path: f.path, text: fence( f.text ) } ) ),
        listed: bundle.listed,
        headings: index.entries.map( e => e.heading ),
        related: index.related.map( r => ( { heading: r.heading, text: fence( r.text ) } ) ),
        feedback
      },
      output: aiSdk.Output.object( { schema: entryDraftSchema } )
    } );
    return output;
  },
  // One Temporal attempt: a paid call whose answer cannot be parsed (for example cut off at the token limit) would fail
  // the same way again. The workflow's verification-based revision (at most MAX_DRAFT_ATTEMPTS drafts) is the only retry.
  options: { activityOptions: { startToCloseTimeout: '5m', retry: { maximumAttempts: 1 } } }
} );

export const verifyEntryStep = step( {
  name: 'verify_entry',
  description: 'Deterministically check every claim, number and identifier of the draft against the evidence',
  inputSchema: z.object( { draft: entryDraftSchema, bundle: evidenceBundleSchema, journalSha256: z.string(), context: z.string().optional() } ),
  outputSchema: verificationSchema,
  fn: async ( { draft, bundle, journalSha256, context } ) => verifyDraft( draft, bundle, journalAt( journalSha256 ), context ),
  options: { activityOptions: { retry: { maximumAttempts: 1 } } }
} );

export const writeProposalStep = step( {
  name: 'write_proposal',
  description: 'Write entry.md, journal.diff and proposal.json under quake-news-agent/state/journal/ (never the journal)',
  inputSchema: z.object( { date: z.string(), draft: entryDraftSchema, bundle: evidenceBundleSchema, journalSha256: z.string() } ),
  outputSchema: z.object( { proposalDir: z.string(), heading: z.string(), entryMarkdown: z.string(), diff: z.string() } ),
  fn: async ( { date, draft, bundle, journalSha256 } ) => {
    const journal = journalAt( journalSha256 );
    const entryMarkdown = renderEntry( date, draft, bundle.fingerprint, bundle.dirs );
    const after = insertEntry( journal, entryMarkdown );
    if ( !isPureInsertion( journal, after ) ) throw new FatalError( 'Internal error: the proposal would change existing journal text.' );
    if ( containsCredential( entryMarkdown ) ) throw new FatalError( 'The entry contains a credential-like string; not writing a proposal.' );
    const heading = headingFor( date, draft.title );
    const diff = insertionDiff( journal, after );
    const proposalDir = join( journalProposalsDir(), `${date}-${bundle.fingerprint.slice( 0, 12 )}` );
    mkdirSync( proposalDir, { recursive: true } );
    const write = ( name: string, text: string ) => {
      writeFileSync( join( proposalDir, `${name}.tmp` ), text );
      renameSync( join( proposalDir, `${name}.tmp` ), join( proposalDir, name ) );
    };
    write( 'entry.md', entryMarkdown );
    write( 'journal.diff', diff );
    write( 'proposal.json', `${JSON.stringify( {
      version: 1, journalPath: JOURNAL_PATH, journalSha256Before: journalSha256, journalSha256After: sha256( after ),
      heading, fingerprint: bundle.fingerprint, entryMarkdown, evidenceDirs: bundle.dirs
    }, null, 2 )}\n` );
    return { proposalDir, heading, entryMarkdown, diff };
  },
  options: { activityOptions: { retry: { maximumAttempts: 1 } } }
} );
