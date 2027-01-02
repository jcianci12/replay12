import { useRef } from 'react';
import { useWmp } from '../wmp/player';
import { WMPPlayState } from '../wmp/model';

/**
 * iPod-style click wheel for small screens.
 *
 * - Rotate a finger around the ring to scrub (360° = 60 s, clockwise = forward).
 * - Tap a ring zone: MENU (top) = back to the library, ⏭ (right) = next,
 *   ⏯ (bottom) = play/pause, ⏮ (left) = previous.
 * - Tap the centre button = play/pause.
 */
export function ClickWheel() {
  const { current, position, duration, playState, togglePlay, next, previous, seek, setView } = useWmp();
  const wrap = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startAngle: number; lastAngle: number; turned: number; base: number; zone: string } | null>(null);

  const playing = playState === WMPPlayState.wmppsPlaying;

  const geom = (e: React.PointerEvent) => {
    const r = wrap.current!.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const dx = e.clientX - cx;
    const dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy);
    // 0° = up, clockwise positive
    const deg = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
    return { deg, dist, outer: r.width / 2, inner: r.width * 0.18 };
  };

  const zoneOf = (deg: number) => {
    if (deg >= 315 || deg < 45) return 'menu';
    if (deg >= 45 && deg < 135) return 'next';
    if (deg >= 135 && deg < 225) return 'play';
    return 'prev';
  };

  const onDown = (e: React.PointerEvent) => {
    const g = geom(e);
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events have no capturable pointer */
    }
    if (g.dist < g.inner) {
      drag.current = { startAngle: g.deg, lastAngle: g.deg, turned: 0, base: position, zone: 'centre' };
    } else {
      drag.current = { startAngle: g.deg, lastAngle: g.deg, turned: 0, base: position, zone: zoneOf(g.deg) };
    }
  };

  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const g = geom(e);
    if (d.zone === 'centre') return;
    let delta = g.deg - d.lastAngle;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    d.lastAngle = g.deg;
    d.turned += delta;
    if (Math.abs(d.turned) > 6 && duration > 0) {
      const target = Math.max(0, Math.min(duration, d.base + d.turned * (60_000 / 360)));
      seek(target / duration);
    }
  };

  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (Math.abs(d.turned) > 6) return; // it was a scrub, not a button press
    switch (d.zone) {
      case 'menu': setView('songs'); break;
      case 'next': next(); break;
      case 'prev': previous(); break;
      case 'play':
      case 'centre': togglePlay(); break;
      default: break;
    }
  };

  const pct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;

  return (
    <div className="wheel-wrap">
      <div
        ref={wrap}
        className="wheel"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => { drag.current = null; }}
        role="group"
        aria-label="Click wheel: rotate to scrub, tap the edges for menu, next, play/pause and previous"
      >
        <div className="wheel-ring">
          <span className="wheel-zone wheel-n">MENU</span>
          <span className="wheel-zone wheel-e">⏭</span>
          <span className="wheel-zone wheel-s">⏯</span>
          <span className="wheel-zone wheel-w">⏮</span>
        </div>
        <div className="wheel-centre" title={playing ? 'Pause' : 'Play'}>
          {playing ? '⏸' : '▶'}
        </div>
      </div>
      <div className="wheel-meta">
        <span>{current?.name ?? 'Nothing playing'}</span>
        <span>{Math.floor(position / 60000)}:{String(Math.floor((position % 60000) / 1000)).padStart(2, '0')} · {pct.toFixed(0)}%</span>
      </div>
    </div>
  );
}
