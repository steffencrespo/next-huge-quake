import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FatalError } from '@outputai/core';
import { tryAcquire, withStagingLock } from './staging_lock.js';

let dir: string;
let path: string;
beforeEach( () => { dir = mkdtempSync( join( tmpdir(), 'nhq-lock-' ) ); path = join( dir, 'cache', 'staging.lock' ); } );
afterEach( () => rmSync( dir, { recursive: true, force: true } ) );

/** A pid that certainly belongs to no running process: a child that has already exited. */
const deadPid = () => spawnSync( process.execPath, [ '-e', '0' ] ).pid!;
/** A live pid that is not this process. */
const otherLivePid = () => process.ppid;

describe( 'staging lock', () => {
  it( 'holds the lock while the work runs and releases it after, also on failure', async () => {
    let seen: unknown;
    await withStagingLock( 'render x', async () => { seen = JSON.parse( readFileSync( path, 'utf8' ) ); }, { path } );
    expect( seen ).toMatchObject( { pid: process.pid, label: 'render x' } );
    expect( existsSync( path ) ).toBe( false );
    await expect( withStagingLock( 'render y', async () => { throw new Error( 'boom' ); }, { path } ) ).rejects.toThrow( 'boom' );
    expect( existsSync( path ) ).toBe( false );
  } );

  it( 'a second holder waits for the first one', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = withStagingLock( 'first', () => new Promise<void>( r => { order.push( 'first:start' ); release = () => { order.push( 'first:end' ); r(); }; } ), { path } );
    await new Promise( r => setTimeout( r, 20 ) );
    const second = withStagingLock( 'second', async () => { order.push( 'second:start' ); }, { path, pollMs: 10 } );
    await new Promise( r => setTimeout( r, 60 ) );
    expect( order ).toEqual( [ 'first:start' ] );
    release();
    await Promise.all( [ first, second ] );
    expect( order ).toEqual( [ 'first:start', 'first:end', 'second:start' ] );
  } );

  it( 'gives up after the wait limit without running the work, naming the holder', async () => {
    writeFileSync( join( dir, 'x' ), '' );
    expect( tryAcquire( path, 'setup' ) ).toBe( true );
    writeFileSync( path, JSON.stringify( { pid: otherLivePid(), label: 'production render us7000abcd', at: 'then' } ) );
    let ran = false;
    const attempt = withStagingLock( 'mock render', async () => { ran = true; }, { path, waitMs: 50, pollMs: 10 } );
    await expect( attempt ).rejects.toThrow( FatalError );
    await expect( withStagingLock( 'mock render', async () => {}, { path, waitMs: 30, pollMs: 10 } ) ).rejects.toThrow( /production render us7000abcd/ );
    expect( ran ).toBe( false );
    expect( JSON.parse( readFileSync( path, 'utf8' ) ).label ).toBe( 'production render us7000abcd' );
  } );

  it( 'removes a lock left by a process that no longer exists', async () => {
    expect( tryAcquire( path, 'setup' ) ).toBe( true );
    writeFileSync( path, JSON.stringify( { pid: deadPid(), label: 'crashed render', at: 'then' } ) );
    let ran = false;
    await withStagingLock( 'next', async () => { ran = true; }, { path, waitMs: 1000, pollMs: 10 } );
    expect( ran ).toBe( true );
  } );

  it( 'never releases a lock it does not hold', async () => {
    expect( tryAcquire( path, 'setup' ) ).toBe( true );
    writeFileSync( path, JSON.stringify( { pid: otherLivePid(), label: 'someone else', at: 'then' } ) );
    expect( tryAcquire( path, 'me' ) ).toBe( false );
    expect( JSON.parse( readFileSync( path, 'utf8' ) ).label ).toBe( 'someone else' );
  } );
} );
