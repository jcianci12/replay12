import { Capacitor } from '@capacitor/core';
import { SecureStoragePlugin } from 'capacitor-secure-storage-plugin';
import { Session } from '../backend/types';

/**
 * Session (server URL, username, token) storage.
 * Native iOS/Android: iOS Keychain / Android EncryptedSharedPreferences via
 * capacitor-secure-storage-plugin. Web: localStorage (browser-only fallback).
 */
const KEY = 'replay12.session';

function native(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export async function loadSession(): Promise<Session | null> {
  try {
    if (native()) {
      let raw: string | null = null;
      try {
        const r = await SecureStoragePlugin.get({ key: KEY });
        raw = r.value || null;
      } catch {
        raw = null;
      }
      if (!raw) {
        // One-time migration from the earlier plaintext localStorage session.
        const legacy = localStorage.getItem(KEY);
        if (legacy) {
          await SecureStoragePlugin.set({ key: KEY, value: legacy });
          localStorage.removeItem(KEY);
          raw = legacy;
        }
      }
      return raw ? (JSON.parse(raw) as Session) : null;
    }
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

export async function saveSession(session: Session): Promise<void> {
  const raw = JSON.stringify(session);
  try {
    if (native()) {
      await SecureStoragePlugin.set({ key: KEY, value: raw });
      localStorage.removeItem(KEY);
    } else {
      localStorage.setItem(KEY, raw);
    }
  } catch (e) {
    console.warn('[replay12] secure session save failed', e);
  }
}

export async function clearSession(): Promise<void> {
  try {
    if (native()) {
      try {
        await SecureStoragePlugin.remove({ key: KEY });
      } catch {
        /* key may already be absent */
      }
    }
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
