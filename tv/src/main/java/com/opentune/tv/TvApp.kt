package com.opentune.tv

import android.app.Application
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import coil3.disk.DiskCache
import coil3.intercept.Interceptor
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.ErrorResult
import coil3.request.ImageResult
import coil3.request.crossfade
import com.opentune.data.Core
import com.opentune.data.Http
import com.opentune.data.MusicRepository
import com.opentune.data.model.MAX_ART_PX
import com.opentune.data.model.highResArtworkFallback
import com.opentune.data.subsonic.Subsonic
import okio.Path.Companion.toOkioPath

class TvApp : Application(), SingletonImageLoader.Factory {
    /**
     * Covers are drawn large on a TV, so they get a fair share of memory and
     * disk, on the shared HTTP client the rest of OpenTune uses.
     */
    override fun newImageLoader(context: PlatformContext): ImageLoader =
        ImageLoader.Builder(context)
            .components {
                add(OkHttpNetworkFetcherFactory(callFactory = { Http.client }))
                add(YtimgFallbackInterceptor)
                add(coil3.map.Mapper<String, String> { data, _ -> com.opentune.data.library.LibraryArtwork.local(data) })
                add(coil3.map.Mapper<String, String> { data, _ -> if (Subsonic.isCoverRef(data)) Subsonic.resolveCover(data, MAX_ART_PX) else null })
            }
            .memoryCache { MemoryCache.Builder().maxSizePercent(context, 0.15).build() }
            .diskCache {
                DiskCache.Builder()
                    .directory(context.cacheDir.resolve("image_cache").toOkioPath())
                    .maxSizeBytes(150L * 1024 * 1024)
                    .build()
            }
            .crossfade(250)
            .build()

    override fun onCreate() {
        super.onCreate()
        com.opentune.data.CrashLog.install(this)
        Core.init(this, phone = false)
        // The words on every screen, in the TV's own language.
        com.opentune.i18n.Tr.use(this, "")
        MusicRepository.init(this)
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        com.opentune.i18n.Tr.use(this, "")
    }
}

/**
 * When an upgraded `ytimg.com/vi/.../maxresdefault.jpg` returns 404 (common on older uploads),
 * fall back automatically to `hqdefault.jpg` so TV covers never fail to load.
 */
private object YtimgFallbackInterceptor : Interceptor {
    override suspend fun intercept(chain: Interceptor.Chain): ImageResult {
        val result = chain.proceed()
        if (result is ErrorResult) {
            val raw = chain.request.data as? String
            val fallback = raw.highResArtworkFallback()
            if (fallback != null && fallback != raw) {
                return chain.withRequest(chain.request.newBuilder().data(fallback).build()).proceed()
            }
        }
        return result
    }
}
