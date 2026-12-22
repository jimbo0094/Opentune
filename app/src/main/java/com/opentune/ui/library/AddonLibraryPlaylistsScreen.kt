package com.opentune.ui.library

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.QueueMusic
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.opentune.data.Pills
import com.opentune.data.addons.AddonClient
import com.opentune.data.addons.AddonItemId
import com.opentune.data.addons.AddonPlaylist
import com.opentune.data.addons.AddonStore
import com.opentune.ui.components.PageHeader
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Displays playlists from a single Protocol v2 add-on (e.g. SoundCloud) in a 2-column card grid,
 * with a "+ New playlist" action when the add-on declares `playlist_write`.
 */
@Composable
fun AddonLibraryPlaylistsScreen(
    addonId: String,
    padding: PaddingValues,
    onOpenPlaylist: (String) -> Unit,
    onBack: () -> Unit,
) {
    val addons by AddonStore.addons.collectAsState()
    val authAccounts by AddonStore.authAccounts.collectAsState()
    val addon = remember(addons, addonId) {
        addons.firstOrNull { !it.ownerOff && it.manifest.id.equals(addonId, ignoreCase = true) }
    }
    val signedIn = remember(authAccounts, addonId) {
        !authAccounts[addonId.trim().lowercase()]?.token.isNullOrBlank()
    }
    val scope = rememberCoroutineScope()

    var playlists by remember { mutableStateOf<List<AddonPlaylist>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var createOpen by remember { mutableStateOf(false) }
    var newTitle by remember { mutableStateOf("") }
    var creating by remember { mutableStateOf(false) }
    var deleteTarget by remember { mutableStateOf<AddonPlaylist?>(null) }
    var deleting by remember { mutableStateOf(false) }

    fun load(fresh: Boolean = false) {
        val current = addon ?: return
        if (current.manifest.login && !signedIn) {
            playlists = emptyList()
            loading = false
            error = null
            return
        }
        loading = true
        error = null
        scope.launch {
            runCatching {
                withContext(Dispatchers.IO) {
                    AddonClient.forBase(current.base).libraryPlaylists(limit = 50, fresh = fresh)
                }
            }.onSuccess { list ->
                playlists = list
                loading = false
            }.onFailure { err ->
                error = err.message ?: "Couldn't load playlists"
                loading = false
            }
        }
    }

    LaunchedEffect(addon?.base, signedIn) {
        load(fresh = false)
    }

    val title = addon?.manifest?.name ?: addonId
    val canWrite = addon?.manifest?.supportsPlaylistWrite == true && (!addon.manifest.login || signedIn)

    LazyVerticalGrid(
        columns = GridCells.Fixed(2),
        contentPadding = PaddingValues(
            start = 16.dp,
            end = 16.dp,
            top = padding.calculateTopPadding(),
            bottom = padding.calculateBottomPadding() + 24.dp,
        ),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        item(span = { GridItemSpan(2) }) {
            PageHeader(
                title = title,
                onBack = onBack,
                actions = {
                    if (canWrite) {
                        IconButton(onClick = { newTitle = ""; createOpen = true }) {
                            Icon(Icons.Rounded.Add, contentDescription = "New playlist")
                        }
                    }
                    IconButton(onClick = { load(fresh = true) }, enabled = !loading) {
                        Icon(Icons.Rounded.Refresh, contentDescription = "Refresh playlists")
                    }
                },
            )
        }

        when {
            addon == null -> {
                item(span = { GridItemSpan(2) }) {
                    Text(
                        "Add-on is not installed or enabled.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 24.dp),
                    )
                }
            }
            addon.manifest.login && !signedIn -> {
                item(span = { GridItemSpan(2) }) {
                    Text(
                        "Sign in to ${addon.manifest.name} in Cloud settings to view your playlists.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 24.dp),
                    )
                }
            }
            loading && playlists.isEmpty() -> {
                item(span = { GridItemSpan(2) }) {
                    Box(Modifier.fillMaxWidth().padding(top = 48.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                }
            }
            error != null && playlists.isEmpty() -> {
                item(span = { GridItemSpan(2) }) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier.fillMaxWidth().padding(top = 36.dp),
                    ) {
                        Text(error!!, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        FilledTonalButton(onClick = { load(fresh = true) }) { Text("Try again") }
                    }
                }
            }
            playlists.isEmpty() -> {
                item(span = { GridItemSpan(2) }) {
                    Text(
                        "No playlists yet.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 24.dp),
                    )
                }
            }
            else -> {
                items(playlists, key = { it.id }) { pl ->
                    val isSystem = pl.id == "likes" || pl.id.contains("system-playlists")
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .clickable { onOpenPlaylist(AddonItemId.encode(addon.manifest.id, pl.id)) }
                            .padding(bottom = 4.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .aspectRatio(1f)
                                .clip(RoundedCornerShape(14.dp))
                                .background(MaterialTheme.colorScheme.surfaceVariant),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (!pl.artwork.isNullOrBlank()) {
                                AsyncImage(
                                    model = pl.artwork,
                                    contentDescription = pl.title,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            } else {
                                Icon(
                                    Icons.AutoMirrored.Rounded.QueueMusic,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(40.dp),
                                )
                            }
                            if (canWrite && !isSystem) {
                                Surface(
                                    shape = RoundedCornerShape(999.dp),
                                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.78f),
                                    modifier = Modifier
                                        .align(Alignment.TopEnd)
                                        .padding(6.dp),
                                ) {
                                    IconButton(
                                        onClick = { deleteTarget = pl },
                                        modifier = Modifier.size(30.dp),
                                    ) {
                                        Icon(
                                            Icons.Rounded.DeleteOutline,
                                            contentDescription = "Delete ${pl.title}",
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                }
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        Text(
                            pl.title,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val sub = buildList {
                            pl.author?.takeIf(String::isNotBlank)?.let(::add)
                            pl.trackCount?.takeIf { it > 0 }?.let { add("$it tracks") }
                        }.joinToString(" · ")
                        if (sub.isNotBlank()) {
                            Text(
                                sub,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }

    if (createOpen && addon != null) {
        AlertDialog(
            onDismissRequest = { if (!creating) createOpen = false },
            title = { Text("New ${addon.manifest.name} playlist") },
            text = {
                OutlinedTextField(
                    value = newTitle,
                    onValueChange = { newTitle = it },
                    label = { Text("Playlist name") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(
                    enabled = !creating && newTitle.isNotBlank(),
                    onClick = {
                        creating = true
                        val name = newTitle.trim()
                        scope.launch {
                            runCatching {
                                withContext(Dispatchers.IO) {
                                    AddonClient.forBase(addon.base).createPlaylist(name)
                                }
                            }.onSuccess { created ->
                                creating = false
                                createOpen = false
                                Pills.done("Created \"$name\"")
                                if (created != null && created.id.isNotBlank()) {
                                    playlists = listOf(created) + playlists.filterNot { it.id == created.id }
                                }
                                // Reload in background while keeping the newly created playlist visible
                                // in case the upstream API has eventual consistency.
                                runCatching {
                                    withContext(Dispatchers.IO) {
                                        AddonClient.forBase(addon.base).libraryPlaylists(limit = 50, fresh = true)
                                    }
                                }.onSuccess { freshList ->
                                    playlists = if (created != null && created.id.isNotBlank() && freshList.none { it.id == created.id }) {
                                        listOf(created) + freshList
                                    } else {
                                        freshList
                                    }
                                }
                            }.onFailure { err ->
                                creating = false
                                Pills.error(err.message ?: "Couldn't create playlist")
                            }
                        }
                    },
                ) { Text(if (creating) "Creating…" else "Create") }
            },
            dismissButton = {
                TextButton(enabled = !creating, onClick = { createOpen = false }) { Text("Cancel") }
            },
        )
    }

    deleteTarget?.let { target ->
        if (addon != null) {
            AlertDialog(
                onDismissRequest = { if (!deleting) deleteTarget = null },
                title = { Text("Delete playlist?") },
                text = { Text("Delete \"${target.title}\" from ${addon.manifest.name}?") },
                confirmButton = {
                    Button(
                        enabled = !deleting,
                        onClick = {
                            deleting = true
                            scope.launch {
                                val ok = runCatching {
                                    withContext(Dispatchers.IO) {
                                        AddonClient.forBase(addon.base).deletePlaylist(target.id)
                                    }
                                }.getOrDefault(false)
                                deleting = false
                                deleteTarget = null
                                if (ok) {
                                    Pills.done("Deleted \"${target.title}\"")
                                    playlists = playlists.filterNot { it.id == target.id }
                                } else {
                                    Pills.error("Couldn't delete playlist")
                                }
                            }
                        },
                    ) { Text(if (deleting) "Deleting…" else "Delete") }
                },
                dismissButton = {
                    TextButton(enabled = !deleting, onClick = { deleteTarget = null }) { Text("Cancel") }
                },
            )
        }
    }
}
