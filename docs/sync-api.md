# jovial-server API (v1)

`jovial-server` is a small companion service for the Jovial clients (Android app and web UI).
It stores **watch progress** so a video started on one device resumes on another, deletes videos through
Ganymede, streams Ganymede's video files with a fixed MP4 header, and transcodes them to **360p / audio only**
on demand. Later it may also aggregate **video sources** other than Ganymede (for example chosen YouTube channels).

## Basics
- JSON over HTTP. Default port `4810`.
- Every `/v1/*` route requires `Authorization: Bearer <token>` (the `JOVIAL_TOKEN` env var on the server).
  A reverse proxy may inject this header on behalf of a browser that is already authenticated some other way.
  Missing or wrong token: `401 {"error":"unauthorized"}`.
- `GET /health` needs no token and returns `{"ok":true}`.
- CORS is open (`*`, including the `Authorization` header); the token is the protection.

## Progress keys
A key names one video across all sources: `<source>:<id>`.
- Ganymede VOD: `ganymede:<vod uuid>`, for example `ganymede:5e640a5e-f57b-11f1-9bb8-9e5ec532d3d3`.
- YouTube video: `youtube:<video id>`, for example `youtube:dQw4w9WgXcQ`.

Keys must match `^[a-z0-9_-]+:[A-Za-z0-9._~-]{1,200}$`. URL-encode the key in paths (the `:` becomes `%3A`; servers also accept it raw).

## Progress item
```json
{
  "key": "ganymede:5e640a5e-f57b-11f1-9bb8-9e5ec532d3d3",
  "position_ms": 1834000,
  "duration_ms": 8231000,
  "watched": false,
  "updated_at": 1765500000000,
  "device": "android"
}
```
- `position_ms` (int >= 0, required on write)
- `duration_ms` (int >= 0 or null)
- `watched` (bool). Clients set it to true when position >= 95% of duration. Default false.
- `updated_at` (int, Unix epoch **milliseconds**). The client sets it to when the position was recorded.
  If the client omits it the server uses its own clock.
- `device` (short free-text string, e.g. `android`, `web`, max 64 chars, optional)

## Conflict rule
Last write wins **by `updated_at`**. A write whose `updated_at` is older than the stored item's is ignored:
the server returns the stored item with `"applied": false`. Otherwise it stores the write and returns it with `"applied": true`.

## Routes
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/health` | | `{"ok":true}` |
| GET | `/v1/progress` | | `{"items":[item, ...]}` all items, newest `updated_at` first. Optional query `since=<epoch ms>` returns only items with `updated_at > since`; optional `prefix=ganymede:` filters by key prefix. |
| GET | `/v1/progress/{key}` | | `item`, or `404 {"error":"not_found"}` |
| PUT | `/v1/progress/{key}` | `{position_ms, duration_ms?, watched?, updated_at?, device?}` | `item` + `"applied"` |
| POST | `/v1/progress/{key}` | same as PUT | same as PUT. Exists for `navigator.sendBeacon`, which can only POST. Accepts `text/plain` bodies containing JSON too. |
| DELETE | `/v1/progress/{key}` | | `204` |

Validation errors: `400 {"error":"<message>"}`.

## Capabilities
`GET /v1/capabilities` returns what this server can do, so clients can hide features:
```json
{"delete": true, "media": true, "transcode": true, "qualities": ["360p", "audio"], "youtube": true, "youtubeDelete": false, "skips": true}
```
- `delete`: true when both `GANYMEDE_URL` and `GANYMEDE_API_KEY` are set.
- `media`: true when `MEDIA_ROOT` is set.
- `youtube`: true when `YOUTUBE_ROOT` is set (the YouTube library, see "YouTube source"). `youtubeDelete`: true when
  `YOUTUBE_DELETE=1` as well. Older servers omit both: treat that as false.
- `skips`: true when the server finds skippable sections (see "Skippable sections"). Older servers omit it.
- `transcode`: true when `MEDIA_ROOT` or `YOUTUBE_ROOT` is set, ffmpeg was found at startup and `TRANSCODE` is not `off`.
- `qualities`: the lower qualities `/v1/hls` can make (empty when `transcode` is false). Older servers omit
  `transcode` and `qualities`: treat that as none.

## Delete video
(Ganymede. For YouTube see "YouTube source".)

`DELETE /v1/vods/ganymede/{id}` deletes a Ganymede VOD **including its video, chat and thumbnail files**, then removes
the progress item `ganymede:{id}`. The server calls Ganymede v5 `DELETE {GANYMEDE_URL}/api/v1/vod/{id}?delete_files=true`
with `Authorization: Bearer <GANYMEDE_API_KEY>`; that key must have the **`vod:admin`** scope. Timeout 15 s.

| Result | Response |
|---|---|
| Deleted (Ganymede answered 2xx) | `204` |
| `{id}` is not a UUID | `400 {"error":"invalid id"}` |
| `GANYMEDE_URL` / `GANYMEDE_API_KEY` not set | `501 {"error":"delete_not_configured"}` |
| Ganymede has no such VOD | `404 {"error":"not_found"}` |
| Ganymede rejected the key (401/403) | `502 {"error":"ganymede_auth_failed"}` |
| Any other Ganymede failure, or timeout | `502 {"error":"ganymede_error","status":<http status or null>,"message":"<short text>"}` |

On any non-204 result the progress item is left alone. The API key is never logged or returned. This is permanent.

## Media
`GET` / `HEAD` `/v1/media/ganymede/{path}` (and `/v1/media/youtube/{path}`, same behaviour, rooted at `YOUTUBE_ROOT`) streams a file from the directory named by the `MEDIA_ROOT` environment
variable (Ganymede's videos folder, mounted read-only). `{path}` is the same relative path as in Ganymede's
`/data/videos/{path}` URLs, URL-encoded. Needs the bearer token like every `/v1` route.

- `MEDIA_ROOT` unset, or the file missing or not a regular file: `404`. A path containing `..`, a backslash, NUL, an
  absolute path, or anything resolving outside `MEDIA_ROOT` (symlinks included): `400 {"error":"invalid_path"}` or `404`.
- Full HTTP Range support for a single range (`bytes=a-b`, `a-`, `-n`): `206` with `Content-Range`; `416` with
  `Content-Range: bytes */size` when unsatisfiable; `200` without `Range` (a malformed or multi-range `Range` is
  ignored). Always `Accept-Ranges: bytes`.
- `Content-Type` by extension (`mp4`, `jpg`, `png`, `json`, ...), strong `ETag` and `Last-Modified` from size and mtime,
  `If-Range` honoured (a mismatch sends the whole file with `200`), `Cache-Control: private, max-age=3600`.
- Files are streamed from disk; a client that disconnects closes the file immediately.

**Why the MP4 header is patched.** Ganymede records VODs as fragmented MP4
(`-movflags +frag_keyframe+empty_moov+default_base_moof+global_sidx`). Its `moov` has `mvhd` duration 0 and no `mehd`,
so Firefox shows a duration that grows while the file downloads (Chromium and ExoPlayer read the `sidx` index and are
fine). For `.mp4` files the server computes the real duration (max over the top-level `sidx` boxes of
`earliest_presentation_time + sum(subsegment_duration)`, divided by the sidx timescale; per track, the sidx whose
`reference_ID` equals the track id), then serves a header with that duration in `mvhd`, every `tkhd`, and a new `mehd`
box in `mvex`. The 20 bytes for `mehd` are taken from the `udta` box that follows `mvex` (replaced by `mvex` plus a
`free` box), so the `moov` keeps its size and the total file size and every later byte, and thus every offset, are
unchanged. The header (first 4 MB, up to the first `moof`) is read once and cached per path, size and mtime. If the
layout is not as expected the original bytes are served, and a file whose `mvhd` already has a duration is left alone;
the patcher can never make a request fail. Range requests that overlap the header are served from the patched copy,
the rest from disk.

## Lower qualities (HLS)
`GET /v1/hls/ganymede/{path}/{quality}/index.m3u8` and `GET /v1/hls/ganymede/{path}/{quality}/{n}.ts` serve a video
from `MEDIA_ROOT` (same `{path}` as the media route; `/v1/hls/youtube/...` does the same for `YOUTUBE_ROOT`) at a lower quality, made on demand by ffmpeg. Bearer token as
for every `/v1` route; the segment URIs in the playlist are relative, so a proxy may mount the route anywhere.

| `{quality}` | Contents |
|---|---|
| `360p` | H.264 Main, at most 360 lines (never upscaled), 30 fps, about 900 kbit/s; AAC stereo 96 kbit/s |
| `audio` | AAC stereo 128 kbit/s, no video |

- The playlist is a VOD playlist (`#EXT-X-PLAYLIST-TYPE:VOD`, `#EXT-X-ENDLIST`) covering the whole duration in
  6-second MPEG-TS segments `0.ts`, `1.ts`, ... (the last one shorter). The duration comes from the MP4's `sidx`
  index, else from ffprobe. `Content-Type: application/vnd.apple.mpegurl`, `Cache-Control: private, no-cache`.
- Segment `n` starts at exactly `n * 6` seconds of the original video and its timestamps are original-video time,
  so player positions match the native file (chat sync and progress keys are unchanged).
- A segment request may wait a few seconds while ffmpeg starts at that position (up to 45 s before failing).
- Errors: unknown quality or file `404`; bad path `400 {"error":"invalid_path"}`; `n` past the end `404`;
  duration unknown `422 {"error":"duration_unknown"}`; ffmpeg failure or timeout
  `503 {"error":"transcode_failed","message":"..."}`; transcoding off `404`.

## Skippable sections
`GET /v1/skips/{key}` (same keys as progress) lists the dead parts of a video, so a player can offer to skip them:
```json
{"key": "ganymede:5e640a5e-...", "status": "ready",
 "segments": [{"start": 435.6, "end": 455.2, "kind": "silence"}, {"start": 7200.5, "end": 7391, "kind": "idle"}]}
```
Times are seconds of the original video, in order and never overlapping; `end` is where to seek to. `status`:
`ready`; `pending` (not analyzed yet, ask again in a minute: asking moves the video to the front of the queue);
`failed` (given up after 3 tries). Unknown video or detection off: `404`.

A section is one of:
- `silence`: no sound above `SKIP_SILENCE_DB` for `SKIP_SILENCE_SEC` or longer, whatever the picture does.
- `idle`: nobody talks **and** the picture stands still for `SKIP_IDLE_SEC` or longer; music may play ("starting soon",
  "be right back"). Talking over a still picture, or music with a moving picture, is never a section.

| Variable | Default | |
|---|---|---|
| `SKIP_DETECTION` | on | `off` disables it |
| `SKIP_SILENCE_DB` | `-50` | dBFS; higher finds more |
| `SKIP_SILENCE_SEC` | `20` | |
| `SKIP_STILL_PCT` | `2` | percent of the picture that may change between keyframes; higher finds more |
| `SKIP_IDLE_SEC` | `35` | |

Every 5 minutes the server looks for new videos (Ganymede's list and the YouTube folder) and measures them one at a
time in a low-priority child process: one ffmpeg pass over the audio and the keyframes, with speech found by
[Silero VAD](https://github.com/snakers4/silero-vad). Only the measurements are stored (table `skip_features`, a few
KB per video); sections are worked out per request, so changed thresholds apply after a restart without analyzing again.

## YouTube source
A folder of videos that [Pinchflat](https://github.com/kieraneglin/pinchflat) (yt-dlp) downloads, named by
`YOUTUBE_ROOT`. The server indexes every `<base>.info.json` (any depth) that has a media file with the same base name
beside it (`.mp4 .m4v .mkv .webm .mov .m4a .mp3 .opus`; partial downloads are not listed) and an optional thumbnail
(`<base>.jpg|.jpeg|.webp|.png`). It rescans every `YOUTUBE_SCAN_SEC` seconds (default 300) and on demand. When
`YOUTUBE_ROOT` is unset every route below answers `404 {"error":"not_found"}` (delete: `501`), and
`capabilities.youtube` is false. All routes need the bearer token.

| Method | Path | Response |
|---|---|---|
| GET | `/v1/sources/youtube/channels` | `{"items":[{"id","name","videoCount","latestPublishedAt"}]}`, newest upload first |
| GET | `/v1/sources/youtube/videos?channel=<channel id>&q=<text>&limit=<1..200, default 50>&offset=<n>` | `{"items":[Video],"total":n}`, newest first (`publishedAt` desc). `q` matches the title, case-insensitive. A `limit` outside 1..200 is clamped; a non-numeric `limit` or `offset` is `400`. |
| GET | `/v1/sources/youtube/videos/{id}` | `Video`, or `404 {"error":"not_found"}` |
| POST | `/v1/sources/youtube/rescan` | `202 {"started":true}`, or `{"started":false}` when a scan is already running |
| DELETE | `/v1/vods/youtube/{id}` | `204`; see below |

Video:
```json
{"id": "abc123DEF45", "title": "...", "description": "...", "channelId": "UC...", "channel": "...",
 "publishedAt": 1767225600000, "uploadDate": "2026-01-01", "durationSec": 612.0, "width": 1280, "height": 720,
 "viewCount": 1234, "wasLive": false, "chapters": [{"start": 0, "end": 60.5, "title": "Intro"}],
 "mediaPath": "Channel/2026-01-01%20Title/Title%20%5Babc123DEF45%5D.mp4",
 "thumbPath": "Channel/2026-01-01%20Title/Title%20%5Babc123DEF45%5D.jpg"}
```
`publishedAt` is the info file's `timestamp` in ms, else midnight UTC of the upload date. `mediaPath` and `thumbPath`
(`null` without a thumbnail) are relative to `YOUTUBE_ROOT`, with forward slashes and each segment already
URL-encoded: append them as they are to `/v1/media/youtube/` (video and thumbnail) or build the HLS URL
`/v1/hls/youtube/{mediaPath}/{360p|audio}/index.m3u8`. Fields the info file lacks are `null` (numbers) or empty.

**Progress** uses the normal progress API with the key `youtube:{id}` (the 11-character YouTube id).

**Delete.** `DELETE /v1/vods/youtube/{id}` removes the video file, its `.info.json` and its thumbnail (only files
with that base name in that folder), removes the folder if that leaves it empty, deletes the index row and the
progress item `youtube:{id}`, and logs one line. `{id}` must match `[A-Za-z0-9_-]{6,20}` (else `400 {"error":"invalid id"}`).
Every path is re-checked to resolve inside `YOUTUBE_ROOT`. The id is also appended to `<YOUTUBE_ROOT>/.jovial-deleted.txt`
(one per line) so a downloader hook can refuse to fetch it again (see `deploy/pinchflat/lifecycle`).

| Result | Response |
|---|---|
| Deleted | `204` |
| `YOUTUBE_ROOT` unset or `YOUTUBE_DELETE` not `1` | `501 {"error":"delete_not_configured"}` |
| Unknown id | `404 {"error":"not_found"}` |
| A file could not be removed (read-only mount, permissions) | `500 {"error":"delete_failed","code":"EACCES","path":"<relative path>","message":"<readable reason>"}`; nothing is changed (write access is checked before any file is touched), the row and progress are kept |

This is permanent, and Pinchflat's own records are not changed.
