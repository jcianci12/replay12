import { RefObject, useEffect, useRef } from 'react';

export interface PinchOptions {
  /** Smallest and largest value the gesture may produce. */
  min: number;
  max: number;
  /** Current value (read at the start of each gesture). */
  value: () => number;
  /** Called with the new value while the fingers move. */
  onChange: (value: number) => void;
}

interface Point {
  x: number;
  y: number;
}

/**
 * Two-finger pinch to change a number (album tile size). Uses pointer events so
 * it works in the iOS WebView and in desktop browsers; single-finger vertical
 * scrolling is left to the browser (the element sets `touch-action: pan-y`).
 */
export function usePinchZoom(ref: RefObject<HTMLElement | null>, options: PinchOptions): void {
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const points = new Map<number, Point>();
    let startDistance = 0;
    let startValue = 0;
    let pinching = false;

    const distance = (): number => {
      const [a, b] = [...points.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };

    const onDown = (e: PointerEvent) => {
      points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (points.size === 2) {
        startDistance = distance();
        startValue = latest.current.value();
        pinching = startDistance > 0;
      }
    };

    const onMove = (e: PointerEvent) => {
      if (!points.has(e.pointerId)) return;
      points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (!pinching || points.size < 2 || startDistance <= 0) return;
      e.preventDefault();
      const { min, max, onChange } = latest.current;
      const ratio = distance() / startDistance;
      onChange(Math.max(min, Math.min(max, startValue * ratio)));
    };

    const onUp = (e: PointerEvent) => {
      points.delete(e.pointerId);
      if (points.size < 2) pinching = false;
    };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove, { passive: false });
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('lostpointercapture', onUp);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('lostpointercapture', onUp);
    };
  }, [ref]);
}
