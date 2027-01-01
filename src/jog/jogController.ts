/**
 * "Jog" — listen together. A tiny HTTP relay (tools/log-sink.py /jog/*) holds a
 * room with one shared playback state (versioned). Every member long-polls the
 * room; whichever member presses play/pause/seek/next broadcasts the new state
 * and everyone else applies it. No host, first press wins.
 */
import { logInfo, logWarn } from '../logging/logger';
import { smoothOffset } from './syncMath';
import { WmpMedia } from '../wmp/model';

export interface JogMeta {
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
}

export interface JogAction {
  action: 'play' | 'pause' | 'seek' | 'stop' | 'track' | 'next' | 'prev' | 'loading';
  trackId: string;
  /** Playback position in ms at serverTime. */
  position: number;
  playing: boolean;
  /** Track metadata relayed by the peer that started the track. */
  meta?: JogMeta | null;
  hasArt?: boolean;
  /** Seconds since epoch (server clock). */
  serverTime: number;
  version: number;
  peerId?: string;
}

export interface JogClientState {
  active: boolean;
  busy: boolean;
  room: string;
  peerId: string;
  peers: number;
  error: string | null;
}

export interface JogCallbacks {
  /** Apply remote playback state; called with the latest room state on every poll. */
  applyRemote: (state: JogAction) => void;
  /** Snapshot of local playback used when broadcasting an action. */
  getActionBase: () => { trackId: string; position: number; playing: boolean };
}

const JOG_BASE = ((import.meta.env.VITE_JOG_ENDPOINT as string | undefined) || '').replace(/\/+$/, '');

let callbacks: JogCallbacks | null = null;
const listeners = new Set<(s: JogClientState) => void>();
let state: JogClientState = { active: false, busy: false, room: '', peerId: '', peers: 0, error: null };
let pollGeneration = 0;
let since = 0;
let peerSecret = '';
/** Room code with a /join request in flight (blocks duplicate joins). */
let joiningRoom = '';
/** Smoothed relay clock offset in ms: localNow - relayNow. */
let clockOffsetMs: number | null = null;

/** Records a relay serverTime (seconds) sample using the local clock. */
function noteServerTime(serverTime: unknown): void {
  if (typeof serverTime !== 'number' || !isFinite(serverTime) || serverTime <= 0) return;
  clockOffsetMs = smoothOffset(clockOffsetMs, Date.now() - serverTime * 1000);
}

/**
 * Relay clock in ms since epoch, estimated from serverTime samples. Playback
 * position maths must use this, not Date.now(): a device/relay clock skew of a
 * few seconds otherwise shows up as drift on every remote seek.
 */
/** Version of the room state this client has seen (bumped on every broadcast). */
export function jogRoomVersion(): number {
  return since;
}

export function jogRelayNow(): number {
  return clockOffsetMs === null ? Date.now() : Date.now() - clockOffsetMs;
}


export function jogAudioUrl(room: string, trackId: string): string {
  return `${JOG_BASE}/audio/${encodeURIComponent(room)}/${encodeURIComponent(trackId)}`;
}

export function jogArtUrl(room: string, trackId: string): string {
  return `${JOG_BASE}/art/${encodeURIComponent(room)}/${encodeURIComponent(trackId)}`;
}

/**
 * Uploads the current track (and cover art) to the relay's transient memory
 * buffer so listeners can stream it without access to the library server.
 * The relay drops the buffer on the next track/stop/room close.
 */
export async function publishTrackToRelay(media: WmpMedia): Promise<boolean> {
  if (!state.active || !JOG_BASE || !media.sourceUrl) return false;
  const room = state.room;
  try {
    const srcRes = await fetch(media.sourceUrl);
    if (!srcRes.ok) throw new Error(`source HTTP ${srcRes.status}`);
    const audioBlob = await srcRes.blob();
    const up = await fetch(jogAudioUrl(room, media.id), {
      method: 'POST',
      headers: {
        'Content-Type': audioBlob.type || 'audio/mpeg',
        'X-Jog-Peer': state.peerId,
        'X-Jog-Secret': peerSecret,
      },
      body: audioBlob,
    });
    if (!up.ok) throw new Error(`audio upload HTTP ${up.status}`);
    logInfo('jog: audio relayed', { trackId: media.id, bytes: audioBlob.size, type: audioBlob.type });
    if (media.imageUrl) {
      try {
        const artRes = await fetch(media.imageUrl);
        if (artRes.ok) {
          const artBlob = await artRes.blob();
          const artUp = await fetch(jogArtUrl(room, media.id), {
            method: 'POST',
            headers: {
              'Content-Type': artBlob.type || 'image/jpeg',
              'X-Jog-Peer': state.peerId,
              'X-Jog-Secret': peerSecret,
            },
            body: artBlob,
          });
          if (artUp.ok) logInfo('jog: art relayed', { trackId: media.id, bytes: artBlob.size });
        }
      } catch (e) {
        logWarn('jog: art relay failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
    return true;
  } catch (e) {
    logWarn('jog: audio relay failed', { error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

function emit(next: Partial<JogClientState>): void {
  state = { ...state, ...next };
  for (const fn of listeners) fn(state);
}

export function getJogState(): JogClientState {
  return state;
}

export function subscribeJog(fn: (s: JogClientState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

export function jogConfigured(): boolean {
  return !!JOG_BASE;
}

export function initJog(cb: JogCallbacks): void {
  callbacks = cb;
  if (!JOG_BASE) logInfo('jog: relay not configured (VITE_JOG_ENDPOINT unset)', {});
  else logInfo('jog: controller ready', { base: JOG_BASE });
}

async function postJson(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${JOG_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(json?.error || `relay HTTP ${res.status}`);
  noteServerTime(json?.serverTime);
  return json;
}

export async function startJog(name: string): Promise<void> {
  if (!JOG_BASE) {
    emit({ error: 'Jog relay not configured in this build.' });
    return;
  }
  emit({ busy: true, error: null });
  try {
    const r = await postJson('/create', { name });
    since = r.version ?? 0;
    peerSecret = r.secret || '';
    emit({ active: true, busy: false, room: r.room, peerId: r.peerId, peers: r.peers ?? 1, error: null });
    logInfo('jog: room created', { room: r.room, peers: r.peers });
    startPolling();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logWarn('jog: create failed', { error: msg });
    emit({ busy: false, error: msg });
  }
}

export async function joinJog(roomCode: string, name: string): Promise<void> {
  if (!JOG_BASE) {
    emit({ error: 'Jog relay not configured in this build.' });
    return;
  }
  const code = roomCode.trim().toUpperCase();
  if (!code) {
    emit({ error: 'Enter a room code.' });
    return;
  }
  // A cold start from a QR link delivers the URL twice (appUrlOpen + getLaunchUrl)
  // and the Join button can be tapped twice: never join the same room twice.
  if (state.active && state.room === code) return;
  if (joiningRoom === code) return;
  joiningRoom = code;
  emit({ busy: true, error: null });
  try {
    const r = await postJson('/join', { room: code, name });
    since = 0; // let the first poll deliver the latest room state
    peerSecret = r.secret || '';
    emit({ active: true, busy: false, room: r.room, peerId: r.peerId, peers: r.peers ?? 1, error: null });
    logInfo('jog: joined room', { room: r.room, peers: r.peers });
    startPolling();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logWarn('jog: join failed', { error: msg, room: code });
    emit({ busy: false, error: msg.includes('404') || /not found/i.test(msg) ? 'Room not found. Check the code.' : msg });
  } finally {
    if (joiningRoom === code) joiningRoom = '';
  }
}

export async function leaveJog(): Promise<void> {
  const room = state.room;
  const peerId = state.peerId;
  pollGeneration++;
  emit({ active: false, busy: false, room: '', peerId: '', peers: 0, error: null });
  if (JOG_BASE && room && peerId) {
    try {
      await postJson('/leave', { room, peerId, secret: peerSecret });
    } catch {
      /* best effort */
    }
    logInfo('jog: left room', { room });
  }
}

/** Broadcast a local playback action (play/pause/seek/stop/track). */
export async function broadcastJog(
  action: JogAction['action'],
  overrides?: Partial<Pick<JogAction, 'trackId' | 'position' | 'playing'>> & { meta?: JogMeta },
): Promise<void> {
  if (!state.active || !JOG_BASE) return;
  const base = callbacks?.getActionBase() ?? { trackId: '', position: 0, playing: false };
  const body = {
    room: state.room,
    peerId: state.peerId,
    secret: peerSecret,
    action,
    trackId: overrides?.trackId ?? base.trackId,
    position: Math.max(0, Math.round(overrides?.position ?? base.position)),
    playing: overrides?.playing ?? base.playing,
    meta: overrides?.meta ?? null,
  };
  try {
    const r = await postJson('/action', body);
    // Our own action is now the room state: bump local since so polling skips echo.
    if (typeof r.version === 'number') since = Math.max(since, r.version);
    if (typeof r.peers === 'number') emit({ peers: r.peers });
    logInfo('jog: action sent', { action: body.action, trackId: body.trackId, position: body.position, playing: body.playing });
  } catch (e) {
    logWarn('jog: action failed', { error: e instanceof Error ? e.message : String(e) });
  }
}

function startPolling(): void {
  const gen = ++pollGeneration;
  void (async () => {
    let failures = 0;
    while (gen === pollGeneration && state.active) {
      try {
        const res = await fetch(
          `${JOG_BASE}/state?room=${encodeURIComponent(state.room)}&peer=${encodeURIComponent(state.peerId)}&since=${since}&wait=20`,
          { cache: 'no-store' },
        );
        if (gen !== pollGeneration) return;
        if (res.status === 404) {
          emit({ active: false, error: 'The room was closed.', room: '', peerId: '', peers: 0 });
          logWarn('jog: room closed', {});
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        failures = 0;
        const data = await res.json();
        if (gen !== pollGeneration) return;
        noteServerTime(data.serverTime);
        if (typeof data.peers === 'number') emit({ peers: data.peers });
        if (typeof data.version === 'number' && data.version > since) {
          since = data.version;
          const st = data.state as JogAction | null;
          if (st && st.peerId !== state.peerId) {
            logInfo('jog: remote action', { action: st.action, trackId: st.trackId, position: st.position, playing: st.playing, version: st.version });
            callbacks?.applyRemote(st);
          }
        } else if (data.state) {
          // Poll timeout tick: use the latest state for drift correction.
          const st = data.state as JogAction;
          if (st.peerId !== state.peerId) callbacks?.applyRemote(st);
        }
      } catch (e) {
        failures++;
        if (gen !== pollGeneration || !state.active) return;
        if (failures >= 3) logWarn('jog: poll failing', { error: e instanceof Error ? e.message : String(e), failures });
        await new Promise((r) => setTimeout(r, Math.min(5000, 500 * failures)));
      }
    }
  })();
}
