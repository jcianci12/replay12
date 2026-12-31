import { create } from 'zustand';
import { loadLibrary as dbLoadLibrary, saveLibrary } from '../jellyfin/libraryDb';
import { clearSession, loadSession, saveSession } from '../storage/sessionStore';
import { AudioSortKey, WMPPlayState, WmpMedia } from './model';
import {
  deleteItem,
  getAllAudio,
  getPlaylists,
  getPlaylistItems,
  jellyfinAuth,
  PlaylistInfo,
  reportPlaybackStopped,
  Session,
} from '../backend';

export type ViewMode = 'songs' | 'artists' | 'albums' | 'genres' | 'playlists' | 'nowplaying';
/** Mode names accepted by IWMPSettings::getMode/setMode in wmp.dll (FUN_180164f50). */
export type WmpMode = 'shuffle' | 'loop' | 'autoRewind' | 'showFrame';
export type Scope = { kind: 'all' | 'artist' | 'album' | 'genre'; value?: string };

interface WmpState {
  session: Session | null;
  tracks: WmpMedia[];
  loading: boolean;
  loadedCount: number;
  totalCount: number;
  error: string | null;
  view: ViewMode;
  scope: Scope;
  search: string;
  sortKey: AudioSortKey;
  sortDir: 1 | -1;
  queue: WmpMedia[];
  queueIndex: number;
  current: WmpMedia | null;
  playState: WMPPlayState;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  loop: boolean;
  autoRewind: boolean;
  showFrame: boolean;
  playlists: PlaylistInfo[];
  playlistsLoading: boolean;
  pendingDelete: string | null;
  /** Windows-style "Connect to media server" dialog visibility. */
  connectOpen: boolean;

  restore: () => Promise<void>;
  login: (server: string, username: string, password: string) => Promise<void>;
  adoptSession: (session: Session) => Promise<void>;
  logout: () => void;
  openConnect: () => void;
  closeConnect: () => void;
  loadLibrary: () => Promise<void>;
  loadPlaylists: () => Promise<void>;
  setView: (v: ViewMode) => void;
  setScope: (s: Scope) => void;
  setSearch: (s: string) => void;
  setSort: (k: AudioSortKey) => void;
  playTrack: (media: WmpMedia, list: WmpMedia[]) => void;
  playPlaylist: (playlistId: string) => Promise<void>;
  togglePlay: () => void;
  next: () => void;
  previous: () => void;
  stop: () => void;
  seek: (fraction: number) => void;
  setVolume: (v: number) => void;
  toggleMute: () => void;
  toggleShuffle: () => void;
  toggleLoop: () => void;
  toggleAutoRewind: () => void;
  getMode: (mode: WmpMode) => boolean;
  setMode: (mode: WmpMode, on: boolean) => void;
  deleteTrack: (id: string) => Promise<void>;
  requestDelete: (id: string | null) => void;
}

const VOLUME_KEY = 'wmp12.volume';

let audio: HTMLAudioElement | null = null;

function getAudio(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = 'auto';
    const storedVol = Number(localStorage.getItem(VOLUME_KEY));
    audio.volume = isFinite(storedVol) && storedVol >= 0 && storedVol <= 1 ? storedVol : 0.8;
  }
  return audio;
}

/** Wires the single audio element to the store. Called once at app start. */
export function initAudioEvents(): void {
  const a = getAudio();
  a.addEventListener('play', () => useWmp.setState({ playState: WMPPlayState.wmppsPlaying }));
  a.addEventListener('pause', () => {
    const s = useWmp.getState();
    if (s.playState === WMPPlayState.wmppsPlaying || s.playState === WMPPlayState.wmppsBuffering) {
      useWmp.setState({ playState: WMPPlayState.wmppsPaused });
    }
  });
  a.addEventListener('waiting', () => useWmp.setState({ playState: WMPPlayState.wmppsBuffering }));
  a.addEventListener('playing', () => useWmp.setState({ playState: WMPPlayState.wmppsPlaying }));
  a.addEventListener('timeupdate', () => {
    useWmp.setState({ position: Math.round(a.currentTime * 1000) });
  });
  a.addEventListener('durationchange', () => {
    useWmp.setState({ duration: isFinite(a.duration) ? Math.round(a.duration * 1000) : 0 });
  });
  a.addEventListener('loadedmetadata', () => {
    useWmp.setState({ duration: isFinite(a.duration) ? Math.round(a.duration * 1000) : 0, playState: WMPPlayState.wmppsReady });
  });
  a.addEventListener('ended', () => {
    useWmp.setState({ playState: WMPPlayState.wmppsMediaEnded });
    useWmp.getState().next();
  });
  a.addEventListener('error', () => {
    const st = useWmp.getState();
    useWmp.setState({
      playState: WMPPlayState.wmppsStopped,
      error: st.current ? `Cannot play: ${st.current.name}` : 'Playback error',
    });
  });
}

function playCurrent(get: () => WmpState): void {
  const st = get();
  const cur = st.current;
  if (!cur) return;
  const a = getAudio();
  if (a.src !== cur.sourceUrl) {
    a.src = cur.sourceUrl;
  }
  a.play().catch((e: unknown) => {
    useWmp.setState({ error: 'Playback failed: ' + (e instanceof Error ? e.message : String(e)), playState: WMPPlayState.wmppsStopped });
  });
}

export const useWmp = create<WmpState>()((set, get) => ({
  session: null,
  tracks: [],
  loading: false,
  loadedCount: 0,
  totalCount: 0,
  error: null,
  view: 'songs',
  scope: { kind: 'all' },
  search: '',
  sortKey: 'name',
  sortDir: 1,
  queue: [],
  queueIndex: -1,
  current: null,
  playState: WMPPlayState.wmppsUndefined,
  position: 0,
  duration: 0,
  volume: 80,
  muted: false,
  shuffle: false,
  loop: false,
  autoRewind: false,
  showFrame: false,
  playlists: [],
  playlistsLoading: false,
  pendingDelete: null,
  connectOpen: false,

  restore: async () => {
    const s = await loadSession();
    if (s) set({ session: s });
    else set({ connectOpen: true });
  },

  login: async (server, username, password) => {
    set({ error: null, loading: true });
    try {
      const session = await jellyfinAuth(server, username, password);
      await saveSession(session);
      set({ session, loading: false, connectOpen: false });
      await get().loadLibrary();
      void get().loadPlaylists();
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    }
  },

  adoptSession: async (session) => {
    await saveSession(session);
    set({ session, loading: false, error: null, connectOpen: false });
    await get().loadLibrary();
    void get().loadPlaylists();
  },

  logout: () => {
    const a = getAudio();
    a.pause();
    a.removeAttribute('src');
    void clearSession();
    set({
      session: null, tracks: [], queue: [], queueIndex: -1, current: null,
      playState: WMPPlayState.wmppsStopped, view: 'songs', scope: { kind: 'all' }, search: '',
      playlists: [], error: null, loadedCount: 0, totalCount: 0,
      connectOpen: true,
    });
  },

  openConnect: () => set({ connectOpen: true, error: null }),
  closeConnect: () => {
    if (get().session) set({ connectOpen: false, error: null });
  },

  loadLibrary: async () => {
    const session = get().session;
    if (!session) return;
    const serverKey = `${session.server}:${session.userId}`;
    const t0 = performance.now();
    const cached = await dbLoadLibrary(serverKey);
    const hadCache = !!(cached && cached.tracks.length);
    if (hadCache) {
      set({ tracks: cached!.tracks, loadedCount: cached!.tracks.length, totalCount: cached!.tracks.length, loading: true, error: null });
      console.info(`[wmp] library warm load from IndexedDB: ${Math.round(performance.now() - t0)} ms (${cached!.tracks.length} tracks)`);
    } else {
      set({ loading: true, error: null, loadedCount: 0, totalCount: 0 });
    }
    try {
      const t1 = performance.now();
      const tracks = await getAllAudio(session, (loaded, total, partial) => {
        // With a cached library on screen, keep showing it while the refresh runs.
        if (hadCache) set({ loadedCount: loaded, totalCount: total });
        else set({ loadedCount: loaded, totalCount: total, tracks: partial });
      });
      try {
        await saveLibrary(serverKey, tracks);
      } catch (e) {
        console.warn('[wmp] could not save library cache', e);
      }
      set({ tracks, loading: false, loadedCount: tracks.length, totalCount: tracks.length });
      console.info(`[wmp] library fetched from Jellyfin: ${Math.round(performance.now() - t1)} ms (${tracks.length} tracks)`);
    } catch (e) {
      set({ loading: false, error: 'Library load failed: ' + (e instanceof Error ? e.message : String(e)) });
    }
  },

  loadPlaylists: async () => {
    const session = get().session;
    if (!session) return;
    set({ playlistsLoading: true });
    try {
      const playlists = await getPlaylists(session);
      set({ playlists, playlistsLoading: false });
    } catch {
      set({ playlistsLoading: false });
    }
  },

  setView: (v) => set({ view: v, scope: { kind: 'all' } }),
  setScope: (s) => set({ scope: s }),
  setSearch: (s) => set({ search: s }),
  setSort: (k) => {
    const { sortKey, sortDir } = get();
    set({ sortKey: k, sortDir: sortKey === k ? ((sortDir * -1) as 1 | -1) : 1 });
  },

  playTrack: (media, list) => {
    const idx = list.findIndex((x) => x.id === media.id);
    const st = get();
    if (st.current) {
      const a = getAudio();
      void reportPlaybackStopped(st.session!, st.current.id, a.currentTime * 10_000_000);
    }
    set({ queue: list, queueIndex: idx, current: media, position: 0, duration: media.duration, error: null });
    playCurrent(get);
  },

  playPlaylist: async (playlistId) => {
    const session = get().session;
    if (!session) return;
    try {
      const items = await getPlaylistItems(session, playlistId);
      if (items.length === 0) {
        set({ error: 'That playlist is empty (Jellyfin reports no items).' });
        return;
      }
      set({ queue: items, queueIndex: 0, current: items[0], view: 'nowplaying', position: 0, duration: items[0].duration });
      playCurrent(get);
    } catch (e) {
      set({ error: 'Playlist failed: ' + (e instanceof Error ? e.message : String(e)) });
    }
  },

  togglePlay: () => {
    const st = get();
    const a = getAudio();
    if (!st.current) {
      // start the first item of the current queue if one exists
      if (st.queue.length > 0) {
        const first = st.queue[0];
        set({ queueIndex: 0, current: first, position: 0, duration: first.duration, error: null });
        playCurrent(get);
      }
      return;
    }
    if (a.paused) playCurrent(get);
    else a.pause();
  },

  next: () => {
    const st = get();
    if (st.queue.length === 0) return;
    let idx = st.queueIndex;
    if (st.shuffle) {
      if (st.queue.length > 1) {
        let r = idx;
        while (r === idx) r = Math.floor(Math.random() * st.queue.length);
        idx = r;
      }
    } else {
      idx = idx + 1;
      if (idx >= st.queue.length) {
        if (st.loop) {
          idx = 0; // IWMPSettings "loop": wrap the playlist
        } else if (st.autoRewind) {
          // IWMPSettings "autoRewind": stop and rewind to the first item
          const a = getAudio();
          a.pause();
          a.currentTime = 0;
          const first = st.queue[0];
          set({
            queueIndex: 0, current: first, position: 0,
            duration: first?.duration ?? 0, playState: WMPPlayState.wmppsStopped,
          });
          return;
        } else {
          set({ playState: WMPPlayState.wmppsStopped });
          return;
        }
      }
    }
    const media = st.queue[idx];
    if (!media) return;
    set({ queueIndex: idx, current: media, position: 0, duration: media.duration, error: null });
    playCurrent(get);
  },

  previous: () => {
    const st = get();
    const a = getAudio();
    if (st.queue.length === 0) return;
    if (a.currentTime > 3) {
      a.currentTime = 0;
      return;
    }
    let idx = st.queueIndex - 1;
    if (idx < 0) idx = st.loop ? st.queue.length - 1 : 0;
    const media = st.queue[idx];
    if (!media) return;
    set({ queueIndex: idx, current: media, position: 0, duration: media.duration, error: null });
    playCurrent(get);
  },

  stop: () => {
    const a = getAudio();
    a.pause();
    a.currentTime = 0;
    set({ playState: WMPPlayState.wmppsStopped, position: 0 });
  },

  seek: (fraction) => {
    const a = getAudio();
    if (!isFinite(a.duration) || a.duration <= 0) return;
    a.currentTime = Math.max(0, Math.min(1, fraction)) * a.duration;
    set({ position: Math.round(a.currentTime * 1000) });
  },

  setVolume: (v) => {
    const vol = Math.max(0, Math.min(100, Math.round(v)));
    const a = getAudio();
    a.volume = vol / 100;
    a.muted = get().muted;
    localStorage.setItem(VOLUME_KEY, String(vol / 100));
    set({ volume: vol });
  },

  toggleMute: () => {
    const a = getAudio();
    const muted = !get().muted;
    a.muted = muted;
    set({ muted });
  },

  toggleShuffle: () => set({ shuffle: !get().shuffle }),
  toggleLoop: () => set({ loop: !get().loop }),
  toggleAutoRewind: () => set({ autoRewind: !get().autoRewind }),

  // IWMPSettings::getMode / setMode — names verified in wmp.dll FUN_180164f50.
  getMode: (mode) => {
    const st = get();
    if (mode === 'shuffle') return st.shuffle;
    if (mode === 'loop') return st.loop;
    if (mode === 'autoRewind') return st.autoRewind;
    return st.showFrame;
  },
  setMode: (mode, on) => {
    if (mode === 'shuffle') set({ shuffle: on });
    else if (mode === 'loop') set({ loop: on });
    else if (mode === 'autoRewind') set({ autoRewind: on });
    else set({ showFrame: on });
  },

  requestDelete: (id) => set({ pendingDelete: id }),

  deleteTrack: async (id) => {
    const st = get();
    if (!st.session) return;
    try {
      await deleteItem(st.session, id);
    } catch (e) {
      set({ error: 'Delete failed: ' + (e instanceof Error ? e.message : String(e)), pendingDelete: null });
      return;
    }
    const a = getAudio();
    const wasCurrent = st.current?.id === id;
    if (wasCurrent) {
      a.pause();
      a.removeAttribute('src');
    }
    const queue = st.queue.filter((t) => t.id !== id);
    let queueIndex = st.queueIndex;
    if (wasCurrent) queueIndex = Math.min(st.queueIndex, queue.length - 1);
    set({
      tracks: st.tracks.filter((t) => t.id !== id),
      queue,
      queueIndex,
      current: wasCurrent ? null : st.current,
      pendingDelete: null,
      playState: wasCurrent ? WMPPlayState.wmppsStopped : st.playState,
    });
  },
}));

// dev-only handle for debugging/spec capture
if (import.meta.env.DEV) (window as unknown as { __wmp?: typeof useWmp }).__wmp = useWmp;
