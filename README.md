# Replay 12

**The classic desktop media player experience, rebuilt for Android, iOS and the web — for your own Jellyfin or Plex music library.**

Replay 12 brings back the dense, fast, blue-chrome media player layout people actually grew up with: a library tree, a full-width song table with sortable columns, artist and album index views, a Now Playing screen with a queue, and the familiar transport bar. Only now it runs on your phone, tablet and browser, backed by your own media server, with a clean-room codebase.

![Replay 12](assets/play/feature-graphic-1024x500.png)

> **Status:** pre-release. iPhone builds are on **TestFlight** (join via https://github.com/jcianci12/replay12 or the TestFlight invite); Android release build is ready for Google Play internal testing. App store submission is in progress.

## Why Replay 12

Modern music apps hide your library behind recommendations, streaming tabs and giant album covers. Replay 12 does the opposite:

- **Your library, your server** — connects to your Jellyfin or Plex server. No Replay 12 account, no cloud, no telemetry, nothing sold.
- **Classic desktop layout** — the compact list density, letter-grouped album tiles, artist pages with track tables, and a transport that is always there.
- **Instant start** — the library is cached on the device (IndexedDB); a warm start shows 7,000 tracks in about 0.3 seconds, even offline.
- **Close to real-time** — Jellyfin WebSocket `LibraryChanged` events refresh the library within seconds; a two-minute freshness check covers Plex and dropped sockets.
- **Made to be touched** — responsive phone layout, notch / Dynamic Island safe areas, keyboard-aware dialogs, double-tap to play like double-click did.
- **Private by design** — server tokens live in the iOS Keychain / Android EncryptedSharedPreferences, passwords are never stored, and adaptive logging strips URLs of tokens.
- **Clean-room** — no Microsoft binaries, DLLs, resources or artwork. Behaviours and layout were reimplemented from published documentation and a written model spec.

## What works today

- **Library views:** Songs (virtualised list, ~24 px rows), Artist index and artist pages, Album tiles (letter-grouped), Genres, Playlists.
- **Playback:** play / pause / stop / previous / next, seek slider, volume, mute, shuffle, repeat (loop), auto-rewind, queue with drag-to-add, save list as a server playlist, delete track (with confirm).
- **Columns:** drag header dividers to resize; widths are remembered per table; right-click a divider to reset.
- **Servers:** Jellyfin (username + password) and Plex (Sign in with Plex PIN flow or server URL + token).
- **Cache + sync:** device library cache keyed by account (not by URL, so switching between LAN and VPN addresses keeps the cache), cached playlists, manual refresh button, 2-minute freshness tick, Jellyfin WebSocket updates.
- **Secure session storage:** iOS Keychain / Android EncryptedSharedPreferences; web falls back to localStorage.
- **Platforms:** Android (Capacitor 8, release AAB signed), iOS (Capacitor 8, CI-built unsigned IPA for Sideloadly / TestFlight later), web (Vite dev/preview).

## Roadmap

- [ ] Google Play internal testing, then production listing
- [ ] Apple Developer Program, TestFlight, App Store submission
- [ ] Android background playback + lock-screen media controls
- [ ] Plex path verified against a live Plex server (library, streaming, playlists, delete)
- [ ] Playlist editing and smart playlists
- [ ] Star ratings mapped to the server
- [ ] Public privacy policy page for store listings

## Architecture

| Area | Where |
|---|---|
| UI (React 19 + TS) | `src/App.tsx`, `src/styles.css` |
| Player store + single `HTMLAudioElement` | `src/wmp/player.ts`, `src/wmp/model.ts` |
| Server adapters (Jellyfin / Plex) | `src/jellyfin/client.ts`, `src/plex/client.ts`, `src/backend/` |
| Jellyfin WebSocket events | `src/backend/realtime.ts` |
| Device cache (IndexedDB) | `src/jellyfin/libraryDb.ts` |
| Secure session storage | `src/storage/sessionStore.ts` |
| Resizable columns + persisted UI state | `src/ui/columns.ts`, `src/ui/uiState.ts` |
| Optional remote logging | `src/logging/logger.ts`, `tools/log-sink.py` |
| Android / iOS shells | `android/`, `ios/`, `capacitor.config.ts` |

## Build and run

Requirements: Node 22+, Java 21 and the Android SDK for Android builds; iOS builds run in GitHub Actions (`macos-latest`) — see `.github/workflows/ios-ipa.yml`.

```bash
npm install
npm run dev              # http://127.0.0.1:5173
npm run build            # production web bundle -> dist/
npm run android:sync     # build + sync Capacitor Android project
npm run android:aab      # signed release bundle (needs android/keystore.properties)
```

Optional environment (`.env.local`, never committed):

- `VITE_WMP_DEV_SERVER`, `VITE_WMP_DEV_USER`, `VITE_WMP_DEV_PASS` — dev auto-login.
- `VITE_LOG_ENDPOINT` — POST JSON log batches to a sink (see `tools/log-sink.py`). Off by default.

iOS: push to `master` (or run the `iOS unsigned IPA` workflow manually), download the artifact, then sign and install on a device with Sideloadly using your own Apple ID (free account = 7-day builds; Apple Developer Program for TestFlight and the App Store).

## Privacy

Replay 12 talks only to the server URL you enter. There is no Replay 12 backend, no analytics, no tracking. Server credentials are stored in the platform secure store; passwords are not kept. Remote logging is opt-in (endpoint configured at build or runtime) and redacts tokens from URLs.

## Support

Replay 12 is free and open source, built in spare time. If you want to help get it onto the app stores:

[![Ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/jonc43809)

## Disclaimer

Replay 12 is an independent, clean-room project. It is not affiliated with, endorsed by, or sponsored by Microsoft, Plex, or Jellyfin. No Microsoft code, resources or artwork are included. All product names and trademarks belong to their owners.

## Licence

MIT — see [LICENSE](LICENSE).
