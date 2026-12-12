# jovial-server

Small watch-progress sync service for the Jovial clients (Android app and web UI), so a video started on one device resumes on another. API: [../docs/sync-api.md](../docs/sync-api.md).

Node 24, TypeScript, Hono, and the built-in `node:sqlite`. No native modules.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `JOVIAL_TOKEN` | (required) | Bearer token for `/v1/*`. The server refuses to start without it. |
| `PORT` | `4810` | |
| `DB_PATH` | `./data/jovial.db` | Directory is created if missing. |
| `MEDIA_ROOT` | (unset) | Directory with Ganymede's videos (mounted read-only). Enables `GET/HEAD /v1/media/ganymede/*`; unset means that route answers 404. |
| `GANYMEDE_URL` | (unset) | Ganymede v5 base URL, e.g. `http://host.docker.internal:4800`. With `GANYMEDE_API_KEY` it enables `DELETE /v1/vods/ganymede/{id}`. |
| `GANYMEDE_API_KEY` | (unset) | Ganymede API key with scope **`vod:admin`**. Never logged or returned. |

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

## Deleting videos

With `GANYMEDE_URL` and `GANYMEDE_API_KEY` set, `DELETE /v1/vods/ganymede/{id}` asks Ganymede to delete the VOD
(`DELETE {GANYMEDE_URL}/api/v1/vod/{id}?delete_files=true`, files included) and then removes the watch-progress row.
The key needs the `vod:admin` scope. `GET /v1/capabilities` tells clients whether delete and media are available.
Code: `src/ganymede.ts`, route in `src/app.ts`, tests in `test/delete.test.ts` (mock Ganymede, the real one is never called).
