/** Synthetic narration: deterministic bytes, captions that match the scripted text, pauses where the captions put them. */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { videoDir } from '../shared/run_cli.js';
import { GOOD_DRAFT } from './fixtures.js';
import { GAP_SECONDS, phrasesOf, remotionFfmpeg, SAMPLE_RATE, syntheticCaptions, syntheticWav, writeSyntheticNarration } from './synthetic_audio.js';

const sha = ( b: Buffer ) => createHash( 'sha256' ).update( b ).digest( 'hex' );
const words = ( t: string ) => t.split( /\s+/ ).filter( Boolean );

describe( 'synthetic narration (pure)', () => {
  const { captions, duration } = syntheticCaptions();

  it( 'captions are the scripted narration, in order, word for word', () => {
    expect( words( captions.map( c => c.text ).join( ' ' ) ) ).toEqual( words( GOOD_DRAFT.narration ) );
    expect( phrasesOf( 'One, two. Three' ) ).toEqual( [ 'One,', 'two.', 'Three' ] );
  } );
  it( 'captions do not overlap, keep a gap the pacing step detects, and fit the video', () => {
    captions.slice( 1 ).forEach( ( c, i ) => expect( c.start - captions[i].end ).toBeGreaterThanOrEqual( GAP_SECONDS - 0.001 ) );
    expect( captions.every( c => c.end > c.start ) ).toBe( true );
    expect( duration ).toBeGreaterThan( captions.at( -1 )!.end );
    expect( duration ).toBeLessThan( 31 );
  } );
  it( 'the WAV is byte-identical on every build, with exact silence between captions', () => {
    const a = syntheticWav( captions, duration );
    expect( sha( a ) ).toBe( sha( syntheticWav( captions, duration ) ) );
    expect( a.length ).toBe( 44 + Math.round( duration * SAMPLE_RATE ) * 2 );
    const sample = ( t: number ) => a.readInt16LE( 44 + Math.round( t * SAMPLE_RATE ) * 2 );
    const gapMiddle = ( captions[0].end + captions[1].start ) / 2;
    expect( sample( gapMiddle ) ).toBe( 0 );
    expect( Math.abs( sample( captions[0].start + 0.1 ) ) + Math.abs( sample( captions[0].start + 0.1013 ) ) ).toBeGreaterThan( 0 );
  } );
} );

describe( 'synthetic narration through the bundled ffmpeg', () => {
  const dir = mkdtempSync( join( tmpdir(), 'nhq-synth-' ) );
  afterAll( () => rmSync( dir, { recursive: true, force: true } ) );

  it( 'encodes deterministically, and silencedetect finds a pause between every pair of captions', () => {
    const one = writeSyntheticNarration( videoDir(), join( dir, 'a.wav' ), join( dir, 'a.mp3' ) );
    writeSyntheticNarration( videoDir(), join( dir, 'b.wav' ), join( dir, 'b.mp3' ) );
    expect( sha( readFileSync( join( dir, 'a.mp3' ) ) ) ).toBe( sha( readFileSync( join( dir, 'b.mp3' ) ) ) );

    // Same settings as the pacing step (src/audio/pacing.ts in the video package: -35 dB, 0.2 s).
    const log = remotionFfmpeg( videoDir(), [ '-i', join( dir, 'a.mp3' ), '-af', 'silencedetect=noise=-35dB:d=0.2', '-f', 'null', '-' ] );
    const starts = [ ...log.matchAll( /silence_start: (-?[\d.]+)/g ) ].map( m => +m[1] );
    for ( let i = 0; i < one.captions.length - 1; i++ ) {
      const gapStart = one.captions[i].end;
      expect( starts.some( s => Math.abs( s - gapStart ) < 0.08 ) ).toBe( true );
    }
  }, 60_000 );
} );
