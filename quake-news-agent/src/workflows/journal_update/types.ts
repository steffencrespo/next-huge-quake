import { z } from '@outputai/core';

/** Evidence labels of docs/EXPERIMENT_JOURNAL.md ("Evidence labels"). */
export const evidenceLabelSchema = z.enum( [ 'repo', 'metric', 'reported', 'editorial' ] );

export const journalUpdateInputSchema = z.object( {
  evidenceDirs: z.array( z.string().min( 1 ) ).min( 1 ).max( 10 )
    .describe( 'Repo-relative folders under docs/evidence/ whose .md and .txt files are the evidence' ),
  date: z.string().regex( /^\d{4}-\d{2}-\d{2}$/ ).describe( 'Date in the entry heading (YYYY-MM-DD); the workflow reads no clock' ),
  titleHint: z.string().max( 160 ).optional().describe( 'Optional wording for the entry title' ),
  context: z.string().max( 2000 ).optional().describe( 'Optional human note; only usable as [reported]' )
} );

export const evidenceFileSchema = z.object( {
  path: z.string().describe( 'Repo-relative path' ),
  sha256: z.string(),
  text: z.string().describe( 'Content with credential-like strings redacted' )
} );

export const evidenceBundleSchema = z.object( {
  dirs: z.array( z.string() ),
  files: z.array( evidenceFileSchema ),
  /** Files present but not read (JSON, logs, traces, oversized): name and size only. */
  listed: z.array( z.object( { path: z.string(), bytes: z.number() } ) ),
  redactions: z.number(),
  /** sha256 over the sorted (path, sha256) pairs: identifies this evidence set in the journal. */
  fingerprint: z.string()
} );

export const journalEntryRefSchema = z.object( {
  heading: z.string(),
  ids: z.array( z.string() )
} );

export const journalIndexSchema = z.object( {
  sha256: z.string(),
  entries: z.array( journalEntryRefSchema ),
  /** Full text of the last entries and of entries sharing identifiers with the evidence. */
  related: z.array( z.object( { heading: z.string(), text: z.string() } ) ),
  fingerprints: z.array( z.string() )
} );

export const quoteSchema = z.object( {
  file: z.string().describe( 'Repo-relative path of the evidence file the quote is copied from' ),
  text: z.string().describe( 'Verbatim excerpt from that file, at least a few words' )
} );

export const claimSchema = z.object( {
  text: z.string().describe( 'One factual sentence in the journal style' ),
  label: evidenceLabelSchema,
  quotes: z.array( quoteSchema ).describe( 'Verbatim excerpts that support the sentence' )
} );

/** What the model returns (journal_entry@v1). Rendering to Markdown is done in code. */
export const entryDraftSchema = z.object( {
  duplicateOf: z.string().nullable().describe( 'Heading of an existing entry that already records this evidence, else null' ),
  title: z.string().describe( 'Entry title after the date, without the date' ),
  status: z.string().describe( 'One short sentence: implemented, merged, pending, published…' ),
  hypothesis: z.string(),
  evidence: z.array( claimSchema ).describe( 'Implementation / evidence bullets' ),
  observations: z.array( claimSchema ),
  decision: z.string().describe( 'Decision or learning, grounded in the evidence' ),
  pending: z.array( z.string() ).describe( 'Validation not yet done, open follow-ups and assumptions, stated as pending' ),
  relatedEntries: z.array( z.string() ).describe( 'Headings of existing entries this one refers to' )
} );

export const droppedSchema = z.object( { item: z.string(), reason: z.string() } );

export const verificationSchema = z.object( {
  passed: z.boolean(),
  problems: z.array( z.string() ).describe( 'Blocking problems: the draft must be revised' ),
  dropped: z.array( droppedSchema ).describe( 'Claims removed because their support could not be verified' ),
  draft: entryDraftSchema.describe( 'The draft with unverifiable claims removed' )
} );

export const proposalSchema = z.object( {
  version: z.literal( 1 ),
  journalPath: z.literal( 'docs/EXPERIMENT_JOURNAL.md' ),
  journalSha256Before: z.string(),
  journalSha256After: z.string(),
  heading: z.string(),
  fingerprint: z.string(),
  entryMarkdown: z.string(),
  evidenceDirs: z.array( z.string() )
} );

export const journalUpdateOutputSchema = z.discriminatedUnion( 'status', [
  z.object( {
    status: z.literal( 'proposed' ),
    proposalDir: z.string(),
    heading: z.string(),
    entryMarkdown: z.string(),
    diff: z.string(),
    dropped: z.array( droppedSchema ),
    relatedEntries: z.array( z.string() ),
    sources: z.array( z.string() ),
    listedOnly: z.number(),
    redactions: z.number(),
    attempts: z.number()
  } ),
  z.object( { status: z.literal( 'nothing_new' ), reason: z.string(), duplicateOf: z.string().nullable() } ),
  z.object( { status: z.literal( 'rejected' ), reason: z.string(), problems: z.array( z.string() ), attempts: z.number() } )
] );

export type JournalUpdateInput = z.infer<typeof journalUpdateInputSchema>;
export type EvidenceBundle = z.infer<typeof evidenceBundleSchema>;
export type JournalIndex = z.infer<typeof journalIndexSchema>;
export type EntryDraft = z.infer<typeof entryDraftSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type Verification = z.infer<typeof verificationSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type JournalUpdateOutput = z.infer<typeof journalUpdateOutputSchema>;
