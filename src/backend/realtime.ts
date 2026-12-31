/**
 * Jellyfin realtime library-change subscription over the server WebSocket
 * (`/socket?api_key=...`). When the server reports LibraryChanged, the
 * callback fires (debounced) so the app can refresh its device cache without
 * waiting for the polling interval. Plex has no equivalent here; polling in
 * the player store covers it.
 */
import { logInfo, logWarn } from '../logging/logger';
import { Session } from './types';

type ChangeHandler = () => void;

let ws: WebSocket | null = null;
let current: Session | null = null;
let onChange: ChangeHandler | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let attempts = 0;

function clearTimers(): void {
  if (pingTimer) clearInterval(pingTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (debounceTimer) clearTimeout(debounceTimer);
  pingTimer = null;
  reconnectTimer = null;
  debounceTimer = null;
}

function scheduleReconnect(): void {
  if (!current || reconnectTimer) return;
  const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(attempts, 4)));
  attempts++;
  logInfo('realtime reconnect scheduled', { ms: delay, attempts });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect(): void {
  if (!current) return;
  const base = current.server.replace(/^http/i, 'ws');
  const deviceId = (() => {
    try {
      return localStorage.getItem('replay12.realtimeDevice') || (() => {
        const id = 'replay12-' + Math.random().toString(36).slice(2, 10);
        localStorage.setItem('replay12.realtimeDevice', id);
        return id;
      })();
    } catch {
      return 'replay12';
    }
  })();
  const url = `${base}/socket?api_key=${encodeURIComponent(current.token)}&deviceId=${encodeURIComponent(deviceId)}`;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    logWarn('realtime ws construct failed', { error: e instanceof Error ? e.message : String(e) });
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    attempts = 0;
    logInfo('realtime ws connected', { server: current?.server });
    const sendPing = () => {
      try {
        ws?.send(JSON.stringify({ MessageType: 'KeepAlive' }));
      } catch {
        /* ignore */
      }
    };
    sendPing();
    pingTimer = setInterval(sendPing, 25000);
  };
  ws.onmessage = (ev) => {
    let msg: { MessageType?: string; Data?: Record<string, unknown> } | null = null;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
    } catch {
      return;
    }
    if (!msg) return;
    const type = msg.MessageType;
    if (!type || type === 'KeepAlive' || type === 'ForceKeepAlive') return;
    if (type === 'LibraryChanged') {
      const d = msg.Data ?? {};
      logInfo('realtime LibraryChanged', {
        added: Array.isArray(d.ItemsAdded) ? d.ItemsAdded.length : undefined,
        updated: Array.isArray(d.ItemsUpdated) ? d.ItemsUpdated.length : undefined,
        removed: Array.isArray(d.ItemsRemoved) ? d.ItemsRemoved.length : undefined,
        foldersAdded: Array.isArray(d.FoldersAddedTo) ? d.FoldersAddedTo.length : undefined,
      });
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        onChange?.();
      }, 1500);
    } else if (type === 'UserDataChanged' || type === 'PlaylistChanged') {
      logInfo('realtime event', { type });
      if (type === 'PlaylistChanged') {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          onChange?.();
        }, 1500);
      }
    }
  };
  ws.onerror = () => {
    logWarn('realtime ws error', { server: current?.server });
  };
  ws.onclose = (ev) => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    ws = null;
    if (current) {
      logWarn('realtime ws closed', { code: ev.code, attempts });
      scheduleReconnect();
    }
  };
}

export function startRealtime(session: Session, onLibraryChanged: ChangeHandler): void {
  stopRealtime();
  if (session.provider !== 'jellyfin') return;
  current = session;
  onChange = onLibraryChanged;
  attempts = 0;
  connect();
}

export function stopRealtime(): void {
  current = null;
  onChange = null;
  clearTimers();
  attempts = 0;
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close();
    } catch {
      /* ignore */
    }
  }
}
