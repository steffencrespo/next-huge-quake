/** A throwaway repo for tests: a copy of the committed journal, the synthetic evidence, and a decoy root-level copy. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realPathOf } from '../../../shared/mock_e2e.js';

/** Source fixtures (also when this file runs compiled from dist/: same depth, so the same relative path works). */
const EVIDENCE_SRC = fileURLToPath( new URL( '../../../../src/workflows/journal_update/__fixtures__/evidence/mock-journal-fixture', import.meta.url ) );
/** The committed journal of this repository (read only). */
export const REAL_JOURNAL = fileURLToPath( new URL( '../../../../../docs/EXPERIMENT_JOURNAL.md', import.meta.url ) );
export const DECOY = '# Untracked root-level journal copy (must never be touched)\n';

export function makeTempRepo(): { root: string; journal: () => string; decoy: () => string } {
  const root = realPathOf( mkdtempSync( join( tmpdir(), 'nhq-journal-' ) ) );
  mkdirSync( join( root, 'docs', 'evidence' ), { recursive: true } );
  mkdirSync( join( root, 'quake-news-agent', 'state' ), { recursive: true } );
  writeFileSync( join( root, 'docs', 'EXPERIMENT_JOURNAL.md' ), readFileSync( REAL_JOURNAL ) );
  writeFileSync( join( root, 'EXPERIMENT_JOURNAL.md' ), DECOY );
  cpSync( EVIDENCE_SRC, join( root, 'docs', 'evidence', 'mock-journal-fixture' ), { recursive: true } );
  return {
    root,
    journal: () => readFileSync( join( root, 'docs', 'EXPERIMENT_JOURNAL.md' ), 'utf8' ),
    decoy: () => readFileSync( join( root, 'EXPERIMENT_JOURNAL.md' ), 'utf8' )
  };
}
