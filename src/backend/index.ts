import { WmpMedia } from '../wmp/model';
import { PlaylistInfo, ProgressFn, Session } from './types';
import * as jellyfin from '../jellyfin/client';
import * as plex from '../plex/client';

export type { ProviderKind, Session, PlaylistInfo } from './types';

/** Removes trailing slashes and adds http:// when the user omitted the scheme. */
export function normalizeServer(server: string): string {
  let s = server.trim().replace(/\/+$/, '');
  if (s && !/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s;
}

export const jellyfinAuth = jellyfin.authenticate;
export const plexLogin = plex.loginWithPlex;
export const plexTokenAuth = plex.loginWithToken;

export async function getAllAudio(session: Session, onProgress?: ProgressFn): Promise<WmpMedia[]> {
  return session.provider === 'plex' ? plex.getAllAudio(session, onProgress) : jellyfin.getAllAudio(session, onProgress);
}

export async function getPlaylists(session: Session): Promise<PlaylistInfo[]> {
  return session.provider === 'plex' ? plex.getPlaylists(session) : jellyfin.getPlaylists(session);
}

export async function getPlaylistItems(session: Session, playlistId: string): Promise<WmpMedia[]> {
  return session.provider === 'plex' ? plex.getPlaylistItems(session, playlistId) : jellyfin.getPlaylistItems(session, playlistId);
}

export async function createPlaylist(session: Session, name: string, ids: string[]): Promise<void> {
  return session.provider === 'plex' ? plex.createPlaylist(session, name, ids) : jellyfin.createPlaylist(session, name, ids);
}

export async function setItemRating(session: Session, itemId: string, stars: number): Promise<void> {
  if (session.provider === 'plex') throw new Error('Rating is set in Plex for Plex libraries.');
  return jellyfin.setItemRating(session, itemId, stars);
}

export async function deleteItem(session: Session, itemId: string): Promise<void> {
  return session.provider === 'plex' ? plex.deleteItem(session, itemId) : jellyfin.deleteItem(session, itemId);
}

export async function reportPlaybackStopped(session: Session, itemId: string, positionTicks: number): Promise<void> {
  return session.provider === 'plex'
    ? plex.reportPlaybackStopped(session, itemId, positionTicks)
    : jellyfin.reportPlaybackStopped(session, itemId, positionTicks);
}
