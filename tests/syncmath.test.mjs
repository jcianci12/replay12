/**
 * Unit tests for the Jog drift maths used by applyRemoteJog (src/jog/syncMath.ts).
 * Runs without a browser: node --test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRIFT_TOLERANCE_MS,
  clampFraction,
  expectedPositionMs,
  needsSeek,
  smoothOffset,
} from '../src/jog/syncMath.ts';

test('expected position advances with the server timestamp while playing', () => {
  const serverTime = 1_700_000_000; // seconds
  const state = { position: 30_000, playing: true, serverTime };
  const nowMs = serverTime * 1000 + 2_500; // 2.5 s later
  assert.equal(expectedPositionMs(state, nowMs), 32_500);
});

test('expected position is frozen while paused', () => {
  const serverTime = 1_700_000_000;
  const state = { position: 30_000, playing: false, serverTime };
  assert.equal(expectedPositionMs(state, serverTime * 1000 + 60_000), 30_000);
});

test('expected position never goes negative when the clock is behind the relay', () => {
  const serverTime = 1_700_000_000;
  const state = { position: 1_000, playing: true, serverTime };
  assert.equal(expectedPositionMs(state, serverTime * 1000 - 5_000), 1_000);
});

test('expected position is clamped to the track duration', () => {
  const serverTime = 1_700_000_000;
  const state = { position: 179_000, playing: true, serverTime };
  assert.equal(expectedPositionMs(state, serverTime * 1000 + 10_000, 180_000), 180_000);
});

test('drift inside the tolerance does not trigger a seek', () => {
  assert.equal(needsSeek(30_000, 30_000 + DRIFT_TOLERANCE_MS - 1), false);
  assert.equal(needsSeek(30_000, 30_000 - DRIFT_TOLERANCE_MS + 1), false);
});

test('drift past the tolerance triggers a seek in either direction', () => {
  assert.equal(needsSeek(30_000, 30_000 + DRIFT_TOLERANCE_MS + 1), true);
  assert.equal(needsSeek(30_000, 30_000 - DRIFT_TOLERANCE_MS - 1), true);
});

test('an unloaded or invalid local position always seeks', () => {
  assert.equal(needsSeek(Number.NaN, 10_000), true);
  assert.equal(needsSeek(-1, 10_000), true);
});

test('clock offset: first sample is taken as-is, later samples are smoothed', () => {
  assert.equal(smoothOffset(null, 9700), 9700);
  // 9700 -> 10700 with alpha 0.25 = 9700*0.75 + 10700*0.25 = 9950
  assert.equal(smoothOffset(9700, 10700, 0.25), 9950);
  // A bad sample keeps the previous estimate; no samples at all gives 0.
  assert.equal(smoothOffset(500, NaN), 500);
  assert.equal(smoothOffset(null, NaN), 0);
});

test('a relay clock skew is removed by correcting the reference clock', () => {
  // Relay clock is 10 s behind the device. A seek to 100 s stamped by the relay
  // at relayTime must map to ~100 s, not 110 s, once offset is applied.
  const skew = 10_000;
  const relayTime = 1_700_000_000;
  const deviceNow = relayTime * 1000 + skew + 2_000; // 2 s after the stamp
  const relayNow = deviceNow - skew;
  const state = { position: 100_000, playing: true, serverTime: relayTime };
  assert.equal(expectedPositionMs(state, deviceNow), 112_000);
  assert.equal(expectedPositionMs(state, relayNow), 102_000);
});

test('seek fractions are clamped to the 0..1 range', () => {
  assert.equal(clampFraction(0.5), 0.5);
  assert.equal(clampFraction(-2), 0);
  assert.equal(clampFraction(7), 1);
  assert.equal(clampFraction(Number.NaN), 0);
});
