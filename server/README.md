# jovial-server

Small watch-progress sync service for the Jovial clients (Android app and web UI), so a video started on one device resumes on another. API: [../docs/sync-api.md](../docs/sync-api.md).

Node 24, TypeScript, Hono, and the built-in `node:sqlite`. No native modules.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `JOVIAL_TOKEN` | (required) | Bearer token for `/v1/*`. The server refuses to start without it. |
| `PORT` | `4810` | |
| `DB_PATH` | `./data/jovial.db` | Directory is created if missing. |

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
