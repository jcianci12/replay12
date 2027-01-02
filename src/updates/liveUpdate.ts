/**
 * Over-the-air web-bundle updates for development builds.
 *
 * Uses @capgo/capacitor-updater in manual mode against our own tiny bundle
 * endpoint (served by tools/log-sink.py over Tailscale). The manifest is:
 *   { "version": "1.0.3", "url": "http://.../bundle/bundle-1.0.3.zip", "checksum": "<sha256 hex>" }
 *
 * Flow: fetch manifest (no-store) -> compare with the running bundle version ->
 * download + verify checksum -> `next()` so the new bundle activates on the
 * next launch/backgrounding. The running session is never interrupted while
 * music is playing.
 */
import { Capacitor } from '@capacitor/core';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { logInfo, logWarn } from '../logging/logger';
import { useWmp } from '../wmp/player';
import { getJogState } from '../jog/jogController';
import { WMPPlayState } from '../wmp/model';

const MANIFEST_URL = (import.meta.env.VITE_LIVE_UPDATE_URL as string | undefined) || '';
const CHECK_INTERVAL_MS = 5 * 60_000;

interface Manifest {
  version: string;
  url: string;
  checksum?: string;
  notes?: string;
}

let checking = false;
let started = false;

/**
 * A bundle that has been downloaded but NOT staged yet.
 *
 * Staging (CapacitorUpdater.next) makes the plugin swap the web bundle when the
 * app goes to the background, which reloads the WebView and stops playback. So a
 * staged update must never be armed while music is playing (or a Jog room is
 * open): download now, arm it as soon as playback is idle.
 */
let pendingBundleId: string | null = null;

function musicActive(): boolean {
  const st = useWmp.getState();
  if (getJogState().active) return true;
  return (
    !!st.current &&
    (st.playState === WMPPlayState.wmppsPlaying || st.playState === WMPPlayState.wmppsBuffering)
  );
}

/** Arms the downloaded bundle once nothing is playing. Returns true if it was armed. */
function stageIfIdle(): boolean {
  if (!pendingBundleId || musicActive()) return false;
  const id = pendingBundleId;
  pendingBundleId = null;
  void CapacitorUpdater.next({ id })
    .then(() => logInfo('live updates: staged for next launch', { id, deferred: true }))
    .catch((e) => logWarn('live updates: stage failed', { error: e instanceof Error ? e.message : String(e) }));
  return true;
}

export async function checkForUpdate(): Promise<void> {
  if (!Capacitor.isNativePlatform() || !MANIFEST_URL || checking) return;
  checking = true;
  try {
    const current = await CapacitorUpdater.current();
    const currentVersion = current.bundle?.version ?? 'unknown';
    const res = await fetch(`${MANIFEST_URL}${MANIFEST_URL.includes('?') ? '&' : '?'}t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
    const manifest = (await res.json()) as Manifest;
    if (!manifest?.version || !manifest?.url) throw new Error('manifest missing version/url');
    if (manifest.version === currentVersion) {
      logInfo('live updates: up to date', { version: currentVersion });
      return;
    }
    logInfo('live updates: update available', { current: currentVersion, next: manifest.version, url: manifest.url });
    const bundle = await CapacitorUpdater.download({
      url: manifest.url,
      version: manifest.version,
      checksum: manifest.checksum,
    });
    logInfo('live updates: downloaded', { id: bundle.id, version: bundle.version, checksum: bundle.checksum });
    pendingBundleId = bundle.id;
    if (stageIfIdle()) {
      logInfo('live updates: staged for next launch', { id: bundle.id, version: bundle.version, notes: manifest.notes });
    } else {
      logInfo('live updates: downloaded, holding until playback stops', {
        id: bundle.id,
        version: bundle.version,
      });
    }
  } catch (e) {
    logWarn('live updates: check failed', { error: e instanceof Error ? e.message : String(e) });
  } finally {
    checking = false;
  }
}

export async function initLiveUpdates(): Promise<void> {
  if (!Capacitor.isNativePlatform() || started) return;
  started = true;
  try {
    const ready = await CapacitorUpdater.notifyAppReady();
    logInfo('live updates: app ready', { ready });
  } catch (e) {
    logWarn('live updates: notifyAppReady failed', { error: e instanceof Error ? e.message : String(e) });
  }
  try {
    const cur = await CapacitorUpdater.current();
    logInfo('live updates: running bundle', { id: cur.bundle?.id, version: cur.bundle?.version, builtin: cur.native });
  } catch (e) {
    logWarn('live updates: current() failed', { error: e instanceof Error ? e.message : String(e) });
  }
  if (!MANIFEST_URL) {
    logInfo('live updates: disabled (no VITE_LIVE_UPDATE_URL)', {});
    return;
  }
  // Check on launch, when returning to foreground, and every 5 minutes while visible.
  void checkForUpdate();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkForUpdate();
  });
  window.setInterval(() => {
    if (document.visibilityState === 'visible') void checkForUpdate();
  }, CHECK_INTERVAL_MS);
  // Arm a held bundle as soon as music stops (pause/stop/end of queue) or when the
  // app is hidden while idle.
  let stageTimer: number | null = null;
  useWmp.subscribe(() => {
    if (!pendingBundleId || stageTimer !== null) return;
    stageTimer = window.setTimeout(() => {
      stageTimer = null;
      stageIfIdle();
    }, 800);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stageIfIdle();
  });
}
