package com.maxmoffa.flowcode.mobile

import android.Manifest
import android.app.Activity
import android.content.ContentUris
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import androidx.core.content.ContextCompat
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
import java.util.concurrent.Executors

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
        Permission(strings = ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"], alias = "photos34"),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "photosOld"),
    ]
)
class PhotosPlugin(private val activity: Activity) : Plugin(activity) {
    private val worker = Executors.newSingleThreadExecutor()

    private fun photosAlias() = when {
        Build.VERSION.SDK_INT >= 34 -> "photos34"
        Build.VERSION.SDK_INT >= 33 -> "photos"
        else -> "photosOld"
    }

    private fun has(permission: String) =
        ContextCompat.checkSelfPermission(activity, permission) == android.content.pm.PackageManager.PERMISSION_GRANTED

    /** Granted in full, or on Android 14+ the "Select photos" partial access (only READ_MEDIA_VISUAL_USER_SELECTED). */
    private fun photosGranted() = when {
        Build.VERSION.SDK_INT >= 34 -> has("android.permission.READ_MEDIA_IMAGES") || has("android.permission.READ_MEDIA_VISUAL_USER_SELECTED")
        Build.VERSION.SDK_INT >= 33 -> has("android.permission.READ_MEDIA_IMAGES")
        else -> has(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    @Command
    fun photosPermission(invoke: Invoke) {
        if (photosGranted()) return invoke.resolve(JSObject().put("granted", true))
        requestPermissionForAlias(photosAlias(), invoke, "photosAnswered")
    }

    @PermissionCallback
    private fun photosAnswered(invoke: Invoke) {
        invoke.resolve(JSObject().put("granted", photosGranted()))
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
        val upright = rotated(bitmap, orientation(uri))
        val long = maxOf(upright.width, upright.height)
        if (long <= side) return upright
        val scale = side.toFloat() / long
        val scaled = Bitmap.createScaledBitmap(upright, (upright.width * scale).toInt().coerceAtLeast(1), (upright.height * scale).toInt().coerceAtLeast(1), true)
        if (scaled !== upright) upright.recycle()
        return scaled
    }

    private fun orientation(uri: Uri): Int = try {
        activity.contentResolver.openInputStream(uri)?.use { ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL) } ?: ExifInterface.ORIENTATION_NORMAL
    } catch (e: Exception) {
        ExifInterface.ORIENTATION_NORMAL
    }

    /** The bitmap turned upright as its EXIF orientation says; the source is recycled when a new one is made. */
    private fun rotated(bitmap: Bitmap, orientation: Int): Bitmap {
        val m = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { m.postRotate(90f); m.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_TRANSVERSE -> { m.postRotate(270f); m.postScale(-1f, 1f) }
            else -> return bitmap
        }
        val out = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, m, true)
        if (out !== bitmap) bitmap.recycle()
        return out
    }

    private fun jpeg(bitmap: Bitmap, quality: Int): String {
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

    /** The latest photos and screenshots, newest first, as small thumbnails; nothing until the user allows it. */
    @Command
    fun recentImages(invoke: Invoke) {
        if (!photosGranted()) {
            return invoke.resolve(JSObject().apply {
                put("granted", false)
                put("items", JSArray())
            })
        }
        val limit = invoke.parseArgs(RecentArgs::class.java).limit.coerceIn(1, 40)
        worker.execute {
            val items = JSArray()
            try {
                val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                activity.contentResolver.query(collection, arrayOf(MediaStore.Images.Media._ID), null, null, "${MediaStore.Images.Media.DATE_ADDED} DESC")?.use { c ->
                    val idColumn = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                    while (c.moveToNext() && items.length() < limit) {
                        val id = c.getLong(idColumn)
                        val bitmap = try {
                            small(ContentUris.withAppendedId(collection, id), 192)
                        } catch (e: Throwable) {
                            null
                        } ?: continue
                        items.put(JSObject().apply {
                            put("id", id.toString())
                            put("thumb", jpeg(bitmap, 70))
                        })
                        bitmap.recycle()
                    }
                }
            } catch (e: Throwable) {
                // A gallery that cannot be read: an empty row.
            }
            invoke.resolve(JSObject().apply {
                put("granted", true)
                put("items", items)
            })
        }
    }

    /** One of those pictures for the message: the long side at 1568 px, JPEG. */
    @Command
    fun readImage(invoke: Invoke) {
        val id = invoke.parseArgs(ImageArgs::class.java).id.toLongOrNull() ?: return invoke.reject("Unknown picture")
        worker.execute {
            try {
                val bitmap = small(ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id), 1568) ?: throw IOException("Not a picture")
                val data = try {
                    jpeg(bitmap, 85)
                } finally {
                    bitmap.recycle()
                }
                invoke.resolve(JSObject().apply {
                    put("name", "photo-$id.jpg")
                    put("type", "image/jpeg")
                    put("data", data)
                })
            } catch (e: Throwable) {
                invoke.reject(e.message ?: "The picture could not be read")
            }
        }
    }
}
