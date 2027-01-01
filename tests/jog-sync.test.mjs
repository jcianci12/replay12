/**
 * Jog relay integration tests: drive the live sync relay with two simulated
 * peers and prove that play / next / pause / seek / skip / stop stay in sync.
 *
 * Run:  npm test
 * Base: set JOG_BASE to override (default https://sync.tekonline.com.au/jog).
 * Offline: set JOG_OFFLINE=1 to skip the network tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = (process.env.JOG_BASE || 'https://sync.tekonline.com.au/jog').replace(/\/+$/, '');
const OFFLINE = process.env.JOG_OFFLINE === '1';

async function jpost(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function jget(path) {
  const res = await fetch(`${BASE}${path}`, { cache: 'no-store' });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function relayReachable() {
  try {
    const r = await fetch(`${BASE}/state?room=ZZZZZ&since=0&wait=0`);
    return r.status === 404 || r.ok;
  } catch {
    return false;
  }
}

async function createRoom(name) {
  const r = await jpost('/create', { name });
  return { room: r.room, peerId: r.peerId, secret: r.secret };
}

async function joinRoom(room, name) {
  const r = await jpost('/join', { room, name });
  return { room: r.room, peerId: r.peerId, secret: r.secret };
}

async function act(peer, body) {
  return jpost('/action', { room: peer.room, peerId: peer.peerId, secret: peer.secret, ...body });
}

async function uploadAudio(peer, trackId, bytes) {
  const res = await fetch(`${BASE}/audio/${peer.room}/${encodeURIComponent(trackId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'audio/mpeg',
      'X-Jog-Peer': peer.peerId,
      'X-Jog-Secret': peer.secret,
    },
    body: bytes,
  });
  assert.equal(res.status, 200, `audio upload for ${trackId} should be accepted`);
}

async function fetchAudio(peer, trackId, range) {
  const headers = range ? { Range: range } : {};
  const res = await fetch(`${BASE}/audio/${peer.room}/${encodeURIComponent(trackId)}`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, headers: res.headers };
}

/** Long-polls the room until a state at version > since matches pred. */
async function waitForState(peer, since, pred, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let cursor = since;
  while (Date.now() < deadline) {
    const left = Math.max(1, Math.min(5, Math.ceil((deadline - Date.now()) / 1000)));
    const { status, json } = await jget(
      `/state?room=${peer.room}&peer=${peer.peerId}&since=${cursor}&wait=${left}`,
    );
    if (status !== 200) throw new Error(`state -> HTTP ${status}`);
    if (json?.version > cursor) {
      cursor = json.version;
      if (!pred || pred(json.state, json)) return json;
    }
  }
  throw new Error('timed out waiting for the room state');
}

function meta(title) {
  return { title, artist: 'Test Artist', album: 'Test Album', duration: 180000 };
}

const trackBytes = (n, fill) => Buffer.alloc(n, fill);

async function twoPeers() {
  const host = await createRoom('Host');
  const guest = await joinRoom(host.room, 'Guest');
  return { host, guest };
}

test('relay: host play reaches a listener, audio is range-served', async (t) => {
  if (OFFLINE) return t.skip('JOG_OFFLINE=1');
  if (!(await relayReachable())) return t.skip(`relay not reachable at ${BASE}`);
  const { host, guest } = await twoPeers();

  await uploadAudio(host, 'trackA', trackBytes(4096, 0x41));
  const sent = await act(host, {
    action: 'play',
    trackId: 'trackA',
    position: 0,
    playing: true,
    meta: meta('Track A'),
  });
  assert.equal(sent.version, 1);

  const seen = await waitForState(guest, 0, (st) => st?.trackId === 'trackA');
  assert.equal(seen.version, 1);
  assert.equal(seen.state.playing, true);
  assert.equal(seen.state.meta.title, 'Track A');
  assert.equal(seen.state.peerId, host.peerId);
  assert.ok(seen.serverTime > 0, 'relay stamps serverTime');

  const full = await fetchAudio(guest, 'trackA');
  assert.equal(full.status, 200);
  assert.equal(full.buf.length, 4096);

  const part = await fetchAudio(guest, 'trackA', 'bytes=100-199');
  assert.equal(part.status, 206);
  assert.equal(part.buf.length, 100);
  assert.equal(part.headers.get('content-range'), 'bytes 100-199/4096');
  assert.match(part.headers.get('access-control-allow-origin') || '*', /\*/);
});

test('relay: next track replaces the relayed audio and reaches the listener', async (t) => {
  if (OFFLINE) return t.skip('JOG_OFFLINE=1');
  if (!(await relayReachable())) return t.skip(`relay not reachable at ${BASE}`);
  const { host, guest } = await twoPeers();

  await uploadAudio(host, 'trackA', trackBytes(2048, 0x41));
  const v1 = await act(host, { action: 'play', trackId: 'trackA', position: 0, playing: true, meta: meta('Track A') });

  // Same path the app takes on Next: upload the new track, then broadcast play.
  await uploadAudio(host, 'trackB', trackBytes(3072, 0x42));
  const v2 = await act(host, { action: 'play', trackId: 'trackB', position: 0, playing: true, meta: meta('Track B') });
  assert.equal(v2.version, v1.version + 1);

  const seen = await waitForState(guest, v1.version, (st) => st?.trackId === 'trackB');
  assert.equal(seen.version, v2.version);
  assert.equal(seen.state.meta.title, 'Track B');
  assert.equal(seen.state.playing, true);

  // The relay drops the old buffer the moment the track changes.
  const oldAudio = await fetchAudio(guest, 'trackA');
  assert.equal(oldAudio.status, 404, 'old track audio must be released');
  const newAudio = await fetchAudio(guest, 'trackB');
  assert.equal(newAudio.status, 200);
  assert.equal(newAudio.buf.length, 3072);
});

test('relay: pause and seek from the listener reach the host', async (t) => {
  if (OFFLINE) return t.skip('JOG_OFFLINE=1');
  if (!(await relayReachable())) return t.skip(`relay not reachable at ${BASE}`);
  const { host, guest } = await twoPeers();

  await uploadAudio(host, 'trackA', trackBytes(1024, 0x41));
  const played = await act(host, { action: 'play', trackId: 'trackA', position: 0, playing: true, meta: meta('Track A') });
  await waitForState(guest, 0, (st) => st?.trackId === 'trackA');

  const paused = await act(guest, { action: 'pause', trackId: 'trackA', position: 42000, playing: false });
  assert.equal(paused.version, played.version + 1);
  const hostSeesPause = await waitForState(host, played.version, (st) => st?.action === 'pause');
  assert.equal(hostSeesPause.state.playing, false);
  assert.equal(hostSeesPause.state.position, 42000);
  assert.equal(hostSeesPause.state.peerId, guest.peerId);

  const seeked = await act(guest, { action: 'seek', trackId: 'trackA', position: 90000, playing: false });
  const hostSeesSeek = await waitForState(host, hostSeesPause.version, (st) => st?.action === 'seek');
  assert.equal(hostSeesSeek.version, seeked.version);
  assert.equal(hostSeesSeek.state.position, 90000);
});

test('relay: listener skip request reaches the peer that owns the queue', async (t) => {
  if (OFFLINE) return t.skip('JOG_OFFLINE=1');
  if (!(await relayReachable())) return t.skip(`relay not reachable at ${BASE}`);
  const { host, guest } = await twoPeers();

  await uploadAudio(host, 'trackA', trackBytes(1024, 0x41));
  const played = await act(host, { action: 'play', trackId: 'trackA', position: 0, playing: true, meta: meta('Track A') });
  await waitForState(guest, 0, (st) => st?.trackId === 'trackA');

  // Guest has no library queue: it posts a "next" request tagged with the current track.
  await act(guest, { action: 'next', trackId: 'trackA', position: 0, playing: true });
  const hostSeesRequest = await waitForState(host, played.version, (st) => st?.action === 'next');
  assert.equal(hostSeesRequest.state.trackId, 'trackA', 'request keeps the current track so audio stays buffered');
  assert.equal(hostSeesRequest.state.peerId, guest.peerId);

  // Host answers by relaying the next track and broadcasting play.
  await uploadAudio(host, 'trackB', trackBytes(2048, 0x42));
  const vNext = await act(host, { action: 'play', trackId: 'trackB', position: 0, playing: true, meta: meta('Track B') });
  const guestSeesTrack = await waitForState(guest, hostSeesRequest.version, (st) => st?.trackId === 'trackB');
  assert.equal(guestSeesTrack.version, vNext.version);
  assert.equal(guestSeesTrack.state.meta.title, 'Track B');
});

test('relay: stop reaches the listener, keeps the buffer for resume, next track replaces it', async (t) => {
  if (OFFLINE) return t.skip('JOG_OFFLINE=1');
  if (!(await relayReachable())) return t.skip(`relay not reachable at ${BASE}`);
  const { host, guest } = await twoPeers();

  await uploadAudio(host, 'trackA', trackBytes(1024, 0x41));
  const played = await act(host, { action: 'play', trackId: 'trackA', position: 0, playing: true, meta: meta('Track A') });
  await waitForState(guest, 0, (st) => st?.trackId === 'trackA');

  const stopped = await act(host, { action: 'stop', trackId: '', position: 0, playing: false });
  const seen = await waitForState(guest, played.version, (st) => st?.action === 'stop');
  assert.equal(seen.version, stopped.version);
  assert.equal(seen.state.playing, false);

  // A listener pressing stop used to wipe the host's audio; the buffer stays so a
  // resume (or the host's next play) can reuse it.
  const keptAudio = await fetchAudio(guest, 'trackA');
  assert.equal(keptAudio.status, 200, 'stop keeps the transient buffer');

  const resumed = await act(host, { action: 'play', trackId: 'trackA', position: 5000, playing: true, meta: meta('Track A') });
  const back = await waitForState(guest, stopped.version, (st) => st?.action === 'play');
  assert.equal(back.version, resumed.version);
  assert.equal(back.state.trackId, 'trackA');

  // Changing track still releases the old buffer.
  await uploadAudio(host, 'trackB', trackBytes(2048, 0x42));
  await act(host, { action: 'play', trackId: 'trackB', position: 0, playing: true, meta: meta('Track B') });
  const oldAudio = await fetchAudio(guest, 'trackA');
  assert.equal(oldAudio.status, 404, 'the old track is released when the track changes');
});
