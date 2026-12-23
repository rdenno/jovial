package com.rdenno.jovial.ui

import android.os.SystemClock
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.rdenno.jovial.network.ChatComment
import com.rdenno.jovial.network.DeleteResult
import com.rdenno.jovial.network.GanymedeApi
import com.rdenno.jovial.network.GanymedeEmote
import com.rdenno.jovial.network.GanymedeVod
import com.rdenno.jovial.network.SkipSegments
import com.rdenno.jovial.network.SyncApi
import com.rdenno.jovial.network.SyncCapabilities
import com.rdenno.jovial.network.SyncItem
import com.rdenno.jovial.network.YOUTUBE_ID_PREFIX
import com.rdenno.jovial.network.YoutubeChannel
import com.rdenno.jovial.network.YoutubeVideo
import com.rdenno.jovial.network.youtubeHlsUrl
import com.rdenno.jovial.network.youtubeMediaUrl
import com.rdenno.jovial.network.ThirdPartyEmoteFetcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.updateAndGet
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import kotlin.math.abs

// Chat is fetched this far ahead of playback, then revealed as the video reaches each message
private const val CHAT_FETCH_WINDOW_SECONDS = 30.0
// Fetch the next window once fewer than this many seconds of chat remain buffered
private const val CHAT_PREFETCH_MARGIN_SECONDS = 15.0
private const val MAX_VISIBLE_CHAT = 150

private const val KEY_DISPLAY_MODE = "layout_display_mode"
private const val KEY_CHAT_SIDE = "layout_chat_side" // landscape
private const val KEY_PORTRAIT_CHAT_SIDE = "layout_portrait_chat_side"
private const val KEY_CHAT_WIDTH = "layout_chat_width"
private const val KEY_OVERLAY_OPACITY = "layout_overlay_opacity"
private const val KEY_FONT_SIZE = "layout_font_size"
private const val KEY_IGNORE_AUDIO_FOCUS = "player_ignore_audio_focus"
private const val KEY_PLAYER_VOLUME = "player_volume"

// Optional cross-device progress sync (jovial-server); blank URL means sync is off
const val PREF_SYNC_URL = "sync_url"
const val PREF_SYNC_TOKEN = "sync_token"
private const val PREF_SYNC_DIRTY = "sync_dirty"
private const val SYNC_KEY_PREFIX = "ganymede:"
private const val PROGRESS_TS_PREFIX = "progress_ts_"
private const val PROGRESS_DUR_PREFIX = "progress_dur_"
private const val PUSH_INTERVAL_MS = 15_000L
private const val SINGLE_FETCH_TIMEOUT_MS = 2_500L
private const val YOUTUBE_PAGE_SIZE = 48

/** The key a video's progress has on the sync server: YouTube ids already carry their prefix. */
private fun syncKeyFor(id: String): String =
    if (id.startsWith(YOUTUBE_ID_PREFIX)) id else SYNC_KEY_PREFIX + id

enum class ChatDisplayMode {
    HIDDEN,
    SIDE_BY_SIDE,
    OVERLAY
}

enum class ChatSide {
    LEFT,
    RIGHT
}

/**
 * Playback quality. SOURCE is the file as Ganymede archived it (usually 720p); the others are
 * transcoded on demand by jovial-server and need it set up with transcoding on.
 */
enum class VideoQuality(val serverName: String?, val label: String) {
    SOURCE(null, "Native"),
    P360("360p", "360p"),
    AUDIO("audio", "Audio only")
}

data class PlayerLayoutConfig(
    val displayMode: ChatDisplayMode = ChatDisplayMode.SIDE_BY_SIDE,
    val chatSide: ChatSide = ChatSide.RIGHT,          // Landscape: LEFT / RIGHT of the video
    val portraitChatSide: ChatSide = ChatSide.RIGHT,  // Portrait: LEFT = above, RIGHT = below
    val chatWidthFraction: Float = 0.28f, // 18% to 45% of screen width
    val overlayOpacity: Float = 0.55f,    // Background alpha in Overlay mode
    val fontSizeSp: Float = 13f,
    val useRenderedChatVideo: Boolean = false,
    val ignoreAudioFocus: Boolean = true,
    val playerVolume: Float = 1f
) {
    fun chatSide(isPortrait: Boolean): ChatSide = if (isPortrait) portraitChatSide else chatSide

    fun withChatSide(isPortrait: Boolean, side: ChatSide): PlayerLayoutConfig =
        if (isPortrait) copy(portraitChatSide = side) else copy(chatSide = side)
}

data class EmoteCatalog(
    val byName: Map<String, GanymedeEmote> = emptyMap(),
    val byId: Map<String, GanymedeEmote> = emptyMap()
)

class PlayerViewModel : ViewModel() {
    private var api: GanymedeApi? = null
    private var sharedPrefs: android.content.SharedPreferences? = null

    var serverUrl: String = ""
        private set

    private val _vods = MutableStateFlow<List<GanymedeVod>>(emptyList())
    val vods: StateFlow<List<GanymedeVod>> = _vods.asStateFlow()

    private val _savedProgress = MutableStateFlow<Map<String, Long>>(emptyMap())
    val savedProgress: StateFlow<Map<String, Long>> = _savedProgress.asStateFlow()

    private val _isConnecting = MutableStateFlow(false)
    val isConnecting: StateFlow<Boolean> = _isConnecting.asStateFlow()

    private val _isConnected = MutableStateFlow(false)
    val isConnected: StateFlow<Boolean> = _isConnected.asStateFlow()

    private val _connectionError = MutableStateFlow<String?>(null)
    val connectionError: StateFlow<String?> = _connectionError.asStateFlow()

    private val _layoutConfig = MutableStateFlow(PlayerLayoutConfig())
    val layoutConfig: StateFlow<PlayerLayoutConfig> = _layoutConfig.asStateFlow()

    private val _chatMessages = MutableStateFlow<List<ChatComment>>(emptyList())
    val chatMessages: StateFlow<List<ChatComment>> = _chatMessages.asStateFlow()

    private val _emoteCatalog = MutableStateFlow(EmoteCatalog())
    val emoteCatalog: StateFlow<EmoteCatalog> = _emoteCatalog.asStateFlow()

    // What the sync server supports; null while sync is off or the server hasn't answered
    private val _capabilities = MutableStateFlow<SyncCapabilities?>(null)
    val capabilities: StateFlow<SyncCapabilities?> = _capabilities.asStateFlow()

    // YouTube library from the sync server (only used when capabilities.youtube is true)
    private val _youtubeChannels = MutableStateFlow<List<YoutubeChannel>>(emptyList())
    val youtubeChannels: StateFlow<List<YoutubeChannel>> = _youtubeChannels.asStateFlow()

    private val _youtubeVideos = MutableStateFlow<List<YoutubeVideo>>(emptyList())
    val youtubeVideos: StateFlow<List<YoutubeVideo>> = _youtubeVideos.asStateFlow()

    private val _youtubeTotal = MutableStateFlow(0)
    val youtubeTotal: StateFlow<Int> = _youtubeTotal.asStateFlow()

    private val _youtubeLoading = MutableStateFlow(false)
    val youtubeLoading: StateFlow<Boolean> = _youtubeLoading.asStateFlow()

    private val _youtubeError = MutableStateFlow<String?>(null)
    val youtubeError: StateFlow<String?> = _youtubeError.asStateFlow()

    // Selected channel id (null = all channels) and the title search text
    private val _youtubeChannel = MutableStateFlow<String?>(null)
    val youtubeChannel: StateFlow<String?> = _youtubeChannel.asStateFlow()

    private var youtubeQuery: String = ""
    private var youtubeJob: Job? = null
    private var youtubeLoadedOnce = false

    // One-shot messages for the UI (shown as a toast)
    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    // Null while sync is off. Its calls never throw (see SyncApi)
    private var syncApi: SyncApi? = null
    private var syncConfig: Pair<String, String> = "" to ""
    private var lastPushAtMs = 0L
    // vodId -> local timestamp of the progress last sent (or being sent), to skip duplicate pushes
    private val lastPushedTs = HashMap<String, Long>()

    private var lastSyncedSecond: Double = -1.0
    private var chatJob: Job? = null
    private var prefetchJob: Job? = null
    private var emoteJob: Job? = null

    // Fetched comments sorted by offset, including ones playback has not reached yet
    private var chatBuffer: List<ChatComment> = emptyList()
    // Chat is loaded up to this playback second; negative while a seek fetch is in flight
    private var bufferedUntil: Double = -1.0
    // Bumped on every seek/reset so responses for an old position are discarded
    private var chatGeneration = 0

    fun initPreferences(prefs: android.content.SharedPreferences, cacheDir: File) {
        // The ViewModel outlives activity recreation; only load the saved layout the first time
        val firstInit = sharedPrefs == null
        sharedPrefs = prefs
        GanymedeApi.cacheDir = cacheDir
        loadAllSavedProgress()
        applySyncConfig(
            prefs.getString(PREF_SYNC_URL, "") ?: "",
            prefs.getString(PREF_SYNC_TOKEN, "") ?: ""
        )
        if (firstInit) {
            loadLayoutConfig()
            viewModelScope.launch(Dispatchers.IO) { GanymedeApi.purgeCachedMedia() }
        }
    }

    private fun loadLayoutConfig() {
        val prefs = sharedPrefs ?: return
        val defaults = PlayerLayoutConfig()
        _layoutConfig.value = defaults.copy(
            displayMode = prefs.getString(KEY_DISPLAY_MODE, null)
                ?.let { name -> ChatDisplayMode.entries.firstOrNull { it.name == name } }
                ?: defaults.displayMode,
            chatSide = prefs.getString(KEY_CHAT_SIDE, null)
                ?.let { name -> ChatSide.entries.firstOrNull { it.name == name } }
                ?: defaults.chatSide,
            portraitChatSide = prefs.getString(KEY_PORTRAIT_CHAT_SIDE, null)
                ?.let { name -> ChatSide.entries.firstOrNull { it.name == name } }
                ?: defaults.portraitChatSide,
            chatWidthFraction = prefs.getFloat(KEY_CHAT_WIDTH, defaults.chatWidthFraction),
            overlayOpacity = prefs.getFloat(KEY_OVERLAY_OPACITY, defaults.overlayOpacity),
            fontSizeSp = prefs.getFloat(KEY_FONT_SIZE, defaults.fontSizeSp),
            ignoreAudioFocus = prefs.getBoolean(KEY_IGNORE_AUDIO_FOCUS, defaults.ignoreAudioFocus),
            playerVolume = prefs.getFloat(KEY_PLAYER_VOLUME, defaults.playerVolume).coerceIn(0f, 1f)
        )
    }

    // The rendered-chat video toggle is per VOD, so it is deliberately not persisted, and neither
    // is the HIDDEN chat mode it forces
    private fun saveLayoutConfig(config: PlayerLayoutConfig) {
        val editor = sharedPrefs?.edit() ?: return
        if (!config.useRenderedChatVideo) {
            editor.putString(KEY_DISPLAY_MODE, config.displayMode.name)
        }
        editor
            .putString(KEY_CHAT_SIDE, config.chatSide.name)
            .putString(KEY_PORTRAIT_CHAT_SIDE, config.portraitChatSide.name)
            .putFloat(KEY_CHAT_WIDTH, config.chatWidthFraction)
            .putFloat(KEY_OVERLAY_OPACITY, config.overlayOpacity)
            .putFloat(KEY_FONT_SIZE, config.fontSizeSp)
            .putBoolean(KEY_IGNORE_AUDIO_FOCUS, config.ignoreAudioFocus)
            .putFloat(KEY_PLAYER_VOLUME, config.playerVolume.coerceIn(0f, 1f))
            .apply()
    }

    private fun loadAllSavedProgress() {
        val prefs = sharedPrefs ?: return
        val map = mutableMapOf<String, Long>()
        for ((key, value) in prefs.all) {
            if (key.startsWith("progress_") && !key.startsWith(PROGRESS_TS_PREFIX) &&
                !key.startsWith(PROGRESS_DUR_PREFIX) && value is Long
            ) {
                val vodId = key.removePrefix("progress_")
                map[vodId] = value
            }
        }
        _savedProgress.value = map
    }

    fun getSavedPlaybackPosition(vodId: String): Long {
        return sharedPrefs?.getLong("progress_$vodId", 0L) ?: 0L
    }

    fun savePlaybackPosition(vodId: String, positionMs: Long, durationMs: Long = 0L) {
        if (positionMs <= 0L) return
        val prefs = sharedPrefs
        if (prefs != null) {
            val editor = prefs.edit()
            // The timestamp is only bumped when the position really changed, so merely opening and
            // leaving a video can't make this device's old position look newer than another's
            if (prefs.getLong("progress_$vodId", 0L) != positionMs) {
                editor.putLong("progress_$vodId", positionMs)
                    .putLong("$PROGRESS_TS_PREFIX$vodId", System.currentTimeMillis())
            }
            if (durationMs > 0L) {
                editor.putLong("$PROGRESS_DUR_PREFIX$vodId", durationMs)
            }
            editor.apply()
        }
        _savedProgress.update { it + (vodId to positionMs) }
    }

    // --- Cross-device progress sync (optional; every failure is swallowed) ---

    /** Saves the sync server URL / token (blank URL turns sync off) and starts using them. */
    fun configureSync(rawUrl: String, token: String) {
        val url = GanymedeApi.normalizeServerUrl(rawUrl)
        val cleanToken = token.trim()
        sharedPrefs?.edit()
            ?.putString(PREF_SYNC_URL, url)
            ?.putString(PREF_SYNC_TOKEN, cleanToken)
            ?.apply()
        applySyncConfig(url, cleanToken)
    }

    private fun applySyncConfig(url: String, token: String) {
        if (syncApi != null && syncConfig == (url to token)) return
        syncConfig = url to token
        _capabilities.value = null
        resetYoutube()
        syncApi = if (url.isBlank()) null else runCatching { SyncApi(url, token) }.getOrNull()
    }

    private fun dirtyIds(): Set<String> =
        sharedPrefs?.getStringSet(PREF_SYNC_DIRTY, null)?.toSet() ?: emptySet()

    private fun setDirty(vodId: String, dirty: Boolean) {
        val prefs = sharedPrefs ?: return
        val ids = dirtyIds().toMutableSet()
        val changed = if (dirty) ids.add(vodId) else ids.remove(vodId)
        if (changed) prefs.edit().putStringSet(PREF_SYNC_DIRTY, ids).apply()
    }

    /** Sends the locally stored progress of one video. True if done or nothing needed sending. */
    private suspend fun pushOne(vodId: String): Boolean {
        val sync = syncApi ?: return true
        val prefs = sharedPrefs ?: return true
        val position = prefs.getLong("progress_$vodId", 0L)
        val ts = prefs.getLong("$PROGRESS_TS_PREFIX$vodId", 0L)
        if (position < 0L || ts <= 0L) {
            setDirty(vodId, false)
            return true
        }
        val duration = prefs.getLong("$PROGRESS_DUR_PREFIX$vodId", 0L)
        val item = SyncItem(
            key = syncKeyFor(vodId),
            positionMs = position,
            durationMs = if (duration > 0L) duration else null,
            watched = duration > 0L && position * 100 >= duration * 95,
            updatedAt = ts,
            device = "android"
        )
        lastPushedTs[vodId] = ts
        val ok = runCatching { sync.putProgress(item) }.getOrDefault(false)
        if (ok) {
            // A newer local position has its own push pending; leave its dirty mark alone
            if (prefs.getLong("$PROGRESS_TS_PREFIX$vodId", 0L) == ts) setDirty(vodId, false)
        } else {
            if (lastPushedTs[vodId] == ts) lastPushedTs.remove(vodId)
            setDirty(vodId, true)
        }
        return ok
    }

    /** Retries pushes that failed earlier; stops at the first failure (the server is likely down). */
    private suspend fun flushDirty() {
        for (id in dirtyIds()) {
            if (!pushOne(id)) break
        }
    }

    fun flushDirtyProgress() {
        if (syncApi == null) return
        viewModelScope.launch { flushDirty() }
    }

    /**
     * Records the playback position locally and, with sync on, sends it to the sync server: at
     * most every PUSH_INTERVAL_MS unless [force] (pause, leaving the player, app in background).
     */
    fun syncPlaybackPosition(vodId: String, positionMs: Long, durationMs: Long, force: Boolean) {
        savePlaybackPosition(vodId, positionMs, durationMs)
        if (syncApi == null || positionMs <= 0L) return
        val now = SystemClock.elapsedRealtime()
        if (!force && now - lastPushAtMs < PUSH_INTERVAL_MS) return
        val ts = sharedPrefs?.getLong("$PROGRESS_TS_PREFIX$vodId", 0L) ?: 0L
        if (ts <= 0L) return
        if (lastPushedTs[vodId] == ts && vodId !in dirtyIds()) return
        lastPushAtMs = now
        viewModelScope.launch {
            if (pushOne(vodId)) flushDirty()
        }
    }

    /** The HLS playlist of [vod] at a lower [quality], or null if the sync server can't make it. */
    fun transcodeUrl(vod: GanymedeVod, quality: VideoQuality): String? {
        val name = quality.serverName ?: return null
        val base = syncConfig.first
        if (syncApi == null || base.isBlank() || _capabilities.value?.qualities?.contains(name) != true) return null
        return vod.getTranscodeUrl(base, name)
    }

    /**
     * HTTP client for the player: the shared media client, plus the sync token on requests to the
     * sync server (its transcoded qualities). Ganymede requests are left untouched.
     */
    fun mediaHttpClient(): OkHttpClient = withSyncAuth(GanymedeApi.mediaClient)

    /** The API client (Ganymede key) that also sends the sync token to the sync server: lock-screen artwork. */
    fun artworkHttpClient(): OkHttpClient = withSyncAuth(GanymedeApi.activeClient)

    /** The sync token, for image requests to the sync server (YouTube thumbnails). */
    val syncToken: String get() = syncConfig.second

    private fun withSyncAuth(client: OkHttpClient): OkHttpClient {
        val (base, token) = syncConfig
        if (base.isBlank() || token.isBlank()) return client
        val syncUrl = base.toHttpUrlOrNull() ?: return client
        return client.newBuilder()
            .addInterceptor { chain ->
                val request = chain.request()
                val url = request.url
                if (url.scheme == syncUrl.scheme && url.host == syncUrl.host && url.port == syncUrl.port &&
                    url.encodedPath.startsWith("/v1/")
                ) {
                    chain.proceed(request.newBuilder().header("Authorization", "Bearer $token").build())
                } else {
                    chain.proceed(request)
                }
            }
            .build()
    }

    /** Silent / idle sections of the video [id], or null while the sync server can't say. */
    suspend fun fetchSkips(id: String): SkipSegments? {
        if (_capabilities.value?.skips != true) return null
        return syncApi?.fetchSkips(syncKeyFor(id))
    }

    /** Asks the sync server what it supports (delete etc.). No-op while sync is off. */
    fun loadCapabilities() {
        val sync = syncApi
        if (sync == null) {
            _capabilities.value = null
            return
        }
        viewModelScope.launch {
            val caps = runCatching { sync.fetchCapabilities() }.getOrNull()
            // Ignore the answer if the sync config changed while the request was running
            if (syncApi === sync) _capabilities.value = caps
        }
    }

    /**
     * Deletes [vod] on the server via the sync server. On success it is removed from the list and
     * its local progress is cleared. [onDone] gets null on success or an error message.
     */
    fun deleteVod(vod: GanymedeVod, onDone: (String?) -> Unit) {
        val sync = syncApi
        if (sync == null) {
            onDone("Sync server is not set up.")
            return
        }
        viewModelScope.launch {
            val error = when (val result = sync.deleteVod(vod.id)) {
                is DeleteResult.Success -> null
                is DeleteResult.NotFound -> null // already gone on the server; drop it here too
                is DeleteResult.NotConfigured ->
                    "Delete is not enabled on the sync server."
                is DeleteResult.AuthFailed ->
                    "The sync server could not sign in to Ganymede. Check its Ganymede credentials."
                is DeleteResult.Error -> result.message
            }
            if (error == null) {
                removeLocalProgress(vod.id)
                _vods.update { list -> list.filter { it.id != vod.id } }
                _messages.tryEmit("Deleted \"${vod.title}\"")
            }
            onDone(error)
        }
    }

    private fun removeLocalProgress(vodId: String) {
        sharedPrefs?.edit()
            ?.remove("progress_$vodId")
            ?.remove("$PROGRESS_TS_PREFIX$vodId")
            ?.remove("$PROGRESS_DUR_PREFIX$vodId")
            ?.apply()
        setDirty(vodId, false)
        lastPushedTs.remove(vodId)
        _savedProgress.update { it - vodId }
    }

    /**
     * Marks a video watched (position set to its full length) or unwatched (position 0), and
     * sends that to the sync server if sync is on.
     */
    fun markWatched(vod: GanymedeVod, watched: Boolean) = markWatchedById(vod.id, vod.duration, watched)

    /** Same for a YouTube video (its progress id is "youtube:<id>"). */
    fun markYoutubeWatched(video: YoutubeVideo, watched: Boolean) =
        markWatchedById(video.progressId, video.durationSec, watched)

    private fun markWatchedById(id: String, durationSec: Int, watched: Boolean) {
        val prefs = sharedPrefs ?: return
        val durationMs = durationSec * 1000L
        val position = if (watched) durationMs else 0L
        if (watched && durationMs <= 0L) return
        val editor = prefs.edit()
            .putLong("progress_$id", position)
            .putLong("$PROGRESS_TS_PREFIX$id", System.currentTimeMillis())
        if (durationMs > 0L) editor.putLong("$PROGRESS_DUR_PREFIX$id", durationMs)
        editor.apply()
        _savedProgress.update { it + (id to position) }
        if (syncApi != null) {
            setDirty(id, true)
            viewModelScope.launch {
                if (pushOne(id)) flushDirty()
            }
        }
    }

    /** Fetches all progress from the server, adopts whatever is newer, then retries failed pushes. */
    fun pullProgress() {
        val sync = syncApi ?: return
        viewModelScope.launch {
            val items = runCatching { sync.fetchAll() }.getOrNull() ?: return@launch
            applyRemoteProgress(items)
            // YouTube progress is only on servers with a YouTube library; ignore it if that fails
            val youtubeItems = runCatching { sync.fetchAll(YOUTUBE_ID_PREFIX) }.getOrNull()
            if (youtubeItems != null) applyRemoteProgress(youtubeItems)
            flushDirty()
        }
    }

    /** Before playback: adopts the server's position for this video if it is newer (2 s at most). */
    suspend fun refreshProgressFromServer(vodId: String) {
        val sync = syncApi ?: return
        val item = runCatching {
            withTimeoutOrNull(SINGLE_FETCH_TIMEOUT_MS) { sync.fetchOne(syncKeyFor(vodId)) }
        }.getOrNull() ?: return
        applyRemoteProgress(listOf(item))
    }

    private fun applyRemoteProgress(items: List<SyncItem>) {
        val prefs = sharedPrefs ?: return
        val editor = prefs.edit()
        val updates = mutableMapOf<String, Long>()
        for (item in items) {
            if (item.updatedAt <= 0L) continue
            // Ganymede keys are "ganymede:<id>" locally "<id>"; YouTube keys stay "youtube:<id>"
            val vodId = when {
                item.key.startsWith(SYNC_KEY_PREFIX) -> item.key.removePrefix(SYNC_KEY_PREFIX)
                item.key.startsWith(YOUTUBE_ID_PREFIX) -> item.key
                else -> continue
            }
            if (vodId.isBlank() || vodId == YOUTUBE_ID_PREFIX) continue
            val localTs = prefs.getLong("$PROGRESS_TS_PREFIX$vodId", 0L)
            if (item.updatedAt <= localTs) continue
            editor.putLong("progress_$vodId", item.positionMs)
                .putLong("$PROGRESS_TS_PREFIX$vodId", item.updatedAt)
            val duration = item.durationMs
            if (duration != null && duration > 0L) {
                editor.putLong("$PROGRESS_DUR_PREFIX$vodId", duration)
            }
            updates[vodId] = item.positionMs
            // The server's copy is the newer one, so a failed older push no longer matters
            setDirty(vodId, false)
        }
        if (updates.isNotEmpty()) {
            editor.apply()
            _savedProgress.update { it + updates }
        }
    }

    // --- YouTube library (jovial-server; every failure is swallowed into an error message) ---

    private fun resetYoutube() {
        youtubeJob?.cancel()
        youtubeLoadedOnce = false
        youtubeQuery = ""
        _youtubeChannels.value = emptyList()
        _youtubeVideos.value = emptyList()
        _youtubeTotal.value = 0
        _youtubeChannel.value = null
        _youtubeLoading.value = false
        _youtubeError.value = null
    }

    /** Loads the first page when the YouTube tab opens for the first time. */
    fun ensureYoutubeLoaded() {
        if (!youtubeLoadedOnce) refreshYoutube()
    }

    /** Reloads the channels and the first page of videos for the current filter. */
    fun refreshYoutube() {
        val sync = syncApi ?: return
        youtubeLoadedOnce = true
        youtubeJob?.cancel()
        youtubeJob = viewModelScope.launch {
            _youtubeLoading.value = true
            _youtubeError.value = null
            val channels = sync.fetchYoutubeChannels()
            if (channels != null) _youtubeChannels.value = channels
            val page = sync.fetchYoutubeVideos(_youtubeChannel.value, youtubeQuery, YOUTUBE_PAGE_SIZE, 0)
            if (page != null) {
                _youtubeVideos.value = page.items
                _youtubeTotal.value = page.total
            } else {
                _youtubeError.value = "Could not load YouTube videos from the sync server."
            }
            _youtubeLoading.value = false
        }
    }

    /** Appends the next page (called when the end of the grid is reached). */
    fun loadMoreYoutube() {
        val sync = syncApi ?: return
        if (youtubeJob?.isActive == true) return
        val offset = _youtubeVideos.value.size
        if (offset <= 0 || offset >= _youtubeTotal.value) return
        youtubeJob = viewModelScope.launch {
            _youtubeLoading.value = true
            val page = sync.fetchYoutubeVideos(_youtubeChannel.value, youtubeQuery, YOUTUBE_PAGE_SIZE, offset)
            if (page != null) {
                _youtubeVideos.update { (it + page.items).distinctBy { video -> video.id } }
                _youtubeTotal.value = page.total
            } else {
                _youtubeError.value = "Could not load more YouTube videos."
            }
            _youtubeLoading.value = false
        }
    }

    fun setYoutubeChannel(channelId: String?) {
        if (_youtubeChannel.value == channelId) return
        _youtubeChannel.value = channelId
        refreshYoutube()
    }

    fun setYoutubeQuery(query: String) {
        val clean = query.trim()
        if (clean == youtubeQuery) return
        youtubeQuery = clean
        refreshYoutube()
    }

    /** The video file (SOURCE) or HLS playlist of [video], or null if the server can't offer [quality]. */
    fun youtubeUrl(video: YoutubeVideo, quality: VideoQuality): String? {
        val base = syncConfig.first
        if (syncApi == null || base.isBlank()) return null
        val name = quality.serverName ?: return youtubeMediaUrl(base, video.mediaPath)
        if (_capabilities.value?.qualities?.contains(name) != true) return null
        return youtubeHlsUrl(base, video.mediaPath, name)
    }

    /** The thumbnail URL on the sync server (needs the Bearer token), or null if there is none. */
    fun youtubeThumbUrl(video: YoutubeVideo): String? {
        val base = syncConfig.first
        val thumb = video.thumbPath
        if (syncApi == null || base.isBlank() || thumb.isNullOrBlank()) return null
        return youtubeMediaUrl(base, thumb)
    }

    /** Deletes [video] on the server. [onDone] gets null on success or an error message. */
    fun deleteYoutubeVideo(video: YoutubeVideo, onDone: (String?) -> Unit) {
        val sync = syncApi
        if (sync == null) {
            onDone("Sync server is not set up.")
            return
        }
        viewModelScope.launch {
            val error = when (val result = sync.deleteYoutubeVideo(video.id)) {
                is DeleteResult.Success -> null
                is DeleteResult.NotFound -> null // already gone on the server; drop it here too
                is DeleteResult.NotConfigured -> "Deleting YouTube videos is not enabled on the sync server."
                is DeleteResult.AuthFailed -> "The sync server refused the request."
                is DeleteResult.Error -> result.message
            }
            if (error == null) {
                removeLocalProgress(video.progressId)
                _youtubeVideos.update { list -> list.filter { it.id != video.id } }
                _youtubeTotal.update { (it - 1).coerceAtLeast(0) }
                _messages.tryEmit("Deleted \"${video.title}\"")
            }
            onDone(error)
        }
    }

    fun connectToServer(rawUrl: String, apiKey: String?, onConnected: (() -> Unit)? = null) {
        val normalized = GanymedeApi.normalizeServerUrl(rawUrl)
        if (normalized.isBlank()) {
            _connectionError.value = "Please enter a valid server URL or IP:port."
            return
        }

        serverUrl = normalized
        _isConnecting.value = true
        _connectionError.value = null

        val clientApi = try {
            GanymedeApi.create(serverUrl, apiKey)
        } catch (e: Exception) {
            _isConnecting.value = false
            _connectionError.value = "Invalid URL ($serverUrl): ${e.localizedMessage ?: e.javaClass.simpleName}"
            return
        }
        api = clientApi

        viewModelScope.launch {
            // Try /api/v1/vod/paginate first, then fall back to /api/v1/vod
            val paginateResult = runCatching {
                clientApi.getVodsPaginate(limit = 100, offset = 0).data?.data
                    ?: throw IllegalStateException("Empty pagination response from server")
            }

            val finalResult = if (paginateResult.isSuccess) {
                paginateResult
            } else {
                runCatching {
                    clientApi.getAllVods().data
                        ?: throw (paginateResult.exceptionOrNull()
                            ?: IllegalStateException("Empty VOD response from server"))
                }
            }

            finalResult
                .onSuccess { vodList ->
                    _vods.value = vodList
                    _isConnected.value = true
                    _isConnecting.value = false
                    _connectionError.value = null
                    pullProgress()
                    loadCapabilities()
                    onConnected?.invoke()
                }
                .onFailure { err ->
                    _isConnecting.value = false
                    _connectionError.value =
                        "Could not connect to $serverUrl (${err.localizedMessage ?: err.javaClass.simpleName})"
                }
        }
    }

    fun fetchVods() {
        val currentApi = api ?: return
        _isConnecting.value = true
        _connectionError.value = null
        viewModelScope.launch {
            runCatching {
                currentApi.getVodsPaginate(limit = 100, offset = 0).data?.data
                    ?: currentApi.getAllVods().data.orEmpty()
            }.onSuccess { vodList ->
                _vods.value = vodList
                _isConnecting.value = false
                pullProgress()
                loadCapabilities()
            }.onFailure { err ->
                _isConnecting.value = false
                _connectionError.value =
                    "Failed to refresh VODs: ${err.localizedMessage ?: err.javaClass.simpleName}"
            }
        }
    }

    /** Fresh details for one VOD from the server, or null if they can't be fetched. */
    suspend fun fetchVod(vodId: String): GanymedeVod? {
        val currentApi = api ?: return null
        return runCatching { currentApi.getVod(vodId).data }.getOrNull()
    }

    /**
     * Describes what the server actually returns for a media URL (status, headers and the first
     * bytes), shown when the player can't recognise the response as video. Sends the same
     * request the player's first read does: from the start, no Range header.
     */
    suspend fun describeMediaResponse(url: String): String = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder()
                .url(url)
                .header("Accept-Encoding", "identity")
                .header("Icy-MetaData", "1")
                .build()
            GanymedeApi.mediaClient.newCall(request).execute().use { response ->
                val type = listOfNotNull(
                    response.header("Content-Type") ?: "no content type",
                    response.header("Content-Encoding")?.let { "encoding $it" },
                    response.header("Content-Length")?.let { "$it bytes" }
                ).joinToString(" · ")
                val start = response.peekBody(120).string()
                    .map { if (it.isLetterOrDigit() || it in " <>/=:;,.-_\"'!?{}[]()") it else '·' }
                    .joinToString("")
                    .trim()
                "HTTP ${response.code} · $type · \"$start\""
            }
        }.getOrElse { "Request failed: ${it.javaClass.simpleName} ${it.message.orEmpty()}" }
    }

    fun disconnect() {
        _isConnected.value = false
        _connectionError.value = null
    }

    fun updateLayout(transform: (PlayerLayoutConfig) -> PlayerLayoutConfig) {
        val updated = _layoutConfig.updateAndGet(transform)
        saveLayoutConfig(updated)
    }

    /**
     * Loads VOD emotes from both the Ganymede server (/api/v1/vod/{id}/chat/emotes)
     * and directly from 7TV, BTTV, and FFZ (Global + Channel) so 3rd-party emotes
     * always render even when Ganymede only embeds 1st-party Twitch emotes.
     */
    fun loadEmotesForVod(vod: GanymedeVod) {
        val currentApi = api ?: return
        emoteJob?.cancel()
        _emoteCatalog.value = EmoteCatalog()

        emoteJob = viewModelScope.launch {
            var serverEmotes = emptyList<GanymedeEmote>()
            var thirdPartyEmotes = emptyList<GanymedeEmote>()

            // Third-party emotes take precedence over server emotes with the same name or ID
            fun publishCatalog() {
                val byName = HashMap<String, GanymedeEmote>()
                val byId = HashMap<String, GanymedeEmote>()
                for (emote in serverEmotes + thirdPartyEmotes) {
                    if (emote.id.isNotBlank()) {
                        byId[emote.id] = emote
                    }
                    if (emote.name.isNotBlank()) {
                        byName[emote.name] = emote
                    }
                }
                _emoteCatalog.value = EmoteCatalog(byName = byName, byId = byId)
            }

            // Fetch both sources concurrently: the server catalog embeds every image as base64 and
            // can be tens of MB, so it must not hold up the small 7TV / BTTV / FFZ lists
            launch {
                serverEmotes = runCatching { currentApi.getChatEmotes(vod.id).data.orEmpty() }
                    .getOrDefault(emptyList())
                if (serverEmotes.isNotEmpty()) {
                    publishCatalog()
                }
            }

            launch {
                val channelTwitchId = vod.edges?.channel?.extId?.takeIf { it.isNotBlank() }
                    ?: runCatching { currentApi.getChatUserId(vod.id).data?.toString() }.getOrNull()
                thirdPartyEmotes = ThirdPartyEmoteFetcher.fetchAllThirdPartyEmotes(channelTwitchId)
                if (thirdPartyEmotes.isNotEmpty()) {
                    publishCatalog()
                }
            }
        }
    }

    /**
     * Called with the ExoPlayer's current playback timestamp in seconds.
     * Chat is fetched ahead into a buffer and only shown once playback reaches each message.
     */
    fun onPlaybackPositionUpdate(vodId: String, currentSeconds: Double) {
        if (_layoutConfig.value.displayMode == ChatDisplayMode.HIDDEN) return
        val currentApi = api ?: return

        // Detect seek or initial load (jump > 3 seconds backward or forward, or first sync)
        if (lastSyncedSecond < 0 || abs(currentSeconds - lastSyncedSecond) > 3.0) {
            lastSyncedSecond = currentSeconds
            chatJob?.cancel()
            prefetchJob?.cancel()
            val generation = ++chatGeneration
            chatBuffer = emptyList()
            bufferedUntil = -1.0
            val windowEnd = currentSeconds + CHAT_FETCH_WINDOW_SECONDS

            chatJob = viewModelScope.launch {
                val comments = if (currentSeconds <= 5.0) {
                    // Initial stream playback: Ganymede /chat/seek?start=0 returns empty list because it searches backwards before 0s!
                    // Instead, fetch comments from 0 to the window end so chat is populated immediately!
                    runCatching {
                        currentApi.getChatRange(vodId, 0.0, windowEnd).data.orEmpty()
                    }.getOrDefault(emptyList())
                } else {
                    // Mid-stream seek: fetch comments right before seek AND a window ahead
                    val beforeDeferred = async {
                        runCatching { currentApi.getSeekChat(vodId, currentSeconds, count = 35).data.orEmpty() }.getOrDefault(emptyList())
                    }
                    val afterDeferred = async {
                        runCatching { currentApi.getChatRange(vodId, currentSeconds, windowEnd).data.orEmpty() }.getOrDefault(emptyList())
                    }
                    beforeDeferred.await() + afterDeferred.await()
                }
                if (generation != chatGeneration) return@launch
                chatBuffer = comments.distinctBy { it.id }.sortedBy { it.offsetSeconds }
                bufferedUntil = windowEnd
                revealChat(lastSyncedSecond)
            }
            return
        }

        lastSyncedSecond = currentSeconds
        revealChat(currentSeconds)

        // Normal forward playback: top up the buffer before it runs dry
        val start = bufferedUntil
        if (start >= 0 && start - currentSeconds < CHAT_PREFETCH_MARGIN_SECONDS && prefetchJob?.isActive != true) {
            val end = start + CHAT_FETCH_WINDOW_SECONDS
            val generation = chatGeneration
            prefetchJob = viewModelScope.launch {
                // On failure bufferedUntil is unchanged, so the next tick retries
                runCatching {
                    currentApi.getChatRange(vodId, start, end).data.orEmpty()
                }.onSuccess { newComments ->
                    if (generation != chatGeneration) return@onSuccess
                    chatBuffer = (chatBuffer + newComments)
                        .distinctBy { it.id }
                        .sortedBy { it.offsetSeconds }
                    bufferedUntil = end
                }
            }
        }
    }

    /** Publishes the buffered comments that playback has reached. */
    private fun revealChat(currentSeconds: Double) {
        var revealedCount = chatBuffer.indexOfFirst { it.offsetSeconds > currentSeconds }
            .let { if (it < 0) chatBuffer.size else it }
        // Drop revealed messages beyond the display limit to keep memory footprint tiny
        if (revealedCount > MAX_VISIBLE_CHAT) {
            chatBuffer = chatBuffer.drop(revealedCount - MAX_VISIBLE_CHAT)
            revealedCount = MAX_VISIBLE_CHAT
        }
        val visible = chatBuffer.subList(0, revealedCount)
        val shown = _chatMessages.value
        if (visible.size != shown.size || visible.lastOrNull()?.id != shown.lastOrNull()?.id) {
            _chatMessages.value = visible.toList()
        }
    }

    fun resetChatState() {
        chatJob?.cancel()
        prefetchJob?.cancel()
        emoteJob?.cancel()
        chatGeneration++
        chatBuffer = emptyList()
        bufferedUntil = -1.0
        lastSyncedSecond = -1.0
        _chatMessages.value = emptyList()
        _emoteCatalog.value = EmoteCatalog()
    }
}
