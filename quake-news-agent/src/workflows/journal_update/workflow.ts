import { workflow } from '@outputai/core';
import { collectEvidenceStep, draftEntryStep, readJournalStep, verifyEntryStep, writeProposalStep } from './steps.js';
import { journalUpdateInputSchema, journalUpdateOutputSchema } from './types.js';
import type { JournalUpdateOutput } from './types.js';

export const MAX_DRAFT_ATTEMPTS = 2;

/**
 * Proposes one evidence-based entry for docs/EXPERIMENT_JOURNAL.md. It never writes the journal: the result is a
 * proposal (entry.md, journal.diff, proposal.json) under quake-news-agent/state/journal/, applied only after human
 * approval with `npm run journal:apply -- <dir> --confirm`. Nothing is committed.
 *
 * Duplicates: an evidence set already recorded (its fingerprint marker is in the journal) stops before any LLM call;
 * a draft that names an existing entry as its duplicate, or repeats a title, is not proposed.
 */
export default workflow( {
  name: 'journal_update',
  description: 'Propose a verified journal entry from docs/evidence/ folders; writes a proposal and a diff, never the journal',
  inputSchema: journalUpdateInputSchema,
  outputSchema: journalUpdateOutputSchema,
  fn: async ( input ): Promise<JournalUpdateOutput> => {
    const bundle = await collectEvidenceStep( input );
    if ( bundle.files.length === 0 ) {
      return { status: 'rejected', reason: 'No readable .md or .txt evidence in the given folders.', problems: [], attempts: 0 };
    }
    const index = await readJournalStep( { evidenceText: bundle.files.map( f => f.text ).join( '\n' ) } );
    if ( index.fingerprints.includes( bundle.fingerprint ) ) {
      return { status: 'nothing_new', reason: 'The journal already has an entry generated from exactly this evidence.', duplicateOf: null };
    }

    let feedback: string[] = [];
    let problems: string[] = [];
    for ( let attempt = 1; attempt <= MAX_DRAFT_ATTEMPTS; attempt++ ) {
      const draft = await draftEntryStep( { input, bundle, index, feedback } );
      if ( draft.duplicateOf && index.entries.some( e => e.heading === draft.duplicateOf ) ) {
        return { status: 'nothing_new', reason: 'The model found an existing entry that already records this evidence.', duplicateOf: draft.duplicateOf };
      }
      const verification = await verifyEntryStep( { draft, bundle, journalSha256: index.sha256, context: input.context } );
      if ( verification.passed ) {
        const proposal = await writeProposalStep( { date: input.date, draft: verification.draft, bundle, journalSha256: index.sha256 } );
        return {
          status: 'proposed', ...proposal, dropped: verification.dropped, relatedEntries: verification.draft.relatedEntries,
          sources: bundle.files.map( f => f.path ), listedOnly: bundle.listed.length, redactions: bundle.redactions, attempts: attempt
        };
      }
      problems = verification.problems;
      feedback = [ ...verification.problems, ...verification.dropped.map( d => `Dropped (${d.reason}): ${d.item}` ) ];
    }
    return { status: 'rejected', reason: 'The draft failed deterministic verification twice.', problems, attempts: MAX_DRAFT_ATTEMPTS };
  },
  options: { activityOptions: { retry: { maximumAttempts: 3 } } }
} );
