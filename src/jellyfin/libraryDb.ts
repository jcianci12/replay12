/**
 * Local library database (IndexedDB, standard browser API).
 *
 * Replaces the old single-key JSON snapshot in cache.ts with normalised object
 * stores + indexes, so a warm start is a structured-clone read (no JSON.parse)
 * and the UI can query by index (album, artist, genre, ...).
 *
 * Stores (db `wmp12`, version 2 - the old `kv` store is kept):
 *   tracks   keyPath id          indexes: nameLower, artistLower, albumKey, genreLower, year, playCount
 *   albums   keyPath key         (albumKey(t) = `${WM/AlbumTitle}|${WM/AlbumArtist}`)
 *   artists  keyPath nameLower
 *   meta     keyPath key
 */
import { A, getItemInfo, WmpMedia } from '../wmp/model';

const DB_NAME = 'wmp12';
const DB_VERSION = 2;
const TRACKS = 'tracks';
const ALBUMS = 'albums';
const ARTISTS = 'artists';
const META = 'meta';

export interface TrackRecord {
  id: string;
  nameLower: string;
  artist: string;
  artistLower: string;
  albumKey: string;
  albumTitle: string;
  albumLower: string;
  albumArtist: string;
  genre: string;
  genreLower: string;
  year: number;
  duration: number;
  playCount: number;
  media: WmpMedia;
}

export interface AlbumRecord {
  key: string;
  title: string;
  artist: string;
  year: string;
  genre: string;
  trackCount: number;
  art?: string;
}

export interface ArtistRecord {
  name: string;
  nameLower: string;
  trackCount: number;
  albumCount: number;
}

export interface LibraryMeta {
  key: 'library';
  serverKey: string;
  savedAt: number;
  trackCount: number;
}

export function trackAlbumKey(m: WmpMedia): string {
  return `${getItemInfo(m, A.albumTitle)}|${getItemInfo(m, A.albumArtist)}`;
}

export function toTrackRecord(m: WmpMedia): TrackRecord {
  const albumTitle = getItemInfo(m, A.albumTitle);
  const albumArtist = getItemInfo(m, A.albumArtist);
  const genre = getItemInfo(m, A.genre);
  const artist = getItemInfo(m, A.author);
  return {
    id: m.id,
    nameLower: (m.name || '').toLowerCase(),
    artist,
    artistLower: artist.toLowerCase(),
    albumKey: trackAlbumKey(m),
    albumTitle,
    albumLower: albumTitle.toLowerCase(),
    albumArtist,
    genre,
    genreLower: genre.toLowerCase(),
    year: Number(getItemInfo(m, A.year)) || 0,
    duration: m.duration || 0,
    playCount: Number(getItemInfo(m, A.playCount)) || 0,
    media: m,
  };
}

export function buildAlbumRecords(tracks: WmpMedia[]): AlbumRecord[] {
  const map = new Map<string, AlbumRecord>();
  for (const t of tracks) {
    const key = trackAlbumKey(t);
    let a = map.get(key);
    if (!a) {
      a = {
        key,
        title: getItemInfo(t, A.albumTitle) || '(unknown album)',
        artist: getItemInfo(t, A.albumArtist) || getItemInfo(t, A.author),
        year: getItemInfo(t, A.year),
        genre: getItemInfo(t, A.genre),
        trackCount: 0,
        art: t.imageUrl,
      };
      map.set(key, a);
    }
    a.trackCount++;
    if (!a.art && t.imageUrl) a.art = t.imageUrl;
  }
  return [...map.values()];
}

export function buildArtistRecords(tracks: WmpMedia[]): ArtistRecord[] {
  const map = new Map<string, ArtistRecord & { albums: Set<string> }>();
  for (const t of tracks) {
    const name = getItemInfo(t, A.author).trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    let a = map.get(lower);
    if (!a) {
      a = { name, nameLower: lower, trackCount: 0, albumCount: 0, albums: new Set() };
      map.set(lower, a);
    }
    a.trackCount++;
    a.albums.add(trackAlbumKey(t));
  }
  return [...map.values()].map(({ albums, ...rest }) => ({ ...rest, albumCount: albums.size }));
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains(TRACKS)) {
        const s = db.createObjectStore(TRACKS, { keyPath: 'id' });
        s.createIndex('nameLower', 'nameLower');
        s.createIndex('artistLower', 'artistLower');
        s.createIndex('albumKey', 'albumKey');
        s.createIndex('genreLower', 'genreLower');
        s.createIndex('year', 'year');
        s.createIndex('playCount', 'playCount');
      }
      if (!db.objectStoreNames.contains(ALBUMS)) db.createObjectStore(ALBUMS, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(ARTISTS)) db.createObjectStore(ARTISTS, { keyPath: 'nameLower' });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqP<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

/** Writes the whole library snapshot in one transaction (tracks + albums + artists + meta). */
export async function saveLibrary(serverKey: string, tracks: WmpMedia[]): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([TRACKS, ALBUMS, ARTISTS, META], 'readwrite');
  const ts = tx.objectStore(TRACKS);
  const as = tx.objectStore(ALBUMS);
  const ars = tx.objectStore(ARTISTS);
  ts.clear();
  as.clear();
  ars.clear();
  for (const t of tracks) ts.put(toTrackRecord(t));
  for (const a of buildAlbumRecords(tracks)) as.put(a);
  for (const a of buildArtistRecords(tracks)) ars.put(a);
  const meta: LibraryMeta = { key: 'library', serverKey, savedAt: Date.now(), trackCount: tracks.length };
  tx.objectStore(META).put(meta);
  await txDone(tx);
}

export interface PlaylistCacheRecord {
  key: 'playlists';
  serverKey: string;
  savedAt: number;
  playlists: { id: string; name: string; itemCount?: number }[];
}

/** Caches the server playlist list so the Playlists view works offline. */
export async function savePlaylistsCache(
  serverKey: string,
  playlists: { id: string; name: string; itemCount?: number }[],
): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(META, 'readwrite');
    const rec: PlaylistCacheRecord = { key: 'playlists', serverKey, savedAt: Date.now(), playlists };
    tx.objectStore(META).put(rec);
    await txDone(tx);
  } catch {
    /* best effort */
  }
}

export async function loadPlaylistsCache(
  serverKey: string,
): Promise<{ playlists: { id: string; name: string; itemCount?: number }[]; savedAt: number } | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(META, 'readonly');
    const rec = (await reqP(tx.objectStore(META).get('playlists'))) as PlaylistCacheRecord | undefined;
    if (!rec || rec.serverKey !== serverKey || !rec.playlists?.length) return null;
    return { playlists: rec.playlists, savedAt: rec.savedAt };
  } catch {
    return null;
  }
}

/** Reads the cached library. Returns null when the cache is empty or belongs to another server. */
export async function loadLibrary(serverKey: string): Promise<{ tracks: WmpMedia[]; savedAt: number } | null> {
  try {
    const db = await openDb();
    const tx = db.transaction([TRACKS, META], 'readonly');
    const meta = (await reqP(tx.objectStore(META).get('library'))) as LibraryMeta | undefined;
    if (!meta || meta.serverKey !== serverKey) return null;
    const rows = (await reqP(tx.objectStore(TRACKS).getAll())) as TrackRecord[];
    if (!rows.length) return null;
    return { tracks: rows.map((r) => r.media), savedAt: meta.savedAt };
  } catch {
    return null;
  }
}

/** Index-backed queries (fast, no full scan). */
export async function getTracksByAlbum(albumKey: string): Promise<TrackRecord[]> {
  const db = await openDb();
  const tx = db.transaction(TRACKS, 'readonly');
  return (await reqP(tx.objectStore(TRACKS).index('albumKey').getAll(albumKey))) as TrackRecord[];
}

export async function getAlbums(): Promise<AlbumRecord[]> {
  const db = await openDb();
  const tx = db.transaction(ALBUMS, 'readonly');
  return (await reqP(tx.objectStore(ALBUMS).getAll())) as AlbumRecord[];
}

export async function getArtists(): Promise<ArtistRecord[]> {
  const db = await openDb();
  const tx = db.transaction(ARTISTS, 'readonly');
  return (await reqP(tx.objectStore(ARTISTS).getAll())) as ArtistRecord[];
}

export async function clearLibrary(): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([TRACKS, ALBUMS, ARTISTS, META, 'kv'], 'readwrite');
    tx.objectStore(TRACKS).clear();
    tx.objectStore(ALBUMS).clear();
    tx.objectStore(ARTISTS).clear();
    tx.objectStore(META).clear();
    tx.objectStore('kv').clear();
    await txDone(tx);
  } catch {
    /* best-effort */
  }
}
