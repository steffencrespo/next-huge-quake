/**
 * Deterministic synthetic narration for the mock E2E run: no ElevenLabs, no untracked asset.
 *
 * The scripted narration (GOOD_DRAFT.narration) is split into caption phrases. Each phrase gets a fixed duration from its
 * word count; the audio is a soft tone during each phrase and exact digital silence (>= GAP_SECONDS) between phrases.
 * The pacing step finds pauses with ffmpeg silencedetect (-35 dB, 0.2 s), so it sees the gaps exactly where the captions
 * put them, as it would in real speech. The WAV is pure arithmetic; the MP3 is encoded with Remotion's bundled ffmpeg
 * with bitexact flags and no metadata.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { GOOD_DRAFT } from './fixtures.js';

export const SAMPLE_RATE = 24_000;
export const SECONDS_PER_WORD = 0.36;
export const GAP_SECONDS = 0.45;
export const LEAD_SECONDS = 0.05;
const TONE_HZ = 196;
const AMPLITUDE = 0.25;
const FADE_SECONDS = 0.02;

export interface Caption { text: string; start: number; end: number }

/** Phrases of the narration: split after sentence ends and commas, so captions read like the real ones. */
export function phrasesOf( narration: string ): string[] {
  return narration.split( /(?<=[.,])\s+/ ).map( p => p.trim() ).filter( Boolean );
}

const round3 = ( n: number ) => Math.round( n * 1000 ) / 1000;

/** Caption timings for `narration` and the total audio length (seconds). */
export function syntheticCaptions( narration = GOOD_DRAFT.narration ): { captions: Caption[]; duration: number } {
  const captions: Caption[] = [];
  let t = LEAD_SECONDS;
  for ( const text of phrasesOf( narration ) ) {
    const length = text.split( /\s+/ ).length * SECONDS_PER_WORD;
    captions.push( { text, start: round3( t ), end: round3( t + length ) } );
    t += length + GAP_SECONDS;
  }
  return { captions, duration: round3( captions.at( -1 )!.end + LEAD_SECONDS ) };
}

/** 16-bit mono PCM WAV: tone inside each caption (with short fades), zeros everywhere else. Pure and deterministic. */
export function syntheticWav( captions: Caption[], duration: number ): Buffer {
  const samples = Math.round( duration * SAMPLE_RATE );
  const pcm = Buffer.alloc( samples * 2 );
  const fade = FADE_SECONDS * SAMPLE_RATE;
  for ( const c of captions ) {
    const from = Math.round( c.start * SAMPLE_RATE );
    const to = Math.min( samples, Math.round( c.end * SAMPLE_RATE ) );
    for ( let i = from; i < to; i++ ) {
      const envelope = Math.min( 1, ( i - from ) / fade, ( to - i ) / fade );
      const value = AMPLITUDE * envelope * Math.sin( 2 * Math.PI * TONE_HZ * ( i - from ) / SAMPLE_RATE );
      pcm.writeInt16LE( Math.round( value * 32767 ), i * 2 );
    }
  }
  const header = Buffer.alloc( 44 );
  header.write( 'RIFF', 0 ); header.writeUInt32LE( 36 + pcm.length, 4 ); header.write( 'WAVEfmt ', 8 );
  header.writeUInt32LE( 16, 16 ); header.writeUInt16LE( 1, 20 ); header.writeUInt16LE( 1, 22 ); header.writeUInt32LE( SAMPLE_RATE, 24 );
  header.writeUInt32LE( SAMPLE_RATE * 2, 28 ); header.writeUInt16LE( 2, 32 ); header.writeUInt16LE( 16, 34 );
  header.write( 'data', 36 ); header.writeUInt32LE( pcm.length, 40 );
  return Buffer.concat( [ header, pcm ] );
}

/** Runs Remotion's bundled ffmpeg (a dependency of the video package) from the video directory. */
export function remotionFfmpeg( videoRoot: string, args: string[] ): string {
  const result = spawnSync( 'npx', [ 'remotion', 'ffmpeg', '-hide_banner', ...args ], { cwd: videoRoot, encoding: 'utf8', maxBuffer: 1e8 } );
  if ( result.status !== 0 ) throw new Error( `ffmpeg failed: ${( result.stderr ?? '' ).split( '\n' ).slice( -6 ).join( '\n' )}` );
  return result.stderr ?? '';
}

/** Writes narration.mp3 (encoded from the synthetic WAV) and returns the matching captions and duration. */
export function writeSyntheticNarration( videoRoot: string, wavPath: string, mp3Path: string ): { captions: Caption[]; duration: number } {
  const { captions, duration } = syntheticCaptions();
  writeFileSync( wavPath, syntheticWav( captions, duration ) );
  remotionFfmpeg( videoRoot, [ '-y', '-loglevel', 'error', '-i', wavPath, '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-c:a', 'libmp3lame', '-b:a', '64k', '-ac', '1', mp3Path ] );
  return { captions, duration };
}
