# Jovial

Lightweight clients for [Ganymede](https://github.com/Zibbp/ganymede), the self-hosted Twitch VOD archiver. The repository holds three parts that work together:

| Part | Folder | What it is |
|---|---|---|
| **Android app** | [`app/`](app) | Native client: Kotlin, Jetpack Compose, Media3 (ExoPlayer). |
| **Web UI** | [`web/`](web) | Browser client with the same features: React, Vite, Tailwind. See [web/README.md](web/README.md). |
| **jovial-server** | [`server/`](server) | Optional companion service: cross-device watch progress, deleting videos, Firefox-friendly MP4 streaming, and 360p / audio-only transcoding. See [server/README.md](server/README.md). |

Both clients read the library, videos and chat straight from Ganymede. jovial-server is optional: without it each client keeps progress locally and offers only the native quality. It can also serve a **YouTube library** (see below).

```
Android app ─┬──────────────► Ganymede (/api, /data)
             └─ sync token ─► jovial-server ──► Ganymede videos (read-only), ffmpeg
Web UI ── nginx + auth proxy ─┬─► Ganymede
                              └─► jovial-server (nginx adds the token)

Pinchflat (yt-dlp) ─► downloaded channel videos ─► jovial-server ─► YouTube tab in both clients
```

## Features (both clients)

- **Library**: VOD grid with thumbnails and watch-progress bars; the web UI adds a "Continue watching" row, channel filters and search.
- **Player with synchronized chat**: chat follows playback time, seeks and scrubbing, with Twitch, 7TV, BetterTTV and FrankerFaceZ emotes (animated WebP / GIF), badges and username colors.
  - **Side-by-side**, **overlay** (semi-transparent floating chat) and **hidden** chat modes; chat on either side, swappable in one tap.
  - Adjustable chat width (18% to 45%), font size and overlay opacity, remembered between sessions.
- **Quality selector**: **Native** (the file as Ganymede archived it, usually 720p) is the default for every video; **360p** and **Audio only** are made on demand by jovial-server. Switching keeps the position and play/pause state.
- **Cross-device progress sync** (optional, needs jovial-server): a video started on one device resumes on another; the newest position wins.
- **Per-video menu (⋮)**: mark watched / unwatched, or delete the video from the server (needs jovial-server with delete enabled).

### YouTube (optional, needs jovial-server)

[Pinchflat](https://github.com/kieraneglin/pinchflat) downloads new uploads from the channels you pick into a folder. jovial-server scans that folder (`YOUTUBE_ROOT`) and serves the videos, thumbnails and metadata; both clients then show a **YouTube** tab next to the Twitch library, with channel chips, title search, the same ⋮ menu (mark watched / unwatched, delete when `YOUTUBE_DELETE=1`), progress sync and the Native / 360p / Audio only quality selector. YouTube videos have no chat. Setup is in [server/README.md](server/README.md), including a Pinchflat hook ([deploy/pinchflat](deploy/pinchflat)) that only downloads a channel's videos whose description contains a given text.

Android only: immersive fullscreen, picture-in-picture, background playback with a media notification, a player volume slider and an option to ignore audio focus. Web only: keyboard shortcuts, sprite-thumbnail scrub preview, playback speed.

## Android app

Connect screen: your Ganymede URL (LAN or a private network such as ZeroTier / Tailscale), an optional Ganymede API key, and optionally the jovial-server URL and token for sync, delete and lower qualities.

With a jovial-server that has a YouTube library, the library screen gets a **Twitch / YouTube** tab row. The YouTube tab has channel chips, a title search and a video grid; tapping a video opens the same player without the chat panel. Its videos, thumbnails and lower qualities are fetched from jovial-server with the sync token (sent as a Bearer header), and watch progress syncs under `youtube:<id>`.

Download the latest APK (`jovial.apk`) from [Releases](https://github.com/rdenno/jovial/releases), or build it:

```bash
./gradlew assembleDebug
```

The APK is written to `app/build/outputs/apk/debug/app-debug.apk`. CI builds an APK on every push; pushing a `v*` tag that matches `versionName` publishes a release with the notes in [.github/release-notes.md](.github/release-notes.md).

## Web UI

A static single-page app served from the same origin as Ganymede and jovial-server, behind an auth proxy (for example Authelia). Development, build and the nginx setup are in [web/README.md](web/README.md); [deploy/](deploy) has an nginx template and a deploy script.

```bash
cd web
npm install
npm run dev
```

## jovial-server

Node 24 + SQLite, one Docker container. API reference: [docs/sync-api.md](docs/sync-api.md).

```bash
cd server
cp .env.example .env    # set JOVIAL_TOKEN, and MEDIA_ROOT for media / transcoding
docker compose up -d --build
```

## Repository layout

```
app/       Android app
web/       Web UI
server/    jovial-server
docs/      jovial-server API
deploy/    nginx template and deploy script for the web UI
notes/     original design notes
```
