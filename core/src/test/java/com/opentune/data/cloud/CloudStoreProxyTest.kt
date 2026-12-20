package com.opentune.data.cloud

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetwork

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class CloudStoreProxyTest {

    @After
    fun tearDown() {
        CloudProxy.onRoutingTransition = null
        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        CloudProxy.resetAutoFallback(clearMintedOrigins = true)
    }

    @Test
    fun proxyModeDefaultsToAutoAndPersistsLocallyPerDevice() {
        val app = RuntimeEnvironment.getApplication()
        app.getSharedPreferences("neptune_cloud", Context.MODE_PRIVATE).edit().clear().commit()

        CloudStore.init(app, platform = "android")
        assertEquals(CloudProxyMode.AUTO, CloudStore.state.value.proxyMode)
        assertEquals(CloudProxyMode.AUTO, CloudProxy.mode.value)

        CloudStore.setProxyMode(CloudProxyMode.ON)
        assertEquals(CloudProxyMode.ON, CloudStore.state.value.proxyMode)
        assertEquals(CloudProxyMode.ON, CloudProxy.mode.value)

        // Re-initializing CloudStore on the same device reloads the saved preference
        CloudStore.init(app, platform = "android")
        assertEquals(CloudProxyMode.ON, CloudStore.state.value.proxyMode)

        CloudStore.setProxyMode(CloudProxyMode.OFF)
        CloudStore.init(app, platform = "android")
        assertEquals(CloudProxyMode.OFF, CloudStore.state.value.proxyMode)
    }

    @Test
    fun connectivityNetworkSwitchClearsAutoFallbackState() {
        val app = RuntimeEnvironment.getApplication()
        val cm = app.getSystemService(ConnectivityManager::class.java)
        val shadowCm = shadowOf(cm)
        CloudStore.init(app, platform = "android-tv")

        CloudProxy.credentialsProvider = object : CloudProxy.CredentialsProvider {
            override val isAuthenticated: Boolean get() = true
            override val serverUrl: String get() = "https://cloud.example.com"
            override suspend fun accessToken(forceRefresh: Boolean): String = "jwt"
        }
        CloudStore.setProxyMode(CloudProxyMode.AUTO)
        assertTrue(CloudProxy.activateAutoFallback("bot check"))
        assertTrue(CloudProxy.shouldProxyRequests())

        val wifi = ShadowNetwork.newInstance(11)
        val cell = ShadowNetwork.newInstance(12)
        val callbacks = shadowCm.networkCallbacks
        assertTrue("Expected ConnectivityManager default network callback", callbacks.isNotEmpty())
        callbacks.forEach { cb ->
            cb.onAvailable(wifi)
            cb.onAvailable(cell)
        }
        assertFalse(CloudProxy.shouldProxyRequests())
    }
}
