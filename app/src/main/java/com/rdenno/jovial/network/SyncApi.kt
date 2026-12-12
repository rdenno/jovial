package com.rdenno.jovial.network

import android.net.Uri
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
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

    /** Every Ganymede progress item on the server, or null if they couldn't be fetched. */
    suspend fun fetchAll(): List<SyncItem>? = guarded<List<SyncItem>>("fetch all") {
        client.newCall(request("/v1/progress?prefix=ganymede:").get().build()).execute().use { resp ->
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
