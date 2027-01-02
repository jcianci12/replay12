/**
 * Pure helpers behind the "Copy to watch" collection context-menu action: turn
 * a playlist / album / artist / genre into a list of tracks, then hand each
 * track to the watch relay one at a time.
 *
 * Kept free of DOM, zustand and import.meta so node can import the .ts file
 * directly (node --test, Node 22 type stripping) and test it without a browser.
 */

/** Collection that the context menu can act on (whole playlist, album, artist or genre). */
export type MenuTarget =
  | { kind: 'playlist'; key: string; name: string; count?: number }
  | { kind: 'album'; key: string; name: string; count?: number }
  | { kind: 'artist'; name: string; count?: number }
  | { kind: 'genre'; name: string; count?: number };

/** Genre bucket used when a track has no genre tag (matches GenreList). */
export const UNKNOWN_GENRE = '(unknown genre)';

export interface CopyDeps<T> {
  /** Every track currently loaded from the library cache. */
  tracks: T[];
  /** Tracks of a playlist (Jellyfin / Plex), in playlist order. */
  playlistItems: (id: string) => Promise<T[]>;
  /** Tracks of an album, ordered by track number. */
  albumTracks: (albumKey: string) => Promise<T[]>;
  /** Contributing artist of a track ('' when unknown). */
  artistOf: (track: T) => string;
  /** Genre of a track ('' when unknown). */
  genreOf: (track: T) => string;
}

/** Resolve the tracks a collection context menu should act on. */
export async function resolveCopyTracks<T>(target: MenuTarget, deps: CopyDeps<T>): Promise<T[]> {
  if (target.kind === 'playlist') return await deps.playlistItems(target.key);
  if (target.kind === 'album') return await deps.albumTracks(target.key);
  if (target.kind === 'artist') return deps.tracks.filter((t) => deps.artistOf(t) === target.name);
  return deps.tracks.filter((t) => (deps.genreOf(t) || UNKNOWN_GENRE) === target.name);
}

export interface CopyProgress {
  done: number;
  total: number;
  failed: number;
}

/**
 * Send every track in list order, one at a time (the relay is not built for
 * parallel uploads from one phone). A send that throws counts as a failure and
 * the run continues. `shouldStop` lets the UI cancel between tracks.
 */
export async function copyToWatch<T>(
  list: T[],
  sendOne: (track: T) => Promise<boolean>,
  onProgress?: (progress: CopyProgress) => void,
  shouldStop?: () => boolean,
): Promise<CopyProgress> {
  const total = list.length;
  let done = 0;
  let failed = 0;
  onProgress?.({ done, total, failed });
  for (let i = 0; i < total; i++) {
    if (shouldStop?.()) break;
    let ok = false;
    try {
      ok = await sendOne(list[i]);
    } catch {
      ok = false;
    }
    if (!ok) failed++;
    done = i + 1;
    onProgress?.({ done, total, failed });
  }
  return { done, total, failed };
}
