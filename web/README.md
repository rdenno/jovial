# Jovial web

A personal, fully custom web client for a self-hosted [Ganymede](https://github.com/Zibbp/ganymede) server
(Twitch VOD archiver). It mirrors the Jovial Android app: a VOD library, a player with synced chat
(Twitch, 7TV, BTTV and FFZ emotes, badges, username colors), and cross-device watch-progress sync
through `jovial-server` (see `../docs/sync-api.md`). It lives in the Jovial repository next to the Android app
(`../app`) and jovial-server (`../server`).

Stack: React 19, react-router 7, TanStack Query 5, Tailwind CSS 4, lucide-react, hls.js (lower qualities only),
Vite 6, strict TypeScript 5.7.

## Features

- **Library** (`/`): responsive card grid, "Continue watching" row, channel chips, text search, infinite scroll,
  progress bars and "Resume at". Filters live in the query string (`?channel=<id>&q=<text>`).
  Ganymede's paginate endpoint has no filter parameters, so filtering is client-side; while a filter is active the
  remaining pages load automatically so the whole archive is searched.
- **YouTube** (needs jovial-server with `YOUTUBE_ROOT`; the tab appears only when `/sync/v1/capabilities` has
  `youtube: true`): the library gets "Twitch" / "YouTube" tabs (`/?source=youtube`, the last tab is remembered in
  `localStorage`). The YouTube tab has channel chips with counts, title search and "Load more" / infinite scroll,
  all done by the server (`/sync/v1/sources/youtube/channels` and `/videos?channel=&q=&limit=&offset=`). Cards show
  thumbnail (`/media/youtube/<thumbPath>`), channel, relative date, duration and a progress bar. The same menu offers
  Mark watched / unwatched, and Delete when `youtubeDelete` is true (`DELETE /sync/v1/vods/youtube/<id>`).
  Player route: `/watch/youtube/:videoId` (optional `?t=`): same controls, quality selector (Native plays
  `/media/youtube/<mediaPath>` directly, no MSE; 360p / Audio use `/hls/youtube/<mediaPath>/<q>/index.m3u8`),
  resume and sync with key `youtube:<id>`, no chat. Below the video: title, channel, date, chapters (ticks on the
  seek bar plus jump buttons) and a collapsible description with clickable links.
- **Quality** (player controls): **Native** (default for every video, labelled with Ganymede's resolution, e.g.
  "Native (720p60)"), **360p** and **Audio only**. The lower qualities are jovial-server's on-demand HLS transcodes
  at `/hls/<path>/<quality>/index.m3u8`, played with hls.js (loaded only when picked; Safari without MSE plays HLS
  natively). They are greyed out unless `/sync/v1/capabilities` lists them. Switching keeps the position and
  play/pause state; if a lower quality fails, the error offers "Switch back to native quality".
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
| `/media/youtube` | `http://localhost:4810/v1/media/youtube` | `JOVIAL_SYNC_URL` |
| `/hls/youtube`   | `http://localhost:4810/v1/hls/youtube`   | `JOVIAL_SYNC_URL` |
| `/media`  | `http://localhost:4810/v1/media/ganymede` | `JOVIAL_SYNC_URL` |
| `/hls`    | `http://localhost:4810/v1/hls/ganymede` | `JOVIAL_SYNC_URL` |

`JOVIAL_DEV_TOKEN` is added as `Authorization: Bearer ...` on `/sync`, `/media` and `/hls` requests by the dev proxy only; it is never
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
- `/media/youtube/...` and `/hls/youtube/...` go to `/v1/media/youtube/` and `/v1/hls/youtube/` (declare them before
  `/media/` and `/hls/`; with nginx `^~` prefix locations the longest prefix wins).
- `/media/...` is proxied to jovial-server `/v1/media/ganymede/...` and `/hls/...` to `/v1/hls/ganymede/...`, both
  with the token injected. Give `/hls/` a read timeout of a minute or more: the first segment after a seek waits
  for ffmpeg.
- Auth failures must answer `401` or redirect to an HTML login page; the app detects both.

Sketch:

```nginx
location /api/  { proxy_pass http://ganymede:4800; }
location /data/ { proxy_pass http://ganymede:4800; }
location /sync/ {
    proxy_pass http://jovial-server:4810/;            # trailing slash strips /sync
    proxy_set_header Authorization "Bearer <token>";
}
location /media/youtube/ {                     # must come before /media/
    proxy_pass http://jovial-server:4810/v1/media/youtube/;
    proxy_set_header Authorization "Bearer <token>";
}
location /hls/youtube/ {                       # must come before /hls/
    proxy_pass http://jovial-server:4810/v1/hls/youtube/;
    proxy_set_header Authorization "Bearer <token>";
    proxy_read_timeout 120s;
}
location /media/ {
    proxy_pass http://jovial-server:4810/v1/media/ganymede/;
    proxy_set_header Authorization "Bearer <token>";
}
location /hls/ {
    proxy_pass http://jovial-server:4810/v1/hls/ganymede/;
    proxy_set_header Authorization "Bearer <token>";
    proxy_read_timeout 120s;
}
location / { root /srv/jovial-web; try_files $uri /index.html; }
```

Third-party emotes are fetched by the browser directly from 7tv.io, api.betterttv.net and cdn.* hosts, and the
Twitch emote CDN is used as a fallback for emotes missing from Ganymede's catalog. Allow those in any
Content-Security-Policy.

## Known gaps

- Ganymede's own HLS rendition is not used (videos with only an HLS rendition will not play in non-Safari
  browsers); hls.js is only used for jovial-server's lower qualities.
- Emote catalog is cached per VOD but never refreshed; clear site data to force a re-download.
- PWA is manifest-only (no service worker, SVG icon only).
