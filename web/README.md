# Jovial web

A personal, fully custom web client for a self-hosted [Ganymede](https://github.com/Zibbp/ganymede) server
(Twitch VOD archiver). It mirrors the Jovial Android app: a VOD library, a player with synced chat
(Twitch, 7TV, BTTV and FFZ emotes, badges, username colors), and cross-device watch-progress sync
through `jovial-server` (see `../docs/sync-api.md`).

Stack: React 19, react-router 7, TanStack Query 5, Tailwind CSS 4, lucide-react, Vite 6, strict TypeScript 5.7.

## Features

- **Library** (`/`): responsive card grid, "Continue watching" row, channel chips, text search, infinite scroll,
  progress bars and "Resume at". Filters live in the query string (`?channel=<id>&q=<text>`).
  Ganymede's paginate endpoint has no filter parameters, so filtering is client-side; while a filter is active the
  remaining pages load automatically so the whole archive is searched.
- **Player** (`/watch/:vodId`, optional `?t=<seconds>`): custom controls, sprite-thumbnail scrub preview, speed
  selector, fullscreen of the whole player container (chat included), remembered volume.
  Chat modes: side panel (left or right), overlay, hidden; width, font size and overlay opacity are adjustable
  and stored in `localStorage`.
- **Chat** follows the Android buffering logic: fetch about 30 s ahead, reveal messages as playback reaches them,
  top up when under 15 s remain, reload on seeks. The large Ganymede emote catalog loads in the background
  after the video starts and is cached per VOD in IndexedDB (latest 8 VODs kept).
- **Progress sync**: key `ganymede:<vodId>`. Resumes on open ("Resumed at ... Start over"), then pushes every
  ~10 s while playing, on pause, after a seek settles, and on tab hide / page close via `navigator.sendBeacon`.
  A failed sync only shows a small cloud icon; playback is never affected.
- A 401 or a redirect to an HTML login page from `/api` or `/sync` shows a "Session expired, reload" dialog.

- **Video source**: the player loads `/media/<path>` (jovial-server's media route, which serves Ganymede's
  `/data/videos/<path>` file with a corrected MP4 duration header, so Firefox no longer shows a growing duration).
  Production proxies `/media/` to jovial-server `/v1/media/ganymede/` and adds the token. If the video errors before
  its metadata loads, the player switches once to the original `/data/videos/...` URL (the resume or `?t=` position is
  kept). Thumbnails and sprites stay on `/data/`. The seek bar length is `max(video.duration, vod.duration)`, so it never
  shows a growing bar.

Keyboard: `space`/`k` play-pause, `j`/`l` seek -10/+10 s, left/right arrows seek -5/+5 s, up/down volume,
`f` fullscreen, `c` cycle chat mode, `m` mute.

## Development

```sh
npm install
npm run dev        # http://localhost:5173
```

The dev server proxies the same paths the production proxy serves:

| Path      | Target (default)          | Env override          |
|-----------|---------------------------|-----------------------|
| `/api`    | `http://localhost:4800`   | `JOVIAL_GANYMEDE_URL` |
| `/data`   | same as `/api`            | `JOVIAL_GANYMEDE_URL` |
| `/sync`   | `http://localhost:4810`, prefix stripped | `JOVIAL_SYNC_URL` |
| `/media`  | `http://localhost:4810/v1/media/ganymede` | `JOVIAL_SYNC_URL` |

`JOVIAL_DEV_TOKEN` is added as `Authorization: Bearer ...` on `/sync` and `/media` requests by the dev proxy only; it is never
bundled into the app. If it is unset while the sync server is running, `/sync` answers 401: in dev that is logged
as a warning and treated as "sync unavailable" instead of "session expired". If the sync server is down, the
library and player still work, without progress.

PowerShell example:

```powershell
$env:JOVIAL_DEV_TOKEN = "your-dev-token"; npm run dev
```

## Build

```sh
npm run build      # tsc -b && vite build, output in dist/
```

`dist/` is a static single-page app meant to be served from the site root `/`.

## Deployment expectations (nginx or similar)

The app assumes everything is on one origin, behind an auth proxy (for example Authelia) that has already
authenticated the browser:

- `/` serves `dist/` with an SPA fallback (`try_files $uri /index.html`), so `/watch/<id>` deep links work.
- `/api/...` and `/data/...` are proxied unchanged to Ganymede. `/data/` must support HTTP range requests
  (videos are fragmented MP4 played by a plain `<video>` element).
- `/sync/...` is proxied to jovial-server with the `/sync` prefix stripped
  (`/sync/v1/progress` becomes `/v1/progress`), and the proxy injects `Authorization: Bearer <token>`.
  The browser sends no Authorization header. `sendBeacon` uses POST with a `text/plain` body, which the server accepts.
- Auth failures must answer `401` or redirect to an HTML login page; the app detects both.

Sketch:

```nginx
location /api/  { proxy_pass http://ganymede:4800; }
location /data/ { proxy_pass http://ganymede:4800; }
location /sync/ {
    proxy_pass http://jovial-server:4810/;            # trailing slash strips /sync
    proxy_set_header Authorization "Bearer <token>";
}
location / { root /srv/jovial-web; try_files $uri /index.html; }
```

Third-party emotes are fetched by the browser directly from 7tv.io, api.betterttv.net and cdn.* hosts, and the
Twitch emote CDN is used as a fallback for emotes missing from Ganymede's catalog. Allow those in any
Content-Security-Policy.

## Known gaps

- No HLS playback (videos with only an HLS rendition will not play in non-Safari browsers).
- Emote catalog is cached per VOD but never refreshed; clear site data to force a re-download.
- PWA is manifest-only (no service worker, SVG icon only).
