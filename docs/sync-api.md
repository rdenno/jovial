# jovial-server API (v1)

`jovial-server` is a small companion service for the Jovial clients (Android app and web UI).
Today it stores **watch progress** so a video started on one device resumes on another.
Later it will also aggregate **video sources** other than Ganymede (for example chosen YouTube channels).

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

## Sources (planned, not implemented)
`GET /v1/sources` will list configured sources (`ganymede`, `youtube:<channel>` ...) and
`GET /v1/sources/{id}/videos` will list videos in a common shape (`key`, `title`, `channel`, `published_at`,
`duration_s`, `thumbnail_url`, `stream_url`) so both clients can show non-Ganymede videos next to VODs
with the same progress keys.
