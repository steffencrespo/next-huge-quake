/**
 * Cross-process lock for the video package's shared staging folders (video/public/terrain, video/public/audio).
 *
 * prepare-terrain rewrites the prepared tiles and their manifest in video/public/terrain, and every render stages its
 * audio in video/public/audio. TEMPORAL_MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS=1 keeps that serial inside one worker,
 * but not across workers: a mock E2E worker (catalog mock_e2e) and a production worker (catalog main) could otherwise
 * terrain-prepare or render at the same time. Both run these stages through withStagingLock, so they take turns.
 *
 * The lock file is video/cache/staging.lock (git-ignored), created atomically (written to a temp file, then hard-linked,
 * which fails if a lock exists). A lock whose process is gone is stale and removed. Only the holder releases it.
 *
 * Why one lock per step (not one held from terrain through render) is enough: another worker may prepare terrain
 * between this event's prepare_terrain and render_video, but prepare-terrain only adds. It copies tiles in and merges
 * the manifest ("The manifest accumulates"), and never deletes a tile or drops a manifest entry. A tile is fetched once
 * per z/x/y key into video/cache/terrain and never rewritten, so a re-copy writes identical bytes. render_video
 * validates the spec's required tiles against the manifest inside its own lock, and no preparation can run while it
 * reads. Checked on 2026-11-29: preparing another event in between left all 7549 tiles present, with unchanged hashes.
 * If prepare-terrain ever prunes or replaces tiles, hold one lock across both steps instead.
 */
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FatalError } from '@outputai/core';
import { videoDir } from './run_cli.js';

export const stagingLockPath = (): string => join( videoDir(), 'cache', 'staging.lock' );
export const STAGING_LOCK_WAIT_MS = 15 * 60_000;

interface Holder { pid: number; label: string; at: string }

const alive = ( pid: number ): boolean => {
  try {
    process.kill( pid, 0 );
    return true;
  } catch ( error ) {
    return ( error as NodeJS.ErrnoException ).code === 'EPERM';
  }
};

const readHolder = ( path: string ): Holder | null => {
  try {
    return JSON.parse( readFileSync( path, 'utf8' ) ) as Holder;
  } catch {
    return null;
  }
};

/** One attempt: true if this process now holds the lock. Removes a lock left by a dead process. */
export function tryAcquire( path: string, label: string ): boolean {
  mkdirSync( dirname( path ), { recursive: true } );
  const tmp = `${path}.${process.pid}.${Date.now()}`;
  writeFileSync( tmp, JSON.stringify( { pid: process.pid, label, at: new Date().toISOString() } ) );
  try {
    linkSync( tmp, path );
    return true;
  } catch ( error ) {
    if ( ( error as NodeJS.ErrnoException ).code !== 'EEXIST' ) throw error;
    const holder = readHolder( path );
    if ( holder && !alive( holder.pid ) ) {
      rmSync( path, { force: true } );
    }
    return false;
  } finally {
    rmSync( tmp, { force: true } );
  }
}

export const lockHolder = ( path = stagingLockPath() ): Holder | null => readHolder( path );

/** Runs `fn` while holding the staging lock; waits for another holder up to `waitMs`, then fails without running. */
export async function withStagingLock<T>( label: string, fn: () => Promise<T>, options: { path?: string; waitMs?: number; pollMs?: number } = {} ): Promise<T> {
  const path = options.path ?? stagingLockPath();
  const waitMs = options.waitMs ?? STAGING_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? 2000;
  const started = Date.now();
  while ( !tryAcquire( path, label ) ) {
    if ( Date.now() - started >= waitMs ) {
      const holder = readHolder( path );
      throw new FatalError( `Video staging is busy (${holder ? `${holder.label}, pid ${holder.pid}, since ${holder.at}` : 'unknown holder'}); waited ${Math.round( waitMs / 1000 )} s. Another render or terrain preparation is running.` );
    }
    await new Promise( r => setTimeout( r, pollMs ) );
  }
  try {
    return await fn();
  } finally {
    if ( readHolder( path )?.pid === process.pid ) rmSync( path, { force: true } );
  }
}
