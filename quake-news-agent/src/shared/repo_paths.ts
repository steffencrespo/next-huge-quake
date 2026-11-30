import { join, resolve } from 'node:path';
import { videoDir } from './run_cli.js';

/**
 * Repository root: NHQ_REPO_DIR, or the parent of the video package. Tests and the mock E2E point NHQ_REPO_DIR at a
 * temporary copy, so no test reads or writes the real journal.
 */
export const repoRoot = (): string => resolve( process.env.NHQ_REPO_DIR ?? resolve( videoDir(), '..' ) );

/** Where journal_update writes proposals: quake-news-agent/state/journal/ (git-ignored, like the monitor state). */
export const journalProposalsDir = (): string => join( repoRoot(), 'quake-news-agent', 'state', 'journal' );
