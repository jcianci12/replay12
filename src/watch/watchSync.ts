/**
 * Shares the signed-in session with the companion Apple Watch app over
 * WatchConnectivity (native plugin WatchSyncPlugin, ios/App/App/WatchSyncPlugin.swift),
 * so the watch never asks for a server address: it inherits the phone's.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { Session } from '../backend/types';
import { logInfo, logWarn } from '../logging/logger';

interface WatchSyncPlugin {
  setSession(o: {
    server: string;
    token: string;
    userId: string;
    userName: string;
    provider: string;
  }): Promise<{ ok: boolean }>;
  clearSession(): Promise<{ ok: boolean }>;
}

const WatchSync = registerPlugin<WatchSyncPlugin>('WatchSync');

function onIos(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
}

/** Pushes the current session (or clears it) to the watch. No-op off iOS. */
export async function shareSessionWithWatch(session: Session | null): Promise<void> {
  if (!onIos()) return;
  try {
    if (!session || session.provider !== 'jellyfin' || !session.server || !session.token) {
      await WatchSync.clearSession();
      return;
    }
    await WatchSync.setSession({
      server: session.server,
      token: session.token,
      userId: session.userId ?? '',
      userName: session.username ?? '',
      provider: session.provider,
    });
    logInfo('watch session shared', { server: session.server, username: session.username });
  } catch (e) {
    logWarn('watch session share failed', { error: e instanceof Error ? e.message : String(e) });
  }
}
