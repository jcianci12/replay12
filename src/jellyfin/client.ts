import { A, WmpMedia } from '../wmp/model';
import { PlaylistInfo, Session } from '../backend/types';
import { logHttp, logInfo, logWarn } from '../logging/logger';

export type { Session };

const CLIENT_NAME = 'Replay12';
const VERSION = '0.1.0';

function deviceId(): string {
  const key = 'wmp12.deviceId';
  let id = localStorage.getItem(key);
  if (!id) {
    id = 'wmp12web-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(key, id);
  }
  return id;
}

export class JellyfinError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

function authHeader(): string {
  return `MediaBrowser Client="${CLIENT_NAME}", Device="browser", DeviceId="${deviceId()}", Version="${VERSION}"`;
}

export function normalizeServer(server: string): string {
  let s = server.trim().replace(/\/+$/, '');
  if (s && !/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s;
}

export async function authenticate(server: string, username: string, password: string): Promise<Session> {
  const base = normalizeServer(server);
  let r: Response;
  const t0 = performance.now();
  try {
    r = await fetch(base + '/Users/AuthenticateByName', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader() },
      body: JSON.stringify({ Username: username, Pw: password }),
    });
  } catch (e) {
    logHttp('POST', base + '/Users/AuthenticateByName', 0, performance.now() - t0, 'login network error');
    throw new JellyfinError('Cannot reach the server: ' + (e instanceof Error ? e.message : String(e)));
  }
  logHttp('POST', base + '/Users/AuthenticateByName', r.status, performance.now() - t0, 'login');
  if (!r.ok) {
    logWarn('jellyfin login rejected', { status: r.status, username, server: base });
    throw new JellyfinError(r.status === 401 ? 'Wrong username or password.' : `Login failed (${r.status})`, r.status);
  }
  const j = await r.json();
  logInfo('jellyfin login ok', { username: j.User?.Name, userId: j.User?.Id });
  return { provider: 'jellyfin', server: base, token: j.AccessToken, userId: j.User.Id, username: j.User.Name };
}

/* ---------- Jellyfin Quick Connect (code-based login) ---------- */

export interface QuickConnectStart {
  secret: string;
  code: string;
}

/** Starts a Quick Connect session and returns the 6-digit code for the user to enter in Jellyfin. */
export async function quickConnectInitiate(server: string): Promise<QuickConnectStart> {
  const base = normalizeServer(server);
  let r: Response;
  const t0 = performance.now();
  try {
    r = await fetch(base + '/QuickConnect/Initiate', {
      method: 'POST',
      headers: { Authorization: authHeader(), Accept: 'application/json', 'Content-Type': 'application/json' },
    });
  } catch (e) {
    logHttp('POST', base + '/QuickConnect/Initiate', 0, performance.now() - t0, 'quick connect network error');
    throw new JellyfinError('Cannot reach the server: ' + (e instanceof Error ? e.message : String(e)));
  }
  logHttp('POST', base + '/QuickConnect/Initiate', r.status, performance.now() - t0, 'quick connect initiate');
  if (!r.ok) {
    throw new JellyfinError(
      r.status === 401 || r.status === 403
        ? 'Quick Connect is disabled on this server (enable it in Jellyfin Dashboard → General).'
        : `Quick Connect failed (${r.status})`,
      r.status,
    );
  }
  const j = await r.json();
  logInfo('jellyfin quick connect initiated', { code: j.Code });
  return { secret: j.Secret, code: j.Code };
}

/**
 * Polls a Quick Connect session. Returns the session when the user approved the
 * code in Jellyfin, otherwise null.
 */
export async function quickConnectPoll(server: string, secret: string): Promise<Session | null> {
  const base = normalizeServer(server);
  const r = await fetch(`${base}/QuickConnect/Connect?secret=${encodeURIComponent(secret)}`, {
    headers: { Authorization: authHeader(), Accept: 'application/json' },
  });
  if (!r.ok) throw new JellyfinError(`Quick Connect poll failed (${r.status})`, r.status);
  const j = await r.json();
  if (!j.Authenticated) return null;
  const r2 = await fetch(base + '/Users/AuthenticateWithQuickConnect', {
    method: 'POST',
    headers: { Authorization: authHeader(), Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ Secret: secret }),
  });
  if (!r2.ok) throw new JellyfinError(`Quick Connect login failed (${r2.status})`, r2.status);
  const j2 = await r2.json();
  logInfo('jellyfin quick connect login ok', { username: j2.User?.Name, userId: j2.User?.Id });
  return { provider: 'jellyfin', server: base, token: j2.AccessToken, userId: j2.User.Id, username: j2.User.Name };
}

function headers(session: Session): HeadersInit {
  return { 'X-Emby-Token': session.token, Accept: 'application/json' };
}

async function getJson(session: Session, path: string, params?: Record<string, string>): Promise<any> {
  const url = new URL(session.server + path);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const t0 = performance.now();
  let r: Response;
  try {
    r = await fetch(url, { headers: headers(session) });
  } catch (e) {
    logHttp('GET', url.toString(), 0, performance.now() - t0, path + ' ' + (e instanceof Error ? e.message : String(e)));
    throw new JellyfinError(`Jellyfin ${path} network error: ${e instanceof Error ? e.message : String(e)}`);
  }
  logHttp('GET', url.toString(), r.status, performance.now() - t0, path);
  if (!r.ok) {
    let body = '';
    try {
      body = (await r.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    logWarn('jellyfin request failed', { path, status: r.status, body });
    throw new JellyfinError(`Jellyfin ${path} failed (${r.status})`, r.status);
  }
  return r.json();
}

const FIELDS = 'Album,AlbumArtist,AlbumArtists,Artists,Artists,Genres,MediaSources,AlbumPrimaryImageTag,Path';

function imageUrl(session: Session, itemId: string, tag: string | undefined, size: number): string | undefined {
  if (!itemId || !tag) return undefined;
  return `${session.server}/Items/${itemId}/Images/Primary?fillHeight=${size}&quality=80&tag=${encodeURIComponent(tag)}&api_key=${encodeURIComponent(session.token)}`;
}

function mapItem(session: Session, it: any): WmpMedia {
  const ticks: number = it.RunTimeTicks ?? 0;
  const artists: string[] = (it.Artists ?? []).filter(Boolean);
  const albumArtists: string[] = (it.AlbumArtists ?? []).map((x: any) => x?.Name).filter(Boolean);
  const genres: string[] = it.Genres ?? [];
  const primaryTag: string | undefined = it.ImageTags?.Primary ?? it.AlbumPrimaryImageTag;
  return {
    id: it.Id,
    sourceUrl: `${session.server}/Audio/${it.Id}/stream?static=true&api_key=${encodeURIComponent(session.token)}`,
    path: it.Path ?? '',
    name: it.Name ?? '',
    duration: Math.round(ticks / 10000),
    albumId: it.AlbumId ?? undefined,
    imageUrl: imageUrl(session, it.AlbumId ?? it.Id, primaryTag, 240),
    indexNumber: it.IndexNumber ?? undefined,
    attributes: {
      [A.title]: it.Name ?? '',
      [A.author]: artists.join(', '),
      [A.albumTitle]: it.Album ?? '',
      [A.albumArtist]: albumArtists[0] ?? '',
      [A.genre]: genres[0] ?? '',
      [A.trackNumber]: it.IndexNumber != null ? String(it.IndexNumber) : '',
      [A.year]: it.ProductionYear != null ? String(it.ProductionYear) : '',
      [A.duration]: String(Math.round(ticks / 10000)),
      [A.playCount]: it.UserData?.PlayCount != null ? String(it.UserData.PlayCount) : '0',
      // Jellyfin 10.11 per-user rating (1-10, written by the Ratings plugin) -> 0-100;
      // fall back to the favourite flag when there is no star rating.
      [A.userRating]:
        it.UserData?.Rating != null
          ? String(Math.round(Number(it.UserData.Rating) * 10))
          : it.UserData?.IsFavorite
            ? '100'
            : '0',
      Composer: Array.isArray(it.Composers) ? it.Composers.filter(Boolean).join(', ') : '',
      Size: it.MediaSources?.[0]?.Size != null ? String(it.MediaSources[0].Size) : '',
    },
  };
}

/** Fetches every audio item in pages. Analog of IWMPMediaCollection.getAll(). */
export async function getAllAudio(
  session: Session,
  onProgress?: (loaded: number, total: number, partial: WmpMedia[]) => void,
): Promise<WmpMedia[]> {
  const pageSize = 500;
  const tStart = performance.now();
  logInfo('getAllAudio start', { server: session.server, userId: session.userId });
  const first = await getJson(session, `/Users/${session.userId}/Items`, {
    IncludeItemTypes: 'Audio',
    Recursive: 'true',
    Fields: FIELDS,
    SortBy: 'SortName',
    SortOrder: 'Ascending',
    Limit: String(pageSize),
    StartIndex: '0',
  });
  const total: number = first.TotalRecordCount ?? first.Items?.length ?? 0;
  const out: WmpMedia[] = (first.Items ?? []).map((i: any) => mapItem(session, i));
  onProgress?.(out.length, total, out.slice());
  const pages = Math.ceil(total / pageSize);
  const fetchPage = (p: number) =>
    getJson(session, `/Users/${session.userId}/Items`, {
      IncludeItemTypes: 'Audio',
      Recursive: 'true',
      Fields: FIELDS,
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      Limit: String(pageSize),
      StartIndex: String(p * pageSize),
    });
  // Fetch the remaining pages in small parallel batches (WMP-fast load).
  for (let p = 1; p < pages; p += 4) {
    const batch = [] as number[];
    for (let k = 0; k < 4 && p + k < pages; k++) batch.push(p + k);
    const results = await Promise.all(batch.map(fetchPage));
    for (const page of results) {
      for (const i of page.Items ?? []) out.push(mapItem(session, i));
      onProgress?.(out.length, total, out.slice());
    }
  }
  logInfo('getAllAudio done', { tracks: out.length, total, pages, ms: Math.round(performance.now() - tStart) });
  return out;
}

export async function getPlaylists(session: Session): Promise<PlaylistInfo[]> {
  const j = await getJson(session, `/Users/${session.userId}/Items`, {
    IncludeItemTypes: 'Playlist',
    Recursive: 'true',
    Limit: '200',
  });
  return (j.Items ?? []).map((p: any) => ({ id: p.Id, name: p.Name, itemCount: p.ChildCount ?? undefined }));
}

export async function getPlaylistItems(session: Session, playlistId: string): Promise<WmpMedia[]> {
  const j = await getJson(session, `/Playlists/${playlistId}/Items`, {
    userId: session.userId,
    Fields: FIELDS,
    Limit: '2000',
  });
  return (j.Items ?? []).map((i: any) => mapItem(session, i));
}

/** Creates a Jellyfin playlist from the given item ids (WMP12 "Save list"). */
export async function createPlaylist(session: Session, name: string, ids: string[]): Promise<void> {
  if (ids.length === 0) throw new JellyfinError('Nothing to save — the list is empty.');
  const r = await fetch(`${session.server}/Playlists`, {
    method: 'POST',
    headers: { ...headers(session), 'Content-Type': 'application/json' },
    body: JSON.stringify({ Name: name, Ids: ids, UserId: session.userId, MediaType: 'Audio' }),
  });
  if (!r.ok) throw new JellyfinError(`Save list failed (${r.status})`, r.status);
}

/** Jellyfin delete: DELETE /Items/{id}. Only works when the user policy allows deletion. */
/**
 * Sets the per-user star rating (1-5). Jellyfin 10.11 has no core API for it: the
 * K3ntas Ratings plugin exposes POST /Ratings/Items/{id}/Rating?rating=N (1-10)
 * and mirrors the value into Jellyfin's native UserData.Rating. stars = 0 clears it.
 */
export async function setItemRating(session: Session, itemId: string, stars: number): Promise<void> {
  const url = `${session.server}/Ratings/Items/${encodeURIComponent(itemId)}/Rating`;
  if (stars <= 0) {
    const r = await fetch(url, { method: 'DELETE', headers: headers(session) });
    if (!r.ok && r.status !== 404) throw new JellyfinError(`Clear rating failed (${r.status})`, r.status);
    return;
  }
  const rating = Math.max(1, Math.min(10, Math.round(stars) * 2));
  const r = await fetch(`${url}?rating=${rating}`, { method: 'POST', headers: headers(session) });
  if (!r.ok) {
    throw new JellyfinError(
      r.status === 404 ? 'Rating needs the Jellyfin Ratings plugin on the server.' : `Rating failed (${r.status})`,
      r.status,
    );
  }
}

export async function deleteItem(session: Session, itemId: string): Promise<void> {
  const r = await fetch(`${session.server}/Items/${itemId}`, {
    method: 'DELETE',
    headers: headers(session),
  });
  if (!r.ok) throw new JellyfinError(`Delete failed (${r.status})`, r.status);
}

/** Reports progress for play counts. Fire-and-forget; Jellyfin ignores failures. */
export async function reportPlaybackStopped(session: Session, itemId: string, positionTicks: number): Promise<void> {
  try {
    await fetch(`${session.server}/Sessions/Playing/Stopped`, {
      method: 'POST',
      headers: { ...headers(session), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemId: itemId, PositionTicks: Math.round(positionTicks) }),
    });
  } catch {
    /* non-fatal */
  }
}
