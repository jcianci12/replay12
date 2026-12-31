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
    await CapacitorUpdater.next({ id: bundle.id });
    logInfo('live updates: staged for next launch', { id: bundle.id, version: bundle.version, notes: manifest.notes });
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
}
