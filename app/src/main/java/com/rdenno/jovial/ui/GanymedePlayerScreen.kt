package com.rdenno.jovial.ui

import android.app.Activity
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.util.Rational
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.annotation.OptIn
import androidx.annotation.RequiresApi
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animate
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Headphones
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.SpeakerNotesOff
import androidx.compose.material.icons.rounded.SwapHoriz
import androidx.compose.material.icons.rounded.SwapVert
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.zIndex
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.app.PictureInPictureModeChangedInfo
import androidx.core.util.Consumer
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.MediaSession
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.decode.GifDecoder
import coil.decode.ImageDecoderDecoder
import okhttp3.OkHttpClient
import com.rdenno.jovial.MainActivity
import com.rdenno.jovial.PlaybackService
import com.rdenno.jovial.network.ChatComment
import com.rdenno.jovial.network.GanymedeApi
import com.rdenno.jovial.network.GanymedeEmote
import com.rdenno.jovial.network.GanymedeVod
import com.rdenno.jovial.network.SkipSegment
import com.rdenno.jovial.network.YoutubeVideo
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun GanymedePlayerScreen(
    vod: GanymedeVod,
    viewModel: PlayerViewModel,
    onBack: () -> Unit,
    // Set for a YouTube video: [vod] is then its stand-in (YoutubeVideo.toPlayerVod), the video comes
    // from the sync server and there is no chat
    youtube: YoutubeVideo? = null
) {
    val context = LocalContext.current
    val window = (context as? Activity)?.window
    val config by viewModel.layoutConfig.collectAsState()
    val messages by viewModel.chatMessages.collectAsState()
    val emoteCatalog by viewModel.emoteCatalog.collectAsState()
    val capabilities by viewModel.capabilities.collectAsState()

    // Every video starts at the native quality; 360p / audio only come from the sync server
    var quality by remember(vod.id) { mutableStateOf(VideoQuality.SOURCE) }
    val availableQualities = remember(vod.id, capabilities) {
        VideoQuality.entries.filter {
            it == VideoQuality.SOURCE ||
                (if (youtube != null) viewModel.youtubeUrl(youtube, it) else viewModel.transcodeUrl(vod, it)) != null
        }
    }

    // The stream URL for [q]: lower qualities need the sync server, else the native file
    fun videoUrlFor(q: VideoQuality, useRenderedChat: Boolean): String =
        if (youtube != null) {
            viewModel.youtubeUrl(youtube, q) ?: viewModel.youtubeUrl(youtube, VideoQuality.SOURCE).orEmpty()
        } else {
            viewModel.transcodeUrl(vod, q) ?: vod.getFullVideoUrl(viewModel.serverUrl, useRenderedChat)
        }

    var showSettingsSheet by remember { mutableStateOf(false) }
    var controlsVisible by remember { mutableStateOf(true) }
    var lastVisibleMode by remember {
        mutableStateOf(
            if (config.displayMode != ChatDisplayMode.HIDDEN) config.displayMode else ChatDisplayMode.SIDE_BY_SIDE
        )
    }

    // Shared Coil ImageLoader with GIF + Animated WebP support for 7TV / BTTV / FFZ emotes
    val emoteImageLoader = remember(context) {
        ImageLoader.Builder(context)
            .components {
                if (Build.VERSION.SDK_INT >= 28) {
                    add(ImageDecoderDecoder.Factory())
                } else {
                    add(GifDecoder.Factory())
                }
            }
            .crossfade(false)
            .build()
    }

    // Initialize ExoPlayer with a large read-ahead buffer (rides out network drops) and a quick start
    val exoPlayer = remember {
        // Ask for the raw bytes: without a Range header OkHttp would otherwise request gzip, and a
        // server / proxy compressing (or caching a compressed copy of) the video can hand the
        // player data it can't recognise, while ranged reads of the same file work fine
        // (The client adds the sync token only on requests to the sync server: transcoded qualities)
        val dataSourceFactory = OkHttpDataSource.Factory(viewModel.mediaHttpClient())
            .setDefaultRequestProperties(mapOf("Accept-Encoding" to "identity"))
        // The buffer lives on the Java heap, so cap it at a share of what this device allows
        val bufferBytes = (Runtime.getRuntime().maxMemory() * 0.4).toLong()
            .coerceIn(32L * 1024 * 1024, 256L * 1024 * 1024)
            .toInt()
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                // Keep 2-3 minutes buffered ahead: top up whenever it drops below 2 minutes
                /* minBufferMs = */ 120_000,
                /* maxBufferMs = */ 180_000,
                /* bufferForPlaybackMs = */ 500, // Starts playback in 0.5s instead of waiting 2.5-5s
                // After a stall, wait for a few seconds of data so it doesn't stutter straight back
                /* bufferForPlaybackAfterRebufferMs = */ 3_000
            )
            // Stop reading ahead at the memory cap even if under 2 minutes (very high bitrates)
            .setTargetBufferBytes(bufferBytes)
            .setPrioritizeTimeOverSizeThresholds(false)
            .build()

        // Picks the correct index in fragmented MP4s with several (see SegmentIndexFix), and keeps
        // retrying through a dropped connection (with backoff) instead of failing playback
        val mediaSourceFactory = DefaultMediaSourceFactory(dataSourceFactory, SegmentIndexFixExtractorsFactory())
            .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(/* minimumLoadableRetryCount = */ 20))

        ExoPlayer.Builder(context)
            .setMediaSourceFactory(mediaSourceFactory)
            .setLoadControl(loadControl)
            // Only request audio focus when ignoreAudioFocus is off; CallAwarePlayer also skips
            // focus during calls and updates this dynamically when toggled in settings
            .setAudioAttributes(MEDIA_AUDIO_ATTRIBUTES, /* handleAudioFocus = */ !config.ignoreAudioFocus)
            .setHandleAudioBecomingNoisy(true)
            // Keep the CPU and Wi-Fi awake so playback continues with the screen off
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
            .apply {
                volume = config.playerVolume.coerceIn(0f, 1f)
            }
    }

    // Playback is started through this wrapper so audio focus can be bypassed (background mix or calls)
    val player = remember(exoPlayer) {
        CallAwarePlayer(exoPlayer, context, initialIgnoreAudioFocus = config.ignoreAudioFocus)
    }

    LaunchedEffect(player, config.ignoreAudioFocus) {
        player.setIgnoreAudioFocus(config.ignoreAudioFocus)
    }

    LaunchedEffect(exoPlayer, config.playerVolume) {
        exoPlayer.volume = config.playerVolume.coerceIn(0f, 1f)
    }

    // Total length for progress sync: the player's once known, else what the server listed
    fun knownDurationMs(): Long {
        val playerDuration = exoPlayer.duration
        return if (playerDuration != C.TIME_UNSET && playerDuration > 0L) playerDuration else vod.duration * 1000L
    }

    // Release the player when leaving the screen
    DisposableEffect(Unit) {
        onDispose {
            viewModel.syncPlaybackPosition(vod.id, exoPlayer.currentPosition, knownDurationMs(), force = true)
            viewModel.resetChatState()
            exoPlayer.release()
        }
    }

    // The media session drives the notification / lock screen controls and the PiP window's
    // play/pause button; PlaybackService keeps it alive in the background.
    // Declared after the effect above so it is disposed (released) before the player is.
    DisposableEffect(exoPlayer) {
        val session = buildMediaSession(context, player, viewModel.artworkHttpClient())
        PlaybackService.attach(context, session)
        onDispose {
            PlaybackService.detach(context, session)
            session.release()
        }
    }

    val activity = context as? ComponentActivity
    val isLandscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    val fullscreenController = rememberFullscreenController(activity)

    // Like YouTube: landscape is immersive fullscreen, portrait keeps the status & navigation bars
    DisposableEffect(window, isLandscape) {
        val insetsController = window?.let { WindowCompat.getInsetsController(it, it.decorView) }
        insetsController?.apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            if (isLandscape) {
                hide(WindowInsetsCompat.Type.systemBars())
            } else {
                show(WindowInsetsCompat.Type.systemBars())
            }
        }
        onDispose { insetsController?.show(WindowInsetsCompat.Type.systemBars()) }
    }
    val pipSupported = remember(activity) {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            activity?.packageManager?.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE) == true
    }
    var isPlaying by remember { mutableStateOf(false) }
    var isInPip by remember { mutableStateOf(activity?.isInPictureInPictureMode == true) }
    var videoAspect by remember { mutableFloatStateOf(16f / 9f) }
    // Android rejects PiP aspect ratios outside 1:2.39 .. 2.39:1
    val pipAspect = remember(videoAspect) {
        Rational((videoAspect.coerceIn(1f / 2.39f, 2.39f) * 10_000).toInt(), 10_000)
    }

    // Reloads the stream after long pauses, errors and stalls so the video never gets stuck
    val playbackRecovery = remember(exoPlayer) { PlaybackRecovery(exoPlayer) }
    DisposableEffect(playbackRecovery) {
        playbackRecovery.attach()
        onDispose { playbackRecovery.detach() }
    }

    // When the server answers with something that isn't video (the file moved, e.g. once an
    // archive finishes processing, or an error page), re-fetch this VOD's current file paths and
    // switch to whichever URL is new, falling back to the HLS rendition. If nothing new is left,
    // show what the server actually returned.
    val sourceScope = rememberCoroutineScope()
    val triedSources = remember(vod.id) { mutableSetOf<String>() }
    var freshConnectionRetried by remember(vod.id) { mutableStateOf(false) }
    var sourceErrorDetail by remember(vod.id) { mutableStateOf<String?>(null) }
    val useRenderedChatVideo by rememberUpdatedState(config.useRenderedChatVideo)
    val currentQuality by rememberUpdatedState(quality)
    DisposableEffect(exoPlayer, vod.id) {
        val listener = object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) {
                if (!isSourceError(error)) return
                // A transcoded quality failed on the server: go back to the original file
                if (currentQuality != VideoQuality.SOURCE) {
                    Toast.makeText(
                        context,
                        "${currentQuality.label} isn't available right now, back to native quality",
                        Toast.LENGTH_LONG
                    ).show()
                    quality = VideoQuality.SOURCE
                    return
                }
                if (youtube != null) {
                    sourceErrorDetail = "Could not play this video from the sync server. Check that it is reachable and the sync token is right."
                    return
                }
                val failedItem = exoPlayer.currentMediaItem ?: return
                val failedUrl = failedItem.localConfiguration?.uri?.toString() ?: return
                val position = exoPlayer.currentPosition
                val cause = generateSequence(error.cause) { it.cause }.lastOrNull()
                val playerMessage = cause?.let { "${it.javaClass.simpleName}: ${it.message.orEmpty()}" }
                sourceScope.launch {
                    // Start over on brand-new connections, as a force stop would
                    GanymedeApi.resetMediaConnections()
                    val fresh = viewModel.fetchVod(vod.id) ?: vod
                    val next = if (!freshConnectionRetried) {
                        // First, the same file again on fresh connections (or its new location)
                        freshConnectionRetried = true
                        fresh.getFullVideoUrl(viewModel.serverUrl, useRenderedChatVideo)
                    } else {
                        triedSources += failedUrl
                        listOfNotNull(
                            fresh.getFullVideoUrl(viewModel.serverUrl, useRenderedChatVideo),
                            fresh.getHlsVideoUrl(viewModel.serverUrl),
                            vod.getHlsVideoUrl(viewModel.serverUrl)
                        ).firstOrNull { it !in triedSources }
                    }
                    if (next != null) {
                        exoPlayer.setMediaItem(failedItem.buildUpon().setUri(next).build(), position)
                        exoPlayer.prepare()
                    } else {
                        val response = viewModel.describeMediaResponse(failedUrl)
                        sourceErrorDetail = listOfNotNull(response, playerMessage).joinToString("\n")
                    }
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) sourceErrorDetail = null
            }
        }
        exoPlayer.addListener(listener)
        onDispose { exoPlayer.removeListener(listener) }
    }

    DisposableEffect(exoPlayer) {
        val listener = object : Player.Listener {
            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
                // Paused: send the position right away so another device can pick up from here
                if (!playing) {
                    viewModel.syncPlaybackPosition(vod.id, exoPlayer.currentPosition, knownDurationMs(), force = true)
                }
            }

            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    videoAspect = videoSize.width * videoSize.pixelWidthHeightRatio / videoSize.height
                }
            }
        }
        exoPlayer.addListener(listener)
        onDispose { exoPlayer.removeListener(listener) }
    }

    // Keep the screen awake while the video is playing, like YouTube
    DisposableEffect(isPlaying) {
        if (isPlaying) {
            window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        onDispose { window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    }

    // Android 12+: the system enters PiP on its own when leaving the app while this is enabled
    LaunchedEffect(isPlaying, pipAspect, pipSupported) {
        if (pipSupported && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            activity?.setPictureInPictureParams(buildPipParams(pipAspect, autoEnter = isPlaying))
        }
    }

    DisposableEffect(activity, pipSupported) {
        if (activity == null) return@DisposableEffect onDispose { }

        // Android 8-11 has no auto-enter, so enter PiP manually when the user leaves the app
        val userLeaveListener = Runnable {
            if (pipSupported && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                Build.VERSION.SDK_INT < Build.VERSION_CODES.S && exoPlayer.isPlaying
            ) {
                activity.enterPictureInPictureMode(buildPipParams(pipAspect, autoEnter = false))
            }
        }
        // Playback continues in the background (screen off, other apps) with a media notification,
        // but dismissing the PiP window means the user is done watching: pause then.
        val pipModeListener = Consumer<PictureInPictureModeChangedInfo> { info ->
            isInPip = info.isInPictureInPictureMode
            if (!info.isInPictureInPictureMode &&
                !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
            ) {
                exoPlayer.pause()
            }
        }
        activity.addOnUserLeaveHintListener(userLeaveListener)
        activity.addOnPictureInPictureModeChangedListener(pipModeListener)

        onDispose {
            activity.removeOnUserLeaveHintListener(userLeaveListener)
            activity.removeOnPictureInPictureModeChangedListener(pipModeListener)
            // Leaving the player must not auto-enter PiP from the VOD list. This also runs while
            // the activity is being destroyed, when the system rejects the call, so ignore that
            if (pipSupported && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                runCatching {
                    activity.setPictureInPictureParams(buildPipParams(pipAspect, autoEnter = false))
                }
            }
        }
    }

    // Push the position when the app goes to the background (playback may continue there)
    DisposableEffect(activity) {
        val lifecycle = activity?.lifecycle
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_STOP -> {
                    playbackRecovery.onAppBackground()
                    viewModel.syncPlaybackPosition(vod.id, exoPlayer.currentPosition, knownDurationMs(), force = true)
                }
                // Recover from an error that happened while away instead of showing it
                Lifecycle.Event.ON_START -> playbackRecovery.onAppForeground()
                else -> Unit
            }
        }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer) }
    }

    fun handleBack() {
        viewModel.syncPlaybackPosition(vod.id, exoPlayer.currentPosition, knownDurationMs(), force = true)
        onBack()
    }

    // Back leaves fullscreen first, then the player
    BackHandler {
        if (isLandscape && fullscreenController != null) {
            fullscreenController.exitFullscreen()
        } else {
            handleBack()
        }
    }

    // Load 7TV / BTTV / FFZ / Twitch emotes for this VOD in background
    LaunchedEffect(vod.id) {
        if (youtube == null) viewModel.loadEmotesForVod(vod)
    }

    // Restore saved playback position and start video + chat sync immediately
    var syncChecked by remember(vod.id) { mutableStateOf(false) }
    var loadedOnce by remember(vod.id) { mutableStateOf(false) }
    LaunchedEffect(vod.id, config.useRenderedChatVideo, quality) {
        // Switching quality (or the rendered-chat source) later continues from the current spot
        if (loadedOnce) {
            val position = exoPlayer.currentPosition
            val playing = exoPlayer.playWhenReady
            val url = videoUrlFor(quality, config.useRenderedChatVideo)
            val item = exoPlayer.currentMediaItem?.buildUpon()?.setUri(url)?.build()
                ?: MediaItem.Builder().setUri(url).setMediaId(vod.id).build()
            exoPlayer.setMediaItem(item, position)
            playbackRecovery.onNewMediaLoaded()
            exoPlayer.prepare()
            player.playWhenReady = playing
            return@LaunchedEffect
        }

        // With sync on, adopt the sync server's position if another device watched further
        // recently (a 2 s timeout at most; failures are ignored)
        if (!syncChecked) {
            syncChecked = true
            viewModel.refreshProgressFromServer(vod.id)
        }
        val savedPos = viewModel.getSavedPlaybackPosition(vod.id)
        val startPos = if (savedPos > 3000L && (vod.duration <= 0 || savedPos < (vod.duration * 1000L - 10000L))) {
            savedPos
        } else {
            0L
        }

        val videoUrl = videoUrlFor(quality, config.useRenderedChatVideo)
        val metadata = MediaMetadata.Builder()
            .setTitle(vod.title)
            .setArtist(vod.edges?.channel?.displayName?.ifBlank { null } ?: vod.edges?.channel?.name)
            .apply {
                val thumbnail = if (youtube != null) {
                    viewModel.youtubeThumbUrl(youtube).orEmpty()
                } else {
                    vod.getFullThumbnailUrl(viewModel.serverUrl)
                }
                if (thumbnail.isNotBlank() && !thumbnail.endsWith("/")) setArtworkUri(Uri.parse(thumbnail))
            }
            .build()
        val mediaItem = MediaItem.Builder()
            .setUri(videoUrl)
            .setMediaId(vod.id)
            .setMediaMetadata(metadata)
            .build()
        exoPlayer.setMediaItem(mediaItem, startPos)
        loadedOnce = true
        playbackRecovery.onNewMediaLoaded()
        exoPlayer.prepare()
        player.playWhenReady = true

        // Trigger chat immediately so chat appears in parallel with video start!
        if (youtube == null) viewModel.onPlaybackPositionUpdate(vod.id, startPos / 1000.0)
    }

    // Silent / idle sections to offer skipping. The server may still be analyzing a new video:
    // look again every minute while it is open
    var skipSegments by remember(vod.id) { mutableStateOf<List<SkipSegment>>(emptyList()) }
    LaunchedEffect(vod.id, capabilities?.skips) {
        if (capabilities?.skips != true) return@LaunchedEffect
        while (true) {
            val result = viewModel.fetchSkips(vod.id)
            if (result != null) {
                skipSegments = result.segments
                if (!result.pending) break
            }
            delay(60_000L)
        }
    }

    // Poll ExoPlayer position every 500ms to sync chat & periodically persist playback place
    LaunchedEffect(vod.id, config.displayMode) {
        var lastSavedSec = -1L
        while (true) {
            val currentMs = exoPlayer.currentPosition
            val currentSec = currentMs / 1000.0
            if (exoPlayer.isPlaying || currentSec > 0.0) {
                if (youtube == null) viewModel.onPlaybackPositionUpdate(vod.id, currentSec)

                val nowSec = currentMs / 1000L
                if (nowSec > 0L && kotlin.math.abs(nowSec - lastSavedSec) >= 5L) {
                    lastSavedSec = nowSec
                    viewModel.syncPlaybackPosition(vod.id, currentMs, knownDurationMs(), force = false)
                }
            }
            delay(500L)
        }
    }

    // The PiP window shows only the video, without chat or controls
    if (isInPip) {
        VideoSurface(
            exoPlayer = exoPlayer,
            modifier = Modifier.fillMaxSize().background(Color.Black)
        )
        return
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            // Portrait keeps the status / navigation bars, so stay clear of them. Landscape is
            // immersive and fills the whole screen, drawing under the camera cutout too
            .then(if (isLandscape) Modifier else Modifier.windowInsetsPadding(WindowInsets.systemBars))
    ) {
        // In portrait, chat always goes above / below the video instead of beside it
        val isPortrait = maxHeight > maxWidth
        val maxVideoHeight = maxHeight * 0.6f
        // Portrait and landscape remember their own chat position
        val chatFirst = config.chatSide(isPortrait) == ChatSide.LEFT

        // Vertical swipe on the player: up in portrait enters fullscreen, down in landscape leaves it.
        // The player follows the finger; past half the threshold the orientation flips on release.
        val swipeThresholdPx = with(LocalDensity.current) { 120.dp.toPx() }
        var swipeOffsetPx by remember { mutableFloatStateOf(0f) }
        val swipeScope = rememberCoroutineScope()
        fun swipeProgress() = (kotlin.math.abs(swipeOffsetPx) / swipeThresholdPx).coerceIn(0f, 1.5f)
        // The rotation landed: drop the gesture transform for the new layout
        LaunchedEffect(isPortrait) { swipeOffsetPx = 0f }

        @Composable
        fun RowScope.TopBar() {
            IconButton(onClick = { handleBack() }) {
                Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back", tint = Color.White)
            }
            Text(
                text = vod.title,
                color = Color.White,
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )

            // Quick Show / Hide Chat button (YouTube videos have no chat)
            if (youtube == null) IconButton(
                onClick = {
                    if (config.displayMode == ChatDisplayMode.HIDDEN) {
                        viewModel.updateLayout { it.copy(displayMode = lastVisibleMode) }
                    } else {
                        lastVisibleMode = config.displayMode
                        viewModel.updateLayout { it.copy(displayMode = ChatDisplayMode.HIDDEN) }
                    }
                }
            ) {
                if (config.displayMode == ChatDisplayMode.HIDDEN) {
                    Icon(Icons.AutoMirrored.Rounded.Chat, contentDescription = "Show Chat", tint = Color.White)
                } else {
                    Icon(Icons.Rounded.SpeakerNotesOff, contentDescription = "Hide Chat", tint = Color.White)
                }
            }

            // One-tap button to swap chat side (left / right, or top / bottom in portrait)
            if (youtube == null && config.displayMode != ChatDisplayMode.HIDDEN) {
                IconButton(
                    onClick = {
                        viewModel.updateLayout {
                            val flipped = if (it.chatSide(isPortrait) == ChatSide.LEFT) ChatSide.RIGHT else ChatSide.LEFT
                            it.withChatSide(isPortrait, flipped)
                        }
                    }
                ) {
                    Icon(
                        if (isPortrait) Icons.Rounded.SwapVert else Icons.Rounded.SwapHoriz,
                        contentDescription = "Swap Chat Side",
                        tint = Color.White
                    )
                }
            }

            // Quality: native (default), 360p, audio only
            Box {
                var qualityMenuOpen by remember { mutableStateOf(false) }
                TextButton(onClick = { qualityMenuOpen = true }) {
                    Text(
                        text = if (quality == VideoQuality.AUDIO) "Audio" else quality.label,
                        color = Color.White,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
                DropdownMenu(expanded = qualityMenuOpen, onDismissRequest = { qualityMenuOpen = false }) {
                    VideoQuality.entries.forEach { option ->
                        DropdownMenuItem(
                            text = { Text(if (option == VideoQuality.SOURCE) sourceQualityLabel(vod.resolution) else option.label) },
                            enabled = option in availableQualities,
                            leadingIcon = {
                                if (option == quality) Icon(Icons.Rounded.Check, contentDescription = "Selected")
                                else Spacer(Modifier.size(24.dp))
                            },
                            onClick = {
                                qualityMenuOpen = false
                                quality = option
                            }
                        )
                    }
                    if (availableQualities.size <= 1) {
                        Text(
                            text = "Lower qualities need the sync server with transcoding on",
                            style = MaterialTheme.typography.labelSmall,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp).widthIn(max = 220.dp)
                        )
                    }
                }
            }

            // Open full layout customization sheet
            IconButton(onClick = { showSettingsSheet = !showSettingsSheet }) {
                Icon(Icons.Rounded.Tune, contentDescription = "Customize Layout", tint = Color.White)
            }
        }

        @Composable
        fun Chat(modifier: Modifier) {
            ChatPane(
                messages = messages,
                emoteCatalog = emoteCatalog,
                emoteImageLoader = emoteImageLoader,
                fontSizeSp = config.fontSizeSp,
                modifier = modifier
            )
        }

        // Video with controls on top; `overlayContent` draws between the two (overlay chat)
        @Composable
        fun VideoPlayer(modifier: Modifier, overlayContent: @Composable BoxScope.() -> Unit = {}) {
            Box(
                modifier = modifier
                    // Draw above the chat while the swipe gesture scales the player up
                    .zIndex(if (swipeOffsetPx != 0f) 1f else 0f)
                    .graphicsLayer {
                        val progress = swipeProgress()
                        if (isPortrait) {
                            // Swiping up grows the player towards fullscreen
                            val scale = 1f + 0.12f * progress
                            scaleX = scale
                            scaleY = scale
                            translationY = swipeOffsetPx * 0.35f
                        } else {
                            // Swiping down shrinks the player and pulls it down with the finger
                            val scale = 1f - 0.15f * progress
                            scaleX = scale
                            scaleY = scale
                            translationY = swipeOffsetPx * 0.6f
                        }
                    }
                    .pointerInput(isPortrait, fullscreenController) {
                        if (fullscreenController == null) return@pointerInput
                        detectVerticalDragGestures(
                            onVerticalDrag = { change, dragAmount ->
                                val limit = swipeThresholdPx * 1.5f
                                val next = swipeOffsetPx + dragAmount
                                // Only follow the finger in the direction that changes orientation
                                swipeOffsetPx = if (isPortrait) next.coerceIn(-limit, 0f) else next.coerceIn(0f, limit)
                                change.consume()
                            },
                            onDragEnd = {
                                if (swipeProgress() >= 0.5f) {
                                    // Hold the stretched player until the rotation lands (reset below)
                                    if (isPortrait) fullscreenController.enterFullscreen() else fullscreenController.exitFullscreen()
                                    swipeScope.launch {
                                        delay(800L)
                                        animate(swipeOffsetPx, 0f) { value, _ -> swipeOffsetPx = value }
                                    }
                                } else {
                                    swipeScope.launch {
                                        animate(swipeOffsetPx, 0f) { value, _ -> swipeOffsetPx = value }
                                    }
                                }
                            },
                            onDragCancel = {
                                swipeScope.launch {
                                    animate(swipeOffsetPx, 0f) { value, _ -> swipeOffsetPx = value }
                                }
                            }
                        )
                    }
            ) {
                VideoSurface(exoPlayer = exoPlayer, modifier = Modifier.fillMaxSize())
                if (quality == VideoQuality.AUDIO) {
                    Row(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .background(Color.Black.copy(alpha = 0.6f), RoundedCornerShape(50))
                            .padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Rounded.Headphones, contentDescription = null, tint = Color.White, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Audio only", color = Color.White, fontSize = 14.sp)
                    }
                }
                overlayContent()
                PlayerControlsOverlay(
                    player = player,
                    visible = controlsVisible,
                    onVisibleChange = { controlsVisible = it },
                    modifier = Modifier.fillMaxSize(),
                    isFullscreen = !isPortrait,
                    errorDetail = sourceErrorDetail,
                    hideError = playbackRecovery.retryPending,
                    skipSegments = skipSegments,
                    onToggleFullscreen = fullscreenController?.let { controller ->
                        { if (isPortrait) controller.enterFullscreen() else controller.exitFullscreen() }
                    },
                    topBar = { TopBar() }
                )
            }
        }

        val chatBackground = Modifier.background(Color(0xFF121216))

        when (if (youtube != null) ChatDisplayMode.HIDDEN else config.displayMode) {
            ChatDisplayMode.HIDDEN -> VideoPlayer(Modifier.fillMaxSize())

            ChatDisplayMode.SIDE_BY_SIDE -> if (isPortrait) {
                Column(
                    modifier = Modifier.fillMaxSize(),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    if (chatFirst) Chat(Modifier.fillMaxWidth().weight(1f).then(chatBackground))
                    VideoPlayer(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(max = maxVideoHeight)
                            .aspectRatio(videoAspect.coerceIn(0.5f, 3f))
                    )
                    if (!chatFirst) Chat(Modifier.fillMaxWidth().weight(1f).then(chatBackground))
                }
            } else {
                Row(modifier = Modifier.fillMaxSize()) {
                    if (chatFirst) {
                        Chat(Modifier.fillMaxHeight().fillMaxWidth(config.chatWidthFraction).then(chatBackground))
                    }
                    VideoPlayer(Modifier.fillMaxHeight().weight(1f))
                    if (!chatFirst) {
                        Chat(Modifier.fillMaxHeight().fillMaxWidth(config.chatWidthFraction).then(chatBackground))
                    }
                }
            }

            ChatDisplayMode.OVERLAY -> VideoPlayer(Modifier.fillMaxSize()) {
                val overlayShape = RoundedCornerShape(8.dp)
                val overlayBackground = Modifier.background(Color.Black.copy(alpha = config.overlayOpacity), overlayShape)
                if (isPortrait) {
                    Chat(
                        Modifier
                            .align(if (chatFirst) Alignment.TopCenter else Alignment.BottomCenter)
                            .fillMaxWidth()
                            .fillMaxHeight(0.4f)
                            .padding(12.dp)
                            .then(overlayBackground)
                    )
                } else {
                    Chat(
                        Modifier
                            .align(if (chatFirst) Alignment.CenterStart else Alignment.CenterEnd)
                            .fillMaxHeight(0.85f)
                            .fillMaxWidth(config.chatWidthFraction)
                            .padding(12.dp)
                            .then(overlayBackground)
                    )
                }
            }
        }

        // Customization Overlay Panel
        AnimatedVisibility(
            visible = showSettingsSheet,
            modifier = Modifier.align(Alignment.Center)
        ) {
            LayoutCustomizationCard(
                config = config,
                isPortrait = isPortrait,
                hasRenderedChatVideo = !vod.chatVideoPath.isNullOrBlank(),
                loadedEmoteCount = emoteCatalog.byName.size + emoteCatalog.byId.size,
                onUpdate = { viewModel.updateLayout(it) },
                onClose = { showSettingsSheet = false }
            )
        }
    }
}

/** "720p60" -> "Native (720p60)"; Ganymede's "best" / "source" or nothing -> "Native". */
private fun sourceQualityLabel(resolution: String?): String {
    val match = Regex("^(\\d{3,4}p\\d*)", RegexOption.IGNORE_CASE).find(resolution.orEmpty())
    return if (match != null) "Native (${match.groupValues[1]})" else "Native"
}

@OptIn(UnstableApi::class)
private fun buildMediaSession(context: Context, player: Player, artworkClient: OkHttpClient): MediaSession {
    // Tapping the notification brings the app (and the playing video) back
    val openApp = PendingIntent.getActivity(
        context,
        0,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
    // Load notification artwork through the API client so the server's API key is sent
    val bitmapLoader = CacheBitmapLoader(
        DataSourceBitmapLoader(
            DataSourceBitmapLoader.DEFAULT_EXECUTOR_SERVICE.get(),
            OkHttpDataSource.Factory(artworkClient)
        )
    )
    return MediaSession.Builder(context, player)
        .setSessionActivity(openApp)
        .setBitmapLoader(bitmapLoader)
        .build()
}

@RequiresApi(Build.VERSION_CODES.O)
private fun buildPipParams(aspectRatio: Rational, autoEnter: Boolean): PictureInPictureParams {
    val builder = PictureInPictureParams.Builder().setAspectRatio(aspectRatio)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        builder.setAutoEnterEnabled(autoEnter)
    }
    return builder.build()
}

private sealed interface ParsedChatSegment {
    data class Text(val text: String) : ParsedChatSegment
    data class Emote(val key: String, val emote: GanymedeEmote) : ParsedChatSegment
}

private fun parseChatSegments(
    comment: ChatComment,
    emoteCatalog: EmoteCatalog
): List<ParsedChatSegment> {
    val result = mutableListOf<ParsedChatSegment>()

    fun appendTextWithThirdPartyEmotes(rawText: String) {
        if (rawText.isEmpty()) return
        val words = rawText.split(" ")
        val textBuffer = StringBuilder()

        fun flushBuffer() {
            if (textBuffer.isNotEmpty()) {
                result.add(ParsedChatSegment.Text(textBuffer.toString()))
                textBuffer.clear()
            }
        }

        for ((index, word) in words.withIndex()) {
            val matchedEmote = if (word.isNotEmpty()) emoteCatalog.byName[word] else null
            if (matchedEmote != null) {
                if (index > 0) textBuffer.append(' ')
                flushBuffer()
                result.add(ParsedChatSegment.Emote("emote_${matchedEmote.source}_${matchedEmote.id}_${matchedEmote.name}", matchedEmote))
                if (index < words.lastIndex) {
                    textBuffer.append(' ')
                }
            } else {
                if (index > 0 && (textBuffer.isEmpty() || textBuffer.last() != ' ')) {
                    textBuffer.append(' ')
                }
                textBuffer.append(word)
            }
        }
        flushBuffer()
    }

    val fragments = comment.message.fragments
    if (!fragments.isNullOrEmpty()) {
        for (fragment in fragments) {
            val emoticonId = fragment.emoticon?.emoticonId
            if (!emoticonId.isNullOrBlank()) {
                val emote = emoteCatalog.byId[emoticonId]
                    ?: emoteCatalog.byName[fragment.text.trim()]
                    ?: GanymedeEmote(
                        id = emoticonId,
                        name = fragment.text.trim(),
                        url = "https://static-cdn.jtvnw.net/emoticons/v2/$emoticonId/default/dark/2.0",
                        type = "twitch",
                        source = "twitch",
                        width = 28,
                        height = 28
                    )
                result.add(ParsedChatSegment.Emote("emote_twitch_${emote.id}", emote))
            } else {
                appendTextWithThirdPartyEmotes(fragment.text)
            }
        }
    } else {
        appendTextWithThirdPartyEmotes(comment.message.body)
    }

    return result
}

@Composable
fun ChatPane(
    messages: List<ChatComment>,
    emoteCatalog: EmoteCatalog,
    emoteImageLoader: ImageLoader,
    fontSizeSp: Float,
    modifier: Modifier = Modifier
) {
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()

    // Follow new messages until the user drags the chat; dragging back to the bottom, or the
    // resume button, follows again
    var autoScroll by remember { mutableStateOf(true) }
    LaunchedEffect(listState) {
        listState.interactionSource.interactions.collect { interaction ->
            if (interaction is DragInteraction.Start) autoScroll = false
        }
    }
    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress }.collect { scrolling ->
            if (!scrolling && !autoScroll && !listState.canScrollForward) autoScroll = true
        }
    }

    // Auto-scroll to bottom when new messages arrive.
    // Tracking by the last message's ID ensures continuous scrolling even after reaching the 150-message buffer limit.
    val lastMessageId = remember(messages) { messages.lastOrNull()?.id }
    LaunchedEffect(lastMessageId, autoScroll) {
        if (autoScroll && messages.isNotEmpty()) {
            listState.scrollToItem(messages.size - 1)
        }
    }

    Box(modifier = modifier) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize().padding(horizontal = 8.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            items(messages, key = { it.id }) { comment ->
                ChatCommentRow(
                    comment = comment,
                    emoteCatalog = emoteCatalog,
                    emoteImageLoader = emoteImageLoader,
                    fontSizeSp = fontSizeSp
                )
            }
        }

        AnimatedVisibility(
            visible = !autoScroll,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 10.dp)
        ) {
            Button(
                onClick = {
                    autoScroll = true
                    scope.launch {
                        if (messages.isNotEmpty()) listState.scrollToItem(messages.size - 1)
                    }
                },
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF9146FF)),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp)
            ) {
                Icon(
                    Icons.Rounded.KeyboardArrowDown,
                    contentDescription = null,
                    tint = Color.White,
                    modifier = Modifier.size(18.dp)
                )
                Spacer(Modifier.width(4.dp))
                Text("Resume auto-scroll", color = Color.White, fontSize = 13.sp)
            }
        }
    }
}

@Composable
private fun ChatCommentRow(
    comment: ChatComment,
    emoteCatalog: EmoteCatalog,
    emoteImageLoader: ImageLoader,
    fontSizeSp: Float
) {
    val usernameColor = remember(comment.message.userColor) {
        try {
            val rawColor = comment.message.userColor
            if (rawColor.isNullOrBlank()) Color(0xFF9146FF)
            else Color(AndroidColor.parseColor(rawColor))
        } catch (e: Exception) {
            Color(0xFF9146FF)
        }
    }

    val segments = remember(comment.id, emoteCatalog) {
        parseChatSegments(comment, emoteCatalog)
    }

    val emoteHeightSp = fontSizeSp * 1.65f
    val inlineContentMap = remember(segments, fontSizeSp, emoteImageLoader) {
        val map = HashMap<String, InlineTextContent>()
        for (segment in segments) {
            if (segment is ParsedChatSegment.Emote && !map.containsKey(segment.key)) {
                val emote = segment.emote
                val ratio = if (emote.height > 0 && emote.width > 0) {
                    (emote.width.toFloat() / emote.height.toFloat()).coerceIn(0.5f, 4.0f)
                } else {
                    1.0f
                }
                val emoteWidthSp = emoteHeightSp * ratio

                map[segment.key] = InlineTextContent(
                    Placeholder(
                        width = emoteWidthSp.sp,
                        height = emoteHeightSp.sp,
                        placeholderVerticalAlign = PlaceholderVerticalAlign.Center
                    )
                ) {
                    val imageModel: Any = remember(emote.url, emote.type) {
                        if (emote.type == "embed") {
                            val rawBase64 = emote.url.substringAfter("base64,", emote.url)
                            runCatching { Base64.decode(rawBase64, Base64.DEFAULT) }
                                .getOrDefault(emote.getResolvedUrl())
                        } else {
                            emote.getResolvedUrl()
                        }
                    }

                    AsyncImage(
                        model = imageModel,
                        imageLoader = emoteImageLoader,
                        contentDescription = emote.name,
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 1.dp)
                    )
                }
            }
        }
        map
    }

    val annotatedText = remember(comment.id, segments, usernameColor) {
        buildAnnotatedString {
            withStyle(SpanStyle(color = usernameColor, fontWeight = FontWeight.Bold)) {
                append("${comment.commenter.displayName}: ")
            }
            for (segment in segments) {
                when (segment) {
                    is ParsedChatSegment.Text -> {
                        withStyle(SpanStyle(color = Color.White)) {
                            append(segment.text)
                        }
                    }
                    is ParsedChatSegment.Emote -> {
                        appendInlineContent(segment.key, segment.emote.name.ifBlank { "[emote]" })
                    }
                }
            }
        }
    }

    Text(
        text = annotatedText,
        inlineContent = inlineContentMap,
        fontSize = fontSizeSp.sp,
        lineHeight = (fontSizeSp + 6).sp
    )
}

@Composable
fun LayoutCustomizationCard(
    config: PlayerLayoutConfig,
    isPortrait: Boolean,
    hasRenderedChatVideo: Boolean,
    loadedEmoteCount: Int,
    onUpdate: ((PlayerLayoutConfig) -> PlayerLayoutConfig) -> Unit,
    onClose: () -> Unit
) {
    Card(
        modifier = Modifier
            .widthIn(max = 380.dp)
            .padding(16.dp),
        colors = CardDefaults.cardColors(containerColor = Color(0xEE1E1E24))
    ) {
        Column(
            modifier = Modifier
                .padding(16.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Player & Chat Layout", style = MaterialTheme.typography.titleMedium, color = Color.White)
                if (loadedEmoteCount > 0) {
                    Text(
                        "$loadedEmoteCount Emotes (7TV/BTTV/FFZ)",
                        style = MaterialTheme.typography.labelSmall,
                        color = Color(0xFF9146FF)
                    )
                }
            }

            // Display Mode Selector
            Text("Chat Mode", style = MaterialTheme.typography.labelMedium, color = Color.LightGray)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ChatDisplayMode.entries.forEach { mode ->
                    FilterChip(
                        selected = config.displayMode == mode,
                        onClick = { onUpdate { it.copy(displayMode = mode) } },
                        label = {
                            Text(
                                if (isPortrait && mode == ChatDisplayMode.SIDE_BY_SIDE) "STACKED"
                                else mode.name.replace("_", " ")
                            )
                        }
                    )
                }
            }

            if (config.displayMode != ChatDisplayMode.HIDDEN) {
                // Left / Right Selector (Top / Bottom in portrait)
                Text("Chat Position", style = MaterialTheme.typography.labelMedium, color = Color.LightGray)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ChatSide.entries.forEach { side ->
                        FilterChip(
                            selected = config.chatSide(isPortrait) == side,
                            onClick = { onUpdate { it.withChatSide(isPortrait, side) } },
                            label = {
                                Text(
                                    when {
                                        !isPortrait -> side.name
                                        side == ChatSide.LEFT -> "TOP"
                                        else -> "BOTTOM"
                                    }
                                )
                            }
                        )
                    }
                }

                // Chat Width Slider (portrait chat always spans the full width)
                if (!isPortrait) {
                    Text(
                        "Chat Width: ${(config.chatWidthFraction * 100).toInt()}%",
                        style = MaterialTheme.typography.labelMedium,
                        color = Color.LightGray
                    )
                    Slider(
                        value = config.chatWidthFraction,
                        onValueChange = { w -> onUpdate { it.copy(chatWidthFraction = w) } },
                        valueRange = 0.18f..0.45f
                    )
                }

                // Chat Font & Emote Size Slider
                Text(
                    "Chat Font & Emote Size: ${config.fontSizeSp.toInt()} sp",
                    style = MaterialTheme.typography.labelMedium,
                    color = Color.LightGray
                )
                Slider(
                    value = config.fontSizeSp,
                    onValueChange = { sz -> onUpdate { it.copy(fontSizeSp = sz) } },
                    valueRange = 10f..22f
                )

                // Overlay Opacity Slider (only in OVERLAY mode)
                if (config.displayMode == ChatDisplayMode.OVERLAY) {
                    Text(
                        "Overlay Background Opacity: ${(config.overlayOpacity * 100).toInt()}%",
                        style = MaterialTheme.typography.labelMedium,
                        color = Color.LightGray
                    )
                    Slider(
                        value = config.overlayOpacity,
                        onValueChange = { a -> onUpdate { it.copy(overlayOpacity = a) } },
                        valueRange = 0.1f..0.9f
                    )
                }
            }

            // Independent in-app volume multiplier (balances Jovial relative to other apps)
            Text(
                "Player Volume: ${(config.playerVolume * 100).toInt()}%",
                style = MaterialTheme.typography.labelMedium,
                color = Color.LightGray
            )
            Slider(
                value = config.playerVolume,
                onValueChange = { v -> onUpdate { it.copy(playerVolume = v.coerceIn(0f, 1f)) } },
                valueRange = 0f..1f
            )

            // Disable audio focus handling so playback mixes with other apps in the background
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
                    Text("Ignore Audio Focus", color = Color.White, fontSize = 14.sp)
                    Text(
                        "Mix with other apps in background (works with TAKE_AUDIO_FOCUS disabled)",
                        style = MaterialTheme.typography.labelSmall,
                        color = Color.LightGray
                    )
                }
                Switch(
                    checked = config.ignoreAudioFocus,
                    onCheckedChange = { ignore ->
                        onUpdate { it.copy(ignoreAudioFocus = ignore) }
                    }
                )
            }

            // Optional switch for Ganymede's pre-rendered chat MP4
            if (hasRenderedChatVideo) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text("Stream Rendered Chat MP4", color = Color.White, fontSize = 14.sp)
                    Switch(
                        checked = config.useRenderedChatVideo,
                        onCheckedChange = { useRendered ->
                            onUpdate {
                                it.copy(
                                    useRenderedChatVideo = useRendered,
                                    displayMode = if (useRendered) ChatDisplayMode.HIDDEN else it.displayMode
                                )
                            }
                        }
                    )
                }
            }

            Button(onClick = onClose, modifier = Modifier.align(Alignment.End)) {
                Text("Done")
            }
        }
    }
}
