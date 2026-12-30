# Replay 12 (WMP12 cleanroom web player)

Windows Media Player 12 look and object model on the web, backed by the user's own
Jellyfin or Plex server. No WMP binaries are used at runtime. Store name is
**Replay 12** (Android package `au.com.tekonline.replay12`); see
`docs/projects/replay12-play-store-release-20261230.md` in the IT workspace for the
Google Play release runbook.

## Run

```powershell
cd "C:\Users\jcian\OneDrive\Desktop\IT\WMP reverse engineered"
npm install        # first time only
npm run dev        # http://127.0.0.1:5173
```

Dev auto-login: `.env.local` (gitignored) holds `VITE_WMP_DEV_SERVER`, `VITE_WMP_DEV_USER`
and `VITE_WMP_DEV_PASS`. Without it, the app shows a login screen (Jellyfin server,
username, password). The account is the dedicated Jellyfin user `wmpweb`
(non-admin, playback + download + content deletion).

Production build: `npm run build` → `dist/`.

## What works (v0.1, verified 2026-12-23)

- Library: 6,931 songs loaded from Jellyfin in pages (500/page, 4 pages in parallel),
  cached in IndexedDB so later loads are instant.
- Views: Songs (virtualised list, ~24 px rows), Artist / Album / Genre (double-click to
  scope), Playlists, Now playing (art + queue).
- Sortable columns (Title, Length, Artist, Album, Genre, Year, Plays), search box filters
  title/artist/album/genre.
- Playback via `<audio>` + `?static=true` Jellyfin stream URL (Range/206, seek works).
- Transport: play/pause, stop, prev, next, shuffle, repeat off/all/one, seek slider,
  volume, mute, delete current.
- Delete: right-click a song row or use the trash button in the transport; confirms first,
  then `DELETE /Items/{id}` (hard delete on the server share).
- WMP model types: `WMPPlayState` (13 values), `WMPOpenState` (22), WMP attribute names
  (`WM/AlbumTitle`, `Author`, `WM/Genre`, `PlayCount`, …).

## Layout

| File | Purpose |
|---|---|
| `src/wmp/model.ts` | WMP enums, `WmpMedia`, `getItemInfo`, `formatDuration`, sorting |
| `src/wmp/player.ts` | Zustand store + single `HTMLAudioElement`, state machine, queue |
| `src/jellyfin/client.ts` | Jellyfin REST: login, paged `getAllAudio`, playlists, delete |
| `src/jellyfin/cache.ts` | IndexedDB key/value snapshot cache (legacy) |
| `src/jellyfin/libraryDb.ts` | Local library DB: IndexedDB stores `tracks` / `albums` / `artists` / `meta` + indexes (warm load ~100 ms for 6925 tracks) |
| `src/App.tsx` | Login, title bar, sidebar, virtualised lists, Now Playing, transport |
| `src/styles.css` | WMP12-style dark blue chrome + white library list |

## Known limits (v0.1)

- No tag editing (Jellyfin API has none). Ratings are the 0–100 attribute; Jellyfin only
  stores a favourite bool — app-side ratings not implemented yet.
- Jellyfin playlists exist but are mostly empty (10 of 12 return 0 items); "play playlist"
  still loads whatever items they have.
- Delete is a hard delete (no trash) and the browser tab must stay open to see it.
- WMA/WMV need Jellyfin transcoding (drop `static=true`); only `?static=true` is used today.
- No lyrics, visualisations, gapless, or drag-and-drop playlist editing yet.

## v0.2 (2026-12-23)

- Album view: letter-grouped tile grid (96 px art, album + artist) with the WMP12 header row
  `Album | Album artist | Genre | Release year | Count | Length | Rating`.
- Artist view: artist index → artist page with album groups (art, title, artist, genre, year) and
  the WMP12 track table `# | Title | Length | Rating | Contributing artist | Composer | Size | Parental rating`.
- Settings modes renamed to the wmp.dll names: `shuffle`, `loop`, `autoRewind`, `showFrame`.
- Spec / captures: `docs/research/wmp12-reverse/ui/`.
