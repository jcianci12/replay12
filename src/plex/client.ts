import { A, WmpMedia } from '../wmp/model';
import { PlaylistInfo, ProgressFn, Session } from '../backend/types';
import { logHttp, logInfo, logWarn } from '../logging/logger';

const PRODUCT = 'Replay 12';
const VERSION = '0.2.0';

export class PlexError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

function clientId(): string {
  const key = 'replay12.plex.clientId';
  let id = localStorage.getItem(key);
  if (!id) {
    id = 'replay12-' + Math.random().toString(36).slice(2, 12);
    localStorage.setItem(key, id);
  }
  return id;
}

function plexHeaders(token?: string): Record<string, string> {
  const h: Record<string, string> = {
    Accept: 'application/json',
    'X-Plex-Product': PRODUCT,
    'X-Plex-Version': VERSION,
    'X-Plex-Client-Identifier': clientId(),
    'X-Plex-Device': 'Replay 12',
    'X-Plex-Device-Name': 'Replay 12',
    'X-Plex-Model': 'Replay 12',
    'X-Plex-Marketplace': 'googlePlay',
  };
  if (token) h['X-Plex-Token'] = token;
  return h;
}

async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || 'GET').toUpperCase();
  const t0 = performance.now();
  let r: Response;
  try {
    r = await fetch(url, init);
  } catch (e) {
    logHttp(method, url, 0, performance.now() - t0, 'plex network error ' + (e instanceof Error ? e.message : String(e)));
    throw new PlexError('Cannot reach Plex: ' + (e instanceof Error ? e.message : String(e)));
  }
  logHttp(method, url, r.status, performance.now() - t0, 'plex');
  if (!r.ok) {
    let body = '';
    try {
      body = (await r.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    logWarn('plex request failed', { url: url.split('?')[0], status: r.status, body });
    throw new PlexError(`Plex request failed (${r.status})`, r.status);
  }
  return r.json() as Promise<T>;
}

/* ---------- plex.tv PIN sign-in ---------- */

export interface PlexPin {
  id: number;
  code: string;
  authUrl: string;
}

export async function createPin(): Promise<PlexPin> {
  const j = await fetchJson<{ id: number; code: string }>('https://plex.tv/api/v2/pins?strong=true', {
    method: 'POST',
    headers: plexHeaders(),
  });
  const authUrl =
    'https://app.plex.tv/auth#?clientID=' +
    encodeURIComponent(clientId()) +
    '&code=' +
    encodeURIComponent(j.code) +
    '&context%5Bdevice%5D%5Bproduct%5D=' +
    encodeURIComponent(PRODUCT);
  return { id: j.id, code: j.code, authUrl };
}

/** Returns the auth token once the user claims the PIN, or null while still waiting. */
export async function pollPin(pinId: number): Promise<string | null> {
  const j = await fetchJson<{ authToken?: string | null }>(`https://plex.tv/api/v2/pins/${pinId}`, {
    headers: plexHeaders(),
  });
  return j.authToken || null;
}

interface PlexResource {
  name: string;
  clientIdentifier: string;
  provides?: string;
  accessToken?: string;
  connections?: { uri: string; local?: boolean; relay?: boolean; protocol?: string }[];
}

export async function listServers(token: string): Promise<PlexResource[]> {
  const all = await fetchJson<PlexResource[]>(
    'https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1',
    { headers: plexHeaders(token) },
  );
  return all.filter((r) => (r.provides || '').split(',').includes('server'));
}

async function getCurrentUser(token: string): Promise<{ username: string; id: string }> {
  try {
    const u = await fetchJson<{ username?: string; id?: number | string; email?: string }>(
      'https://plex.tv/api/v2/user',
      { headers: plexHeaders(token) },
    );
    return { username: u.username || u.email || 'Plex user', id: String(u.id ?? '') };
  } catch {
    return { username: 'Plex user', id: '' };
  }
}

function orderedConnections(res: PlexResource): string[] {
  const conns = (res.connections || []).filter((c) => c && c.uri);
  const score = (c: { local?: boolean; relay?: boolean; protocol?: string; uri: string }) =>
    (c.relay ? 100 : 0) + (c.local ? 0 : 10) + (c.uri.startsWith('http://') ? 0 : 1);
  return conns.sort((a, b) => score(a) - score(b)).map((c) => c.uri.replace(/\/+$/, ''));
}

/** Probes a Plex server connection and returns its machine identifier. */
export async function probeServer(server: string, token: string): Promise<string> {
  const j = await fetchJson<{ MediaContainer?: { machineIdentifier?: string } }>(
    `${server.replace(/\/+$/, '')}/identity`,
    { headers: plexHeaders(token) },
  );
  const id = j.MediaContainer?.machineIdentifier;
  if (!id) throw new PlexError('That address did not answer like a Plex server.');
  return id;
}

/** Finds a reachable Plex Media Server from the account's resource list. */
export async function connectToServer(
  token: string,
  user: { username: string; id: string },
  preferredName?: string,
): Promise<Session> {
  const servers = await listServers(token);
  if (servers.length === 0) throw new PlexError('No Plex Media Server is linked to that account.');
  const sorted = [...servers].sort((a, b) => {
    const am = preferredName && a.name.toLowerCase().includes(preferredName.toLowerCase()) ? -1 : 0;
    const bm = preferredName && b.name.toLowerCase().includes(preferredName.toLowerCase()) ? -1 : 0;
    return am - bm;
  });
  for (const res of sorted) {
    const serverToken = res.accessToken || token;
    for (const uri of orderedConnections(res)) {
      try {
        const machineId = await probeServer(uri, serverToken);
        // Confirm the token can read the library as well.
        await fetchJson(`${uri}/library/sections`, { headers: plexHeaders(serverToken) });
        return {
          provider: 'plex',
          server: uri,
          token: serverToken,
          userId: user.id,
          username: user.username,
          machineId,
        };
      } catch {
        /* try the next connection */
      }
    }
  }
  throw new PlexError('Could not reach any Plex server on this network. Check that the server is running.');
}

/**
 * Full "Sign in with Plex" flow: creates a PIN, hands the auth URL to the
 * caller to open in a browser, polls until claimed, then connects to the server.
 */
export async function loginWithPlex(opts: {
  onAuthUrl: (url: string) => void | Promise<void>;
  onPin?: (pin: PlexPin) => void;
  preferredServer?: string;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<Session> {
  const pin = await createPin();
  opts.onPin?.(pin);
  await opts.onAuthUrl(pin.authUrl);
  const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);
  const pollMs = opts.pollMs ?? 1500;
  let token: string | null = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      token = await pollPin(pin.id);
    } catch {
      token = null;
    }
    if (token) break;
  }
  if (!token) throw new PlexError('Plex sign-in timed out. Try again.');
  logInfo('plex pin claimed', {});
  const user = await getCurrentUser(token);
  const session = await connectToServer(token, user, opts.preferredServer);
  logInfo('plex connected', { server: session.server, username: session.username });
  return session;
}

/** Direct sign-in: user supplies a server URL and a Plex token. */
export async function loginWithToken(server: string, token: string): Promise<Session> {
  const base = server.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new PlexError('Server address must start with http:// or https://');
  const machineId = await probeServer(base, token.trim());
  await fetchJson(`${base}/library/sections`, { headers: plexHeaders(token.trim()) });
  return { provider: 'plex', server: base, token: token.trim(), userId: '', username: 'Plex', machineId };
}

/* ---------- library ---------- */

interface PlexTrack {
  ratingKey?: string;
  title?: string;
  grandparentTitle?: string;
  parentTitle?: string;
  parentYear?: number;
  year?: number;
  index?: number;
  duration?: number;
  thumb?: string;
  parentThumb?: string;
  grandparentThumb?: string;
  viewCount?: number;
  userRating?: number;
  Genre?: { tag?: string }[];
  Composer?: { tag?: string }[];
  Media?: { Part?: { key?: string; size?: number; file?: string }[] }[];
}

function mapTrack(session: Session, it: PlexTrack): WmpMedia {
  const part = it.Media?.[0]?.Part?.[0];
  const thumb = it.parentThumb || it.thumb || it.grandparentThumb;
  const artPath = thumb ? (thumb.startsWith('http') ? thumb : session.server + thumb) : undefined;
  const sep = artPath && artPath.includes('?') ? '&' : '?';
  const durationMs = it.duration ?? 0;
  const artist = it.grandparentTitle ?? '';
  return {
    id: it.ratingKey ?? '',
    sourceUrl: part?.key
      ? `${session.server}${part.key}?download=1&X-Plex-Token=${encodeURIComponent(session.token)}`
      : '',
    path: part?.file ?? '',
    name: it.title ?? '',
    duration: durationMs,
    imageUrl: artPath ? `${artPath}${sep}X-Plex-Token=${encodeURIComponent(session.token)}` : undefined,
    indexNumber: it.index,
    attributes: {
      [A.title]: it.title ?? '',
      [A.author]: artist,
      [A.albumTitle]: it.parentTitle ?? '',
      [A.albumArtist]: artist,
      [A.genre]: it.Genre?.[0]?.tag ?? '',
      [A.trackNumber]: it.index != null ? String(it.index) : '',
      [A.year]: String(it.year || it.parentYear || ''),
      [A.duration]: String(durationMs),
      [A.playCount]: String(it.viewCount ?? 0),
      [A.userRating]: it.userRating != null ? String(Math.round(it.userRating * 10)) : '0',
      Composer: Array.isArray(it.Composer) ? it.Composer.map((c) => c?.tag).filter(Boolean).join(', ') : '',
      Size: part?.size != null ? String(part.size) : '',
    },
  };
}

async function getJsonPlex(session: Session, path: string, params?: Record<string, string>): Promise<any> {
  const url = new URL(session.server + path);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return fetchJson<any>(url.toString(), { headers: plexHeaders(session.token) });
}

export async function getAllAudio(session: Session, onProgress?: ProgressFn): Promise<WmpMedia[]> {
  const sections = await getJsonPlex(session, '/library/sections');
  const dirs: { key?: string; type?: string; title?: string }[] = sections.MediaContainer?.Directory ?? [];
  const music = dirs.filter((d) => d.type === 'artist' && d.key);
  if (music.length === 0) throw new PlexError('No music library found on that Plex server.');
  const out: WmpMedia[] = [];
  let total = 0;
  for (const sec of music) {
    const j = await getJsonPlex(session, `/library/sections/${sec.key}/all`, { type: '10' });
    const items: PlexTrack[] = j.MediaContainer?.Metadata ?? [];
    total += j.MediaContainer?.totalSize ?? items.length;
    for (const it of items) out.push(mapTrack(session, it));
    onProgress?.(out.length, Math.max(total, out.length), out.slice());
  }
  return out;
}

export async function getPlaylists(session: Session): Promise<PlaylistInfo[]> {
  const j = await getJsonPlex(session, '/playlists', { playlistType: 'audio' });
  const items: any[] = j.MediaContainer?.Metadata ?? [];
  return items.map((p) => ({ id: String(p.ratingKey), name: p.title ?? '', itemCount: p.leafCount ?? undefined }));
}

export async function getPlaylistItems(session: Session, playlistId: string): Promise<WmpMedia[]> {
  const j = await getJsonPlex(session, `/playlists/${playlistId}/items`);
  const items: PlexTrack[] = j.MediaContainer?.Metadata ?? [];
  return items.map((it) => mapTrack(session, it));
}

export async function createPlaylist(session: Session, name: string, ids: string[]): Promise<void> {
  if (ids.length === 0) throw new PlexError('Nothing to save — the list is empty.');
  let machineId = session.machineId;
  if (!machineId) machineId = await probeServer(session.server, session.token);
  const uri = `server://${machineId}/com.plexapp.plugins.library/library/metadata/${ids.join(',')}`;
  await fetchJson(`${session.server}/playlists?type=audio&title=${encodeURIComponent(name)}&smart=0&uri=${encodeURIComponent(uri)}`, {
    method: 'POST',
    headers: plexHeaders(session.token),
  });
}

/** Deletes a library item. Requires allow deletion on the Plex server. */
export async function deleteItem(session: Session, itemId: string): Promise<void> {
  let r: Response;
  try {
    r = await fetch(`${session.server}/library/metadata/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      headers: plexHeaders(session.token),
    });
  } catch (e) {
    throw new PlexError('Cannot reach Plex: ' + (e instanceof Error ? e.message : String(e)));
  }
  if (!r.ok) throw new PlexError(`Delete failed (${r.status})`, r.status);
}

/** Reports playback position (WMP/jellyfin ticks: 10,000,000 per second). */
export async function reportPlaybackStopped(session: Session, itemId: string, positionTicks: number): Promise<void> {
  try {
    const timeMs = Math.round(positionTicks / 10_000);
    await fetch(
      `${session.server}/:/timeline?ratingKey=${encodeURIComponent(itemId)}&state=stopped&time=${timeMs}&duration=0`,
      { method: 'POST', headers: plexHeaders(session.token) },
    );
  } catch {
    /* non-fatal */
  }
}
