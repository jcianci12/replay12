/** Small persisted UI-state helpers (localStorage; survives app restarts in the WebView). */
const PREFIX = 'replay12.ui.';

export function loadUi<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function saveUi(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage full or unavailable: UI state is best effort */
  }
}
