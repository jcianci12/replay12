/**
 * Jog sync harness page (harness.html).
 *
 * Two copies of the real app run in iframes (one per "phone"). The harness
 * drives them through the bridge (src/harness/bridge.ts), shows both players
 * side by side, and checks that track, play state and position stay in sync.
 * "Run scripted sync test" plays a whole sequence (play, next from either side,
 * pause, resume, seek, stop) and prints PASS/FAIL per step.
 */

interface SideState {
  side: string;
  session: { provider: string; username: string } | null;
  tracks: number;
  loading: boolean;
  queue: number;
  current: { id: string; name: string } | null;
  position: number;
  duration: number;
  playing: boolean;
  playState: number;
  sync: { trackId: string | null; progress: number } | null;
  jog: { active: boolean; room: string; peers: number; busy: boolean; error: string | null };
}

const iframes: Record<string, HTMLIFrameElement> = {
  A: document.getElementById('frameA') as HTMLIFrameElement,
  B: document.getElementById('frameB') as HTMLIFrameElement,
};
const statEl: Record<string, HTMLElement> = {
  A: document.getElementById('statA')!,
  B: document.getElementById('statB')!,
};
const state: Record<string, SideState | null> = { A: null, B: null };
const roomEl = document.getElementById('room')!;
const verdictEl = document.getElementById('verdict')!;
const logEl = document.getElementById('log')!;

function log(line: string, cls?: string): void {
  const span = document.createElement('div');
  if (cls) span.className = cls;
  span.textContent = `${new Date().toISOString().slice(11, 19)} ${line}`;
  logEl.prepend(span);
}

function send(side: string, cmd: string, extra: Record<string, unknown> = {}): void {
  iframes[side].contentWindow?.postMessage({ source: 'harness-parent', cmd, ...extra }, '*');
}

function fmtMs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function render(): void {
  for (const side of ['A', 'B']) {
    const s = state[side];
    if (!s) {
      statEl[side].textContent = 'waiting for the app…';
      continue;
    }
    const cur = s.current ? `${s.current.name} (${s.current.id.slice(0, 8)})` : 'nothing';
    statEl[side].textContent =
      `${s.session ? s.session.username : 'no login'} · tracks ${s.tracks} · queue ${s.queue} · ` +
      `${cur} · ${s.sync ? `SYNC ${s.sync.progress}% · ` : ''}${fmtMs(s.position)}/${fmtMs(s.duration)} · ${s.playing ? 'PLAYING' : 'paused'} · ` +
      `jog ${s.jog.active ? `${s.jog.room} (${s.jog.peers} peer)` : 'off'}${s.jog.error ? ` ! ${s.jog.error}` : ''}`;
  }
  const a = state.A;
  const b = state.B;
  const room = a?.jog.active ? a.jog.room : b?.jog.active ? b.jog.room : '';
  roomEl.textContent = room || '—';
  if (!a || !b || !room) {
    verdictEl.className = 'verdict';
    verdictEl.textContent = 'no room';
    return;
  }
  if (!a.jog.active || !b.jog.active) {
    verdictEl.className = 'verdict warn';
    verdictEl.textContent = 'only one side in the room';
    return;
  }
  if (!a.current || !b.current) {
    verdictEl.className = 'verdict';
    verdictEl.textContent = 'no track playing';
    return;
  }
  if (a.current.id !== b.current.id) {
    verdictEl.className = 'verdict';
    verdictEl.textContent = `TRACK MISMATCH A=${a.current.id.slice(0, 8)} B=${b.current.id.slice(0, 8)}`;
    return;
  }
  if (a.playing !== b.playing) {
    verdictEl.className = 'verdict';
    verdictEl.textContent = `STATE MISMATCH A=${a.playing ? 'playing' : 'paused'} B=${b.playing ? 'playing' : 'paused'}`;
    return;
  }
  const drift = Math.abs(a.position - b.position);
  verdictEl.className = drift <= 2000 ? 'verdict ok' : drift <= 5000 ? 'verdict warn' : 'verdict';
  verdictEl.textContent = `in sync · drift ${(drift / 1000).toFixed(1)} s`;
}

window.addEventListener('message', (ev: MessageEvent) => {
  const data = ev.data as SideState | null;
  if (!data || (data as unknown as { source?: string }).source !== 'replay12-harness') return;
  state[data.side] = data;
  render();
});

document.querySelectorAll<HTMLButtonElement>('button[data-cmd]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const side = btn.dataset.side!;
    const cmd = btn.dataset.cmd!;
    const extra: Record<string, unknown> = {};
    if (cmd === 'join-jog') extra.room = roomEl.textContent?.trim() || '';
    if (cmd === 'play-index') extra.index = Number(btn.dataset.index || 0);
    if (cmd === 'seek') extra.fraction = Number(btn.dataset.fraction || 0.5);
    log(`${side}: ${cmd}${extra.room ? ' ' + extra.room : ''}`);
    send(side, cmd, extra);
  });
});

document.getElementById('reset')?.addEventListener('click', () => {
  send('A', 'leave-jog');
  send('B', 'leave-jog');
  log('reset: both sides left the room');
});

/* ---------- scripted sync test ---------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, pred: () => boolean, timeoutMs = 45000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${what}`);
}

async function step(name: string, fn: () => Promise<void>): Promise<boolean> {
  const t0 = Date.now();
  try {
    await fn();
    log(`PASS ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`, 'pass');
    return true;
  } catch (e) {
    log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`, 'fail');
    return false;
  }
}

async function runScript(): Promise<void> {
  logEl.textContent = '';
  const a = () => state.A;
  const b = () => state.B;
  log('scripted sync test: start');
  await waitFor('both apps logged in with a library', () => !!a() && !!b() && a()!.tracks > 1 && b()!.tracks > 1, 60000);

  let results: boolean[] = [];
  results.push(await step('A starts a jog', async () => {
    send('A', 'leave-jog');
    send('B', 'leave-jog');
    await sleep(600);
    send('A', 'start-jog', { name: 'Harness A' });
    await waitFor('room created', () => !!a()?.jog.active && !!a()?.jog.room);
  }));
  const room = a()!.jog.room;

  results.push(await step('B joins the room (2 peers)', async () => {
    send('B', 'join-jog', { room, name: 'Harness B' });
    await waitFor('2 peers', () => !!b()?.jog.active && b()!.jog.peers >= 2 && a()!.jog.peers >= 2);
  }));

  let firstId = '';
  results.push(await step('A plays a track, B follows the same track', async () => {
    const before = a()?.current?.id ?? '';
    send('A', 'play-index', { index: 0 });
    await waitFor('both on the same new track', () => {
      const x = a()?.current?.id;
      const y = b()?.current?.id;
      return !!x && x !== before && x === y;
    });
    firstId = a()!.current!.id;
    await waitFor('both playing', () => a()!.playing && b()!.playing, 60000);
  }));

  results.push(await step('positions agree within 3 s after 4 s of playback', async () => {
    await sleep(4000);
    const drift = Math.abs(a()!.position - b()!.position);
    if (drift > 3000) throw new Error(`drift ${drift} ms`);
  }));

  results.push(await step('A presses Next: B follows the new track', async () => {
    send('A', 'next');
    await waitFor('new track on both', () => {
      const x = a()?.current?.id;
      const y = b()?.current?.id;
      return !!x && x !== firstId && x === y && b()!.playing;
    }, 30000);
  }));
  const secondId = a()!.current!.id;

  results.push(await step('B presses Next: A (queue owner) advances, B follows', async () => {
    send('B', 'next');
    await waitFor('third track on both', () => {
      const x = a()?.current?.id;
      const y = b()?.current?.id;
      return !!x && x !== secondId && x === y && a()!.playing;
    }, 30000);
  }));
  const thirdId = a()!.current!.id;

  results.push(await step('A pauses: B stops', async () => {
    send('A', 'toggle');
    await waitFor('both paused', () => !a()!.playing && !b()!.playing);
  }));

  results.push(await step('A resumes: B plays again on the same track', async () => {
    send('A', 'toggle');
    await waitFor('both playing again', () => a()!.playing && b()!.playing && a()!.current!.id === thirdId && b()!.current!.id === thirdId);
  }));

  results.push(await step('B seeks to 50%: A follows', async () => {
    // Let both audio elements settle after the resume before seeking.
    await waitFor('both playing with a known duration', () => a()!.playing && b()!.playing && a()!.duration > 0 && b()!.duration > 0, 20000);
    send('B', 'seek', { fraction: 0.5 });
    await waitFor('both near the middle', () => {
      const half = a()!.duration / 2;
      return Math.abs(a()!.position - half) < 6000 && Math.abs(b()!.position - half) < 6000;
    }, 15000);
  }));

  results.push(await step('A stops: B stops', async () => {
    send('A', 'stop');
    await waitFor('both stopped', () => !a()!.playing && !b()!.playing);
  }));

  const passed = results.filter(Boolean).length;
  log(`scripted sync test: ${passed}/${results.length} steps passed`, passed === results.length ? 'pass' : 'fail');
  verdictEl.className = passed === results.length ? 'verdict ok' : 'verdict';
  verdictEl.textContent = `script ${passed}/${results.length}`;
}

document.getElementById('run')?.addEventListener('click', () => {
  void runScript();
});
