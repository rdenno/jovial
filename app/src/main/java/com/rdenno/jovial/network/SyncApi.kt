package com.rdenno.jovial.network

import android.net.Uri
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val TAG = "JovialSync"

/** One watch-progress record as stored on the jovial-server (see docs/sync-api.md). */
data class SyncItem(
    val key: String,
    val positionMs: Long,
    val durationMs: Long? = null,
    val watched: Boolean = false,
    val updatedAt: Long = 0L,
    val device: String? = null
)

/** What the sync server can do, from GET /v1/capabilities. */
data class SyncCapabilities(
    val delete: Boolean = false,
    val media: Boolean = false,
    /** Lower qualities the server can transcode to on demand, e.g. "360p" and "audio". */
    val qualities: List<String> = emptyList(),
    /** The server has a YouTube library (YOUTUBE_ROOT is set). */
    val youtube: Boolean = false,
    /** Deleting YouTube videos is switched on (YOUTUBE_DELETE=1). */
    val youtubeDelete: Boolean = false,
    /** The server finds silent / idle sections to skip. */
    val skips: Boolean = false
)

/** A silent or idle section of a video that the player offers to skip. */
data class SkipSegment(
    val startMs: Long,
    val endMs: Long,
    /** True: no sound at all. False: nobody talks and the picture stands still (music may play). */
    val silent: Boolean
)

/** Skippable sections of one video; [pending] while the server hasn't analyzed it yet. */
data class SkipSegments(val pending: Boolean, val segments: List<SkipSegment>)

/** A YouTube channel in the sync server's library, from GET /v1/sources/youtube/channels. */
data class YoutubeChannel(
    val id: String,
    val name: String,
    val videoCount: Int,
    val latestPublishedAt: Long
)

/** One YouTube video in the sync server's library (see docs/sync-api.md). */
data class YoutubeVideo(
    val id: String,
    val title: String,
    val channelId: String,
    val channel: String,
    val publishedAt: Long,
    /** "YYYY-MM-DD" */
    val uploadDate: String,
    val durationSec: Int,
    val width: Int,
    val height: Int,
    /** Path under the server's YouTube root, URL-encoded per segment by the server. */
    val mediaPath: String,
    val thumbPath: String?
) {
    /** The key this video's watch progress is stored under, locally and on the sync server. */
    val progressId: String get() = "$YOUTUBE_ID_PREFIX$id"

    /**
     * A Ganymede-shaped stand-in so the existing player screen and watch-progress code can be
     * reused. Its id is [progressId]; the video and thumbnail URLs come from the sync server, not
     * from this object.
     */
    fun toPlayerVod(): GanymedeVod = GanymedeVod(
        id = progressId,
        title = title,
        duration = durationSec,
        resolution = if (height > 0) "${height}p" else null,
        edges = VodEdges(channel = GanymedeChannel(displayName = channel))
    )
}

/** Local progress ids of YouTube videos start with this (it is also the sync key prefix). */
const val YOUTUBE_ID_PREFIX = "youtube:"

/** One page of YouTube videos plus the total number matching the filter. */
data class YoutubePage(val items: List<YoutubeVideo>, val total: Int)

// The server sends paths already encoded per segment; decoding first makes this safe either way
private fun encodeSyncPath(path: String): String =
    path.trim('/').split("/").joinToString("/") { Uri.encode(Uri.decode(it)) }

/** The video file of a YouTube video, served by the sync server (needs the Bearer token). */
fun youtubeMediaUrl(syncBaseUrl: String, mediaPath: String): String =
    "${syncBaseUrl.trimEnd('/')}/v1/media/youtube/${encodeSyncPath(mediaPath)}"

/** The HLS playlist of a YouTube video at a lower quality ("360p" or "audio"). */
fun youtubeHlsUrl(syncBaseUrl: String, mediaPath: String, quality: String): String =
    "${syncBaseUrl.trimEnd('/')}/v1/hls/youtube/${encodeSyncPath(mediaPath)}/${Uri.encode(quality)}/index.m3u8"

/** Outcome of asking the sync server to delete a video. */
sealed class DeleteResult {
    object Success : DeleteResult()
    object NotConfigured : DeleteResult()
    object NotFound : DeleteResult()
    object AuthFailed : DeleteResult()
    data class Error(val message: String) : DeleteResult()
}

/**
 * Minimal client for the optional jovial-server watch-progress API.
 *
 * Nothing here throws: network, HTTP and parse errors are logged and reported as null / false, so
 * a missing or broken sync server can never affect playback or the library. (Only coroutine
 * cancellation is passed through.)
 */
class SyncApi(baseUrl: String, private val token: String) {
    private val base = baseUrl.trimEnd('/')

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .build()

    // Used right before playback starts, where waiting on a dead server would delay the video
    private val quickClient: OkHttpClient = client.newBuilder()
        .callTimeout(2, TimeUnit.SECONDS)
        .build()

    private fun request(path: String): Request.Builder {
        val builder = Request.Builder().url(base + path)
        if (token.isNotBlank()) {
            builder.header("Authorization", "Bearer ${token.trim()}")
        }
        return builder
    }

    private suspend fun <T> guarded(what: String, block: () -> T?): T? = withContext(Dispatchers.IO) {
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Sync $what failed: ${e.javaClass.simpleName}: ${e.message.orEmpty()}")
            null
        }
    }

    /** Every progress item whose key starts with [prefix], or null if they couldn't be fetched. */
    suspend fun fetchAll(prefix: String = "ganymede:"): List<SyncItem>? = guarded<List<SyncItem>>("fetch all") {
        client.newCall(request("/v1/progress?prefix=" + Uri.encode(prefix)).get().build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                Log.w(TAG, "Sync fetch all: HTTP ${resp.code}")
                return@use null
            }
            val body = resp.body?.string() ?: return@use null
            val array = JSONObject(body).optJSONArray("items") ?: return@use null
            val items = mutableListOf<SyncItem>()
            for (i in 0 until array.length()) {
                parseItem(array.optJSONObject(i))?.let { items.add(it) }
            }
            items
        }
    }

    /** One item with a short (2 s) timeout; null if there is none or it couldn't be fetched. */
    suspend fun fetchOne(key: String): SyncItem? = guarded<SyncItem>("fetch one") {
        quickClient.newCall(request("/v1/progress/" + Uri.encode(key)).get().build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                if (resp.code != 404) Log.w(TAG, "Sync fetch one: HTTP ${resp.code}")
                return@use null
            }
            val body = resp.body?.string() ?: return@use null
            parseItem(JSONObject(body))
        }
    }

    /**
     * Stores [item]. True when the server took it (a write the server ignores because it holds a
     * newer one still counts), or rejected it as invalid, which retrying would not fix.
     */
    suspend fun putProgress(item: SyncItem): Boolean {
        val result = guarded<Boolean>("push") {
            val json = JSONObject()
                .put("position_ms", item.positionMs)
                .put("watched", item.watched)
                .put("updated_at", item.updatedAt)
                .put("device", item.device ?: "android")
            val duration = item.durationMs
            if (duration != null) {
                json.put("duration_ms", duration)
            }
            val body = json.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
            client.newCall(request("/v1/progress/" + Uri.encode(item.key)).put(body).build()).execute().use { resp ->
                if (!resp.isSuccessful) Log.w(TAG, "Sync push: HTTP ${resp.code}")
                resp.isSuccessful || resp.code == 400
            }
        }
        return result == true
    }

    /** What the server supports, or null if it couldn't be fetched (old server, offline). */
    suspend fun fetchCapabilities(): SyncCapabilities? = guarded<SyncCapabilities>("capabilities") {
        client.newCall(request("/v1/capabilities").get().build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                Log.w(TAG, "Sync capabilities: HTTP ${resp.code}")
                return@use null
            }
            val body = resp.body?.string() ?: return@use null
            val obj = JSONObject(body)
            val qualities = obj.optJSONArray("qualities")
            SyncCapabilities(
                delete = obj.optBoolean("delete", false),
                media = obj.optBoolean("media", false),
                qualities = if (qualities == null) emptyList() else {
                    (0 until qualities.length()).mapNotNull { qualities.optString(it).ifBlank { null } }
                },
                youtube = obj.optBoolean("youtube", false),
                youtubeDelete = obj.optBoolean("youtubeDelete", false),
                skips = obj.optBoolean("skips", false)
            )
        }
    }

    /** The sections of the video [key] worth skipping, or null if they couldn't be fetched. */
    suspend fun fetchSkips(key: String): SkipSegments? = guarded<SkipSegments>("skips") {
        client.newCall(request("/v1/skips/" + Uri.encode(key)).get().build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                if (resp.code != 404) Log.w(TAG, "Sync skips: HTTP ${resp.code}")
                return@use null
            }
            val body = resp.body?.string() ?: return@use null
            val obj = JSONObject(body)
            val array = obj.optJSONArray("segments")
            val segments = mutableListOf<SkipSegment>()
            for (i in 0 until (array?.length() ?: 0)) {
                val segment = array?.optJSONObject(i) ?: continue
                val start = (segment.optDouble("start", -1.0) * 1000).toLong()
                val end = (segment.optDouble("end", -1.0) * 1000).toLong()
                if (start < 0L || end <= start) continue
                segments.add(SkipSegment(start, end, silent = segment.optString("kind") == "silence"))
            }
            SkipSegments(pending = obj.optString("status") == "pending", segments = segments)
        }
    }

    /** Asks the server to delete a Ganymede video (files and synced progress). Never throws. */
    suspend fun deleteVod(id: String): DeleteResult = deletePath("/v1/vods/ganymede/" + Uri.encode(id))

    /** Asks the server to delete a YouTube video (its files and synced progress). Never throws. */
    suspend fun deleteYoutubeVideo(id: String): DeleteResult = deletePath("/v1/vods/youtube/" + Uri.encode(id))

    private suspend fun deletePath(path: String): DeleteResult = withContext(Dispatchers.IO) {
        try {
            val deleteClient = client.newBuilder()
                .callTimeout(20, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .build()
            val req = request(path).delete().build()
            val response = try {
                deleteClient.newCall(req).execute()
            } catch (e: IOException) {
                // The server may have deleted the video and only its reply got lost. Asking again settles it:
                // a video that is already gone gives 404. Not over the old connection, which may be dead.
                Log.w(TAG, "Sync delete: no reply (${e.javaClass.simpleName}), asking again")
                ensureActive()
                deleteClient.newBuilder().connectionPool(ConnectionPool()).build().newCall(req).execute()
            }
            response.use { resp ->
                val body = resp.body?.string().orEmpty()
                val errorCode = runCatching { JSONObject(body).optString("error", "") }.getOrDefault("")
                // Newer servers explain failures (e.g. no permission to delete in the YouTube folder)
                val serverMessage = runCatching { JSONObject(body).optString("message", "") }.getOrDefault("")
                when {
                    resp.code == 204 || resp.isSuccessful -> DeleteResult.Success
                    resp.code == 501 || errorCode == "delete_not_configured" -> DeleteResult.NotConfigured
                    resp.code == 404 -> DeleteResult.NotFound
                    errorCode == "ganymede_auth_failed" -> DeleteResult.AuthFailed
                    resp.code == 401 -> DeleteResult.Error("Sync token rejected by the server")
                    else -> {
                        Log.w(TAG, "Sync delete: HTTP ${resp.code} $errorCode")
                        DeleteResult.Error(
                            if (serverMessage.isNotBlank()) serverMessage
                            else if (errorCode.isNotBlank()) "Server error: $errorCode (HTTP ${resp.code})"
                            else "Server error (HTTP ${resp.code})"
                        )
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Sync delete failed: ${e.javaClass.simpleName}: ${e.message.orEmpty()}")
            DeleteResult.Error("Could not reach the sync server (${e.message ?: e.javaClass.simpleName})")
        }
    }

    /** The YouTube channels in the library, newest upload first, or null if they couldn't be fetched. */
    suspend fun fetchYoutubeChannels(): List<YoutubeChannel>? = guarded<List<YoutubeChannel>>("youtube channels") {
        client.newCall(request("/v1/sources/youtube/channels").get().build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                Log.w(TAG, "Sync youtube channels: HTTP ${resp.code}")
                return@use null
            }
            val body = resp.body?.string() ?: return@use null
            val array = JSONObject(body).optJSONArray("items") ?: return@use null
            val channels = mutableListOf<YoutubeChannel>()
            for (i in 0 until array.length()) {
                val obj = array.optJSONObject(i) ?: continue
                val id = obj.optString("id", "")
                if (id.isBlank()) continue
                channels.add(
                    YoutubeChannel(
                        id = id,
                        name = obj.optString("name", "").ifBlank { id },
                        videoCount = obj.optInt("videoCount", 0),
                        latestPublishedAt = obj.optLong("latestPublishedAt", 0L)
                    )
                )
            }
            channels
        }
    }

    /** One page of YouTube videos, newest first, or null if it couldn't be fetched. */
    suspend fun fetchYoutubeVideos(channel: String?, query: String, limit: Int, offset: Int): YoutubePage? =
        guarded<YoutubePage>("youtube videos") {
            val path = StringBuilder("/v1/sources/youtube/videos?limit=$limit&offset=$offset")
            if (!channel.isNullOrBlank()) path.append("&channel=").append(Uri.encode(channel))
            if (query.isNotBlank()) path.append("&q=").append(Uri.encode(query.trim()))
            client.newCall(request(path.toString()).get().build()).execute().use { resp ->
                if (!resp.isSuccessful) {
                    Log.w(TAG, "Sync youtube videos: HTTP ${resp.code}")
                    return@use null
                }
                val body = resp.body?.string() ?: return@use null
                val json = JSONObject(body)
                val array = json.optJSONArray("items") ?: return@use null
                val videos = mutableListOf<YoutubeVideo>()
                for (i in 0 until array.length()) {
                    parseYoutubeVideo(array.optJSONObject(i))?.let { videos.add(it) }
                }
                YoutubePage(items = videos, total = json.optInt("total", videos.size))
            }
        }

    private fun parseYoutubeVideo(obj: JSONObject?): YoutubeVideo? {
        if (obj == null) return null
        val id = obj.optString("id", "")
        val mediaPath = obj.optString("mediaPath", "")
        if (id.isBlank() || mediaPath.isBlank()) return null
        return YoutubeVideo(
            id = id,
            title = obj.optString("title", "").ifBlank { id },
            channelId = obj.optString("channelId", ""),
            channel = obj.optString("channel", ""),
            publishedAt = obj.optLong("publishedAt", 0L),
            uploadDate = obj.optString("uploadDate", ""),
            durationSec = obj.optInt("durationSec", 0),
            width = obj.optInt("width", 0),
            height = obj.optInt("height", 0),
            mediaPath = mediaPath,
            thumbPath = if (obj.isNull("thumbPath")) null else obj.optString("thumbPath", "").ifBlank { null }
        )
    }

    private fun parseItem(obj: JSONObject?): SyncItem? {
        if (obj == null) return null
        val key = obj.optString("key", "")
        val position = obj.optLong("position_ms", -1L)
        if (key.isBlank() || position < 0L) return null
        val duration = if (obj.isNull("duration_ms")) null else obj.optLong("duration_ms", 0L)
        return SyncItem(
            key = key,
            positionMs = position,
            durationMs = duration,
            watched = obj.optBoolean("watched", false),
            updatedAt = obj.optLong("updated_at", 0L),
            device = obj.optString("device", "").ifBlank { null }
        )
    }
}
