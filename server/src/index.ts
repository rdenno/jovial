import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { openStore } from "./db.js";
import { createYoutubeIndex, youtubeRootWritable } from "./youtube.js";
import { Transcoder, ffmpegAvailable } from "./transcode.js";
import { SkipService, listGanymedeVideos, listYoutubeVideos, skipConfigFromEnv, workerAnalyze } from "./skips.js";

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
const mediaRoot = process.env.MEDIA_ROOT || undefined;
const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const transcodeOff = /^(0|off|false|no)$/i.test(process.env.TRANSCODE?.trim() ?? "");
let transcoder: Transcoder | undefined;
const youtubeRoot = process.env.YOUTUBE_ROOT?.trim() || undefined;
const youtubeDelete = /^(1|on|true|yes)$/i.test(process.env.YOUTUBE_DELETE?.trim() ?? "");
if ((mediaRoot || youtubeRoot) && !transcodeOff) {
  if (ffmpegAvailable(ffmpeg)) {
    transcoder = new Transcoder({
      ffmpeg,
      ffprobe: process.env.FFPROBE_PATH || "ffprobe",
      dir: process.env.TRANSCODE_DIR || undefined,
      maxJobs: Number(process.env.TRANSCODE_MAX_JOBS) || undefined,
      preset: process.env.TRANSCODE_PRESET || undefined,
    });
  } else {
    console.log(`transcoding off: ${ffmpeg} not found`);
  }
}
const youtube = youtubeRoot ? createYoutubeIndex(store.db, youtubeRoot) : undefined;
if (youtubeRoot && youtubeDelete) {
  // Deleting needs write access to the downloader's folder; say so now rather than at the first delete
  void youtubeRootWritable(youtubeRoot).then((problem) => {
    if (problem) console.warn(`YOUTUBE_DELETE is on, but deletes will fail: ${problem}`);
  });
}
// Silence / idle detection: on when there is ffmpeg and a video folder it can list, unless SKIP_DETECTION=off
const skipsOff = /^(0|off|false|no)$/i.test(process.env.SKIP_DETECTION?.trim() ?? "");
let skips: SkipService | undefined;
if (!skipsOff && ((mediaRoot && ganymedeUrl) || youtube) && ffmpegAvailable(ffmpeg)) {
  skips = new SkipService(store.db, {
    config: skipConfigFromEnv(process.env),
    analyze: workerAnalyze(ffmpeg),
    list: async () => [
      ...(mediaRoot && ganymedeUrl ? await listGanymedeVideos(ganymedeUrl, mediaRoot) : []),
      ...(youtube ? listYoutubeVideos(youtube) : []),
    ],
    log: console.log,
  });
}
const app = createApp(store, token, console.log, {
  mediaRoot,
  transcoder,
  ganymede: ganymedeUrl && ganymedeKey ? { url: ganymedeUrl, apiKey: ganymedeKey } : undefined,
  youtube: youtube ? { index: youtube, allowDelete: youtubeDelete } : undefined,
  skips,
});
const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`jovial-server listening on :${info.port} (db: ${dbPath}, media: ${process.env.MEDIA_ROOT || "off"}, delete: ${ganymedeUrl && ganymedeKey ? "on" : "off"}, transcode: ${transcoder ? "on" : "off"}, youtube: ${youtubeRoot ? (youtubeDelete ? "on, delete on" : "on") : "off"}, skips: ${skips ? "on" : "off"})`);
  skips?.start(300);
  youtube?.start(Number(process.env.YOUTUBE_SCAN_SEC) >= 0 && process.env.YOUTUBE_SCAN_SEC ? Number(process.env.YOUTUBE_SCAN_SEC) : 300);
});

const shutdown = () => {
  skips?.close();
  youtube?.close();
  transcoder?.close();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
