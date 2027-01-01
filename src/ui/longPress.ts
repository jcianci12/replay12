import type React from 'react';

export interface LongPressHandlers {
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: (e: React.TouchEvent) => void;
  onTouchCancel: (e: React.TouchEvent) => void;
  /** True once after a long press fired, so the caller can ignore the click/double-click. */
  consume: () => boolean;
}

/**
 * Press-and-hold on a touch screen: calls `onLongPress` after `ms` ms if the
 * finger stays within 12 px. Phones have no right-click, so long-press is the
 * touch equivalent of the desktop "right-click to delete" context menu.
 */
export function longPress(onLongPress: () => void, ms = 550): LongPressHandlers {
  let timer: number | null = null;
  let start: { x: number; y: number } | null = null;
  let fired = false;

  const cancel = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    start = null;
  };

  return {
    onTouchStart: (e) => {
      const t = e.touches[0];
      if (!t) return;
      fired = false;
      cancel();
      start = { x: t.clientX, y: t.clientY };
      timer = window.setTimeout(() => {
        timer = null;
        fired = true;
        onLongPress();
      }, ms);
    },
    onTouchMove: (e) => {
      const t = e.touches[0];
      if (!start || !t) return;
      if (Math.abs(t.clientX - start.x) > 12 || Math.abs(t.clientY - start.y) > 12) cancel();
    },
    onTouchEnd: () => cancel(),
    onTouchCancel: () => cancel(),
    consume: () => {
      if (!fired) return false;
      fired = false;
      return true;
    },
  };
}
