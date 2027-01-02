/**
 * Song ratings imported from the Windows Media Player 12 library database
 * (`CurrentDatabase_400.wmdb`, `MusicCore.[User.Rating]`, 0-99), keyed by
 * Jellyfin item id and served from https://sync.tekonline.com.au/ratings.json.
 *
 * Jellyfin itself only stores a favourite flag, so WMP12's star ratings are
 * overlaid on the library here: a track with an imported rating gets that
 * value as `A.userRating` (99 = five stars, 75 = four, 50 = ~two and a half).
 * Cached in localStorage so the ratings survive offline.
 */
import { A, WmpMedia } from './model';

const RATINGS_URL =
  (import.meta.env.VITE_RATINGS_URL as string | undefined) || 'https://sync.tekonline.com.au/ratings.json';
const CACHE_KEY = 'replay12.ratings.v1';

let map: Record<string, number> = {};
let loaded = false;
let loading: Promise<void> | null = null;

function readCache(): Record<string, number> {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const j = JSON.parse(raw) as Record<string, number>;
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

/** Loads the ratings map once: cache first, then the network copy. */
export function loadRatings(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (loading) return loading;
  map = readCache();
  loaded = true;
  loading = (async () => {
    try {
      const res = await fetch(RATINGS_URL, { cache: 'no-store' });
      if (!res.ok) return;
      const j = (await res.json()) as Record<string, number>;
      if (j && typeof j === 'object' && Object.keys(j).length > 0) {
        map = j;
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify(j));
        } catch {
          /* storage full: memory copy still works */
        }
      }
    } catch {
      /* offline: the cached map (if any) stays in use */
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function ratingOf(id: string): number {
  const v = map[id];
  return typeof v === 'number' && isFinite(v) ? v : 0;
}

export function hasRatings(): boolean {
  return Object.keys(map).length > 0;
}

export function ratingCount(): number {
  return Object.keys(map).length;
}

/**
 * Overlays the imported ratings on a track list. Tracks without an imported
 * rating keep whatever the server gave (Jellyfin favourite = 100, Plex stars).
 */
export function withRatings(tracks: WmpMedia[]): WmpMedia[] {
  if (!hasRatings()) return tracks;
  let changed = false;
  const out = tracks.map((t) => {
    const r = ratingOf(t.id);
    const have = Number(t.attributes[A.userRating]) || 0;
    // A rating from the server (Jellyfin UserData.Rating / Plex userRating) wins, so
    // re-rating in Jellyfin takes effect; the imported map only fills the gaps.
    if (!r || have > 0) return t;
    changed = true;
    return { ...t, attributes: { ...t.attributes, [A.userRating]: String(r) } };
  });
  return changed ? out : tracks;
}
