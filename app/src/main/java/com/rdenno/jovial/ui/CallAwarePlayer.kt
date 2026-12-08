package com.rdenno.jovial.ui

import android.content.Context
import android.media.AudioManager
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer

val MEDIA_AUDIO_ATTRIBUTES: AudioAttributes = AudioAttributes.Builder()
    .setUsage(C.USAGE_MEDIA)
    .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
    .build()

/**
 * Controls ExoPlayer's audio focus handling so playback can mix with other audio sources.
 *
 * When [ignoreAudioFocus] is enabled, ExoPlayer never requests audio focus—letting playback run
 * in the background alongside other apps (and work even when AppOps TAKE_AUDIO_FOCUS is ignored).
 * When disabled, the player handles audio focus normally except during a phone / VoIP call
 * (e.g. WhatsApp), where focus handling is temporarily turned off so the video plays anyway.
 *
 * Everything that starts playback (the on-screen controls, the notification, the PiP window's
 * play button) should go through this player rather than the ExoPlayer directly.
 */
@UnstableApi
class CallAwarePlayer(
    private val player: ExoPlayer,
    context: Context,
    initialIgnoreAudioFocus: Boolean = true
) : ForwardingPlayer(player) {
    private val audioManager = context.applicationContext.getSystemService(AudioManager::class.java)
    private var ignoreAudioFocus = initialIgnoreAudioFocus
    private var handlingAudioFocus = !initialIgnoreAudioFocus

    fun setIgnoreAudioFocus(ignore: Boolean) {
        if (ignore == ignoreAudioFocus) return
        ignoreAudioFocus = ignore
        updateAudioFocusHandling()
    }

    override fun play() {
        updateAudioFocusHandling()
        super.play()
    }

    override fun setPlayWhenReady(playWhenReady: Boolean) {
        if (playWhenReady) updateAudioFocusHandling()
        super.setPlayWhenReady(playWhenReady)
    }

    private fun updateAudioFocusHandling() {
        val handle = !ignoreAudioFocus && !isInCall()
        if (handle == handlingAudioFocus) return
        handlingAudioFocus = handle
        player.setAudioAttributes(MEDIA_AUDIO_ATTRIBUTES, /* handleAudioFocus = */ handle)
    }

    private fun isInCall(): Boolean = when (audioManager?.mode) {
        AudioManager.MODE_IN_CALL, AudioManager.MODE_IN_COMMUNICATION -> true
        else -> false
    }
}
