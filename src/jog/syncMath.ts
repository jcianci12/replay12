/**
 * Pure timing helpers for Jog sync. No DOM, no imports, so they can be unit
 * tested directly with `node --test` (see tests/syncmath.test.mjs).
 */

export interface JogTiming {
  /** Playback position in ms at serverTime. */
  position: number;
  playing: boolean;
  /** Seconds since epoch, from the relay's clock. */
  serverTime: number;
}

/** Tolerance before a listener re-seeks to the room position. */
export const DRIFT_TOLERANCE_MS = 1500;

/**
 * Position the room expects right now: the broadcast position plus the time
 * that has elapsed since the relay stamped it (only while playing).
 */
export function expectedPositionMs(t: JogTiming, nowMs: number, durationMs?: number): number {
  const age = Math.max(0, nowMs - (t.serverTime || 0) * 1000);
  let pos = Math.max(0, t.position || 0) + (t.playing ? age : 0);
  if (typeof durationMs === 'number' && durationMs > 0) pos = Math.min(pos, durationMs);
  return Math.round(pos);
}

/** True when the local player is far enough from the room position to re-seek. */
export function needsSeek(localMs: number, expectedMs: number, toleranceMs: number = DRIFT_TOLERANCE_MS): boolean {
  if (!isFinite(localMs) || localMs < 0) return true;
  return Math.abs(localMs - expectedMs) > toleranceMs;
}

/**
 * Exponentially smoothed clock offset between the relay and this device, in ms
 * (sample = localNow - relayNow). A skew here shifts every remote seek by the
 * same amount, so it is measured from the relay's own serverTime instead of
 * trusting the device clock.
 */
export function smoothOffset(current: number | null, sample: number, alpha = 0.25): number {
  if (!isFinite(sample)) return current === null || !isFinite(current) ? 0 : current;
  if (current === null || !isFinite(current)) return sample;
  return current * (1 - alpha) + sample * alpha;
}

/** Clamp a seek fraction (0..1) as used by the player's seek bar. */
export function clampFraction(fraction: number): number {
  if (!isFinite(fraction)) return 0;
  return Math.max(0, Math.min(1, fraction));
}
