/**
 * Playlist membership with eventual-consistency recovery.
 *
 * YouTube can acknowledge playlistItems.insert and still return no membership on an immediate playlistItems.list; it showed
 * up ~20 s later during the Los Angeles M5.0 upload. So an insert is never repeated once it may have reached YouTube:
 *
 *   1. read membership: exactly one -> done; more than one -> hard error (human investigation).
 *   2. none, and state records an earlier insert (requested or acknowledged) -> do NOT insert; only read back.
 *   3. none, and no earlier insert -> record the intent, insert once, record the acknowledgement, then read back.
 *   4. read back with bounded backoff. Still none -> fail, keeping the record so a rerun reconciles instead of inserting.
 *
 * The intent is saved before the request because a lost response (network error, timeout, 5xx) leaves its outcome unknown,
 * exactly like an interrupted upload. Only a response that proves the insert was refused (400, 401, 403, 404, 429) clears it;
 * 408, 409 and every other status count as unknown.
 *
 * Recovery when an intent stays unresolved (crash before or after the request, lost response, membership never visible):
 * rerunning `playlist <id> --confirm` only reads back and never inserts. If the video is truly not in the playlist,
 * `playlist <id> --reinsert --confirm` releases the intent, but only when it is at least REINSERT_MIN_AGE_MS old and a fresh
 * read shows zero memberships; the next insert is then recorded the same way. Nobody needs to edit publish/state.json.
 */
import { loadState, saveRecord, type PlaylistInsertRecord } from './state.js';

export interface PlaylistItem { id: string; videoId: string; playlistId: string }
export interface PlaylistApi {
  find( playlistId: string, videoId: string ): Promise<PlaylistItem[]>;
  insert( playlistId: string, videoId: string ): Promise<PlaylistItem>;
}

/** Waits between read-backs (ms). Sum = 80 s: four times the ~20 s lag observed, still short enough to sit through. */
export const READBACK_DELAYS_MS = [ 2000, 3000, 5000, 8000, 12000, 20000, 30000 ];

export interface MembershipOptions {
  id: string; playlistId: string; videoId: string; api: PlaylistApi;
  /** Command that reconciles, named in the failure message. */
  rerun: string;
  delaysMs?: number[];
  sleep?: ( ms: number ) => Promise<void>;
  log?: ( line: string ) => void;
}
export interface MembershipResult { itemId: string; inserted: boolean; readBacks: number }

const realSleep = ( ms: number ) => new Promise<void>( r => setTimeout( r, ms ) );
/** Statuses that prove YouTube refused the insert without applying it. 408/409 and anything else may follow an applied write. */
export const DEFINITE_REJECTIONS = new Set( [ 400, 401, 403, 404, 429 ] );
const isDefiniteRejection = ( e: unknown ) => DEFINITE_REJECTIONS.has( ( e as { status?: unknown } )?.status as number );

/** A recorded insert may be released for a new one only after this long: far beyond the ~20 s visibility lag observed. */
export const REINSERT_MIN_AGE_MS = 10 * 60 * 1000;

export async function ensurePlaylistMembership( o: MembershipOptions ): Promise<MembershipResult> {
  const { id, playlistId, videoId, api } = o;
  const delays = o.delaysMs ?? READBACK_DELAYS_MS;
  const sleep = o.sleep ?? realSleep;
  const log = o.log ?? ( () => {} );
  const statusNow = () => {
    const rec = loadState()[ id ];
    if ( !rec?.videoId || rec.videoId !== videoId ) throw new Error( `State for ${ id } does not record video ${ videoId }. Refusing to touch the playlist.` );
    return rec;
  };

  const exactlyOne = ( items: PlaylistItem[] ): PlaylistItem | undefined => {
    // The list call is already filtered by playlistId and videoId, so every item counts (as before this change).
    const mine = items;
    if ( mine.length > 1 ) {
      throw new Error( `Video ${ videoId } has ${ mine.length } memberships in playlist ${ playlistId } (${ mine.map( i => i.id ).join( ', ' ) }). Not changing anything: a human must remove the extra ones in YouTube Studio.` );
    }
    return mine[ 0 ];
  };
  const succeed = ( item: PlaylistItem, inserted: boolean, readBacks: number ): MembershipResult => {
    const rec = statusNow();
    const pending = rec.playlistInsert;
    if ( pending?.itemId && pending.itemId !== item.id ) log( `Note: membership ${ item.id } differs from the acknowledged insert ${ pending.itemId }; exactly one exists, accepting it.` );
    const keep = rec.status === 'scheduled' || rec.status === 'published';
    saveRecord( id, { status: keep ? rec.status : 'playlisted', playlistItemId: item.id, playlistInsert: undefined } );
    return { itemId: item.id, inserted, readBacks };
  };

  let rec = statusNow();
  let readBacks = 1;
  let found = exactlyOne( await api.find( playlistId, videoId ) );
  if ( found ) return succeed( found, false, readBacks );

  let inserted = false;
  if ( rec.playlistInsert ) {
    log( `An earlier playlistItems.insert is recorded (${ describe( rec.playlistInsert ) }). Not inserting again; reading membership back.` );
  } else {
    rec = saveRecord( id, { status: rec.status, playlistInsert: { status: 'requested', requestedAt: new Date().toISOString() } } );
    let item: PlaylistItem;
    try {
      item = await api.insert( playlistId, videoId );
    } catch ( error ) {
      if ( isDefiniteRejection( error ) ) {
        saveRecord( id, { status: rec.status, playlistInsert: undefined } );
        throw error;
      }
      throw new Error( `playlistItems.insert outcome unknown (${ error instanceof Error ? error.message : 'no response' }). The attempt is recorded: rerun "${ o.rerun }" to reconcile; it will read membership back and will NOT insert again. ${ reinsertHint( o.rerun ) }` );
    }
    rec = saveRecord( id, { status: rec.status, playlistInsert: { ...rec.playlistInsert!, status: 'acknowledged', itemId: item.id, acknowledgedAt: new Date().toISOString() } } );
    inserted = true;
    if ( item.videoId !== videoId || item.playlistId !== playlistId ) {
      throw new Error( `Playlist item response (${ item.id }: ${ item.videoId } in ${ item.playlistId }) does not match the request. The insert is recorded and will not be repeated. Verify in YouTube Studio.` );
    }
    log( `playlistItems.insert acknowledged (item ${ item.id }); reading membership back.` );
  }

  for ( const ms of delays ) {
    await sleep( ms );
    readBacks++;
    found = exactlyOne( await api.find( playlistId, videoId ) );
    if ( found ) return succeed( found, inserted, readBacks );
    log( `  read-back ${ readBacks }: not visible yet` );
  }

  const waited = Math.round( delays.reduce( ( a, b ) => a + b, 0 ) / 1000 );
  throw new Error(
    `Playlist membership for ${ videoId } in ${ playlistId } is still not visible after ${ readBacks } read-backs (~${ waited } s). ` +
    `The insert is recorded in publish/state.json (${ describe( statusNow().playlistInsert! ) }). ` +
    `Rerun "${ o.rerun }" later: it reconciles by reading membership back and will NOT insert again. ${ reinsertHint( o.rerun ) }`,
  );
}

const reinsertHint = ( rerun: string ) =>
  `If YouTube Studio shows the video is definitely not in the playlist, "${ rerun.replace( / --confirm$/, ' --reinsert --confirm' ) }" allows one new insert once the record is ${ REINSERT_MIN_AGE_MS / 60000 } minutes old (do not edit publish/state.json).`;

export interface ReleaseOptions { id: string; playlistId: string; videoId: string; api: PlaylistApi; now?: Date; minAgeMs?: number }

/**
 * Operator-requested release of an unresolved insert record, so ensurePlaylistMembership may insert once more.
 * Refuses unless the record is old enough and YouTube shows zero memberships right now. Exactly one membership means the
 * earlier insert landed: the record is left alone (a normal run reconciles it). More than one is a hard error.
 */
export async function releaseStaleInsert( o: ReleaseOptions ): Promise<'released' | 'present' | 'nothing-recorded'> {
  const rec = loadState()[ o.id ];
  if ( !rec?.videoId || rec.videoId !== o.videoId ) throw new Error( `State for ${ o.id } does not record video ${ o.videoId }. Refusing to touch the playlist.` );
  const pending = rec.playlistInsert;
  if ( !pending ) return 'nothing-recorded';
  const minAge = o.minAgeMs ?? REINSERT_MIN_AGE_MS;
  const at = new Date( pending.acknowledgedAt ?? pending.requestedAt ).getTime();
  const age = ( o.now ?? new Date() ).getTime() - at;
  if ( !Number.isFinite( age ) || age < minAge ) {
    throw new Error( `The recorded insert (${ describe( pending ) }) is too recent to release: wait until it is ${ Math.round( minAge / 60000 ) } minutes old, so a slow membership can still appear.` );
  }
  const items = await o.api.find( o.playlistId, o.videoId );
  if ( items.length > 1 ) throw new Error( `Video ${ o.videoId } has ${ items.length } memberships in playlist ${ o.playlistId }. Not changing anything: a human must remove the extra ones in YouTube Studio.` );
  if ( items.length === 1 ) return 'present';
  saveRecord( o.id, { status: rec.status, playlistInsert: undefined } );
  return 'released';
}

const describe = ( p: PlaylistInsertRecord ) => p.status === 'acknowledged' ? `acknowledged, item ${ p.itemId }, at ${ p.acknowledgedAt }` : `requested at ${ p.requestedAt }, response not received`;
