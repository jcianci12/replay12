import { WmpMedia } from '../wmp/model';

export type ProviderKind = 'jellyfin' | 'plex';

export interface Session {
  provider: ProviderKind;
  /** Base URL of the media server, no trailing slash. */
  server: string;
  /** Jellyfin access token or Plex token. */
  token: string;
  /** Jellyfin user id; Plex account id. */
  userId: string;
  username: string;
  /** Plex only: the machine identifier of the selected server (for playlist URIs). */
  machineId?: string;
}

export interface PlaylistInfo {
  id: string;
  name: string;
  itemCount?: number;
}

export type ProgressFn = (loaded: number, total: number, partial: WmpMedia[]) => void;
