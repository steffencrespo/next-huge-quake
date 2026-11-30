/**
 * Collects evidence for a journal entry. Evidence is untrusted data: it is read, never followed.
 *
 * - Only folders under docs/evidence/ are allowed, checked on real paths (symlinks resolved), so nothing outside
 *   them can be read through a link.
 * - Only .md and .txt files are read (up to MAX_FILE_BYTES each, MAX_TOTAL_BYTES in all). JSON, logs, traces and
 *   anything larger are listed by name and size only: raw traces and Temporal histories never reach the model.
 * - Credential-like strings are redacted before anything leaves this module.
 */
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, normalize, relative, sep } from 'node:path';
import { isInside } from '../../shared/mock_e2e.js';
import { redact, sha256 } from './journal.js';
import type { EvidenceBundle } from './types.js';

export const EVIDENCE_ROOT = 'docs/evidence';
export const MAX_FILE_BYTES = 20_000;
export const MAX_TOTAL_BYTES = 40_000;
const READABLE = /\.(md|txt)$/i;

const toPosix = ( p: string ) => p.split( sep ).join( '/' );

/** Throws unless `dir` is a repo-relative folder under docs/evidence/ (real paths, symlinks resolved). */
export function checkEvidenceDir( repoRoot: string, dir: string ): string {
  const clean = toPosix( normalize( dir ) ).replace( /\/+$/, '' );
  if ( clean.startsWith( '/' ) || clean.split( '/' ).includes( '..' ) || !clean.startsWith( `${EVIDENCE_ROOT}/` ) ) {
    throw new Error( `Evidence folder "${dir}" is not a repo-relative folder under ${EVIDENCE_ROOT}/.` );
  }
  if ( !isInside( join( repoRoot, clean ), join( repoRoot, EVIDENCE_ROOT ) ) ) {
    throw new Error( `Evidence folder "${dir}" resolves outside ${EVIDENCE_ROOT}/ (symlink).` );
  }
  if ( !lstatSync( join( repoRoot, clean ), { throwIfNoEntry: false } )?.isDirectory() ) throw new Error( `Evidence folder "${dir}" does not exist.` );
  return clean;
}

function walk( repoRoot: string, dir: string, out: string[] ) {
  for ( const entry of readdirSync( join( repoRoot, dir ), { withFileTypes: true } ).sort( ( a, b ) => a.name.localeCompare( b.name ) ) ) {
    const rel = `${dir}/${entry.name}`;
    if ( entry.isDirectory() ) walk( repoRoot, rel, out );
    else if ( entry.isFile() || entry.isSymbolicLink() ) out.push( rel );
  }
}

export function collectEvidence( repoRoot: string, dirs: string[] ): EvidenceBundle {
  const clean = [ ...new Set( dirs.map( d => checkEvidenceDir( repoRoot, d ) ) ) ].sort();
  const paths: string[] = [];
  for ( const d of clean ) walk( repoRoot, d, paths );

  const files: EvidenceBundle['files'] = [];
  const listed: EvidenceBundle['listed'] = [];
  let total = 0;
  let redactions = 0;
  for ( const rel of [ ...new Set( paths ) ] ) {
    const abs = join( repoRoot, rel );
    const stat = lstatSync( abs );
    if ( stat.isSymbolicLink() ) {
      // A link is read only if it resolves to a regular file inside docs/evidence/; otherwise it is listed, never followed.
      let target: ReturnType<typeof statSync> | undefined;
      try { target = isInside( abs, join( repoRoot, EVIDENCE_ROOT ) ) ? statSync( abs ) : undefined; } catch { target = undefined; }
      if ( !target?.isFile() ) { listed.push( { path: rel, bytes: 0 } ); continue; }
    }
    const bytes = statSync( abs ).size;
    if ( !READABLE.test( rel ) || bytes > MAX_FILE_BYTES || total + bytes > MAX_TOTAL_BYTES ) {
      listed.push( { path: rel, bytes } );
      continue;
    }
    const { text, count } = redact( readFileSync( abs, 'utf8' ) );
    redactions += count;
    total += bytes;
    files.push( { path: rel, sha256: sha256( text ), text } );
  }
  const fingerprint = sha256( files.map( f => `${f.path}\0${f.sha256}` ).join( '\n' ) );
  return { dirs: clean, files, listed, redactions, fingerprint };
}

export const repoRelative = ( repoRoot: string, abs: string ) => toPosix( relative( repoRoot, abs ) );
