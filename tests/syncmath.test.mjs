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

test('seek fractions are clamped to the 0..1 range', () => {
  assert.equal(clampFraction(0.5), 0.5);
  assert.equal(clampFraction(-2), 0);
  assert.equal(clampFraction(7), 1);
  assert.equal(clampFraction(Number.NaN), 0);
});
