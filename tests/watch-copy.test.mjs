/**
 * "Copy to watch" tests.
 *
 * 1. Pure unit tests for src/watch/watchCopy.ts (track resolution for a
 *    playlist / album / artist / genre, sequential send loop, progress).
 * 2. Relay integration tests against sync.tekonline.com.au/watch: upload like
 *    the phone does, list, download the audio, ack with GET (what the watch
 *    app sends) and prove the inbox is emptied.
 *
 * Run:  npm test
 * Offline: set WATCH_OFFLINE=1 to skip the relay tests.
 * Relay: set WATCH_BASE / WATCH_TOKEN to override.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyToWatch, resolveCopyTracks, UNKNOWN_GENRE } from '../src/watch/watchCopy.ts';

const BASE = (process.env.WATCH_BASE || 'https://sync.tekonline.com.au/watch').replace(/\/+$/, '');
const TOKEN = process.env.WATCH_TOKEN || 'r12w-9f3c7a2e5b1d4c6f';
const OFFLINE = process.env.WATCH_OFFLINE === '1';

/* ---------------- unit: resolving a collection to tracks ---------------- */

const tracks = [
  { id: 't1', artist: 'Ada', genre: 'Rock' },
  { id: 't2', artist: 'Ada', genre: '' },
  { id: 't3', artist: 'Ben', genre: 'Rock' },
];

function deps(overrides = {}) {
  return {
    tracks,
    playlistItems: async (id) => [`pl:${id}:1`, `pl:${id}:2`],
    albumTracks: async (key) => [`al:${key}:1`, `al:${key}:2`, `al:${key}:3`],
    artistOf: (t) => t.artist,
    genreOf: (t) => t.genre,
    ...overrides,
  };
}

test('playlist target asks the server for the playlist items in order', async () => {
  const got = await resolveCopyTracks({ kind: 'playlist', key: 'p9', name: 'Jons Mix' }, deps());
  assert.deepEqual(got, ['pl:p9:1', 'pl:p9:2']);
});

test('album target returns the album tracks', async () => {
  const got = await resolveCopyTracks({ kind: 'album', key: 'Ada|Debut', name: 'Debut' }, deps());
  assert.deepEqual(got, ['al:Ada|Debut:1', 'al:Ada|Debut:2', 'al:Ada|Debut:3']);
});

test('artist target filters the loaded library by contributing artist', async () => {
  const got = await resolveCopyTracks({ kind: 'artist', name: 'Ada' }, deps());
  assert.deepEqual(got.map((t) => t.id), ['t1', 't2']);
});

test('genre target filters by genre and buckets untagged tracks as unknown genre', async () => {
  const rock = await resolveCopyTracks({ kind: 'genre', name: 'Rock' }, deps());
  assert.deepEqual(rock.map((t) => t.id), ['t1', 't3']);
  const unknown = await resolveCopyTracks({ kind: 'genre', name: UNKNOWN_GENRE }, deps());
  assert.deepEqual(unknown.map((t) => t.id), ['t2']);
});

test('artist and genre targets fall back to the deps when nothing matches', async () => {
  assert.deepEqual(await resolveCopyTracks({ kind: 'artist', name: 'Nobody' }, deps()), []);
});

/* ---------------- unit: sequential send loop ---------------- */

test('copyToWatch sends every track in order and reports progress', async () => {
  const sent = [];
  const seen = [];
  const res = await copyToWatch(
    ['a', 'b', 'c'],
    async (t) => {
      sent.push(t);
      return true;
    },
    (p) => seen.push({ ...p }),
  );
  assert.deepEqual(sent, ['a', 'b', 'c']);
  assert.deepEqual(res, { done: 3, total: 3, failed: 0 });
  assert.deepEqual(seen, [
    { done: 0, total: 3, failed: 0 },
    { done: 1, total: 3, failed: 0 },
    { done: 2, total: 3, failed: 0 },
    { done: 3, total: 3, failed: 0 },
  ]);
});

test('copyToWatch counts false and thrown sends as failures and keeps going', async () => {
  const res = await copyToWatch(['a', 'b', 'c', 'd'], async (t) => {
    if (t === 'b') return false;
    if (t === 'c') throw new Error('boom');
    return true;
  });
  assert.deepEqual(res, { done: 4, total: 4, failed: 2 });
});

test('copyToWatch stops between tracks when shouldStop is true', async () => {
  let n = 0;
  const res = await copyToWatch(
    ['a', 'b', 'c'],
    async () => {
      n++;
      return true;
    },
    undefined,
    () => n >= 1,
  );
  assert.equal(n, 1);
  assert.deepEqual(res, { done: 1, total: 3, failed: 0 });
});

/* ---------------- relay integration ---------------- */

async function relayReachable() {
  try {
    const r = await fetch(`${BASE}/list?token=${TOKEN}`);
    return r.ok;
  } catch {
    return false;
  }
}

test('relay rejects the watch inbox without a token', { skip: OFFLINE }, async () => {
  const r = await fetch(`${BASE}/list`);
  assert.equal(r.status, 403);
});

test('relay: send several tracks, list them, fetch one, ack with GET empties the inbox', { skip: OFFLINE }, async () => {
  if (!(await relayReachable())) {
    test.skip('relay not reachable');
    return;
  }
  const stamp = `${Date.now()}`;
  const items = [
    { id: `test-${stamp}-1`, title: 'One', body: Buffer.from('first track bytes') },
    { id: `test-${stamp}-2`, title: 'Two', body: Buffer.from('second track bytes') },
  ];
  for (const it of items) {
    const q = new URLSearchParams({
      token: TOKEN, title: it.title, artist: 'Tester', album: 'Suite', durationMs: '1000',
    });
    const res = await fetch(`${BASE}/send/${encodeURIComponent(it.id)}?${q}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/mpeg' },
      body: it.body,
    });
    assert.equal(res.status, 200, `send ${it.id} should be accepted`);
  }

  const list = await (await fetch(`${BASE}/list?token=${TOKEN}`)).json();
  const mine = list.items.filter((x) => x.id.startsWith(`test-${stamp}-`));
  assert.deepEqual(mine.map((x) => x.id), items.map((x) => x.id), 'both tracks listed in send order');
  assert.equal(mine[0].title, 'One');

  const audio = Buffer.from(
    await (await fetch(`${BASE}/audio/${encodeURIComponent(items[0].id)}?token=${TOKEN}`)).arrayBuffer(),
  );
  assert.deepEqual(audio, items[0].body, 'audio bytes come back unchanged');

  // The watch app acks with a plain GET after downloading; this must remove the item.
  for (const it of items) {
    const ack = await fetch(`${BASE}/ack/${encodeURIComponent(it.id)}?token=${TOKEN}`);
    assert.equal(ack.status, 200, `GET ack ${it.id} should succeed`);
  }
  const after = await (await fetch(`${BASE}/list?token=${TOKEN}`)).json();
  assert.deepEqual(after.items.filter((x) => x.id.startsWith(`test-${stamp}-`)), [], 'inbox emptied after ack');
});
