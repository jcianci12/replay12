/**
 * Remote-readable app logging.
 *
 * Entries go to the console and to a ring buffer. Batches are POSTed as JSON
 * to an optional log sink configured at build time (`VITE_LOG_ENDPOINT`) or
 * at runtime (`localStorage['replay12.logEndpoint']`). With no endpoint set the
 * app logs to the console only. Tokens and API keys are stripped from URLs
 * before they are logged.
 */

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  t: number;
  level: LogLevel;
  msg: string;
  data?: Record<string, unknown>;
}

const ENDPOINT_STORAGE_KEY = 'replay12.logEndpoint';
const MAX_BUFFER = 400;
const FLUSH_MS = 4000;

const buffer: LogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let context: Record<string, unknown> = {};

function endpoint(): string | null {
  try {
    const custom = localStorage.getItem(ENDPOINT_STORAGE_KEY);
    if (custom) return custom;
  } catch {
    /* ignore */
  }
  const env = import.meta.env.VITE_LOG_ENDPOINT as string | undefined;
  return env || '';
}

function deviceId(): string {
  try {
    let id = localStorage.getItem('replay12.deviceId');
    if (!id) {
      id = 'replay12-' + Math.random().toString(36).slice(2, 12);
      localStorage.setItem('replay12.deviceId', id);
    }
    return id;
  } catch {
    return 'unknown';
  }
}

/** Removes secrets from a URL before logging (api_key, X-Plex-Token, token, ...). */
export function sanitizeUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of Array.from(u.searchParams.keys())) {
      if (/token|api_key|password|pw|key/i.test(k)) u.searchParams.set(k, '***');
    }
    return u.toString();
  } catch {
    return url.replace(/([?&](?:api_key|X-Plex-Token|token|pw|password)=)[^&]*/gi, '$1***');
  }
}

function truncate(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 500 ? value.slice(0, 500) + '…' : value;
  if (value == null || typeof value !== 'object') return value;
  if (depth > 3) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => truncate(v, depth + 1));
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (n++ >= 30) break;
    if (/token|password|passwd|secret/i.test(k)) {
      out[k] = '***';
    } else {
      out[k] = truncate(v, depth + 1);
    }
  }
  return out;
}

function push(level: LogLevel, msg: string, data?: Record<string, unknown>): void {
  const entry: LogEntry = { t: Date.now(), level, msg };
  if (data) entry.data = truncate(data) as Record<string, unknown>;
  buffer.push(entry);
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
  const line = `[replay12:${level}] ${msg}`;
  if (level === 'error') console.error(line, entry.data ?? '');
  else if (level === 'warn') console.warn(line, entry.data ?? '');
  else console.info(line, entry.data ?? '');
  if (level === 'error') void flushLogs();
  else scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushLogs();
  }, FLUSH_MS);
}

export interface LogBatch {
  deviceId: string;
  appVersion: string;
  platform: string;
  userAgent: string;
  context: Record<string, unknown>;
  entries: LogEntry[];
}

export async function flushLogs(): Promise<void> {
  if (flushing || buffer.length === 0) return;
  const url = endpoint();
  if (!url) return;
  flushing = true;
  const batch: LogBatch = {
    deviceId: deviceId(),
    appVersion: '0.2.2',
    platform: platformName(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    context,
    entries: buffer.splice(0, 60),
  };
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
      keepalive: true,
    });
  } catch {
    // Sink unreachable (off Tailscale, server down): drop the batch quietly.
  } finally {
    flushing = false;
    if (buffer.length > 0) scheduleFlush();
  }
}

function platformName(): string {
  try {
    // Capacitor injects window.Capacitor with getPlatform().
    const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
    return cap?.getPlatform?.() || 'web';
  } catch {
    return 'web';
  }
}

export function setLogContext(data: Record<string, unknown>): void {
  context = { ...data };
}

export function logInfo(msg: string, data?: Record<string, unknown>): void {
  push('info', msg, data);
}
export function logWarn(msg: string, data?: Record<string, unknown>): void {
  push('warn', msg, data);
}
export function logError(msg: string, data?: Record<string, unknown>): void {
  push('error', msg, data);
}

/** Logs an HTTP request outcome with a sanitised URL. */
export function logHttp(method: string, url: string, status: number, ms: number, note?: string): void {
  const level: LogLevel = status === 0 || status >= 400 ? 'warn' : 'info';
  push(level, `http ${method} ${status} ${Math.round(ms)}ms`, { url: sanitizeUrl(url), note });
}

/** Recent entries, newest last (for an in-app diagnostics view if needed). */
export function recentLogs(): LogEntry[] {
  return [...buffer];
}

let installed = false;

/** Installs global error handlers and lifecycle flush hooks once. */
export function installLogging(): void {
  if (installed) return;
  installed = true;
  window.addEventListener('error', (ev) => {
    push('error', 'window.error', {
      message: ev.message,
      source: ev.filename ? `${ev.filename}:${ev.lineno}:${ev.colno}` : undefined,
      stack: ev.error instanceof Error ? ev.error.stack : undefined,
    });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    push('error', 'unhandledrejection', {
      reason: r instanceof Error ? `${r.name}: ${r.message}` : String(r),
      stack: r instanceof Error ? r.stack : undefined,
    });
  });
  document.addEventListener('visibilitychange', () => {
    push('info', 'visibility', { state: document.visibilityState });
    if (document.visibilityState === 'hidden') void flushLogs();
  });
  window.addEventListener('pagehide', () => void flushLogs());
  push('info', 'app boot', { href: location.href, platform: platformName(), ua: navigator.userAgent });
}
