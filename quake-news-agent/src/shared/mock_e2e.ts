/**
 * Mock end-to-end mode (QUAKE_MOCK_E2E=1): a full Temporal run of quake_video with no paid or outward call.
 * Off unless the variable is exactly "1". When on, the worker refuses to start unless every no-spend guard holds:
 *
 *   - the catalog (Temporal task queue) starts with "mock" and is not "main", so a normal worker never picks the runs up;
 *   - USGS_QUERY_URL points at a local fixture server (127.0.0.1 or localhost);
 *   - QUAKE_VIDEO_OUT_DIR is an absolute directory outside video/out, so no published artifact can be overwritten.
 *
 * The reverse is enforced too: a "mock*" catalog without QUAKE_MOCK_E2E=1 refuses to start, so a real (paid) worker can
 * never serve the mock queue. The LLM side is installed by src/hooks/mock_llm.ts; steps call assertLlmMode() so a run
 * with the flag on but the mock provider missing fails instead of reaching Anthropic.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { FatalError } from '@outputai/core';

export const MOCK_E2E_ENV = 'QUAKE_MOCK_E2E';
export const MOCK_CATALOG_PREFIX = 'mock';
type Env = Record<string, string | undefined>;

export const isMockE2E = ( env: Env = process.env ): boolean => env[MOCK_E2E_ENV] === '1';

/**
 * Real location of `path`, symlinks resolved: the deepest existing ancestor goes through realpath and the part that
 * does not exist yet is appended. A dangling symlink on the way throws, since nobody can tell where a write would land.
 */
export function realPathOf( path: string ): string {
  let current = resolve( path );
  const rest: string[] = [];
  for ( ;; ) {
    let exists = true;
    try {
      lstatSync( current );
    } catch {
      exists = false;
    }
    if ( exists ) {
      try {
        return join( realpathSync( current ), ...rest );
      } catch {
        throw new Error( `${current} is a dangling symlink; refusing to guess where it points.` );
      }
    }
    const parent = dirname( current );
    if ( parent === current ) return join( current, ...rest );
    rest.unshift( basename( current ) );
    current = parent;
  }
}

/** True when `child` is `parent` or below it, comparing real paths (symlinks resolved on both sides). */
export const isInside = ( child: string, parent: string ) => {
  const rel = relative( realPathOf( parent ), realPathOf( child ) );
  return rel === '' || ( !rel.startsWith( '..' ) && !isAbsolute( rel ) );
};

/** Every reason this environment must not run; empty means it may. `videoRoot` is the video package directory. */
export function mockEnvironmentProblems( env: Env, videoRoot: string ): string[] {
  const catalog = env.OUTPUT_CATALOG_ID ?? '';
  const mockCatalog = catalog.toLowerCase().startsWith( MOCK_CATALOG_PREFIX );
  if ( !isMockE2E( env ) ) {
    return mockCatalog ? [ `Catalog "${catalog}" is reserved for mock E2E runs; set ${MOCK_E2E_ENV}=1 or use another catalog.` ] : [];
  }
  const problems: string[] = [];
  if ( !mockCatalog || catalog === 'main' ) {
    problems.push( `${MOCK_E2E_ENV}=1 needs OUTPUT_CATALOG_ID starting with "${MOCK_CATALOG_PREFIX}" (got "${catalog || 'unset'}"), so no normal worker can take these runs.` );
  }
  let usgsHost = '';
  try {
    usgsHost = new URL( env.USGS_QUERY_URL ?? '' ).hostname;
  } catch { /* reported below */ }
  if ( usgsHost !== '127.0.0.1' && usgsHost !== 'localhost' ) {
    problems.push( `${MOCK_E2E_ENV}=1 needs USGS_QUERY_URL on 127.0.0.1 or localhost (a fixture server), got "${env.USGS_QUERY_URL ?? 'unset'}".` );
  }
  const out = env.QUAKE_VIDEO_OUT_DIR;
  if ( !out || !isAbsolute( out ) ) {
    problems.push( `${MOCK_E2E_ENV}=1 needs QUAKE_VIDEO_OUT_DIR as an absolute path to an isolated directory.` );
  } else {
    try {
      if ( isInside( out, resolve( videoRoot, 'out' ) ) || isInside( resolve( videoRoot, 'out' ), out ) ) {
        problems.push( `QUAKE_VIDEO_OUT_DIR (${out}) overlaps video/out once symlinks are resolved, where published artifacts live. Use a directory outside it.` );
      }
    } catch ( error ) {
      problems.push( `QUAKE_VIDEO_OUT_DIR (${out}) cannot be resolved safely: ${( error as Error ).message}` );
    }
  }
  // journal_update reads and writes under the repository root: a mock run must use a throwaway copy.
  const repo = env.NHQ_REPO_DIR;
  if ( !repo || !isAbsolute( repo ) ) {
    problems.push( `${MOCK_E2E_ENV}=1 needs NHQ_REPO_DIR as an absolute path to a throwaway repository copy (journal_update writes proposals there).` );
  } else {
    try {
      if ( realPathOf( repo ) === realPathOf( resolve( videoRoot, '..' ) ) ) problems.push( 'NHQ_REPO_DIR points at the real repository; use a throwaway copy.' );
    } catch ( error ) {
      problems.push( `NHQ_REPO_DIR (${repo}) cannot be resolved safely: ${( error as Error ).message}` );
    }
  }
  return problems;
}

const INSTALLED = Symbol.for( 'nhq.mockLlmInstalled' );
type Flagged = typeof globalThis & { [INSTALLED]?: boolean };

/** Set by the mock hook once the mock provider replaced every LLM provider in this process. */
export const markMockLlmInstalled = () => { ( globalThis as Flagged )[INSTALLED] = true; };
export const mockLlmInstalled = () => ( globalThis as Flagged )[INSTALLED] === true;

/** Called before every LLM step: mock mode without the mock provider would be a paid call, so it fails instead. */
export function assertLlmMode( env: Env = process.env ): void {
  if ( isMockE2E( env ) && !mockLlmInstalled() ) {
    throw new FatalError( `${MOCK_E2E_ENV}=1 but the mock LLM provider is not installed in this worker (hook file not loaded). Refusing to call a real provider.` );
  }
}

/**
 * In mock mode, every directory a step writes to must resolve (symlinks included) inside the isolated output root and
 * outside video/out. Catches a symlink planted inside the isolated directory as well as a misconfigured root.
 */
export function assertIsolatedTarget( dir: string, outRoot: string, videoRoot: string, env: Env = process.env ): void {
  if ( !isMockE2E( env ) ) return;
  let ok = false;
  try {
    ok = isInside( dir, outRoot ) && !isInside( dir, resolve( videoRoot, 'out' ) );
  } catch { /* unresolved path: refuse */ }
  if ( !ok ) {
    throw new FatalError( `Mock E2E: ${dir} resolves to ${( () => { try { return realPathOf( dir ); } catch { return 'an unresolvable path'; } } )()}, outside the isolated output root. Refusing to write.` );
  }
}
