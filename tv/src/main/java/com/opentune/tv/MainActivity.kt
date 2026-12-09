package com.opentune.tv

import android.app.SearchManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.MediaStore
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.lifecycle.viewmodel.compose.viewModel
import com.opentune.data.remote.PairedPhones
import com.opentune.data.remote.PrefsStorage
import kotlinx.coroutines.flow.MutableStateFlow

class MainActivity : ComponentActivity() {
    /** What was asked of the TV's voice search ("play … on OpenTune"), until Search picks it up. */
    private val voice = MutableStateFlow<String?>(null)
    private lateinit var remote: TvRemote

    override fun onCreate(savedInstanceState: Bundle?) {
        com.opentune.data.AppInUse.started.value = true
        super.onCreate(savedInstanceState)
        wakeDisplayIfDeepLinked(intent)
        voice.value = spokenQuery(intent)
        // Paired phones find this TV and control it for as long as OpenTune is open here.
        remote = TvRemote(this, PairedPhones(PrefsStorage(this, "remote_phones")))
        remote.start()
        setContent { TvTheme { TvRoot(viewModel(), voice, remote) } }
    }

    override fun onDestroy() {
        remote.stop()
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!wakeDisplayIfDeepLinked(intent)) {
            com.opentune.data.cloud.CloudConnect.ensureConnected()
        }
        spokenQuery(intent)?.let { voice.value = it }
    }

    /**
     * Turns on the TV screen & triggers HDMI-CEC wake when launched by Wake-to-Play (`opentune://open`),
     * and forces an immediate fresh NepTune Connect handshake so any zombie socket from standby/home
     * is replaced right away and buffered playback transfers are delivered instantly.
     */
    @Suppress("DEPRECATION")
    private fun wakeDisplayIfDeepLinked(intent: Intent?): Boolean {
        if (intent?.data?.scheme != "opentune") return false
        com.opentune.data.cloud.CloudConnect.ensureConnected(forceReconnect = true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setTurnScreenOn(true)
            setShowWhenLocked(true)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        runCatching {
            val pm = getSystemService(PowerManager::class.java)
            val lock = pm?.newWakeLock(
                PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE,
                "OpenTune:TvWakeToPlay",
            )
            lock?.acquire(4_000L)
        }
        return true
    }

    private fun spokenQuery(intent: Intent?): String? =
        intent?.takeIf { it.action == MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH }
            ?.getStringExtra(SearchManager.QUERY)?.trim()?.takeIf { it.isNotEmpty() }
}
