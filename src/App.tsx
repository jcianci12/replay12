import { useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { StatusBar, Style } from '@capacitor/status-bar';
import { Keyboard } from '@capacitor/keyboard';
import { BarcodeFormat, BarcodeScanner } from '@capacitor-mlkit/barcode-scanning';
import QRCode from 'qrcode';
import { quickConnectInitiate, quickConnectPoll } from './jellyfin/client';
import { initAudioEvents, MenuState, useWmp } from './wmp/player';
import { createPlaylist, plexLogin, plexTokenAuth } from './backend';
import { A, AudioSortKey, formatDuration, getItemInfo, sortValue, WmpMedia, WMPPlayState } from './wmp/model';
import { getAlbums, getArtists, getTracksByAlbum } from './jellyfin/libraryDb';
import { ColumnWidths, useColumnWidths } from './ui/columns';
import { usePinchZoom } from './ui/pinch';
import { longPress } from './ui/longPress';
import { ClickWheel } from './ui/ClickWheel';
import { loadUi, saveUi } from './ui/uiState';
import { matchesMediaSearch, matchesSearch } from './wmp/search';
import { logInfo } from './logging/logger';
import { getJogState, joinJog, jogConfigured, leaveJog, startJog, subscribeJog, type JogClientState } from './jog/jogController';

/* ---------- helpers ---------- */

function albumKey(t: WmpMedia): string {
  return `${getItemInfo(t, A.albumTitle)}|${getItemInfo(t, A.albumArtist)}`;
}

const DRAG_MIME = 'application/x-wmp-track';

/** Appends a dragged track to the playlist pane ("Unsaved list") queue. */
function queueTrackById(id: string) {
  const st = useWmp.getState();
  const t = st.tracks.find((x) => x.id === id);
  if (!t) return;
  useWmp.setState({ queue: [...st.queue, t] });
}

function useFilteredTracks(): WmpMedia[] {
  const { tracks, scope, search, sortKey, sortDir } = useWmp();
  return useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = tracks;
    if (scope.kind === 'artist') list = list.filter((t) => getItemInfo(t, A.author) === scope.value);
    if (scope.kind === 'album') list = list.filter((t) => albumKey(t) === scope.value);
    if (scope.kind === 'genre') list = list.filter((t) => getItemInfo(t, A.genre) === scope.value);
    if (q) {
      list = list.filter((t) => matchesMediaSearch(t, search));
    }
    const arr = [...list];
    arr.sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      return (av < bv ? -1 : av > bv ? 1 : 0) * sortDir;
    });
    return arr;
  }, [tracks, scope, search, sortKey, sortDir]);
}

function VirtualList({
  count,
  rowHeight,
  render,
  className,
  contentMinWidth,
  onScrollLeft,
}: {
  count: number;
  rowHeight: number;
  render: (index: number) => React.ReactNode;
  className?: string;
  contentMinWidth?: number;
  onScrollLeft?: (left: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(400);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => setHeight(el.clientHeight);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const overscan = 10;
  const start = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan);
  const items: React.ReactNode[] = [];
  for (let i = start; i < end; i++) {
    items.push(
      <div key={i} className="vrow" style={{ top: i * rowHeight, height: rowHeight }}>
        {render(i)}
      </div>,
    );
  }
  return (
    <div
      ref={ref}
      className={className}
      onScroll={(e) => {
        const el = e.target as HTMLDivElement;
        setTop(el.scrollTop);
        onScrollLeft?.(el.scrollLeft);
      }}
    >
      <div style={{ height: count * rowHeight, position: 'relative', minWidth: contentMinWidth }}>{items}</div>
    </div>
  );
}

/* ---------- resizable column header ---------- */

interface HeadCol {
  label: React.ReactNode;
  num?: boolean;
  onClick?: () => void;
  title?: string;
}

function ResizableHead({
  cols,
  className,
  widths,
  headRef,
}: {
  cols: HeadCol[];
  className: string;
  widths: ColumnWidths;
  headRef?: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div
      ref={headRef}
      className={'listhead ' + className}
      style={widths.gridStyle}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).classList.contains('col-resize')) {
          e.preventDefault();
          widths.reset();
        }
      }}
    >
      {cols.map((c, i) => (
        <div
          key={i}
          className={c.num ? 'num' : undefined}
          onClick={c.onClick}
          title={c.title}
          style={c.onClick ? undefined : { cursor: 'default' }}
        >
          {c.label}
          {i < cols.length - 1 && (
            <span
              className="col-resize"
              title="Drag to resize column; right-click to reset columns"
              onPointerDown={(e) => widths.beginResize(i, e)}
              onClick={(e) => e.stopPropagation()}
            />
          )}
        </div>
      ))}
    </div>
  );
}

/* ---------- login ---------- */

async function openExternal(url: string) {
  try {
    if (Capacitor.isNativePlatform()) {
      await Browser.open({ url });
      return;
    }
  } catch {
    /* fall through to window.open */
  }
  window.open(url, '_blank', 'noopener');
}

function ConnectDialog() {
  const { login, adoptSession, loading, error, session, connectOpen, closeConnect, logout } = useWmp();
  const devServer = import.meta.env.DEV ? (import.meta.env.VITE_WMP_DEV_SERVER as string | undefined) || '' : '';
  const devUser = import.meta.env.DEV ? (import.meta.env.VITE_WMP_DEV_USER as string | undefined) || '' : '';
  const [provider, setProvider] = useState<'jellyfin' | 'plex'>('jellyfin');
  const [server, setServer] = useState(devServer);
  const [username, setUsername] = useState(devUser);
  const [password, setPassword] = useState('');

  const [plexBusy, setPlexBusy] = useState(false);
  const [plexCode, setPlexCode] = useState('');
  const [plexUrl, setPlexUrl] = useState('');
  const [plexMsg, setPlexMsg] = useState('');
  const [plexServer, setPlexServer] = useState(session?.provider === 'plex' ? session.server : 'http://192.168.1.10:32400');
  const [plexToken, setPlexToken] = useState('');

  // Jellyfin Quick Connect: 6-digit code typed in Jellyfin, no password here.
  const [qcCode, setQcCode] = useState('');
  const [qcBusy, setQcBusy] = useState(false);
  const [qcError, setQcError] = useState('');
  const qcCancelRef = useRef(false);

  useEffect(() => {
    if (!connectOpen) {
      qcCancelRef.current = true;
      setQcCode('');
      setQcBusy(false);
      setQcError('');
    }
  }, [connectOpen]);

  useEffect(() => () => { qcCancelRef.current = true; }, []);

  const cancelQuickConnect = () => {
    qcCancelRef.current = true;
    setQcBusy(false);
    setQcCode('');
  };

  const startQuickConnect = async () => {
    if (!server.trim()) {
      setQcError('Enter the Jellyfin server address first.');
      return;
    }
    setQcError('');
    setQcCode('');
    setQcBusy(true);
    qcCancelRef.current = false;
    try {
      const qc = await quickConnectInitiate(server);
      if (qcCancelRef.current) return;
      setQcCode(qc.code);
      const deadline = Date.now() + 5 * 60 * 1000;
      while (!qcCancelRef.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (qcCancelRef.current) return;
        try {
          const s = await quickConnectPoll(server, qc.secret);
          if (s) {
            await adoptSession(s);
            setQcCode('');
            setQcBusy(false);
            return;
          }
        } catch {
          /* transient poll error: keep waiting */
        }
      }
      if (!qcCancelRef.current) {
        setQcError('Quick Connect timed out. Try again.');
        setQcCode('');
        setQcBusy(false);
      }
    } catch (e) {
      setQcError(e instanceof Error ? e.message : String(e));
      setQcCode('');
      setQcBusy(false);
    }
  };

  useEffect(() => {
    if (!connectOpen || !session) return;
    if (session.provider === 'jellyfin') {
      setServer((v) => v || session.server);
      setUsername((v) => v || session.username);
    } else {
      setPlexServer((v) => v || session.server);
    }
  }, [connectOpen, session]);

  if (!connectOpen) return null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void login(server, username, password);
  };

  const startPlexSignIn = async () => {
    setPlexBusy(true);
    setPlexMsg('Waiting for Plex sign-in…');
    setPlexCode('');
    try {
      const s = await plexLogin({
        onPin: (pin) => setPlexCode(pin.code),
        onAuthUrl: async (url) => {
          setPlexUrl(url);
          await openExternal(url);
        },
      });
      setPlexMsg('Connected');
      await adoptSession(s);
    } catch (e) {
      setPlexMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setPlexBusy(false);
    }
  };

  const connectPlexToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setPlexBusy(true);
    setPlexMsg('Connecting…');
    try {
      const s = await plexTokenAuth(plexServer, plexToken);
      setPlexMsg('Connected');
      await adoptSession(s);
    } catch (err) {
      setPlexMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPlexBusy(false);
    }
  };

  return (
    <div className="modal-bg connect-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) closeConnect(); }}>
      <div className="dialog-connect" role="dialog" aria-modal="true" aria-label="Connect to a media server">
        <div className="dialog-titlebar">
          <span>Connect to a media server</span>
          {session && (
            <button type="button" className="dialog-x" onClick={closeConnect} title="Back to the player">✕</button>
          )}
        </div>
        <div className="dialog-body">
          <div className="login-sub">
            {session ? `Connected to ${session.provider === 'plex' ? 'Plex' : 'Jellyfin'} at ${session.server}` : 'Music player for your Jellyfin or Plex server'}
          </div>
          <div className="provider-tabs">
            <button type="button" className={provider === 'jellyfin' ? 'ptab active' : 'ptab'} onClick={() => setProvider('jellyfin')}>Jellyfin</button>
            <button type="button" className={provider === 'plex' ? 'ptab active' : 'ptab'} onClick={() => setProvider('plex')}>Plex</button>
          </div>
          {provider === 'jellyfin' ? (
            <>
            <form className="connect-form" onSubmit={submit}>
              <label>
                Server
                <input value={server} onChange={(e) => setServer(e.target.value)} placeholder="http://192.168.1.10:8096" autoFocus />
              </label>
              <label>
                User
                <input value={username} onChange={(e) => setUsername(e.target.value)} />
              </label>
              <label>
                Password
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <button className="btn-primary" type="submit" disabled={loading || !password || !server || !username}>
                {loading ? 'Connecting…' : 'Log in'}
              </button>
              {error && <div className="err">{error}</div>}
            </form>
            <div className="qc-box">
              {qcCode ? (
                <>
                  <div className="login-sub">Enter this code in Jellyfin: user menu → Quick Connect.</div>
                  <div className="qc-code">{qcCode}</div>
                  <div className="login-note">Waiting for approval on the Jellyfin side…</div>
                  <button type="button" className="btn-small" onClick={cancelQuickConnect}>Cancel</button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn-small"
                  disabled={qcBusy || !server.trim()}
                  onClick={() => void startQuickConnect()}
                >
                  {qcBusy ? 'Starting Quick Connect…' : 'Use Quick Connect (no password)'}
                </button>
              )}
              {qcError && <div className="err">{qcError}</div>}
            </div>
            </>
          ) : (
            <div className="connect-form">
              <button type="button" className="btn-primary" disabled={plexBusy} onClick={() => void startPlexSignIn()}>
                {plexBusy ? 'Waiting for Plex…' : 'Sign in with Plex'}
              </button>
              {plexCode && (
                <div className="plex-code">
                  Plex code: <b>{plexCode}</b>
                  {plexUrl && (
                    <button type="button" className="btn-small" onClick={() => void openExternal(plexUrl)}>
                      Open sign-in page
                    </button>
                  )}
                </div>
              )}
              <details className="plex-advanced">
                <summary>Use server URL and token</summary>
                <label>
                  Server
                  <input value={plexServer} onChange={(e) => setPlexServer(e.target.value)} placeholder="http://192.168.1.10:32400" />
                </label>
                <label>
                  Plex token
                  <input type="password" value={plexToken} onChange={(e) => setPlexToken(e.target.value)} />
                </label>
                <button type="button" className="btn-small" disabled={plexBusy || !plexToken} onClick={(e) => void connectPlexToken(e)}>
                  Connect
                </button>
              </details>
              {plexMsg && <div className="login-note">{plexMsg}</div>}
            </div>
          )}
        </div>
        <div className="dialog-foot">
          {session ? (
            <>
              <button type="button" className="btn-small danger-text" onClick={() => logout()}>Disconnect</button>
              <span className="dialog-spacer" />
              <button type="button" className="btn-small" onClick={closeConnect}>Back</button>
            </>
          ) : (
            <>
              <button type="button" className="btn-small" onClick={() => closeConnect()} title="Continue without a library (Jog listen-only)">
                Skip — Jog only
              </button>
              <span className="dialog-spacer" />
              <span className="login-note">Third-party player. Not affiliated with Microsoft, Plex or Jellyfin.</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------- title bar ---------- */

function TitleBar({ side }: { side: 'library' | 'nowplaying' }) {
  const { view, setView, search, setSearch, loading, loadedCount, totalCount, loadPlaylists, refreshLibrary } = useWmp();
  const searchRef = useRef<HTMLInputElement>(null);
  // WMP12: Ctrl+E jumps into the search box (library view only; no search in Now Playing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        if (side === 'library') {
          searchRef.current?.focus();
          searchRef.current?.select();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [side]);
  return (
    <div className="titlebar">
      <div className="navbtns">
        <button className="navbtn" onClick={() => setView('songs')} title="Library">◀</button>
        <button className="navbtn" onClick={() => setView('nowplaying')} title="Now Playing">▶</button>
      </div>
      <div className="crumb">
        {side === 'library' ? 'Library' : 'Now Playing'}
        <span className="crumb-sub">
          {' '}· {loading ? `Loading ${loadedCount}/${totalCount}` : `${loadedCount} songs`}
        </span>
      </div>
      <div className="tabs">
        <button className={view !== 'nowplaying' ? 'tab active' : 'tab'} onClick={() => setView('songs')}>Library</button>
        <button className={view === 'nowplaying' ? 'tab active' : 'tab'} onClick={() => setView('nowplaying')}>Now playing</button>
      </div>
      {side === 'library' && (
        <input
          ref={searchRef}
          className="search"
          type="search"
          enterKeyHint="search"
          placeholder="Search library"
          title="Search the current view (Ctrl+E). Try artist:Dylan, rating:4 OR rating:5, genre:Rock"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
      )}
      <JogControl />
      <button className="btn-small" onClick={() => void refreshLibrary()} title="Refresh library from server">↻</button>
      <button className="btn-small" onClick={() => void loadPlaylists()} title="Reload playlists">⟳</button>
    </div>
  );
}

/* ---------- Jog (listen together) ---------- */

function JogControl() {
  const { session } = useWmp();
  const [open, setOpen] = useState(false);
  const [jog, setJog] = useState<JogClientState>(() => getJogState());
  const [code, setCode] = useState('');
  const [name, setName] = useState(session?.username || '');
  const [qrUrl, setQrUrl] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState('');
  // Set when the user joins (QR link, scan, Join button): close the dialog once the
  // room is active so the player is visible on a phone. Starting a jog keeps it open
  // because the host needs the room code and QR.
  const closeOnJoin = useRef(false);
  useEffect(() => subscribeJog(setJog), []);
  useEffect(() => {
    if (jog.active && closeOnJoin.current) {
      closeOnJoin.current = false;
      setOpen(false);
      setScanMsg('');
    }
  }, [jog.active]);
  useEffect(() => {
    if (!name && session?.username) setName(session.username);
  }, [session, name]);
  // Deep link (camera-scanned QR / replay12://jog?room=CODE) opens and joins the room.
  useEffect(() => {
    const onDeepLink = (ev: Event) => {
      const room = (ev as CustomEvent<{ room?: string }>).detail?.room;
      if (!room) return;
      const code = room.toUpperCase();
      setCode(code);
      if (getJogState().active && getJogState().room === code) return;
      closeOnJoin.current = true;
      setOpen(true);
      void joinJog(code, (name || session?.username || 'Listener').trim());
    };
    window.addEventListener('replay12:jog', onDeepLink);
    return () => window.removeEventListener('replay12:jog', onDeepLink);
  }, [name, session]);
  // QR code for joining this room (shown while a jog is active).
  useEffect(() => {
    let alive = true;
    if (!jog.active || !jog.room) {
      setQrUrl('');
      return;
    }
    void QRCode.toDataURL(`https://sync.tekonline.com.au/jog?room=${jog.room}`, { width: 360, margin: 1 })
      .then((url) => {
        if (alive) setQrUrl(url);
      })
      .catch(() => {
        if (alive) setQrUrl('');
      });
    return () => {
      alive = false;
    };
  }, [jog.active, jog.room]);
  const listenerName = name.trim() || 'Listener';
  const join = (e: React.FormEvent) => {
    e.preventDefault();
    closeOnJoin.current = true;
    void joinJog(code, listenerName);
  };
  const extractRoom = (raw: string): string | null => {
    const trimmed = raw.trim();
    const m = /room=([A-Z0-9]{4,8})/i.exec(trimmed) || /^([A-Z0-9]{5})$/i.exec(trimmed);
    return m ? m[1].toUpperCase() : null;
  };
  const scanQr = async () => {
    setScanMsg('');
    if (!Capacitor.isNativePlatform()) {
      setScanMsg('QR scanning is available in the phone app.');
      return;
    }
    setScanning(true);
    try {
      let perm = await BarcodeScanner.checkPermissions();
      if (perm.camera !== 'granted') perm = await BarcodeScanner.requestPermissions();
      if (perm.camera !== 'granted') {
        setScanMsg('Camera permission is needed to scan the QR code.');
        return;
      }
      const result = await BarcodeScanner.scan({ formats: [BarcodeFormat.QrCode] });
      const raw = result.barcodes?.[0]?.rawValue || '';
      if (!raw) return;
      const room = extractRoom(raw);
      if (!room) {
        setScanMsg('That QR code is not a Jog code.');
        return;
      }
      setCode(room);
      closeOnJoin.current = true;
      await joinJog(room, listenerName);
    } catch (e) {
      setScanMsg('Scan failed: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setScanning(false);
    }
  };
  return (
    <>
      <button
        className={jog.active ? 'btn-small jog-active' : 'btn-small'}
        onClick={() => setOpen(true)}
        title="Jog: listen together in sync with another device"
      >
        {jog.active ? `🎵 ${jog.room}` : '🎵 Jog'}
      </button>
      {open && (
        <div className="modal-bg connect-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="dialog-connect jog-dialog" role="dialog" aria-modal="true" aria-label="Jog — listen together">
            <div className="dialog-titlebar">
              <span>Jog — listen together</span>
              <button type="button" className="dialog-x" onClick={() => setOpen(false)} title="Close">✕</button>
            </div>
            <div className="dialog-body">
              {jog.active ? (
                <>
                  <div className="login-sub">Room code — share it with the other listener:</div>
                  <div className="jog-code">
                    <span>{jog.room}</span>
                    <button type="button" className="btn-small" onClick={() => void navigator.clipboard?.writeText(jog.room)}>Copy</button>
                  </div>
                  {qrUrl && (
                    <div className="jog-qr-wrap">
                      <img className="jog-qr" src={qrUrl} alt="Jog join QR code" />
                      <div className="jog-qr-cap">Scan from Replay 12 to join</div>
                    </div>
                  )}
                  <div className="login-note">
                    {jog.peers} listening · play, pause, seek and next stay in sync · the track is relayed through
                    sync.tekonline.com.au so listeners do not need the library server. Whoever presses first wins.
                  </div>
                  <button type="button" className="btn-small danger-text" onClick={() => void leaveJog()}>Leave jog</button>
                </>
              ) : (
                <>
                  <div className="login-sub">Listen in sync with someone else. Start a jog and share the code, or join with a code.</div>
                  <button type="button" className="btn-primary" disabled={jog.busy} onClick={() => void startJog(listenerName)}>
                    {jog.busy ? 'Starting…' : 'Start a jog'}
                  </button>
                  <form className="connect-form" onSubmit={join}>
                    <label>
                      Room code
                      <input
                        value={code}
                        onChange={(e) => setCode(e.target.value.toUpperCase())}
                        placeholder="e.g. K7M2Q"
                        maxLength={8}
                        autoCapitalize="characters"
                        autoCorrect="off"
                      />
                    </label>
                    <button className="btn-small" type="submit" disabled={jog.busy || !code.trim()}>Join jog</button>
                  </form>
                  <button type="button" className="btn-small" disabled={scanning || jog.busy} onClick={() => void scanQr()}>
                    {scanning ? 'Opening camera…' : '📷 Scan QR code'}
                  </button>
                  {scanMsg && <div className="login-note">{scanMsg}</div>}
                  {!jogConfigured() && <div className="err">Jog relay is not configured in this build.</div>}
                </>
              )}
              {jog.error && <div className="err">{jog.error}</div>}
            </div>
            <div className="dialog-foot">
              <span className="login-note">Listening session relay · no account needed</span>
              <span className="dialog-spacer" />
              <button type="button" className="btn-small" onClick={() => setOpen(false)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ---------- sidebar ---------- */

function Sidebar() {
  const { view, setView, tracks } = useWmp();
  const counts = useMemo(() => {
    const artists = new Set<string>();
    const albums = new Set<string>();
    const genres = new Set<string>();
    for (const t of tracks) {
      const a = getItemInfo(t, A.author);
      if (a) artists.add(a);
      const al = getItemInfo(t, A.albumTitle);
      if (al) albums.add(albumKey(t));
      const g = getItemInfo(t, A.genre);
      if (g) genres.add(g);
    }
    return { artists: artists.size, albums: albums.size, genres: genres.size };
  }, [tracks]);
  const item = (key: string, label: string, count?: number) => (
    <button className={view === key ? 'nav active' : 'nav'} onClick={() => setView(key as any)}>
      <span>{label}</span>
      {count !== undefined && <span className="navcount">{count}</span>}
    </button>
  );
  return (
    <div className="sidebar">
      <div className="sidegroup">Library</div>
      <button className={view === 'songs' ? 'nav active' : 'nav'} onClick={() => setView('songs')}>
        <span>Music</span>
        <span className="navcount">{tracks.length}</span>
      </button>
      <div className="subnav">
        {item('artists', 'Artist', counts.artists)}
        {item('albums', 'Album', counts.albums)}
        {item('genres', 'Genre', counts.genres)}
      </div>
      <div className="sidegroup">Playlists</div>
      {item('playlists', 'Playlists')}
      <button className="nav disconnect" onClick={() => useWmp.getState().openConnect()} title="Change media server or account">
        <span>Connect…</span>
      </button>
    </div>
  );
}

/* ---------- songs list ---------- */

function SongsView() {
  const { sortKey, sortDir, setSort, playTrack, openMenu, current, loading, tracks, search, setView } = useWmp();
  const list = useFilteredTracks();
  const totalMs = useMemo(() => list.reduce((n, t) => n + (t.duration || 0), 0), [list]);
  const sortedMark = (k: AudioSortKey) => (sortKey === k ? (sortDir === 1 ? ' ▲' : ' ▼') : '');
  const cols = useColumnWidths('songs', 8, [190, 56, 84, 150, 160, 100, 56, 60]);
  const headRef = useRef<HTMLDivElement>(null);
  const q = search.trim();
  // WMP12 "Matches in your library for 'X'" counts, across the whole library.
  const stats = useMemo(() => {
    if (!q) return null;
    const matched = tracks.filter((t) => matchesMediaSearch(t, q));
    const artists = new Set<string>();
    const albums = new Set<string>();
    for (const t of matched) {
      const a = getItemInfo(t, A.author);
      if (a) artists.add(a);
      const al = albumKey(t);
      if (al !== '|') albums.add(al);
    }
    return { artists: artists.size, albums: albums.size, songs: matched.length };
  }, [tracks, q]);
  // keep VirtualList mount stable across data swaps
  return (
    <div className="listwrap">
      {stats && (
        <div className="search-summary">
          Matches in your library for '<b>{q}</b>'
          <button type="button" className="search-link" onClick={() => setView('artists')}>{stats.artists} {stats.artists === 1 ? 'Artist' : 'Artists'}</button>
          <span className="dot">·</span>
          <button type="button" className="search-link" onClick={() => setView('albums')}>{stats.albums} {stats.albums === 1 ? 'Album' : 'Albums'}</button>
          <span className="dot">·</span>
          <button type="button" className="search-link" onClick={() => setView('songs')}>{stats.songs} {stats.songs === 1 ? 'Song' : 'Songs'}</button>
        </div>
      )}
      <ResizableHead
        headRef={headRef}
        className="songs-cols"
        widths={cols}
        cols={[
          { label: `Title${sortedMark('name')}`, onClick: () => setSort('name') },
          { label: `Length${sortedMark('duration')}`, num: true, onClick: () => setSort('duration') },
          { label: `Rating${sortedMark('rating')}`, title: 'Rating (WMP12 "Rating" column)', onClick: () => setSort('rating') },
          { label: `Artist${sortedMark('artist')}`, onClick: () => setSort('artist') },
          { label: `Album${sortedMark('album')}`, onClick: () => setSort('album') },
          { label: `Genre${sortedMark('genre')}`, onClick: () => setSort('genre') },
          { label: `Year${sortedMark('year')}`, num: true, onClick: () => setSort('year') },
          { label: `Plays${sortedMark('playCount')}`, num: true, onClick: () => setSort('playCount') },
        ]}
      />
      {list.length === 0 && !loading ? (
        <div className="empty">No tracks match.</div>
      ) : (
        <VirtualList
          count={list.length}
          rowHeight={24}
          className="listbody"
          contentMinWidth={cols.contentWidth}
          onScrollLeft={(x) => {
            if (headRef.current) headRef.current.scrollLeft = x;
          }}
          render={(i) => {
            const t = list[i];
            const lp = longPress((x, y) => openMenu(x, y, t.id));
            return (
              <div
                className={current?.id === t.id ? 'songs-cols row playing' : 'songs-cols row'}
                style={cols.gridStyle}
                draggable
                onDragStart={(e) => e.dataTransfer.setData(DRAG_MIME, t.id)}
                onDoubleClick={() => {
                  if (lp.consume()) return;
                  playTrack(t, list);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(e.clientX, e.clientY, t.id);
                }}
                onTouchStart={lp.onTouchStart}
                onTouchMove={lp.onTouchMove}
                onTouchEnd={lp.onTouchEnd}
                onTouchCancel={lp.onTouchCancel}
                title="Double-click to play · right-click (or press and hold) for options"
              >
                <div className="cell ellipsis">{t.name}</div>
                <div className="num">{formatDuration(t.duration)}</div>
                <div><Stars value={Number(getItemInfo(t, A.userRating)) || 0} /></div>
                <div className="ellipsis">{getItemInfo(t, A.author)}</div>
                <div className="ellipsis">{getItemInfo(t, A.albumTitle)}</div>
                <div className="ellipsis">{getItemInfo(t, A.genre)}</div>
                <div className="num">{getItemInfo(t, A.year)}</div>
                <div className="num">{getItemInfo(t, A.playCount)}</div>
              </div>
            );
          }}
        />
      )}
      <div className="statusline">
        {list.length} items, {Math.round(totalMs / 60000)} minutes total
      </div>
    </div>
  );
}

/* ---------- grouped views (WMP12 album / artist layout, see docs/research/wmp12-reverse/ui) ---------- */

interface AlbumGroup {
  key: string;
  title: string;
  artist: string;
  year: string;
  genre: string;
  tracks: WmpMedia[];
  art?: string;
}

function Stars({ value }: { value: number }) {
  const n = Math.max(0, Math.min(5, Math.round(value / 20)));
  return <span className="stars" title={`Rating ${value}`}>{'★'.repeat(n)}{'☆'.repeat(5 - n)}</span>;
}

function useAlbumGroups(): AlbumGroup[] {
  const { tracks } = useWmp();
  const [albums, setAlbums] = useState<AlbumGroup[]>([]);
  useEffect(() => {
    let active = true;
    void getAlbums().then(async (records) => {
      const groups = await Promise.all(records.map(async (a) => ({
        key: a.key, title: a.title, artist: a.artist, year: a.year, genre: a.genre, art: a.art,
        tracks: (await getTracksByAlbum(a.key)).map((t) => t.media).sort((x, y) => (x.indexNumber ?? 0) - (y.indexNumber ?? 0)),
      })));
      if (active) setAlbums(groups.sort((a, b) => a.title.localeCompare(b.title)));
    }).catch((e) => console.error('[wmp] album index query failed', e));
    return () => { active = false; };
  }, [tracks]);
  return albums;
}

/** Album view: letter-grouped tile grid (WMP12 `Library > Music > Album`). */
const ALBUM_ART_MIN = 56;
const ALBUM_ART_MAX = 240;
const ALBUM_ART_DEFAULT = 96;

function AlbumGrid() {
  const { playTrack, search, openTargetMenu } = useWmp();
  const albums = useAlbumGroups();
  const [artSize, setArtSize] = useState<number>(() => {
    const saved = loadUi<number>('albumArtSize', ALBUM_ART_DEFAULT);
    return typeof saved === 'number' && saved >= ALBUM_ART_MIN && saved <= ALBUM_ART_MAX ? saved : ALBUM_ART_DEFAULT;
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const artSizeRef = useRef(artSize);
  artSizeRef.current = artSize;
  // Pinch changes the tile size; WMP12 itself has a fixed 96 px grid.
  usePinchZoom(scrollRef, {
    min: ALBUM_ART_MIN,
    max: ALBUM_ART_MAX,
    value: () => artSizeRef.current,
    onChange: (v) => setArtSize(Math.round(v)),
  });
  useEffect(() => {
    saveUi('albumArtSize', artSize);
  }, [artSize]);
  const q = search.trim();
  const groups = useMemo(() => {
    const visible = q
      ? albums.filter((a) =>
          matchesSearch({ title: a.title, album: a.title, artist: a.artist, albumartist: a.artist, genre: a.genre, year: a.year }, q),
        )
      : albums;
    const m = new Map<string, AlbumGroup[]>();
    for (const a of visible) {
      const ch = a.title.trim().charAt(0).toUpperCase();
      const letter = /[A-Z]/.test(ch) ? ch : 'Other';
      const arr = m.get(letter) ?? [];
      arr.push(a);
      m.set(letter, arr);
    }
    return [...m.entries()].sort((x, y) =>
      x[0] === 'Other' ? 1 : y[0] === 'Other' ? -1 : x[0].localeCompare(y[0]),
    );
  }, [albums, q]);

  return (
    <div className="listwrap">
      <div className="album-cols-head listhead">
        <span>Album</span><span>Album artist</span><span>Genre</span><span>Release year</span>
        <span>Count</span><span>Length</span><span>Rating</span>
      </div>
      <div
        className="albumscroll"
        ref={scrollRef}
        style={{ ['--album-art' as string]: `${artSize}px` }}
      >
        {groups.map(([letter, list]) => (
          <div key={letter}>
            <div className="letter-head">{letter}</div>
            <div className="albumgrid">
              {list.map((a) => {
                const target = { kind: 'album' as const, key: a.key, name: a.title, count: a.tracks.length };
                const lp = longPress((x, y) => openTargetMenu(x, y, target));
                return (
                <div
                  key={a.key}
                  className="albumtile"
                  draggable
                  onDragStart={(e) => a.tracks[0] && e.dataTransfer.setData(DRAG_MIME, a.tracks[0].id)}
                  title={`${a.title} — double-click to play · right-click for options`}
                  onDoubleClick={() => {
                    if (lp.consume()) return;
                    a.tracks[0] && playTrack(a.tracks[0], a.tracks);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openTargetMenu(e.clientX, e.clientY, target);
                  }}
                  onTouchStart={lp.onTouchStart}
                  onTouchMove={lp.onTouchMove}
                  onTouchEnd={lp.onTouchEnd}
                  onTouchCancel={lp.onTouchCancel}
                >
                  <div className="albumart">
                    {a.art ? <img src={a.art} alt="" loading="lazy" /> : <span>♪</span>}
                  </div>
                  <div className="albumtitle ellipsis">{a.title}</div>
                  <div className="albumartist ellipsis">{a.artist}</div>
                </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Artist list (`Library > Music > Artist`). Double-click opens the artist page. */
function ArtistIndex() {
  const { tracks, setScope, search, openTargetMenu } = useWmp();
  const [artists, setArtists] = useState<{ name: string; albumCount: number; trackCount: number }[]>([]);
  useEffect(() => {
    let active = true;
    void getArtists().then((rows) => {
      if (!active) return;
      let list = rows.map((a) => ({ name: a.name, albumCount: a.albumCount, trackCount: a.trackCount }));
      if (list.length === 0 && tracks.length > 0) {
        // Fallback: rebuild the artist index from the cached tracks when the
        // IndexedDB artists store is empty.
        const m = new Map<string, { name: string; albumCount: number; trackCount: number; albums: Set<string> }>();
        for (const t of tracks) {
          const name = getItemInfo(t, A.author).trim();
          if (!name) continue;
          const lower = name.toLowerCase();
          let rec = m.get(lower);
          if (!rec) {
            rec = { name, albumCount: 0, trackCount: 0, albums: new Set() };
            m.set(lower, rec);
          }
          rec.trackCount++;
          rec.albums.add(albumKey(t));
        }
        list = [...m.values()].map(({ albums, ...rest }) => ({ ...rest, albumCount: albums.size }));
        logInfo('artist index: rebuilt from tracks (empty store)', { count: list.length });
      }
      list.sort((x, y) => x.name.localeCompare(y.name));
      logInfo('artist index loaded', { stored: rows.length, total: list.length });
      setArtists(list);
    }).catch((e) => {
      logInfo('artist index query failed', { error: e instanceof Error ? e.message : String(e) });
      console.error('[wmp] artist index query failed', e);
    });
    return () => { active = false; };
  }, [tracks]);
  const q = search.trim();
  const visible = useMemo(
    () => (q ? artists.filter((a) => matchesSearch({ title: a.name, artist: a.name }, q)) : artists),
    [artists, q],
  );
  useEffect(() => {
    if (q) logInfo('artist search', { q, artists: artists.length, visible: visible.length, sample: visible.slice(0, 5).map((a) => a.name) });
  }, [q, artists.length, visible.length]);

  const cols = useColumnWidths('artists', 3, [200, 64, 64]);
  const headRef = useRef<HTMLDivElement>(null);
  return (
    <div className="listwrap">
      <ResizableHead
        headRef={headRef}
        className="group-cols"
        widths={cols}
        cols={[{ label: 'Artist' }, { label: 'Albums', num: true }, { label: 'Tracks', num: true }]}
      />
      <VirtualList
        count={visible.length}
        rowHeight={24}
        className="listbody"
        contentMinWidth={cols.contentWidth}
        onScrollLeft={(x) => {
          if (headRef.current) headRef.current.scrollLeft = x;
        }}
        render={(i) => {
          const a = visible[i];
          const target = { kind: 'artist' as const, name: a.name, count: a.trackCount };
          const lp = longPress((x, y) => openTargetMenu(x, y, target));
          return (
            <div
              className="group-cols row"
              style={{ ...cols.gridStyle, minWidth: cols.contentWidth }}
              onDoubleClick={() => {
                if (lp.consume()) return;
                setScope({ kind: 'artist', value: a.name });
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                openTargetMenu(e.clientX, e.clientY, target);
              }}
              onTouchStart={lp.onTouchStart}
              onTouchMove={lp.onTouchMove}
              onTouchEnd={lp.onTouchEnd}
              onTouchCancel={lp.onTouchCancel}
              title="Double-click to open artist · right-click for options"
            >
              <div className="ellipsis">{a.name}</div>
              <div className="num">{a.albumCount}</div>
              <div className="num">{a.trackCount}</div>
            </div>
          );
        }}
      />
    </div>
  );
}

/** Artist page (`Library > Music > Artist > <name>`): album groups + track table (WMP12). */
function ArtistPage({ artist }: { artist: string }) {
  const { tracks, playTrack, setScope, current, search, openMenu } = useWmp();
  const [albums, setAlbums] = useState<AlbumGroup[]>([]);
  useEffect(() => {
    let active = true;
    void getAlbums().then(async (records) => {
      const groups = await Promise.all(records.map(async (a) => ({
        key: a.key, title: a.title, artist: a.artist, year: a.year, genre: a.genre, art: a.art,
        tracks: (await getTracksByAlbum(a.key)).map((t) => t.media).filter((t) => getItemInfo(t, A.author) === artist)
          .sort((x, y) => (x.indexNumber ?? 0) - (y.indexNumber ?? 0)),
      })));
      if (active) setAlbums(groups.filter((a) => a.tracks.length).sort((a, b) => (Number(a.year) || 9999) - (Number(b.year) || 9999) || a.title.localeCompare(b.title)));
    }).catch((e) => console.error('[wmp] artist page index query failed', e));
    return () => { active = false; };
  }, [tracks, artist]);

  const cols = useColumnWidths('artistTracks', 8, [36, 190, 56, 46, 120, 120, 66, 88]);
  const headRef = useRef<HTMLDivElement>(null);
  const q = search.trim();
  const visibleAlbums = q
    ? albums
        .map((al) => ({
          ...al,
          tracks: al.tracks.filter((t) => matchesMediaSearch(t, q)),
        }))
        .filter((al) => al.tracks.length)
    : albums;
  return (
    <div className="listwrap">
      <div className="scopebar">
        Artist: <b>{artist}</b>
        <button className="btn-small" onClick={() => setScope({ kind: 'all' })}>Back</button>
      </div>
      <ResizableHead
        headRef={headRef}
        className="artist-cols"
        widths={cols}
        cols={[
          { label: '#' },
          { label: 'Title' },
          { label: 'Length' },
          { label: 'Rating' },
          { label: 'Contributing artist' },
          { label: 'Composer' },
          { label: 'Size' },
          { label: 'Parental rating' },
        ]}
      />
      <div
        className="listbody simple"
        onScroll={(e) => {
          if (headRef.current) headRef.current.scrollLeft = (e.target as HTMLDivElement).scrollLeft;
        }}
      >
        {visibleAlbums.length === 0 && q && <div className="empty">No tracks match.</div>}
        {visibleAlbums.map((al) => (
          <div key={al.key}>
            <div className="artist-group">
              <div className="artist-art">{al.art ? <img src={al.art} alt="" loading="lazy" /> : <span>♪</span>}</div>
              <div className="artist-meta">
                <div className="album-link">{al.title}</div>
                <div className="dim small">{al.artist}</div>
                <div className="dim small">{al.genre || 'Unknown Genre'}</div>
                <div className="dim small">{al.year || 'Unknown Year'}</div>
              </div>
            </div>
            {al.tracks.map((t, i) => {
              const lp = longPress((x, y) => openMenu(x, y, t.id));
              return (
              <div
                key={t.id}
                className={current?.id === t.id ? 'artist-cols row playing' : 'artist-cols row'}
                style={{ ...cols.gridStyle, minWidth: cols.contentWidth }}
                draggable
                onDragStart={(e) => e.dataTransfer.setData(DRAG_MIME, t.id)}
                onDoubleClick={() => {
                  if (lp.consume()) return;
                  playTrack(t, al.tracks);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(e.clientX, e.clientY, t.id);
                }}
                onTouchStart={lp.onTouchStart}
                onTouchMove={lp.onTouchMove}
                onTouchEnd={lp.onTouchEnd}
                onTouchCancel={lp.onTouchCancel}
              >
                <div className="num">{t.indexNumber ?? i + 1}</div>
                <div className="ellipsis">{t.name}</div>
                <div>{formatDuration(t.duration)}</div>
                <div><Stars value={Number(getItemInfo(t, A.userRating)) || 0} /></div>
                <div className="ellipsis">{getItemInfo(t, A.author)}</div>
                <div className="ellipsis">{getItemInfo(t, 'Composer')}</div>
                <div>{getItemInfo(t, 'Size') ? `${(Number(getItemInfo(t, 'Size')) / 1e6).toFixed(1)} MB` : ''}</div>
                <div />
              </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function GenreList() {
  const { tracks, setScope, search, openTargetMenu } = useWmp();
  const [genres, setGenres] = useState<[string, number][]>([]);
  useEffect(() => {
    let active = true;
    void getAlbums().then(async (albums) => {
      const map = new Map<string, number>();
      const rows = await Promise.all(albums.map((a) => getTracksByAlbum(a.key)));
      for (const row of rows) for (const record of row) {
        const genre = getItemInfo(record.media, A.genre) || '(unknown genre)';
        map.set(genre, (map.get(genre) ?? 0) + 1);
      }
      if (active) setGenres([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])));
    }).catch((e) => console.error('[wmp] genre index query failed', e));
    return () => { active = false; };
  }, [tracks]);
  const cols = useColumnWidths('genres', 3, [200, 64, 64]);
  const headRef = useRef<HTMLDivElement>(null);
  const q = search.trim();
  const visible = q ? genres.filter(([name]) => matchesSearch({ title: name, genre: name }, q)) : genres;
  return (
    <div className="listwrap">
      <ResizableHead
        headRef={headRef}
        className="group-cols"
        widths={cols}
        cols={[{ label: 'Genre' }, { label: '' }, { label: 'Tracks', num: true }]}
      />
      <VirtualList
        count={visible.length}
        rowHeight={24}
        className="listbody"
        contentMinWidth={cols.contentWidth}
        onScrollLeft={(x) => {
          if (headRef.current) headRef.current.scrollLeft = x;
        }}
        render={(i) => {
          const [name, count] = visible[i];
          const target = { kind: 'genre' as const, name, count };
          const lp = longPress((x, y) => openTargetMenu(x, y, target));
          return (
            <div
              className="group-cols row"
              style={{ ...cols.gridStyle, minWidth: cols.contentWidth }}
              onDoubleClick={() => {
                if (lp.consume()) return;
                setScope({ kind: 'genre', value: name });
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                openTargetMenu(e.clientX, e.clientY, target);
              }}
              onTouchStart={lp.onTouchStart}
              onTouchMove={lp.onTouchMove}
              onTouchEnd={lp.onTouchEnd}
              onTouchCancel={lp.onTouchCancel}
              title="Double-click to open · right-click for options"
            >
              <div className="ellipsis">{name}</div>
              <div />
              <div className="num">{count}</div>
            </div>
          );
        }}
      />
    </div>
  );
}

/* ---------- playlists ---------- */

function PlaylistsView() {
  const { playlists, playlistsLoading, playlistsError, playPlaylist, session, search, openTargetMenu } = useWmp();
  const cols = useColumnWidths('playlists', 2, [260, 60]);
  const headRef = useRef<HTMLDivElement>(null);
  const q = search.trim();
  const visible = q ? playlists.filter((p) => matchesSearch({ title: p.name }, q)) : playlists;
  return (
    <div className="listwrap">
      <ResizableHead headRef={headRef} className="pl-cols" widths={cols} cols={[{ label: 'Playlist' }, { label: 'Items' }]} />
      {playlistsLoading && <div className="empty">Loading playlists…</div>}
      {!playlistsLoading && playlistsError && <div className="empty">Playlist load failed: {playlistsError}</div>}
      {!playlistsLoading && !playlistsError && playlists.length === 0 && (
        <div className="empty">
          No playlists on the server for this account{session?.username ? ` (${session.username})` : ''}.
          {session?.provider === 'jellyfin' && (
            <div className="empty-sub">Jellyfin shows each user only the playlists they own.</div>
          )}
        </div>
      )}
      <div
        className="listbody simple"
        onScroll={(e) => {
          if (headRef.current) headRef.current.scrollLeft = (e.target as HTMLDivElement).scrollLeft;
        }}
      >
        {playlists.length > 0 && visible.length === 0 && <div className="empty">No playlists match.</div>}
        {visible.map((p) => {
          const target = { kind: 'playlist' as const, key: p.id, name: p.name, count: p.itemCount ?? undefined };
          const lp = longPress((x, y) => openTargetMenu(x, y, target));
          return (
            <div
              key={p.id}
              className="pl-cols row"
              style={{ ...cols.gridStyle, minWidth: cols.contentWidth }}
              onDoubleClick={() => {
                if (lp.consume()) return;
                void playPlaylist(p.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                openTargetMenu(e.clientX, e.clientY, target);
              }}
              onTouchStart={lp.onTouchStart}
              onTouchMove={lp.onTouchMove}
              onTouchEnd={lp.onTouchEnd}
              onTouchCancel={lp.onTouchCancel}
              title="Double-click to play · right-click (or press and hold) for options"
            >
              <div className="ellipsis">{p.name}</div>
              <div>{p.itemCount ?? ''}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ---------- now playing ---------- */

function NowPlaying() {
  const { current, queue, queueIndex, playTrack, position, duration, sync, playState, openMenu } = useWmp();
  if (!current) {
    return <div className="np empty-big">Nothing is playing. Pick a song in the Library.</div>;
  }
  const pct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const syncing = (!!sync && sync.trackId === current.id) || playState === WMPPlayState.wmppsBuffering;
  const artPress = longPress((x, y) => openMenu(x, y, current.id));
  return (
    <div className="np">
      <div className="np-artcol">
        <div
          className="np-art"
          onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, current.id); }}
          onTouchStart={artPress.onTouchStart}
          onTouchMove={artPress.onTouchMove}
          onTouchEnd={artPress.onTouchEnd}
          onTouchCancel={artPress.onTouchCancel}
          title="Right-click or press and hold for options"
        >
          {current.imageUrl ? <img src={current.imageUrl} alt="" /> : <div className="np-noart">♪</div>}
          {syncing && (
            <div className="np-sync" role="status" aria-live="polite">
              <span className="spinner" />
              <span>{sync ? `Syncing ${sync.progress}%` : 'Buffering…'}</span>
            </div>
          )}
        </div>
        <div className="np-title">{current.name}</div>
        <div className="np-sub">{getItemInfo(current, A.author)}</div>
        <div className="np-sub2">
          {getItemInfo(current, A.albumTitle)} {getItemInfo(current, A.year) && `· ${getItemInfo(current, A.year)}`}
        </div>
        {Number(getItemInfo(current, A.userRating)) > 0 && (
          <div className="np-stars" title="Rating">
            <Stars value={Number(getItemInfo(current, A.userRating)) || 0} />
          </div>
        )}
        <div className="np-progress">
          <div className="np-progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="np-times">
          <span>{formatDuration(position)}</span>
          <span>{formatDuration(duration)}</span>
        </div>
      </div>
      <div className="np-wheel">
        <ClickWheel />
      </div>
      <div className="np-queue">
        <div className="np-queue-head">Now playing list ({queue.length})</div>
        <VirtualList
          count={queue.length}
          rowHeight={24}
          className="np-queue-body"
          render={(i) => {
            const t = queue[i];
            return (
              <div
                className={i === queueIndex ? 'np-qrow playing' : 'np-qrow'}
                onDoubleClick={() => playTrack(t, queue)}
                title={t.name}
              >
                <span className="np-qnum">{i + 1}</span>
                <span className="ellipsis">{t.name}</span>
                <span className="np-qlen">{formatDuration(t.duration)}</span>
              </div>
            );
          }}
        />
      </div>
    </div>
  );
}

/* ---------- right pane: playlist ("Unsaved list" in WMP12) ---------- */

function PlaylistPane() {
  const { queue, queueIndex, current, playTrack } = useWmp();
  const totalMs = useMemo(() => queue.reduce((n, t) => n + (t.duration || 0), 0), [queue]);
  const mins = Math.round(totalMs / 60000);
  return (
    <aside
      className="rightpane"
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const id = e.dataTransfer.getData(DRAG_MIME);
        if (id) queueTrackById(id);
      }}
    >
      <div className="rp-head">
        <span className="rp-title">Unsaved list</span>
        <button
          className="btn-small"
          title="Save this list as a playlist on your server"
          onClick={async () => {
            const st = useWmp.getState();
            const name = window.prompt('Save list as', 'New playlist');
            if (!name || !st.session) return;
            try {
              await createPlaylist(st.session, name, st.queue.map((t) => t.id));
              await st.loadPlaylists();
              useWmp.setState({ error: null });
            } catch (e) {
              useWmp.setState({ error: e instanceof Error ? e.message : String(e) });
            }
          }}
        >
          Save list
        </button>
        <button
          className="btn-small"
          onClick={() => useWmp.setState({ queue: [], queueIndex: -1 })}
          title="Clear the list"
        >
          Clear list
        </button>
      </div>
      {current ? (
        <div className="rp-now">
          <div className="rp-art">{current.imageUrl ? <img src={current.imageUrl} alt="" /> : <span>♪</span>}</div>
          <div className="rp-now-meta">
            <div className="ellipsis">{current.name}</div>
            <div className="ellipsis dim">{getItemInfo(current, A.author)}</div>
            <div className="ellipsis dim small">{getItemInfo(current, A.albumTitle)}</div>
          </div>
        </div>
      ) : null}
      {queue.length === 0 ? (
        <div className="rp-empty">
          Drag items here to create a playlist or
          <br />
          <b>Play favourites</b> from 'All music'.
        </div>
      ) : (
        <div className="rp-list">
          {queue.slice(0, 300).map((t, i) => (
            <div
              key={`${t.id}-${i}`}
              className={i === queueIndex ? 'rp-row playing' : 'rp-row'}
              onDoubleClick={() => playTrack(t, queue)}
              title={t.name}
            >
              <span className="rp-num">{i + 1}</span>
              <span className="ellipsis">{t.name}</span>
              <span className="rp-len">{formatDuration(t.duration)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="rp-foot">
        {queue.length} items{queue.length ? `, ${mins} minutes total` : ''}
      </div>
    </aside>
  );
}

/* ---------- transport ---------- */

function Transport() {
  const {
    current, playState, position, duration, sync, volume, muted, shuffle, loop, autoRewind,
    togglePlay, next, previous, stop, seek, setVolume, toggleMute, toggleShuffle, toggleLoop, toggleAutoRewind, requestDelete,
  } = useWmp();
  const playing = playState === WMPPlayState.wmppsPlaying;
  const syncing = (!!sync && (!current || sync.trackId === current.id)) || playState === WMPPlayState.wmppsBuffering;
  const pct = duration > 0 ? (position / duration) * 100 : 0;
  return (
    <div className="transport">
      <div className="tr-now">
        {current ? (
          <>
            <div className="tr-art">{current.imageUrl ? <img src={current.imageUrl} alt="" /> : <div className="tr-noart">♪</div>}</div>
            <div className="tr-meta">
              <div className="ellipsis">{current.name}</div>
              <div className="ellipsis dim">
                {syncing ? (sync ? `Syncing ${sync.progress}%…` : 'Buffering…') : getItemInfo(current, A.author)}
              </div>
            </div>
          </>
        ) : (
          <div className="tr-meta dim">Nothing playing</div>
        )}
      </div>

      <div className="tr-center">
        <div className="tr-buttons">
          <button className="trbtn" onClick={toggleShuffle} title="Shuffle" style={{ color: shuffle ? '#8ec7ff' : undefined }}>⤨</button>
          <button className="trbtn" onClick={previous} title="Previous">⏮</button>
          <button className="trbtn play" onClick={togglePlay} title={syncing ? 'Syncing…' : playing ? 'Pause' : 'Play'}>
            {syncing ? <span className="spinner" /> : playing ? '⏸' : '▶'}
          </button>
          <button className="trbtn" onClick={stop} title="Stop">⏹</button>
          <button className="trbtn" onClick={next} title="Next">⏭</button>
          <button className="trbtn" onClick={toggleLoop} title="Loop playlist (IWMPSettings loop)" style={{ color: loop ? '#8ec7ff' : undefined }}>🔁</button>
          <button className="trbtn" onClick={toggleAutoRewind} title="Auto rewind at end of playlist (IWMPSettings autoRewind)" style={{ color: autoRewind ? '#8ec7ff' : undefined }}>⏪</button>
        </div>
        <div className="tr-seek">
          <span className="tr-time">{formatDuration(position)}</span>
          <input
            type="range" min={0} max={1000} value={Math.round(pct * 10)}
            onChange={(e) => seek(Number(e.target.value) / 1000)}
            className="slider seek"
          />
          <span className="tr-time">{formatDuration(duration)}</span>
        </div>
      </div>

      <div className="tr-right">
        <button className="trbtn" onClick={toggleMute} title="Mute">{muted ? '🔇' : '🔊'}</button>
        <input
          type="range" min={0} max={100} value={volume}
          onChange={(e) => setVolume(Number(e.target.value))}
          className="slider vol" title={`Volume ${volume}%`}
        />
        {current && (
          <button className="trbtn danger" onClick={() => requestDelete(current.id)} title="Delete current track (from disk)">🗑</button>
        )}
      </div>
    </div>
  );
}

/* ---------- WMP12-style track context menu ---------- */

function TrackMenu() {
  const { menu, closeMenu, tracks, playTrack, rateTrack, requestDelete, sendTrackToWatch, current } = useWmp();
  if (!menu) return null;
  if (menu.target) return <TargetMenu menu={menu} />;
  if (!menu.id) return null;
  const trackId = menu.id;
  const t = tracks.find((x) => x.id === trackId) ?? (current?.id === trackId ? current : undefined);
  const stars = t ? Math.round((Number(getItemInfo(t, A.userRating)) || 0) / 20) : 0;
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 232));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 268));
  const playNext = () => {
    if (!t) return;
    const st = useWmp.getState();
    const q = [...st.queue];
    const at = st.queueIndex >= 0 ? Math.min(st.queueIndex + 1, q.length) : q.length;
    q.splice(at, 0, t);
    useWmp.setState({ queue: q });
    closeMenu();
  };
  return (
    <>
      <div
        className="menu-backdrop"
        onMouseDown={closeMenu}
        onContextMenu={(e) => { e.preventDefault(); closeMenu(); }}
      />
      <div className="ctxmenu" role="menu" style={{ left, top }}>
        <button className="ctx-item" role="menuitem" onClick={() => { if (t) playTrack(t, tracks); closeMenu(); }}>Play</button>
        <button className="ctx-item" role="menuitem" onClick={playNext}>Play next</button>
        <button className="ctx-item" role="menuitem" onClick={() => { void sendTrackToWatch(trackId); closeMenu(); }}>Send to watch</button>
        <div className="ctx-sep" />
        <div className="ctx-label">Rate</div>
        <div className="ctx-stars" role="group" aria-label="Rate this song">
          {[1, 2, 3, 4, 5].map((n) => (
            <button
              key={n}
              className={n <= stars ? 'ctx-star on' : 'ctx-star'}
              role="menuitemradio"
              aria-checked={stars === n}
              title={`${n} star${n > 1 ? 's' : ''}`}
              onClick={() => { void rateTrack(trackId, n); closeMenu(); }}
            >
              ★
            </button>
          ))}
          <button className="ctx-clear" role="menuitem" onClick={() => { void rateTrack(trackId, 0); closeMenu(); }}>Unrated</button>
        </div>
        <div className="ctx-sep" />
        <button className="ctx-item danger" role="menuitem" onClick={() => { requestDelete(trackId); closeMenu(); }}>Delete…</button>
      </div>
    </>
  );
}

/* ---------- collection context menu (playlist / album / artist / genre) ---------- */

const TARGET_LABEL: Record<string, string> = {
  playlist: 'Playlist', album: 'Album', artist: 'Artist', genre: 'Genre',
};

function TargetMenu({ menu }: { menu: MenuState }) {
  const { closeMenu, tracks, playTrack, playPlaylist, sendTargetToWatch, setScope } = useWmp();
  const target = menu.target!;
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 232));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 200));

  const play = () => {
    closeMenu();
    if (target.kind === 'playlist') { void playPlaylist(target.key); return; }
    if (target.kind === 'album') {
      void getTracksByAlbum(target.key).then((rows) => {
        const list = rows.map((r) => r.media).sort((x, y) => (x.indexNumber ?? 0) - (y.indexNumber ?? 0));
        if (list[0]) playTrack(list[0], list);
      });
      return;
    }
    const list = target.kind === 'artist'
      ? tracks.filter((t) => getItemInfo(t, A.author) === target.name)
      : tracks.filter((t) => (getItemInfo(t, A.genre) || '(unknown genre)') === target.name);
    if (list[0]) playTrack(list[0], list);
  };
  return (
    <>
      <div
        className="menu-backdrop"
        onMouseDown={closeMenu}
        onContextMenu={(e) => { e.preventDefault(); closeMenu(); }}
      />
      <div className="ctxmenu" role="menu" style={{ left, top }}>
        <div className="ctx-label">
          {TARGET_LABEL[target.kind]}{target.count !== undefined ? ` · ${target.count}` : ''}
        </div>
        <div className="ctx-title" title={target.name}>{target.name}</div>
        <div className="ctx-sep" />
        <button className="ctx-item" role="menuitem" onClick={play}>Play</button>
        {(target.kind === 'artist' || target.kind === 'genre') && (
          <button
            className="ctx-item"
            role="menuitem"
            onClick={() => { setScope(target.kind === 'artist' ? { kind: 'artist', value: target.name } : { kind: 'genre', value: target.name }); closeMenu(); }}
          >
            Open
          </button>
        )}
        <button
          className="ctx-item"
          role="menuitem"
          onClick={() => { void sendTargetToWatch(target); closeMenu(); }}
        >
          Copy to watch
        </button>
      </div>
    </>
  );
}

/** Blue status bar for a multi-track "Copy to watch" run. */
function WatchSendBar() {
  const { watchSend } = useWmp();
  if (!watchSend) return null;
  const { label, done, total, failed } = watchSend;
  const finished = done >= total;
  return (
    <div className="watchbar">
      <span>
        {finished
          ? failed
            ? `Copied ${total - failed} of ${total} tracks from “${label}” to the watch (${failed} failed).`
            : `Copied ${total} track${total === 1 ? '' : 's'} from “${label}” to the watch.`
          : `Copying “${label}” to the watch… ${done}/${total}`}
      </span>
    </div>
  );
}

/* ---------- delete confirm + errors ---------- */

function DeleteDialog() {
  const { pendingDelete, tracks, requestDelete, deleteTrack } = useWmp();
  if (!pendingDelete) return null;
  const t = tracks.find((x) => x.id === pendingDelete);
  return (
    <div className="modal-bg" onClick={() => requestDelete(null)}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">Delete from disk?</div>
        <div className="modal-body">
          <b>{t?.name ?? pendingDelete}</b>
          <div className="dim">{t?.path}</div>
          <div className="warn">This deletes the file on the server. It cannot be undone from this app.</div>
        </div>
        <div className="modal-actions">
          <button className="btn-small" onClick={() => requestDelete(null)}>Cancel</button>
          <button className="btn-primary" onClick={() => void deleteTrack(pendingDelete)}>Delete</button>
        </div>
      </div>
    </div>
  );
}

function ErrorBar() {
  const { error, stop } = useWmp();
  const [dismissed, setDismissed] = useState('');
  useEffect(() => {
    if (error) setDismissed('');
  }, [error]);
  if (!error || dismissed === error) return null;
  return (
    <div className="errorbar">
      <span>{error}</span>
      <button onClick={() => setDismissed(error)}>✕</button>
      <button onClick={() => { setDismissed(error); void stop(); }} className="hide">ignore</button>
    </div>
  );
}

/* ---------- app ---------- */

export default function App() {
  const { session, restore, view, loading, tracks, scope, login } = useWmp();
  const didAutoLogin = useRef(false);

  useEffect(() => {
    initAudioEvents();
    restore();
    if ('storage' in navigator && 'persist' in navigator.storage) {
      void navigator.storage.persist().then((persisted) => {
        console.info(`[wmp] IndexedDB persistence ${persisted ? 'granted' : 'not granted'}`);
      }).catch((e) => console.info('[wmp] IndexedDB persistence request failed', e));
    }
  }, [restore]);

  // Deep links: replay12://jog?room=CODE opens the app and joins the Jog room.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let handle: { remove: () => void } | null = null;
    const onUrl = (url: string) => {
      const m = /room=([A-Z0-9]{4,8})/i.exec(url) || /replay12:\/\/jog\/?([A-Z0-9]{4,8})/i.exec(url);
      if (m) {
        const room = m[1].toUpperCase();
        logInfo('deep link jog room', { room });
        window.dispatchEvent(new CustomEvent('replay12:jog', { detail: { room } }));
      }
    };
    void CapApp.addListener('appUrlOpen', (ev) => onUrl(ev.url)).then((h) => {
      handle = h;
    });
    void CapApp.getLaunchUrl()
      .then((lu) => {
        if (lu?.url) onUrl(lu.url);
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      try {
        handle?.remove();
      } catch {
        /* ignore */
      }
    };
  }, []);

  // Dev convenience only: .env.local supplies VITE_WMP_DEV_* (gitignored, never shipped).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    if (didAutoLogin.current || session) return;
    const devUser = import.meta.env.VITE_WMP_DEV_USER as string | undefined;
    const devPass = import.meta.env.VITE_WMP_DEV_PASS as string | undefined;
    const devServer = (import.meta.env.VITE_WMP_DEV_SERVER as string | undefined) || '';
    if (devUser && devPass) {
      didAutoLogin.current = true;
      void login(devServer, devUser, devPass);
    }
  }, [session, login]);

  useEffect(() => {
    // after restoring a session on reload, fetch library if not loaded
    if (session && tracks.length === 0 && !loading) {
      void useWmp.getState().loadLibrary();
    }
  }, [session]);

  // Status bar text colour follows the chrome behind the notch: dark text over
  // the light library title bar, light text over the dark Now Playing screen.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const dark = view === 'nowplaying';
    void StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light }).catch(() => {});
  }, [view]);

  // Keyboard-aware phone layout: body.kbd-open hides sidebar/transport/title-bar
  // clutter (see styles.css) so the list or dialog gets the space above the
  // keyboard. Native keyboard events drive it on device; focusin/focusout cover web.
  useEffect(() => {
    const open = () => document.body.classList.add('kbd-open');
    const close = () => document.body.classList.remove('kbd-open');
    const handles: { remove: () => void }[] = [];
    if (Capacitor.isNativePlatform()) {
      void Keyboard.addListener('keyboardWillShow', open).then((h) => handles.push(h));
      void Keyboard.addListener('keyboardWillHide', close).then((h) => handles.push(h));
    }
    const onFocus = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) open();
    };
    const onBlur = () => close();
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onBlur);
    return () => {
      for (const h of handles) {
        try {
          h.remove();
        } catch {
          /* ignore */
        }
      }
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onBlur);
      close();
    };
  }, []);

  // Deep links: replay12://jog?room=CODE (custom scheme) or https://sync.tekonline.com.au/jog?room=CODE
  // (web page redirects to the custom scheme). Joins the Jog room and closes the connect dialog.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const handleUrl = (url?: string | null) => {
      if (!url) return;
      let room: string | null = null;
      try {
        const u = new URL(url);
        room = u.searchParams.get('room');
      } catch {
        /* fall through to regex */
      }
      if (!room) {
        const m = /[?&]room=([A-Z0-9]{4,8})/i.exec(url);
        if (m) room = m[1];
      }
      if (!room) return;
      const st = useWmp.getState();
      st.closeConnect();
      void joinJog(room.toUpperCase(), st.session?.username || 'Listener');
    };
    void CapApp.getLaunchUrl()
      .then((r) => handleUrl(r?.url))
      .catch(() => {});
    const sub = CapApp.addListener('appUrlOpen', (ev) => handleUrl(ev.url));
    return () => {
      void sub.then((h) => h.remove()).catch(() => {});
    };
  }, []);

  // Near-realtime fallback for Plex and dropped WebSockets: check the cache age
  // every minute while the app is visible, and immediately on returning to foreground.
  useEffect(() => {
    if (!session) return;
    const tick = () => {
      if (document.visibilityState === 'visible') void useWmp.getState().refreshIfStale();
    };
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, [session]);

  const side: 'library' | 'nowplaying' = view === 'nowplaying' ? 'nowplaying' : 'library';
  return (
    <div className="app">
      <TitleBar side={side} />
      <ErrorBar />
      <WatchSendBar />
      {side === 'library' ? (
        <div className="main">
          <Sidebar />
          <div className="content">
            {scope.kind !== 'all' && view === 'songs' && (
              <div className="scopebar">
                {scope.kind}: <b>{scope.value}</b>
                <button className="btn-small" onClick={() => useWmp.getState().setView('songs')}>Clear</button>
              </div>
            )}
            {view === 'songs' && <SongsView />}
            {view === 'artists' && (scope.kind === 'artist' && scope.value ? <ArtistPage artist={scope.value} /> : <ArtistIndex />)}
            {view === 'albums' && <AlbumGrid />}
            {view === 'genres' && <GenreList />}
            {view === 'playlists' && <PlaylistsView />}
          </div>
          <PlaylistPane />
        </div>
      ) : (
        <NowPlaying />
      )}
      <Transport />
      <DeleteDialog />
      <TrackMenu />
      <ConnectDialog />
    </div>
  );
}
