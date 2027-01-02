/**
 * "Send to watch": hands a track to the Apple Watch app through the sync relay.
 *
 * The phone fetches the audio from Jellyfin (its own session), POSTs it to
 * /watch/send/<trackId> on sync.tekonline.com.au, and the watch app polls
 * /watch/list, downloads it, stores it locally and acks it. Nothing stays on
 * the relay for long (RAM, 12 h TTL, 200 MB cap).
 */
import { A, getItemInfo, WmpMedia } from '../wmp/model';
import { logInfo, logWarn } from '../logging/logger';

const WATCH_BASE = ((import.meta.env.VITE_WATCH_URL as string | undefined) || 'https://sync.tekonline.com.au/watch').replace(/\/+$/, '');
const WATCH_TOKEN = (import.meta.env.VITE_WATCH_TOKEN as string | undefined) || 'r12w-9f3c7a2e5b1d4c6f';

export function watchRelayConfigured(): boolean {
  return !!WATCH_BASE;
}

export async function sendToWatch(media: WmpMedia): Promise<boolean> {
  if (!media.sourceUrl) {
    logWarn('watch send: no audio URL', { id: media.id });
    return false;
  }
  try {
    const audio = await fetch(media.sourceUrl);
    if (!audio.ok) throw new Error(`audio HTTP ${audio.status}`);
    const blob = await audio.blob();
    const q = new URLSearchParams({
      token: WATCH_TOKEN,
      title: media.name,
      artist: getItemInfo(media, A.author),
      album: getItemInfo(media, A.albumTitle),
      durationMs: String(media.duration || 0),
    });
    const res = await fetch(`${WATCH_BASE}/send/${encodeURIComponent(media.id)}?${q.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'audio/mpeg' },
      body: blob,
    });
    if (!res.ok) throw new Error(`relay HTTP ${res.status}`);
    logInfo('watch send ok', { id: media.id, bytes: blob.size });
    return true;
  } catch (e) {
    logWarn('watch send failed', { id: media.id, error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}
