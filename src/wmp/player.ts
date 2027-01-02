import { create } from 'zustand';
import {
  getTracksByAlbum,
  loadLibrary as dbLoadLibrary,
  loadPlaylistsCache,
  saveLibrary,
  savePlaylistsCache,
} from '../jellyfin/libraryDb';
import { clearSession, loadSession, saveSession } from '../storage/sessionStore';
import { startRealtime, stopRealtime } from '../backend/realtime';
import {
  broadcastJog,
  getJogState,
  initJog,
  jogArtUrl,
  jogAudioUrl,
  leaveJog,
  publishTrackToRelay,
  jogRelayNow,
  jogRoomVersion,
  type JogAction,
  type JogMeta,
} from '../jog/jogController';
import { expectedPositionMs, needsSeek } from '../jog/syncMath';
import { logError, logInfo, logWarn, setLogContext } from '../logging/logger';
import { loadRatings, ratingCount, withRatings } from './ratings';
import { shareSessionWithWatch } from '../watch/watchSync';
import { copyToWatch, resolveCopyTracks, type CopyProgress, type MenuTarget } from '../watch/watchCopy';
import { A, AudioSortKey, getItemInfo, WMPPlayState, WmpMedia } from './model';
import {
  deleteItem,
  getAllAudio,
  getPlaylists,
  getPlaylistItems,
  jellyfinAuth,
  PlaylistInfo,
  reportPlaybackStopped,
  Session,
  setItemRating,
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
  /** Jog sync progress while a relayed track is being fetched (0..100), or null. */
  sync: { trackId: string | null; progress: number } | null;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  loop: boolean;
  autoRewind: boolean;
  showFrame: boolean;
  playlists: PlaylistInfo[];
  playlistsLoading: boolean;
  playlistsError: string | null;
  pendingDelete: string | null;
  /** Windows-style "Connect to media server" dialog visibility. */
  connectOpen: boolean;

  /** Timestamp (ms) of the library snapshot currently on the device cache. */
  librarySavedAt: number;
  restore: () => Promise<void>;
  login: (server: string, username: string, password: string) => Promise<void>;
  adoptSession: (session: Session) => Promise<void>;
  logout: () => void;
  openConnect: () => void;
  closeConnect: () => void;
  loadLibrary: () => Promise<void>;
  refreshLibrary: () => Promise<void>;
  /** Background refresh when the cache is older than the freshness window. */
  refreshIfStale: () => Promise<void>;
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
  /** Sets the star rating (1-5) on the server; 0 clears it. */
  rateTrack: (id: string, stars: number) => Promise<void>;
  /** Send a track to the Apple Watch app (relay hand-off). */
  sendTrackToWatch: (id: string) => Promise<void>;
  /** Open WMP12-style context menu for a track at screen x/y. */
  menu: MenuState | null;
  openMenu: (x: number, y: number, id: string) => void;
  /** Context menu for a whole playlist / album / artist / genre. */
  openTargetMenu: (x: number, y: number, target: MenuTarget) => void;
  closeMenu: () => void;
  /** Progress of a multi-track "Send to watch" (whole playlist/album/artist/genre). */
  watchSend: WatchSendProgress | null;
  sendTargetToWatch: (target: MenuTarget) => Promise<void>;
}

/** Collection that the context menu can act on (whole playlist, album, artist or genre). */
export type { MenuTarget };

export interface MenuState {
  x: number;
  y: number;
  /** Track id for the single-track menu. */
  id?: string;
  /** Set instead of id when the menu belongs to a collection. */
  target?: MenuTarget;
}

export interface WatchSendProgress extends CopyProgress {
  label: string;
}

const VOLUME_KEY = 'wmp12.volume';

/**
 * Stable library cache key: independent of which address (LAN or Tailscale)
 * the user connected through, so switching URLs keeps the same device cache.
 */
function cacheKey(session: Session): string {
  if (session.provider === 'plex') return `plex:${session.machineId || session.userId || session.server}`;
  return `jellyfin:${session.userId || session.server}`;
}

/** Near-realtime freshness window for the device library cache. */
// The library cache is a full snapshot; refetching 6900 tracks over a slow link
// stalled playback in testing (26-37 s page loads). Refresh only when old.
const STALE_MS = 30 * 60 * 1000;
let refreshInFlight: Promise<void> | null = null;

/** Fetches the library from the server, saves it to IndexedDB and updates the store. */
async function refreshLibraryFromServer(session: Session, hadCache: boolean): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const t1 = performance.now();
    const before = useWmp.getState().tracks.length;
    try {
      await loadRatings();
      const tracks = await getAllAudio(session, (loaded, total, partial) => {
        // With a cached library on screen, keep showing it while the refresh runs.
        if (hadCache) useWmp.setState({ loadedCount: loaded, totalCount: total });
        else useWmp.setState({ loadedCount: loaded, totalCount: total, tracks: partial });
      });
      const key = cacheKey(session);
      try {
        await saveLibrary(key, tracks);
      } catch (e) {
        console.warn('[replay12] could not save library cache', e);
      }
      useWmp.setState({
        tracks: withRatings(tracks),
        loading: false,
        loadedCount: tracks.length,
        totalCount: tracks.length,
        error: null,
        librarySavedAt: Date.now(),
      });
      applyBootPlayback();
      logInfo('library refresh saved', {
        tracks: tracks.length,
        delta: before ? tracks.length - before : undefined,
        ms: Math.round(performance.now() - t1),
      });
    } catch (e) {
      logWarn('library refresh failed', { error: e instanceof Error ? e.message : String(e), hadCache });
      // Offline with a cached library: stay quiet and keep the cache on screen.
      useWmp.setState({
        loading: false,
        error: hadCache ? null : 'Library load failed: ' + (e instanceof Error ? e.message : String(e)),
      });
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

/** Server-pushed LibraryChanged (Jellyfin WebSocket): refresh library + playlists. */
function realtimeRefresh(): void {
  const st = useWmp.getState();
  if (!st.session || refreshInFlight) return;
  logInfo('realtime refresh start', { tracks: st.tracks.length });
  void refreshLibraryFromServer(st.session, st.tracks.length > 0).then(() => {
    void useWmp.getState().loadPlaylists();
  });
}

let audio: HTMLAudioElement | null = null;

function getAudio(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = 'auto';
    // Keep the element in the document: iOS/WebKit is much more reliable about
    // continuing playback of a media element that is part of the page when the
    // app goes to the background (and lock-screen artwork needs it too).
    try {
      audio.style.display = 'none';
      audio.setAttribute('playsinline', '');
      document.body.appendChild(audio);
    } catch {
      /* no document yet (tests) */
    }
    const storedVol = Number(localStorage.getItem(VOLUME_KEY));
    audio.volume = isFinite(storedVol) && storedVol >= 0 && storedVol <= 1 ? storedVol : 0.8;
  }
  return audio;
}

/* ---------- lock-screen / Control Centre media session ---------- */

interface MediaSessionLike {
  metadata: unknown;
  playbackState: 'none' | 'paused' | 'playing';
  setActionHandler: (action: string, handler: ((details: any) => void) | null) => void;
  setPositionState?: (state: { duration?: number; playbackRate?: number; position?: number }) => void;
}

function mediaSession(): MediaSessionLike | null {
  const nav = navigator as unknown as { mediaSession?: MediaSessionLike };
  return nav.mediaSession ?? null;
}

function lockArtwork(media: WmpMedia): { src: string; sizes: string; type: string }[] {
  if (!media.imageUrl) return [];
  // Ask Jellyfin for a larger cover for the lock screen / Control Centre.
  const src = media.imageUrl.replace(/([?&])fillHeight=\d+/, '$1fillHeight=600');
  return [{ src, sizes: '600x600', type: 'image/jpeg' }];
}

function updateMediaSession(s: WmpState): void {
  const ms = mediaSession();
  if (!ms) return;
  const cur = s.current;
  if (!cur) {
    try {
      ms.metadata = null;
      ms.playbackState = 'none';
    } catch {
      /* ignore */
    }
    return;
  }
  const MM = (window as unknown as { MediaMetadata?: new (init: Record<string, unknown>) => unknown }).MediaMetadata;
  if (MM) {
    try {
      ms.metadata = new MM({
        title: cur.name,
        artist: getItemInfo(cur, A.author) || undefined,
        album: getItemInfo(cur, A.albumTitle) || undefined,
        artwork: lockArtwork(cur),
      });
    } catch (e) {
      logWarn('media session metadata failed', { error: String(e) });
    }
  }
  const playing = s.playState === WMPPlayState.wmppsPlaying || s.playState === WMPPlayState.wmppsBuffering;
  try {
    ms.playbackState = playing ? 'playing' : 'paused';
  } catch {
    /* ignore */
  }
  try {
    if (ms.setPositionState && s.duration > 0) {
      const dur = s.duration / 1000;
      ms.setPositionState({
        duration: dur,
        playbackRate: 1,
        position: Math.max(0, Math.min(dur, s.position / 1000)),
      });
    }
  } catch {
    /* ignore */
  }
}

let mediaSessionInit = false;

function initMediaSession(): void {
  const ms = mediaSession();
  logInfo('media session support', {
    supported: !!ms,
    mediaMetadata: typeof (window as unknown as { MediaMetadata?: unknown }).MediaMetadata !== 'undefined',
    actionHandlers: !!ms?.setActionHandler,
  });
  if (!ms || mediaSessionInit) return;
  mediaSessionInit = true;
  const set = (action: string, fn: (d?: any) => void) => {
    try {
      ms.setActionHandler(action, (d) => {
        logInfo('media session action', { action });
        fn(d);
      });
    } catch (e) {
      logWarn('media session handler unsupported', { action, error: String(e) });
    }
  };
  set('play', () => {
    const st = useWmp.getState();
    const a = getAudio();
    if (a.paused && st.current) playCurrent(() => useWmp.getState());
  });
  set('pause', () => {
    getAudio().pause();
  });
  set('stop', () => useWmp.getState().stop());
  set('previoustrack', () => useWmp.getState().previous());
  set('nexttrack', () => useWmp.getState().next());
  set('seekto', (d) => {
    const st = useWmp.getState();
    if (d && typeof d.seekTime === 'number' && st.duration > 0) {
      useWmp.getState().seek(d.seekTime / (st.duration / 1000));
    }
  });
  set('seekbackward', (d) => {
    const st = useWmp.getState();
    if (st.duration > 0) useWmp.getState().seek(Math.max(0, (st.position - (d?.seekOffset ?? 10) * 1000) / st.duration));
  });
  set('seekforward', (d) => {
    const st = useWmp.getState();
    if (st.duration > 0) useWmp.getState().seek(Math.min(1, (st.position + (d?.seekOffset ?? 10) * 1000) / st.duration));
  });
  useWmp.subscribe((s, prev) => {
    if (
      s.current?.id !== prev.current?.id ||
      s.current?.sourceUrl !== prev.current?.sourceUrl ||
      s.playState !== prev.playState ||
      Math.abs(s.position - prev.position) >= 5000
    ) {
      updateMediaSession(s);
    }
  });
}

let audioEventsInit = false;

/** Wires the single audio element to the store. Called once at app start. */
export function initAudioEvents(): void {
  if (audioEventsInit) return;
  audioEventsInit = true;
  const a = getAudio();
  a.addEventListener('play', () => useWmp.setState({ playState: WMPPlayState.wmppsPlaying }));
  a.addEventListener('pause', () => {
    const s = useWmp.getState();
    if (s.playState === WMPPlayState.wmppsPlaying || s.playState === WMPPlayState.wmppsBuffering) {
      useWmp.setState({ playState: WMPPlayState.wmppsPaused });
    }
  });
  a.addEventListener('waiting', () => useWmp.setState({ playState: WMPPlayState.wmppsBuffering }));
  a.addEventListener('playing', () => {
    logInfo('audio playing', { time: Math.round(a.currentTime * 1000) });
    // The relayed track is actually playing now: hide the sync spinner.
    useWmp.setState(useWmp.getState().sync ? { sync: null, playState: WMPPlayState.wmppsPlaying } : { playState: WMPPlayState.wmppsPlaying });
  });
  a.addEventListener('stalled', () => logWarn('audio stalled', { time: Math.round(a.currentTime * 1000) }));
  // Background diagnostics: did iOS pause the element itself, or did the app?
  a.addEventListener('pause', () => logInfo('audio pause event', { time: Math.round(a.currentTime * 1000), visible: document.visibilityState }));
  a.addEventListener('emptied', () => logInfo('audio emptied', {}));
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
    const err = a.error;
    logError('audio element error', {
      current: st.current?.name,
      id: st.current?.id,
      code: err?.code,
      message: err?.message,
      networkState: a.networkState,
      readyState: a.readyState,
    });
    useWmp.setState({
      playState: WMPPlayState.wmppsStopped,
      error: st.current ? `Cannot play: ${st.current.name}` : 'Playback error',
    });
  });
  initMediaSession();
}

function playCurrent(get: () => WmpState): void {
  const st = get();
  const cur = st.current;
  if (!cur) return;
  const a = getAudio();
  if (a.src !== cur.sourceUrl) {
    a.src = cur.sourceUrl;
  }
  logInfo('playCurrent', { name: cur.name, id: cur.id, provider: st.session?.provider });
  a.play().catch((e: unknown) => {
    logError('audio play() rejected', { name: cur.name, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    useWmp.setState({ error: 'Playback failed: ' + (e instanceof Error ? e.message : String(e)), playState: WMPPlayState.wmppsStopped });
  });
}

/* ---------- Jog (listen together) remote apply ---------- */

let applyingRemoteJog = false;

function seekAudioTo(ms: number): void {
  const a = getAudio();
  const target = Math.max(0, ms / 1000);
  const apply = () => {
    try {
      a.currentTime = target;
    } catch {
      /* ignore */
    }
  };
  if (a.readyState >= 1) apply();
  else a.addEventListener('loadedmetadata', apply, { once: true });
  useWmp.setState({ position: Math.round(ms) });
}

function jogMetaFor(media: WmpMedia): JogMeta {
  return {
    title: media.name,
    artist: getItemInfo(media, A.author) || undefined,
    album: getItemInfo(media, A.albumTitle) || undefined,
    duration: media.duration || undefined,
  };
}

/** Screen / playback state saved so a cold start returns where the user left off. */
interface SavedViewState {
  view?: ViewMode;
  scope?: Scope;
  search?: string;
  sortKey?: AudioSortKey;
  sortDir?: 1 | -1;
  shuffle?: boolean;
  loop?: boolean;
  autoRewind?: boolean;
  queueIds?: string[];
  queueIndex?: number;
  currentId?: string | null;
  position?: number;
}

const VIEW_STATE_KEY = 'replay12.viewstate.v1';
let pendingBootState: SavedViewState | null = null;
let bootPlaybackApplied = false;

function savedViewState(): SavedViewState | null {
  try {
    const raw = localStorage.getItem(VIEW_STATE_KEY);
    if (!raw) return null;
    const j = JSON.parse(raw) as SavedViewState;
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

function persistViewState(): void {
  const s = useWmp.getState();
  if (!s.session) return;
  const data: SavedViewState = {
    view: s.view,
    scope: s.scope,
    search: s.search,
    sortKey: s.sortKey,
    sortDir: s.sortDir,
    shuffle: s.shuffle,
    loop: s.loop,
    autoRewind: s.autoRewind,
    queueIds: s.queue.slice(0, 1000).map((t) => t.id),
    queueIndex: s.queueIndex,
    currentId: s.current?.id ?? null,
    position: Math.round(s.position),
  };
  try {
    localStorage.setItem(VIEW_STATE_KEY, JSON.stringify(data));
  } catch {
    /* storage full: best effort */
  }
}

/** Rebuilds the queue, current track and paused position after the library is in memory. */
function applyBootPlayback(): void {
  const vs = pendingBootState;
  if (!vs || bootPlaybackApplied) return;
  const st = useWmp.getState();
  if (st.tracks.length === 0) return;
  bootPlaybackApplied = true;
  pendingBootState = null;
  const byId = new Map(st.tracks.map((t) => [t.id, t]));
  const queue = (vs.queueIds ?? []).map((id) => byId.get(id)).filter((t): t is WmpMedia => !!t);
  const current = vs.currentId ? byId.get(vs.currentId) ?? null : null;
  if (!current) {
    if (queue.length > 0) useWmp.setState({ queue, queueIndex: Math.max(0, Math.min(queue.length - 1, vs.queueIndex ?? 0)) });
    logInfo('view state: no saved track to restore', {});
    return;
  }
  const idx = queue.findIndex((t) => t.id === current.id);
  const finalQueue = idx >= 0 ? queue : [current, ...queue];
  const finalIdx = idx >= 0 ? idx : 0;
  const pos = Math.max(0, Math.min(current.duration || 0, vs.position ?? 0));
  useWmp.setState({
    queue: finalQueue,
    queueIndex: finalIdx,
    current,
    position: pos,
    duration: current.duration,
    playState: WMPPlayState.wmppsPaused,
  });
  const a = getAudio();
  if (current.sourceUrl && a.src !== current.sourceUrl) a.src = current.sourceUrl;
  const seek = () => {
    try {
      a.currentTime = pos / 1000;
    } catch {
      /* ignore */
    }
  };
  if (a.readyState >= 1) seek();
  else a.addEventListener('loadedmetadata', seek, { once: true });
  logInfo('view state: playback restored (paused)', { track: current.name, position: pos, queue: finalQueue.length });
}

/** Track id whose audio the relay currently holds (so a play broadcast can be sent). */
let relayedTrackId = '';
/** Last track announced to the room with a 'loading' action. */
let announcedTrackId = '';

/** True when the relay can serve this track's audio right now. */
async function relayHasTrack(room: string, trackId: string): Promise<boolean> {
  try {
    const res = await fetch(jogAudioUrl(room, trackId), { headers: { Range: 'bytes=0-1' } });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Relay the track audio through the sync server, then broadcast the play.
 * Listeners fetch audio from the relay, so the upload must finish first.
 */
function jogTrackStarted(media: WmpMedia, position = 0): void {
  if (applyingRemoteJog || !getJogState().active) return;
  const meta = jogMetaFor(media);
  void (async () => {
    // Tell the room which track is coming first: listeners switch to it and show a
    // syncing spinner while the audio uploads, instead of playing the old track.
    // Only for a genuine track change - a resume of the same track must stay a play.
    if (announcedTrackId !== media.id) {
      announcedTrackId = media.id;
      await broadcastJog('loading', { trackId: media.id, position: 0, playing: false, meta });
    }
    useWmp.setState({ sync: { trackId: media.id, progress: 20 } });
    const ok = await publishTrackToRelay(media);
    useWmp.setState({ sync: null });
    if (!getJogState().active) return;
    // The upload takes seconds and playback starts immediately: broadcast where
    // the audio actually is now, not where it was when the upload began.
    const a = getAudio();
    const livePos =
      useWmp.getState().current?.id === media.id && !a.paused ? Math.round(a.currentTime * 1000) : position;
    relayedTrackId = ok ? media.id : '';
    await broadcastJog('play', { trackId: media.id, position: livePos, playing: true, meta });
  })();
}

/**
 * Switches this device to a track relayed by another peer. Waits for the relay
 * to actually hold the audio (the broadcast can arrive a moment before the
 * upload is visible) instead of letting the audio element 404.
 */
let remoteApplySeq = 0;
function applyRelayedTrack(room: string, target: WmpMedia, initialState: JogAction): void {
  let st = initialState;
  const seq = ++remoteApplySeq;
  // Show the incoming track immediately with a spinner; playback starts only once
  // the relay actually serves the audio (no 404, no silent gap on the phone).
  const s0 = useWmp.getState();
  let q0 = s0.queue;
  let qi0 = q0.findIndex((t) => t.id === target.id);
  if (qi0 < 0) {
    q0 = [target];
    qi0 = 0;
  }
  useWmp.setState({
    queue: q0,
    queueIndex: qi0,
    current: target,
    position: expectedPositionMs(st, jogRelayNow(), st.meta?.duration),
    duration: target.duration,
    error: null,
    sync: { trackId: target.id, progress: 5 },
    playState: WMPPlayState.wmppsBuffering,
  });
  void (async () => {
    let available = await relayHasTrack(room, target.id);
    // The host uploads a 4-8 MB track before broadcasting the play: wait up to ~45 s.
    for (let i = 0; !available && i < 64 && seq === remoteApplySeq && getJogState().active; i++) {
      await new Promise((r) => setTimeout(r, 700));
      if (seq !== remoteApplySeq) return;
      useWmp.setState({ sync: { trackId: target.id, progress: Math.min(95, 5 + i * 2) } });
      available = await relayHasTrack(room, target.id);
    }
    if (seq !== remoteApplySeq) return;
    if (!available) {
      // Never point the audio element at a track the relay does not have: the 404
      // shows up as "Cannot play" on the phone.
      logWarn('jog: relayed track missing after wait', { trackId: target.id });
      useWmp.setState({ sync: null, playState: WMPPlayState.wmppsPaused });
      applyingRemoteJog = true;
      try {
        getAudio().pause();
      } finally {
        applyingRemoteJog = false;
      }
      return;
    }
    if (seq !== remoteApplySeq) return; // a newer room state superseded this one
    // Prefer the newest state for this track (a play may have arrived after 'loading').
    const fresh = lastRemoteState && lastRemoteState.trackId === target.id ? lastRemoteState : st;
    if (fresh !== st) st = fresh;
    logInfo('jog: remote track ready', { trackId: target.id, available, action: st.action });
    relayedTrackId = available ? target.id : '';
    applyingRemoteJog = true;
    try {
      const s2 = useWmp.getState();
      const expected = expectedPositionMs(st, jogRelayNow(), st.meta?.duration);
      let queue = s2.queue;
      let queueIndex = queue.findIndex((t) => t.id === target.id);
      if (queueIndex < 0) {
        queue = [target];
        queueIndex = 0;
      }
      useWmp.setState({
        queue,
        queueIndex,
        current: target,
        position: expected,
        duration: target.duration,
        error: null,
        sync: st.playing ? { trackId: target.id, progress: 95 } : null,
        playState: st.playing ? WMPPlayState.wmppsBuffering : WMPPlayState.wmppsPaused,
      });
      const a = getAudio();
      if (a.src !== target.sourceUrl) a.src = target.sourceUrl;
      if (st.playing) a.play().catch((e: unknown) => logWarn('jog: remote play failed', { error: String(e) }));
      else a.pause();
      seekAudioTo(expected);
    } finally {
      applyingRemoteJog = false;
    }
  })();
}

/** Last state received from another peer (used for periodic drift correction). */
let lastRemoteState: JogAction | null = null;

/** Newest room state version applied (older states are ignored). */
let lastRemoteVersion = 0;

/** Applies a room state broadcast by another listener. */
function applyRemoteJog(st: JogAction): void {
  if (applyingRemoteJog) return;
  if (typeof st.version === 'number' && st.version < lastRemoteVersion) {
    logInfo('jog: stale state ignored', { version: st.version, newest: lastRemoteVersion });
    return;
  }
  if (typeof st.version === 'number') lastRemoteVersion = st.version;
  const s = useWmp.getState();
  const a = getAudio();
  const expected = expectedPositionMs(st, jogRelayNow(), st.meta?.duration);
  applyingRemoteJog = true;
  try {
    // Another peer asked to skip. Only the peer that owns the queue (more than one
    // track, and playing the same track) advances; it then broadcasts the new play.
    if (st.action === 'next' || st.action === 'prev') {
      if (st.peerId === getJogState().peerId) return;
      if (s.queue.length > 1 && s.current?.id === st.trackId) {
        logInfo('jog: remote skip request', { action: st.action, trackId: st.trackId });
        applyingRemoteJog = false;
        if (st.action === 'next') useWmp.getState().next();
        else useWmp.getState().previous();
      } else {
        logInfo('jog: skip request ignored', { action: st.action, queue: s.queue.length, current: s.current?.id });
      }
      return;
    }
    if (st.action === 'stop') {
      remoteApplySeq++; // cancel any pending relayed-track switch
      if (useWmp.getState().sync) useWmp.setState({ sync: null });
      a.pause();
      a.currentTime = 0;
      useWmp.setState({ playState: WMPPlayState.wmppsStopped, position: 0 });
      return;
    }
    // Prefer the relayed audio buffer: listeners do not need the library server.
    const jogRoom = getJogState().room;
    let target: WmpMedia | undefined;
    if (st.meta && st.trackId && jogRoom) {
      const m = st.meta;
      target = {
        id: st.trackId,
        sourceUrl: jogAudioUrl(jogRoom, st.trackId),
        path: '',
        name: m.title || 'Remote track',
        duration: m.duration ?? 0,
        imageUrl: st.hasArt ? jogArtUrl(jogRoom, st.trackId) : undefined,
        attributes: {
          [A.title]: m.title || '',
          [A.author]: m.artist || '',
          [A.albumTitle]: m.album || '',
          [A.albumArtist]: m.artist || '',
          [A.duration]: String(m.duration ?? 0),
          [A.playCount]: '0',
          [A.userRating]: '0',
        },
      };
    } else if (st.trackId) {
      target = s.tracks.find((t) => t.id === st.trackId) ?? (s.current?.id === st.trackId ? s.current : undefined);
    } else {
      target = s.current ?? undefined;
    }
    if (!target) {
      logWarn('jog: remote track not available', { trackId: st.trackId });
      return;
    }
    if (s.current?.id !== target.id) {
      if (jogRoom && target.sourceUrl === jogAudioUrl(jogRoom, target.id)) {
        // Relayed track: switch once the relay actually holds the audio.
        applyRelayedTrack(jogRoom, target, st);
        return;
      }
      let queue = s.queue;
      let queueIndex = queue.findIndex((t) => t.id === target.id);
      if (queueIndex < 0) {
        queue = [target];
        queueIndex = 0;
      }
      useWmp.setState({ queue, queueIndex, current: target, position: expected, duration: target.duration, error: null });
      if (a.src !== target.sourceUrl) a.src = target.sourceUrl;
      if (st.playing) {
        a.play().catch((e: unknown) => logWarn('jog: remote play failed', { error: String(e) }));
      } else {
        a.pause();
      }
      seekAudioTo(expected);
      return;
    }
    // A relayed switch for this track is still waiting for its audio: remember the
    // newer state (play/pause) and let that wait apply it.
    const pending = useWmp.getState().sync;
    if (pending && pending.trackId === st.trackId && st.action !== 'loading') {
      lastRemoteState = st;
      return;
    }
    // Same track: pause, or play and correct drift over 1.5 s.
    remoteApplySeq++;
    lastRemoteState = st;
    relayedTrackId = jogRoom ? st.trackId : relayedTrackId;
    if (!st.playing) {
      if (!a.paused) a.pause();
      seekAudioTo(expected);
      return;
    }
    if (a.paused) a.play().catch((e: unknown) => logWarn('jog: remote play failed', { error: String(e) }));
    if (needsSeek(a.currentTime * 1000, expected)) seekAudioTo(expected);
  } finally {
    applyingRemoteJog = false;
  }
}

// While the room plays, re-check our position against the room state every 4 s.
// The relay long-poll only returns on change (or after 20 s), which let a listener
// drift for tens of seconds after a slow track switch.
if (typeof window !== 'undefined') {
  window.setInterval(() => {
    const rst = lastRemoteState;
    if (!rst || applyingRemoteJog || !getJogState().active) return;
    if (rst.version !== jogRoomVersion()) return; // a newer local action superseded it
    if (rst.action === 'stop' || rst.action === 'next' || rst.action === 'prev' || rst.action === 'loading') return;
    if (useWmp.getState().current?.id !== rst.trackId) return;
    const a = getAudio();
    const expected = expectedPositionMs(rst, jogRelayNow(), rst.meta?.duration);
    if (rst.playing && a.paused) a.play().catch(() => undefined);
    if (needsSeek(a.currentTime * 1000, expected)) {
      logInfo('jog: drift corrected', { drift: Math.round(a.currentTime * 1000 - expected) });
      seekAudioTo(expected);
    }
  }, 4000);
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
  sync: null,
  volume: 80,
  muted: false,
  shuffle: false,
  loop: false,
  autoRewind: false,
  showFrame: false,
  playlists: [],
  playlistsLoading: false,
  playlistsError: null,
  pendingDelete: null,
  menu: null,
  watchSend: null,
  connectOpen: false,
  librarySavedAt: 0,

  restore: async () => {
    // Bring back the screen the user left (view, search, sort, queue, track).
    const vs = savedViewState();
    if (vs) {
      pendingBootState = vs;
      set({
        view: vs.view ?? 'songs',
        scope: vs.scope ?? { kind: 'all' },
        search: vs.search ?? '',
        sortKey: vs.sortKey ?? 'name',
        sortDir: vs.sortDir === -1 ? -1 : 1,
        shuffle: !!vs.shuffle,
        loop: !!vs.loop,
        autoRewind: !!vs.autoRewind,
      });
      logInfo('view state restored', { view: vs.view, search: vs.search, queue: vs.queueIds?.length ?? 0 });
    }
    const s = await loadSession();
    if (s) {
      logInfo('session restored', { provider: s.provider, server: s.server, username: s.username, userId: s.userId });
      setLogContext({ provider: s.provider, server: s.server, username: s.username });
      set({ session: s });
      startRealtime(s, realtimeRefresh);
      void shareSessionWithWatch(s);
    } else {
      logInfo('no stored session; opening connect dialog', {});
      set({ connectOpen: true });
    }
  },

  login: async (server, username, password) => {
    set({ error: null, loading: true });
    try {
      const session = await jellyfinAuth(server, username, password);
      await saveSession(session);
      logInfo('jellyfin login complete', { server: session.server, username: session.username });
      setLogContext({ provider: session.provider, server: session.server, username: session.username });
      set({ session, loading: false, connectOpen: false });
      startRealtime(session, realtimeRefresh);
      void shareSessionWithWatch(session);
      await get().loadLibrary();
    } catch (e) {
      logError('login failed', { error: e instanceof Error ? e.message : String(e) });
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    }
  },

  adoptSession: async (session) => {
    await saveSession(session);
    logInfo('session adopted', { provider: session.provider, server: session.server, username: session.username });
    setLogContext({ provider: session.provider, server: session.server, username: session.username });
    set({ session, loading: false, error: null, connectOpen: false });
    startRealtime(session, realtimeRefresh);
    void shareSessionWithWatch(session);
    await get().loadLibrary();
  },

  logout: () => {
    logInfo('logout / disconnect', {});
    setLogContext({});
    stopRealtime();
    void leaveJog();
    const a = getAudio();
    a.pause();
    a.removeAttribute('src');
    void clearSession();
    void shareSessionWithWatch(null);
    set({
      session: null, tracks: [], queue: [], queueIndex: -1, current: null,
      playState: WMPPlayState.wmppsStopped, view: 'songs', scope: { kind: 'all' }, search: '',
      playlists: [], playlistsError: null, error: null, loadedCount: 0, totalCount: 0,
      connectOpen: true, librarySavedAt: 0,
    });
  },

  openConnect: () => set({ connectOpen: true, error: null }),
  // Closing without a session is allowed so a listener with no library can
  // still reach the Jog button ("listen only").
  closeConnect: () => set({ connectOpen: false, error: null }),

  loadLibrary: async () => {
    const session = get().session;
    if (!session) return;
    const key = cacheKey(session);
    const t0 = performance.now();
    const cached = await dbLoadLibrary(key);
    const hadCache = !!(cached && cached.tracks.length);
    if (hadCache) {
      // Device cache first: the UI is usable immediately, even with no network.
      await loadRatings();
      set({
        tracks: withRatings(cached!.tracks),
        loadedCount: cached!.tracks.length,
        totalCount: cached!.tracks.length,
        loading: false,
        error: null,
        librarySavedAt: cached!.savedAt,
      });
      applyBootPlayback();
      logInfo('library cache hit', {
        key,
        ratings: ratingCount(),
        tracks: cached!.tracks.length,
        ms: Math.round(performance.now() - t0),
        savedAt: new Date(cached!.savedAt).toISOString(),
        ageMins: Math.round((Date.now() - cached!.savedAt) / 60000),
      });
    } else {
      logInfo('library cache miss', { key });
      set({ loading: true, error: null, loadedCount: 0, totalCount: 0 });
    }
    void get().loadPlaylists();
    if (hadCache && Date.now() - cached!.savedAt < STALE_MS) {
      logInfo('library cache fresh; no network refresh', { ageMins: Math.round((Date.now() - cached!.savedAt) / 60000) });
      return;
    }
    // Missing or stale cache: fetch from the server in the background.
    void refreshLibraryFromServer(session, hadCache);
  },

  refreshLibrary: async () => {
    const session = get().session;
    if (!session) return;
    set({ loading: true, error: null });
    await refreshLibraryFromServer(session, get().tracks.length > 0);
  },

  refreshIfStale: async () => {
    const st = get();
    if (!st.session || refreshInFlight) return;
    if (st.current) return; // never refetch the library while something is playing
    if (st.librarySavedAt && Date.now() - st.librarySavedAt < STALE_MS) return;
    logInfo('library stale on tick; refreshing', { ageMins: st.librarySavedAt ? Math.round((Date.now() - st.librarySavedAt) / 60000) : null });
    await refreshLibraryFromServer(st.session, st.tracks.length > 0);
  },

  loadPlaylists: async () => {
    const session = get().session;
    if (!session) return;
    const key = cacheKey(session);
    const cached = await loadPlaylistsCache(key);
    if (cached) {
      logInfo('playlists cache hit', { count: cached.playlists.length });
      set({ playlists: cached.playlists, playlistsLoading: false, playlistsError: null });
    } else set({ playlistsLoading: true, playlistsError: null });
    try {
      const t0 = performance.now();
      const playlists = await getPlaylists(session);
      logInfo('playlists fetched', {
        count: playlists.length,
        names: playlists.slice(0, 20).map((p) => p.name),
        ms: Math.round(performance.now() - t0),
        userId: session.userId,
        username: session.username,
      });
      set({ playlists, playlistsLoading: false, playlistsError: null });
      void savePlaylistsCache(key, playlists);
    } catch (e) {
      logWarn('playlists fetch failed', { error: e instanceof Error ? e.message : String(e) });
      set({ playlistsLoading: false, playlistsError: e instanceof Error ? e.message : String(e) });
    }
  },

  setView: (v) => {
    logInfo('view', { view: v });
    set({ view: v, scope: { kind: 'all' } });
  },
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
    jogTrackStarted(media);
  },

  playPlaylist: async (playlistId) => {
    const session = get().session;
    if (!session) return;
    try {
      logInfo('playPlaylist start', { playlistId });
      const items = await getPlaylistItems(session, playlistId);
      logInfo('playPlaylist items', { playlistId, count: items.length });
      if (items.length === 0) {
        set({ error: 'That playlist is empty (Jellyfin reports no items).' });
        return;
      }
      set({ queue: items, queueIndex: 0, current: items[0], view: 'nowplaying', position: 0, duration: items[0].duration });
      playCurrent(get);
      jogTrackStarted(items[0]);
    } catch (e) {
      logError('playPlaylist failed', { playlistId, error: e instanceof Error ? e.message : String(e) });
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
        jogTrackStarted(first);
      }
      return;
    }
    if (a.paused) {
      playCurrent(get);
      if (!applyingRemoteJog) {
        if (getJogState().active && relayedTrackId !== st.current.id) {
          // The relay does not hold this track yet: upload it before broadcasting.
          jogTrackStarted(st.current, Math.round(a.currentTime * 1000));
        } else {
          void broadcastJog('play', {
            trackId: st.current.id,
            position: Math.round(a.currentTime * 1000),
            playing: true,
            meta: jogMetaFor(st.current),
          });
        }
      }
    } else {
      a.pause();
      if (!applyingRemoteJog) {
        void broadcastJog('pause', {
          trackId: st.current.id,
          position: Math.round(a.currentTime * 1000),
          playing: false,
          meta: jogMetaFor(st.current),
        });
      }
    }
  },

  next: () => {
    const st = get();
    if (st.queue.length === 0) return;
    if (!applyingRemoteJog && getJogState().active && st.queue.length <= 1) {
      // Listener holds only the relayed track: ask the peer with the queue to advance.
      void broadcastJog('next', { trackId: st.current?.id ?? '', position: 0, playing: true });
      return;
    }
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
    jogTrackStarted(media);
  },

  previous: () => {
    const st = get();
    const a = getAudio();
    if (st.queue.length === 0) return;
    if (!applyingRemoteJog && getJogState().active && st.queue.length <= 1) {
      void broadcastJog('prev', { trackId: st.current?.id ?? '', position: 0, playing: true });
      return;
    }
    if (a.currentTime > 3) {
      a.currentTime = 0;
      if (!applyingRemoteJog) void broadcastJog('seek', { position: 0, playing: !a.paused });
      return;
    }
    let idx = st.queueIndex - 1;
    if (idx < 0) idx = st.loop ? st.queue.length - 1 : 0;
    const media = st.queue[idx];
    if (!media) return;
    set({ queueIndex: idx, current: media, position: 0, duration: media.duration, error: null });
    playCurrent(get);
    jogTrackStarted(media);
  },

  stop: () => {
    const a = getAudio();
    a.pause();
    a.currentTime = 0;
    set({ playState: WMPPlayState.wmppsStopped, position: 0 });
    relayedTrackId = '';
    if (!applyingRemoteJog) void broadcastJog('stop', { position: 0, playing: false });
  },

  seek: (fraction) => {
    const a = getAudio();
    if (!isFinite(a.duration) || a.duration <= 0) return;
    a.currentTime = Math.max(0, Math.min(1, fraction)) * a.duration;
    const pos = Math.round(a.currentTime * 1000);
    set({ position: pos });
    if (!applyingRemoteJog) {
      const cur = get().current;
      void broadcastJog('seek', { position: pos, playing: !a.paused, meta: cur ? jogMetaFor(cur) : undefined });
    }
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

  sendTrackToWatch: async (id) => {
    const st = get();
    const t = st.tracks.find((x) => x.id === id) ?? (st.current?.id === id ? st.current : undefined);
    if (!t) return;
    const { sendToWatch } = await import('../watch/sendToWatch');
    const ok = await sendToWatch(t);
    if (!ok) set({ error: 'Could not send "' + t.name + '" to the watch.' });
  },

  openMenu: (x, y, id) => set({ menu: { x, y, id } }),
  openTargetMenu: (x, y, target) => set({ menu: { x, y, target } }),
  closeMenu: () => set({ menu: null }),

  /**
   * "Send to watch" for a whole collection: copies every track through the same
   * relay hand-off as a single track, one at a time, with progress in watchSend.
   */
  sendTargetToWatch: async (target) => {
    const st = get();
    let list: WmpMedia[] = [];
    try {
      list = await resolveCopyTracks<WmpMedia>(target, {
        tracks: st.tracks,
        playlistItems: async (id) => {
          if (!st.session) throw new Error('not signed in');
          return await getPlaylistItems(st.session, id);
        },
        albumTracks: async (key) =>
          (await getTracksByAlbum(key))
            .map((r) => r.media)
            .sort((x, y) => (x.indexNumber ?? 0) - (y.indexNumber ?? 0)),
        artistOf: (t) => getItemInfo(t, A.author),
        genreOf: (t) => getItemInfo(t, A.genre),
      });
    } catch (e) {
      set({ error: 'Could not read "' + target.name + '": ' + (e instanceof Error ? e.message : String(e)) });
      return;
    }
    if (list.length === 0) {
      set({ error: 'Nothing to send from "' + target.name + '".' });
      return;
    }
    const { sendToWatch } = await import('../watch/sendToWatch');
    set({ watchSend: { label: target.name, done: 0, total: list.length, failed: 0 } });
    const res = await copyToWatch(list, (t) => sendToWatch(t), (p) => {
      set({ watchSend: { label: target.name, ...p } });
    });
    logInfo('watch send collection done', { kind: target.kind, name: target.name, total: res.total, failed: res.failed });
    if (res.failed) set({ error: `Sent ${res.total - res.failed} of ${res.total} tracks from "${target.name}" to the watch.` });
    window.setTimeout(() => {
      const cur = get().watchSend;
      if (cur && cur.label === target.name && cur.done >= cur.total) set({ watchSend: null });
    }, res.failed ? 8000 : 5000);
  },

  rateTrack: async (id, stars) => {
    const st = get();
    if (!st.session) return;
    try {
      await setItemRating(st.session, id, stars);
    } catch (e) {
      logWarn('rate failed', { id, stars, error: e instanceof Error ? e.message : String(e) });
      set({ error: 'Rating failed: ' + (e instanceof Error ? e.message : String(e)) });
      return;
    }
    const value = stars > 0 ? String(stars * 20) : '0';
    logInfo('track rated', { id, stars });
    set({
      tracks: st.tracks.map((t) => (t.id === id ? { ...t, attributes: { ...t.attributes, [A.userRating]: value } } : t)),
      current: st.current?.id === id ? { ...st.current, attributes: { ...st.current.attributes, [A.userRating]: value } } : st.current,
      queue: st.queue.map((t) => (t.id === id ? { ...t, attributes: { ...t.attributes, [A.userRating]: value } } : t)),
    });
  },

  deleteTrack: async (id) => {
    const st = get();
    if (!st.session) return;
    try {
      await deleteItem(st.session, id);
      logInfo('track deleted', { id });
    } catch (e) {
      logError('delete failed', { id, error: e instanceof Error ? e.message : String(e) });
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

initJog({
  applyRemote: applyRemoteJog,
  getActionBase: () => {
    const s = useWmp.getState();
    const a = getAudio();
    return {
      trackId: s.current?.id ?? '',
      position: Math.round(a.currentTime * 1000),
      playing: !!s.current && !a.paused,
    };
  },
});

// Save the screen / playback state shortly after any change, and immediately when
// the app is backgrounded or closed, so the next launch returns to the same screen.
let viewSaveTimer: number | null = null;
useWmp.subscribe(() => {
  if (viewSaveTimer !== null) return;
  viewSaveTimer = window.setTimeout(() => {
    viewSaveTimer = null;
    persistViewState();
  }, 1200);
});
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistViewState();
  });
  window.addEventListener('pagehide', () => persistViewState());
}

// dev-only handle for debugging/spec capture
if (import.meta.env.DEV) (window as unknown as { __wmp?: typeof useWmp }).__wmp = useWmp;
