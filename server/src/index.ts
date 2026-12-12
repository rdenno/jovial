import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { openStore } from "./db.js";

const token = process.env.JOVIAL_TOKEN ?? "";
if (!token.trim()) {
  console.error("JOVIAL_TOKEN is required and must not be empty");
  process.exit(1);
}
const port = Number(process.env.PORT || 4810);
const dbPath = process.env.DB_PATH || "./data/jovial.db";

const store = openStore(dbPath);
const app = createApp(store, token);
const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`jovial-server listening on :${info.port} (db: ${dbPath})`);
});

const shutdown = () => {
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
