package com.maxmoffa.flowcode.mobile

import android.Manifest
import android.app.Activity
import android.content.ContentUris
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.io.IOException

@InvokeArg
class RecentArgs {
    var limit: Int = 18
}

@InvokeArg
class ImageArgs {
    var id: String = ""
}

/**
 * The phone's recent pictures for the composer's "+" drawer: the latest
 * photos and screenshots as small thumbnails, and one of them read at a size
 * the agent can use. Android 13+ asks for READ_MEDIA_IMAGES, older versions
 * for storage. Ported from Flow OS's FlowPlugin.
 */
@TauriPlugin(
    permissions = [
        Permission(strings = ["android.permission.READ_MEDIA_IMAGES"], alias = "photos"),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "photosOld"),
    ]
)
class PhotosPlugin(private val activity: Activity) : Plugin(activity) {
    private fun photosAlias() = if (Build.VERSION.SDK_INT >= 33) "photos" else "photosOld"

    @Command
    fun photosPermission(invoke: Invoke) {
        if (getPermissionState(photosAlias()) == PermissionState.GRANTED) return invoke.resolve(JSObject().put("granted", true))
        requestPermissionForAlias(photosAlias(), invoke, "photosAnswered")
    }

    @PermissionCallback
    private fun photosAnswered(invoke: Invoke) {
        invoke.resolve(JSObject().put("granted", getPermissionState(photosAlias()) == PermissionState.GRANTED))
    }

    /** A picture read small: decoded at a fraction of its size, then scaled to `side` on its long side. */
    private fun small(uri: Uri, side: Int): Bitmap? {
        val resolver = activity.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= side) sample *= 2
        val bitmap = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample }) } ?: return null
        val long = maxOf(bitmap.width, bitmap.height)
        if (long <= side) return bitmap
        val scale = side.toFloat() / long
        return Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt().coerceAtLeast(1), (bitmap.height * scale).toInt().coerceAtLeast(1), true)
    }

    private fun jpeg(bitmap: Bitmap, quality: Int): String {
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

    /** The latest photos and screenshots, newest first, as small thumbnails; nothing until the user allows it. */
    @Command
    fun recentImages(invoke: Invoke) {
        if (getPermissionState(photosAlias()) != PermissionState.GRANTED) {
            return invoke.resolve(JSObject().apply {
                put("granted", false)
                put("items", JSArray())
            })
        }
        val limit = invoke.parseArgs(RecentArgs::class.java).limit.coerceIn(1, 40)
        Thread {
            val items = JSArray()
            try {
                val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                activity.contentResolver.query(collection, arrayOf(MediaStore.Images.Media._ID), null, null, "${MediaStore.Images.Media.DATE_ADDED} DESC")?.use { c ->
                    val idColumn = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                    while (c.moveToNext() && items.length() < limit) {
                        val id = c.getLong(idColumn)
                        val bitmap = try {
                            small(ContentUris.withAppendedId(collection, id), 192)
                        } catch (e: Exception) {
                            null
                        } ?: continue
                        items.put(JSObject().apply {
                            put("id", id.toString())
                            put("thumb", jpeg(bitmap, 70))
                        })
                    }
                }
            } catch (e: Exception) {
                // A gallery that cannot be read: an empty row.
            }
            invoke.resolve(JSObject().apply {
                put("granted", true)
                put("items", items)
            })
        }.start()
    }

    /** One of those pictures for the message: the long side at 1568 px, JPEG. */
    @Command
    fun readImage(invoke: Invoke) {
        val id = invoke.parseArgs(ImageArgs::class.java).id.toLongOrNull() ?: return invoke.reject("Unknown picture")
        Thread {
            try {
                val bitmap = small(ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id), 1568) ?: throw IOException("Not a picture")
                invoke.resolve(JSObject().apply {
                    put("name", "photo-$id.jpg")
                    put("type", "image/jpeg")
                    put("data", jpeg(bitmap, 85))
                })
            } catch (e: Exception) {
                invoke.reject(e.message ?: "The picture could not be read")
            }
        }.start()
    }
}
