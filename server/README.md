# jovial-server

Optional companion service for the Jovial clients (the Android app and the web UI). It:

- syncs **watch progress**, so a video started on one device resumes on another;
- **deletes videos** through Ganymede's API;
- **streams Ganymede's video files** with a corrected MP4 header (Firefox shows the real duration);
- lists and streams a **YouTube library** that Pinchflat downloads into a folder (channels, search, delete);
- makes **360p and audio-only** versions on demand with ffmpeg, for the clients' quality selector.

API: [../docs/sync-api.md](../docs/sync-api.md).

Node 24, TypeScript, Hono, and the built-in `node:sqlite`. No native modules; transcoding needs `ffmpeg` / `ffprobe` on the PATH (the Docker image includes them).

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `JOVIAL_TOKEN` | (required) | Bearer token for `/v1/*`. The server refuses to start without it. |
| `PORT` | `4810` | |
| `DB_PATH` | `./data/jovial.db` | Directory is created if missing. |
| `MEDIA_ROOT` | (unset) | Directory with Ganymede's videos (mounted read-only). Enables `GET/HEAD /v1/media/ganymede/*`; unset means that route answers 404. |
| `GANYMEDE_URL` | (unset) | Ganymede v5 base URL, e.g. `http://host.docker.internal:4800`. With `GANYMEDE_API_KEY` it enables `DELETE /v1/vods/ganymede/{id}`. |
| `GANYMEDE_API_KEY` | (unset) | Ganymede API key with scope **`vod:admin`**. Never logged or returned. |
| `YOUTUBE_ROOT` | (unset) | Folder with Pinchflat's downloads (mount read-only). Enables the YouTube library, `/v1/media/youtube/*` and `/v1/hls/youtube/*`. Unset means YouTube is off. |
| `YOUTUBE_SCAN_SEC` | `300` | Seconds between rescans of `YOUTUBE_ROOT` (`0` = only at start and on demand). |
| `YOUTUBE_DELETE` | off | `1` enables `DELETE /v1/vods/youtube/{id}`, which deletes files in `YOUTUBE_ROOT` (needs a writable mount). |
| `TRANSCODE` | on | Lower qualities (`/v1/hls/*`). On when `MEDIA_ROOT` or `YOUTUBE_ROOT` is set and ffmpeg is found; `off` disables. |
| `TRANSCODE_MAX_JOBS` | `2` | ffmpeg processes at once; the least recently used is stopped to make room. |
| `TRANSCODE_PRESET` | `veryfast` | x264 preset for 360p. Slower presets save bandwidth but need more CPU. |
| `TRANSCODE_DIR` | `<tmp>/jovial-hls` | Scratch space for segments; emptied at start. A tmpfs works well. |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | |

## Run locally

```sh
npm install
JOVIAL_TOKEN=change-me npm run dev      # watch mode
npm run build && JOVIAL_TOKEN=change-me npm start
npm test
```

## Docker

```sh
cp .env.example .env    # then set a real JOVIAL_TOKEN
docker compose up -d --build
```

The container listens on 4810 and stores data in the `/data` volume.

## Media

With `MEDIA_ROOT` set, the server also streams Ganymede's video files (`GET`/`HEAD /v1/media/ganymede/<path>`, same
relative path as Ganymede's `/data/videos/<path>`), with Range support. For `.mp4` files it rewrites the header on the
fly so Firefox shows the real duration; the file on disk is never modified. Details in
[../docs/sync-api.md](../docs/sync-api.md#media). To enable it, uncomment the read-only volume in `docker-compose.yml` and
set `MEDIA_ROOT=/media/ganymede` in `.env`. Code: `src/media.ts` (route), `src/mp4.ts` (header patcher).

## Lower qualities (360p, audio only)

With `MEDIA_ROOT` set and ffmpeg available, the server offers each Ganymede video as HLS at `360p` (H.264, 30 fps,
about 1 Mbit/s) and `audio` (AAC 128 kbit/s): `GET /v1/hls/ganymede/<path>/<quality>/index.m3u8`, with `<path>` as
in the media route. Nothing is stored ahead of time. The playlist covers the whole video in 6-second segments, and
one ffmpeg process per video and quality makes them as the player asks: it runs up to 2 minutes ahead of the player,
then pauses; a seek outside what it has made restarts it at the new spot (the first segment takes a second or two),
and it stops after 2 minutes without requests. Old segments are deleted as playback moves on.

CPU: in testing, 360p of a 720p60 source encoded at about 8 to 10 times real time on a few cores with `veryfast`, so
one viewer uses a fraction of a core on average; audio only is close to free. `GET /v1/capabilities` lists the qualities (`"qualities": ["360p", "audio"]`)
so clients only offer what works. Code: `src/transcode.ts`, route in `src/app.ts`, tests in `test/transcode.test.ts`
(they run ffmpeg on the fixture; skipped when ffmpeg is missing).

## Deleting videos

With `GANYMEDE_URL` and `GANYMEDE_API_KEY` set, `DELETE /v1/vods/ganymede/{id}` asks Ganymede to delete the VOD
(`DELETE {GANYMEDE_URL}/api/v1/vod/{id}?delete_files=true`, files included) and then removes the watch-progress row.
The key needs the `vod:admin` scope. `GET /v1/capabilities` tells clients whether delete and media are available.
Code: `src/ganymede.ts`, route in `src/app.ts`, tests in `test/delete.test.ts` (mock Ganymede, the real one is never called).

## YouTube library (Pinchflat)

[Pinchflat](https://github.com/kieraneglin/pinchflat) downloads new uploads of chosen channels with yt-dlp into a
folder. Point `YOUTUBE_ROOT` at that folder (mount it read-write if `YOUTUBE_DELETE` is on, read-only otherwise) and the clients can browse and play
them. In Pinchflat use an output template that puts the info file next to the video, for example
`/{{ source_custom_name }}/{{ upload_yyyy_mm_dd }} {{ title }}/{{ title }} [{{ id }}].{{ ext }}`, and turn on
"Download metadata" (the `.info.json`) and thumbnails. The folder layout does not matter to Jovial: every
`<name>.info.json` at any depth that has a video file (`.mp4`, `.m4v`, `.mkv`, `.webm`, `.mov`, `.m4a`, `.mp3`, `.opus`)
with the same base name beside it is one video; `.part`, `.ytdl` and `.f123.*` files are ignored, so a video appears
once its download has finished. A thumbnail is the same base name, or the base name plus `-thumb` (Pinchflat's naming), with `.jpg`, `.jpeg`,
`.webp` or `.png`.

The scanner runs at start and every `YOUTUBE_SCAN_SEC` seconds (also on `POST /v1/sources/youtube/rescan`), keeps
the fields it needs in the `youtube_videos` table, skips files whose size and mtime did not change, and drops rows whose
files are gone. Scans never overlap and one summary line is logged per scan. If the root cannot be read (for example an
unmounted volume) the index is left as it is. Videos stream through the same code as Ganymede's
(`/v1/media/youtube/<path>`, Range, ETag) and get 360p/audio HLS at `/v1/hls/youtube/<path>/<quality>/index.m3u8`.
Watch progress uses the key `youtube:<videoId>`. Pinchflat's own database is not touched by a delete: Pinchflat still
counts the video as downloaded, but its "Sync Files on Disk" action would notice the missing file and queue it again.
To prevent that, a delete also appends the video id to `<YOUTUBE_ROOT>/.jovial-deleted.txt`, and the Pinchflat hook
below refuses to download any id listed there. Code: `src/youtube.ts`, routes in `src/app.ts`, tests in `test/youtube.test.ts`.

### Deleting YouTube videos: permissions

Deleting removes files the downloader wrote, so jovial-server must be allowed to change them: it needs write access
to `YOUTUBE_ROOT` (for `.jovial-deleted.txt`) and to every folder holding a video. The image runs as the `node` user
(uid/gid 1000). **Pinchflat runs as root by default** (its image has no `USER`, umask `022`), so its downloads are
owned by `root:root` and a delete fails with `EACCES`. With `YOUTUBE_DELETE=1` the server logs a warning at start
when the root is not writable, and a failed delete answers `500` with the reason (the clients show it); nothing is
changed in that case.

The fix Pinchflat itself recommends is to not run it as root. In Pinchflat's compose file:

```yaml
services:
  pinchflat:
    user: "1000:1000"   # same uid/gid as jovial-server
```

then hand the existing files to that user once, on the host (paths are your Pinchflat volumes):

```sh
sudo chown -R 1000:1000 /path/to/pinchflat/downloads /path/to/pinchflat/config
```

Check with `ls -ln /path/to/pinchflat/downloads`: owner and group should read `1000 1000`. Alternatives: give
jovial-server the downloads' group (`group_add: ["<gid>"]` in its compose service) and make the folder group-writable
(`chmod -R g+w`, Pinchflat `UMASK=002` for new files), or run jovial-server as root (`user: root`; not recommended).

### Only some videos of a channel (description filter)

Pinchflat can filter a source by title, duration and date, but not by description. For that, use its lifecycle
hook: [`deploy/pinchflat/lifecycle`](../deploy/pinchflat/lifecycle) runs before each download and refuses videos whose
description lacks a given text, which makes Pinchflat mark them "prevent download" for good. Copy it to
`<pinchflat config>/extras/user-scripts/lifecycle` (executable), and next to it a `description-filters.json` that maps a
source's custom name (or its Pinchflat id) to the text, like
[`description-filters.example.json`](../deploy/pinchflat/description-filters.example.json):

```json
{ "Northernlion": "This is fresh for YouTube content" }
```

The match is case-insensitive. If the description Pinchflat indexed lacks the text, the script asks yt-dlp for the
full description before deciding, and lets the video through if that lookup fails. Decisions are logged to
`/config/logs/description-filter.log`. Sources not in the file download normally. The same hook also refuses videos deleted through Jovial (ids in
`/downloads/.jovial-deleted.txt`, see above), for every source. Set a download cutoff date on the
source so only new uploads are checked.
