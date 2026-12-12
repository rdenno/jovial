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
const ganymedeUrl = process.env.GANYMEDE_URL?.trim();
const ganymedeKey = process.env.GANYMEDE_API_KEY?.trim();
const app = createApp(store, token, console.log, {
  mediaRoot: process.env.MEDIA_ROOT || undefined,
  ganymede: ganymedeUrl && ganymedeKey ? { url: ganymedeUrl, apiKey: ganymedeKey } : undefined,
});
const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`jovial-server listening on :${info.port} (db: ${dbPath}, media: ${process.env.MEDIA_ROOT || "off"}, delete: ${ganymedeUrl && ganymedeKey ? "on" : "off"})`);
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
