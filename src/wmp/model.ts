/**
 * WMP12 object model — types taken from wmp.dll's embedded type library
 * (docs/research/wmp12-reverse/object-model.md).
 */

export enum WMPPlayState {
  wmppsUndefined = 0,
  wmppsStopped = 1,
  wmppsPaused = 2,
  wmppsPlaying = 3,
  wmppsScanForward = 4,
  wmppsScanReverse = 5,
  wmppsBuffering = 6,
  wmppsWaiting = 7,
  wmppsMediaEnded = 8,
  wmppsTransitioning = 9,
  wmppsReady = 10,
  wmppsReconnecting = 11,
  wmppsLast = 12,
}

export enum WMPOpenState {
  wmposUndefined = 0,
  wmposPlaylistChanging = 1,
  wmposPlaylistLocating = 2,
  wmposPlaylistConnecting = 3,
  wmposPlaylistLoading = 4,
  wmposPlaylistOpening = 5,
  wmposPlaylistOpenNoMedia = 6,
  wmposPlaylistChanged = 7,
  wmposMediaChanging = 8,
  wmposMediaLocating = 9,
  wmposMediaConnecting = 10,
  wmposMediaLoading = 11,
  wmposMediaOpening = 12,
  wmposMediaOpen = 13,
  wmposBeginCodecAcquisition = 14,
  wmposEndCodecAcquisition = 15,
  wmposBeginLicenseAcquisition = 16,
  wmposEndLicenseAcquisition = 17,
  wmposBeginIndividualization = 18,
  wmposEndIndividualization = 19,
  wmposMediaWaiting = 20,
  wmposOpeningUnknownURL = 21,
}

/** Attribute names follow the Windows Media attribute namespace (WMP SDK). */
export const A = {
  title: 'Title',
  author: 'Author',
  albumTitle: 'WM/AlbumTitle',
  albumArtist: 'WM/AlbumArtist',
  genre: 'WM/Genre',
  trackNumber: 'WM/TrackNumber',
  year: 'WM/Year',
  duration: 'Duration',
  playCount: 'PlayCount',
  userRating: 'UserRating',
} as const;

export interface WmpMedia {
  id: string;
  /** Direct HTTP URL, Range-capable (Jellyfin /Audio/{id}/stream?static=true). */
  sourceUrl: string;
  /** Server-side path (Jellyfin Path). */
  path: string;
  name: string;
  /** Duration in milliseconds (WMP IWMPMedia.duration is ms). */
  duration: number;
  attributes: Record<string, string>;
  albumId?: string;
  imageUrl?: string;
  indexNumber?: number;
}

export function getItemInfo(m: WmpMedia | null | undefined, name: string): string {
  if (!m) return '';
  return m.attributes[name] ?? '';
}

export function formatDuration(ms: number): string {
  if (!ms || ms < 0 || !isFinite(ms)) return '0:00';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export type AudioSortKey = 'name' | 'artist' | 'album' | 'genre' | 'year' | 'duration' | 'playCount' | 'rating';

export function sortValue(m: WmpMedia, key: AudioSortKey): string | number {
  switch (key) {
    case 'name': return m.name.toLowerCase();
    case 'artist': return getItemInfo(m, A.author).toLowerCase();
    case 'album': return getItemInfo(m, A.albumTitle).toLowerCase();
    case 'genre': return getItemInfo(m, A.genre).toLowerCase();
    case 'year': return Number(getItemInfo(m, A.year)) || 0;
    case 'duration': return m.duration;
    case 'playCount': return Number(getItemInfo(m, A.playCount)) || 0;
    case 'rating': return Number(getItemInfo(m, A.userRating)) || 0;
  }
}
