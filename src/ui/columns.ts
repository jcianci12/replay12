import { useCallback, useEffect, useState } from 'react';
import { loadUi, saveUi } from './uiState';

/**
 * Column widths per table, shared by header and rows and persisted in
 * localStorage. `null` means "use the CSS class defaults (responsive)".
 */
const cache = new Map<string, number[] | null>();
const listeners = new Map<string, Set<() => void>>();

function read(colsKey: string, count: number): number[] | null {
  if (!cache.has(colsKey)) {
    const saved = loadUi<number[] | null>(`cols.${colsKey}`, null);
    cache.set(colsKey, Array.isArray(saved) && saved.length === count && saved.every((n) => typeof n === 'number') ? saved : null);
  }
  const value = cache.get(colsKey) ?? null;
  if (value && value.length !== count) return null;
  return value;
}

function write(colsKey: string, widths: number[] | null): void {
  cache.set(colsKey, widths);
  if (widths) saveUi(`cols.${colsKey}`, widths);
  else saveUi(`cols.${colsKey}`, null);
  const set = listeners.get(colsKey);
  if (set) for (const fn of set) fn();
}

export interface ColumnWidths {
  /** Saved px widths, or null while the responsive CSS defaults are in use. */
  widths: number[] | null;
  /** Inline gridTemplateColumns style (only when widths are set). */
  gridStyle: React.CSSProperties | undefined;
  /** Total content width in px for horizontal scrolling, or undefined. */
  totalWidth: number | undefined;
  /** Pointer-down handler for the divider after column `index`. */
  beginResize: (index: number, e: React.PointerEvent<HTMLElement>) => void;
  /** Right-click on a divider resets that table to responsive defaults. */
  reset: () => void;
}

export function useColumnWidths(colsKey: string, count: number): ColumnWidths {
  const [widths, setWidths] = useState<number[] | null>(() => read(colsKey, count));

  useEffect(() => {
    let set = listeners.get(colsKey);
    if (!set) {
      set = new Set();
      listeners.set(colsKey, set);
    }
    const listener = () => setWidths(read(colsKey, count));
    set.add(listener);
    listener();
    return () => {
      set!.delete(listener);
    };
  }, [colsKey, count]);

  const beginResize = useCallback(
    (index: number, e: React.PointerEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const header = (e.currentTarget as HTMLElement).parentElement?.parentElement;
      let current = read(colsKey, count);
      if (!current) {
        // First resize: measure the rendered responsive columns and switch to px.
        const cells = header ? Array.from(header.children) as HTMLElement[] : [];
        const measured = cells.slice(0, count).map((c) => Math.max(24, Math.round(c.getBoundingClientRect().width)));
        if (measured.length !== count) return;
        current = measured;
        write(colsKey, current);
      }
      const startX = e.clientX;
      const startWidth = current[index];
      const move = (ev: PointerEvent) => {
        const next = [...(read(colsKey, count) ?? current!)];
        next[index] = Math.max(24, Math.round(startWidth + ev.clientX - startX));
        write(colsKey, next);
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    },
    [colsKey, count],
  );

  const reset = useCallback(() => write(colsKey, null), [colsKey]);

  const totalWidth = widths ? widths.reduce((a, b) => a + b, 0) + (widths.length - 1) * 8 : undefined;
  return {
    widths,
    gridStyle: widths ? { gridTemplateColumns: widths.map((w) => `${w}px`).join(' ') } : undefined,
    totalWidth,
    beginResize,
    reset,
  };
}
