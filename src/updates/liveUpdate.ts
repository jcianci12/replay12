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
 * Updates are applied ONLY during app startup.
 *
 * Capgo swaps to a staged bundle when the app goes to the background, which
 * reloads the WebView and stops playback (seen in the 2027-01-02 logs: hidden at
 * 07:20:03, app boot with the new bundle at 07:20:08). So we never arm a bundle
 * in a running session: check -> download -> next() -> reload() happens once at
 * launch, before there is anything playing.
 */
function musicActive(): boolean {
  const st = useWmp.getState();
  if (getJogState().active) return true;
  return (
    !!st.current &&
    (st.playState === WMPPlayState.wmppsPlaying || st.playState === WMPPlayState.wmppsBuffering)
  );
}

export async function checkForUpdate(applyNow = false): Promise<void> {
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
    logInfo('live updates: update available', { current: currentVersion, next: manifest.version, url: manifest.url, applyNow });
    const bundle = await CapacitorUpdater.download({
      url: manifest.url,
      version: manifest.version,
      checksum: manifest.checksum,
    });
    logInfo('live updates: downloaded', { id: bundle.id, version: bundle.version, checksum: bundle.checksum });
    if (!applyNow || musicActive()) {
      // Never arm a bundle mid-session: it would be applied on backgrounding and
      // stop the music. The next cold start will download and apply it instead.
      logInfo('live updates: downloaded, not staged (applies at next launch)', { version: bundle.version });
      return;
    }
    await CapacitorUpdater.next({ id: bundle.id });
    logInfo('live updates: applied at startup, reloading', { id: bundle.id, version: bundle.version, notes: manifest.notes });
    await CapacitorUpdater.reload();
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
  // Startup only. No periodic / visibility checks: a staged bundle would be
  // swapped in when the app goes to the background and stop playback.
  await checkForUpdate(true);
}
