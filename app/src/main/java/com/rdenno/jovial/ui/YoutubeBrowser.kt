package com.rdenno.jovial.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.rdenno.jovial.network.YoutubeVideo
import kotlinx.coroutines.delay

/**
 * The YouTube tab of the library: channel chips, a title search and a grid of the videos the sync
 * server has (downloaded by Pinchflat). Thumbnails need the sync token, so they are loaded with an
 * Authorization header.
 */
@Composable
fun YoutubeBrowserScreen(
    viewModel: PlayerViewModel,
    canDelete: Boolean,
    onSelectVideo: (YoutubeVideo) -> Unit
) {
    val channels by viewModel.youtubeChannels.collectAsState()
    val videos by viewModel.youtubeVideos.collectAsState()
    val total by viewModel.youtubeTotal.collectAsState()
    val loading by viewModel.youtubeLoading.collectAsState()
    val error by viewModel.youtubeError.collectAsState()
    val selectedChannel by viewModel.youtubeChannel.collectAsState()
    val savedProgress by viewModel.savedProgress.collectAsState()
    val context = LocalContext.current

    var query by remember { mutableStateOf("") }
    var videoToDelete by remember { mutableStateOf<YoutubeVideo?>(null) }
    var isDeleting by remember { mutableStateOf(false) }
    var deleteError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) { viewModel.ensureYoutubeLoaded() }
    // Search a moment after typing stops (setYoutubeQuery ignores an unchanged text)
    LaunchedEffect(query) {
        delay(400L)
        viewModel.setYoutubeQuery(query)
    }

    videoToDelete?.let { target ->
        AlertDialog(
            onDismissRequest = {
                if (!isDeleting) {
                    videoToDelete = null
                    deleteError = null
                }
            },
            title = { Text("Delete video?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("\"${target.title}\"\n\nThis permanently deletes the video file from the server.")
                    if (isDeleting) {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                    val message = deleteError
                    if (message != null) {
                        Text(
                            text = message,
                            color = MaterialTheme.colorScheme.error,
                            style = MaterialTheme.typography.bodySmall
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !isDeleting,
                    onClick = {
                        isDeleting = true
                        deleteError = null
                        viewModel.deleteYoutubeVideo(target) { failure ->
                            isDeleting = false
                            if (failure == null) {
                                videoToDelete = null
                            } else {
                                deleteError = failure
                            }
                        }
                    }
                ) {
                    Text("Delete", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !isDeleting,
                    onClick = {
                        videoToDelete = null
                        deleteError = null
                    }
                ) {
                    Text("Cancel")
                }
            }
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                label = { Text("Search titles") },
                singleLine = true,
                modifier = Modifier.weight(1f)
            )
            IconButton(onClick = { viewModel.refreshYoutube() }, enabled = !loading) {
                if (loading) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    Icon(Icons.Default.Refresh, contentDescription = "Refresh YouTube videos")
                }
            }
        }

        if (channels.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                FilterChip(
                    selected = selectedChannel == null,
                    onClick = { viewModel.setYoutubeChannel(null) },
                    label = { Text("All") }
                )
                channels.forEach { channel ->
                    FilterChip(
                        selected = selectedChannel == channel.id,
                        onClick = { viewModel.setYoutubeChannel(channel.id) },
                        label = { Text("${channel.name} (${channel.videoCount})") }
                    )
                }
            }
        }

        if (!error.isNullOrBlank()) {
            Text(
                text = error.orEmpty(),
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(bottom = 8.dp)
            )
        }

        if (videos.isEmpty() && !loading) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text("No YouTube videos found.", style = MaterialTheme.typography.bodyLarge)
                    Button(onClick = { viewModel.refreshYoutube() }) {
                        Text("Refresh")
                    }
                }
            }
        } else {
            val token = viewModel.syncToken
            LazyVerticalGrid(
                columns = GridCells.Adaptive(minSize = 240.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxSize()
            ) {
                items(videos, key = { it.id }) { video ->
                    val progressMs = savedProgress[video.progressId] ?: 0L
                    val totalMs = video.durationSec * 1000L
                    val progressFraction = if (totalMs > 0) (progressMs.toFloat() / totalMs).coerceIn(0f, 1f) else 0f
                    val isWatched = totalMs > 0 && progressFraction >= 0.95f
                    val thumbUrl = viewModel.youtubeThumbUrl(video)

                    Card(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onSelectVideo(video) }
                    ) {
                        Column {
                            Box {
                                if (thumbUrl != null) {
                                    val request = remember(thumbUrl, token) {
                                        ImageRequest.Builder(context)
                                            .data(thumbUrl)
                                            .apply {
                                                if (token.isNotBlank()) addHeader("Authorization", "Bearer $token")
                                            }
                                            .build()
                                    }
                                    AsyncImage(
                                        model = request,
                                        contentDescription = video.title,
                                        contentScale = ContentScale.Crop,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(135.dp)
                                    )
                                } else {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(135.dp)
                                            .background(MaterialTheme.colorScheme.surfaceVariant)
                                    )
                                }

                                var menuOpen by remember { mutableStateOf(false) }
                                Box(modifier = Modifier.align(Alignment.TopEnd).padding(4.dp)) {
                                    IconButton(
                                        onClick = { menuOpen = true },
                                        modifier = Modifier
                                            .size(32.dp)
                                            .background(Color.Black.copy(alpha = 0.55f), CircleShape)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Default.MoreVert,
                                            contentDescription = "More options",
                                            tint = Color.White,
                                            modifier = Modifier.size(20.dp)
                                        )
                                    }
                                    DropdownMenu(
                                        expanded = menuOpen,
                                        onDismissRequest = { menuOpen = false }
                                    ) {
                                        DropdownMenuItem(
                                            text = {
                                                Text(if (isWatched) "Mark as unwatched" else "Mark as watched")
                                            },
                                            onClick = {
                                                menuOpen = false
                                                viewModel.markYoutubeWatched(video, !isWatched)
                                            }
                                        )
                                        if (canDelete) {
                                            DropdownMenuItem(
                                                text = {
                                                    Text("Delete video", color = MaterialTheme.colorScheme.error)
                                                },
                                                onClick = {
                                                    menuOpen = false
                                                    deleteError = null
                                                    videoToDelete = video
                                                }
                                            )
                                        }
                                    }
                                }

                                if (video.durationSec > 0) {
                                    Text(
                                        text = formatYoutubeDuration(video.durationSec),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = Color.White,
                                        modifier = Modifier
                                            .align(Alignment.BottomEnd)
                                            .padding(6.dp)
                                            .background(
                                                Color.Black.copy(alpha = 0.75f),
                                                RoundedCornerShape(4.dp)
                                            )
                                            .padding(horizontal = 6.dp, vertical = 2.dp)
                                    )
                                }

                                if (progressMs > 3000L && progressFraction > 0.01f) {
                                    Box(
                                        modifier = Modifier
                                            .align(Alignment.BottomStart)
                                            .fillMaxWidth()
                                            .height(4.dp)
                                            .background(Color.Black.copy(alpha = 0.5f))
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxHeight()
                                                .fillMaxWidth(progressFraction)
                                                .background(Color(0xFFFF0044))
                                        )
                                    }
                                }
                            }
                            Column(modifier = Modifier.padding(10.dp)) {
                                Text(
                                    text = video.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(
                                        text = video.channel,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.Medium,
                                        color = MaterialTheme.colorScheme.primary,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                    Text(
                                        text = video.uploadDate,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = Color.LightGray
                                    )
                                }
                            }
                        }
                    }
                }

                // Reaching the end of the grid loads the next page
                if (videos.size < total) {
                    item(span = { GridItemSpan(maxLineSpan) }) {
                        LaunchedEffect(videos.size) { viewModel.loadMoreYoutube() }
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(12.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp)
                        }
                    }
                }
            }
        }
    }
}

private fun formatYoutubeDuration(totalSeconds: Int): String {
    val hours = totalSeconds / 3600
    val minutes = (totalSeconds % 3600) / 60
    val seconds = totalSeconds % 60
    return if (hours > 0) {
        String.format("%d:%02d:%02d", hours, minutes, seconds)
    } else {
        String.format("%02d:%02d", minutes, seconds)
    }
}
