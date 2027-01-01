/**
 * Dev harness bridge (only active with ?harness=1).
 *
 * harness.html embeds two copies of the app in iframes. Each copy keeps its own
 * store, Jog client and audio element, so the harness can drive two "phones"
 * against the real relay and check that they stay in sync.
 *
 * Commands (parent -> iframe): { source: 'harness-parent', cmd, ... }
 * State    (iframe -> parent): { source: 'replay12-harness', side, ... } every 400 ms
 */
import { useWmp } from '../wmp/player';
import { getJogState, joinJog, leaveJog, startJog } from '../jog/jogController';
import { WMPPlayState } from '../wmp/model';

interface HarnessCommand {
  source?: string;
  cmd?: string;
  room?: string;
  name?: string;
  index?: number;
  fraction?: number;
}

export function initHarnessBridge(): void {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('harness')) return;
  const side = params.get('side') || 'A';

  window.addEventListener('message', (ev: MessageEvent) => {
    const data = ev.data as HarnessCommand | null;
    if (!data || data.source !== 'harness-parent' || !data.cmd) return;
    const st = useWmp.getState();
    switch (data.cmd) {
      case 'start-jog':
        void startJog(data.name || `Harness ${side}`);
        break;
      case 'join-jog':
        if (data.room) void joinJog(data.room, data.name || `Harness ${side}`);
        break;
      case 'leave-jog':
        void leaveJog();
        break;
      case 'play-index': {
        const list = st.tracks;
        if (list.length === 0) break;
        const idx = Math.max(0, Math.min(list.length - 1, Math.floor(data.index ?? 0)));
        st.playTrack(list[idx], list);
        break;
      }
      case 'toggle':
        st.togglePlay();
        break;
      case 'next':
        st.next();
        break;
      case 'prev':
        st.previous();
        break;
      case 'stop':
        st.stop();
        break;
      case 'seek':
        st.seek(data.fraction ?? 0.5);
        break;
      case 'open-jog-dialog':
        // no-op: the dialog is a local React state; the harness uses the API directly
        break;
      default:
        break;
    }
  });

  const send = () => {
    const st = useWmp.getState();
    const jog = getJogState();
    window.parent?.postMessage(
      {
        source: 'replay12-harness',
        side,
        session: st.session ? { provider: st.session.provider, username: st.session.username } : null,
        tracks: st.tracks.length,
        loading: st.loading,
        queue: st.queue.length,
        current: st.current ? { id: st.current.id, name: st.current.name } : null,
        position: st.position,
        duration: st.duration,
        playing: st.playState === WMPPlayState.wmppsPlaying,
        playState: st.playState,
        sync: st.sync,
        jog: { active: jog.active, room: jog.room, peers: jog.peers, busy: jog.busy, error: jog.error },
      },
      '*',
    );
  };
  window.setInterval(send, 400);
  send();
}
