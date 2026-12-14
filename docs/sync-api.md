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
- Reserved for later: `youtube:<video id>`.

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
{"delete": true, "media": true, "transcode": true, "qualities": ["360p", "audio"]}
```
- `delete`: true when both `GANYMEDE_URL` and `GANYMEDE_API_KEY` are set.
- `media`: true when `MEDIA_ROOT` is set.
- `transcode`: true when `MEDIA_ROOT` is set, ffmpeg was found at startup and `TRANSCODE` is not `off`.
- `qualities`: the lower qualities `/v1/hls` can make (empty when `transcode` is false). Older servers omit
  `transcode` and `qualities`: treat that as none.

## Delete video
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
`GET` / `HEAD` `/v1/media/ganymede/{path}` streams a file from the directory named by the `MEDIA_ROOT` environment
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
from `MEDIA_ROOT` (same `{path}` as the media route) at a lower quality, made on demand by ffmpeg. Bearer token as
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

## Sources (planned, not implemented)
`GET /v1/sources` will list configured sources (`ganymede`, `youtube:<channel>` ...) and
`GET /v1/sources/{id}/videos` will list videos in a common shape (`key`, `title`, `channel`, `published_at`,
`duration_s`, `thumbnail_url`, `stream_url`) so both clients can show non-Ganymede videos next to VODs
with the same progress keys.
