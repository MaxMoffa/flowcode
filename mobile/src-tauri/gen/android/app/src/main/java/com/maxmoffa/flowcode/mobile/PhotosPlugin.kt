package com.maxmoffa.flowcode.mobile

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ContentUris
import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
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
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors

@InvokeArg
class RecentArgs {
    var limit: Int = 18
}

@InvokeArg
class ImageArgs {
    var id: String = ""
}

@InvokeArg
class FileArgs {
    var name: String = ""
    var mime: String = ""
    var data: String = ""
}

/** Gallery or Downloads subfolder the viewer saves into. */
private const val SAVE_DIR = "Flowcode"

/** Folder of the pictures handed to other apps; must match res/xml/update_file_paths.xml. */
private const val SHARED_DIR = "shared"

private const val SHARED_TTL_MS = 60 * 60 * 1000L

/**
 * The phone's recent pictures for the composer's "+" drawer: the latest
 * photos and screenshots as small thumbnails, and one of them read at a size
 * the agent can use. Android 13+ asks for READ_MEDIA_IMAGES, older versions
 * for storage. Ported from Flow OS's FlowPlugin.
 *
 * Also the image viewer's two actions: save a picture to the gallery and hand
 * it to Android's share sheet.
 */
@TauriPlugin(
    permissions = [
        Permission(strings = ["android.permission.READ_MEDIA_IMAGES"], alias = "photos"),
        Permission(strings = ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"], alias = "photos34"),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "photosOld"),
        Permission(strings = [Manifest.permission.WRITE_EXTERNAL_STORAGE], alias = "storageWrite"),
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

    /** A file name safe to create: the last path segment without reserved characters, short, extension kept. */
    private fun safeName(name: String): String {
        val clean = name.substringAfterLast('/').substringAfterLast('\\')
            .filterNot { it.isISOControl() || it in "/\\:*?\"<>|" }
            .trim().trimStart('.')
        val dot = clean.lastIndexOf('.')
        val ext = if (dot > 0 && clean.length - dot <= 10) clean.substring(dot) else ""
        var stem = clean.dropLast(ext.length)
        // Also bounded in bytes: file systems stop at 255, and 100 wide characters exceed that.
        while (stem.length + ext.length > 100 || (stem + ext).toByteArray().size > 200) {
            stem = stem.dropLast(if (stem.last().isLowSurrogate()) 2 else 1)
        }
        return (stem + ext).ifEmpty { "image.png" }
    }

    /** The command's arguments checked, or null once the call has been rejected. */
    private fun imageArgs(invoke: Invoke): FileArgs? {
        val args = invoke.parseArgs(FileArgs::class.java)
        if (!args.mime.startsWith("image/")) {
            invoke.reject("Not a picture")
            return null
        }
        args.name = safeName(args.name)
        return args
    }

    /** Saves the viewer's picture: the gallery, or Downloads for SVG, which galleries cannot show. */
    @Command
    fun imageSave(invoke: Invoke) {
        val args = imageArgs(invoke) ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !has(Manifest.permission.WRITE_EXTERNAL_STORAGE)) {
            return requestPermissionForAlias("storageWrite", invoke, "storageAnswered")
        }
        save(invoke, args)
    }

    @PermissionCallback
    private fun storageAnswered(invoke: Invoke) {
        if (!has(Manifest.permission.WRITE_EXTERNAL_STORAGE)) return invoke.reject("Storage permission refused")
        save(invoke, imageArgs(invoke) ?: return)
    }

    private fun save(invoke: Invoke, args: FileArgs) {
        worker.execute {
            try {
                val bytes = Base64.decode(args.data, Base64.DEFAULT)
                val downloads = args.mime == "image/svg+xml"
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) insert(args, bytes, downloads) else write(args, bytes, downloads)
                invoke.resolve(JSObject().put("where", if (downloads) "downloads" else "gallery"))
            } catch (e: Throwable) {
                invoke.reject(e.message ?: "The picture could not be saved")
            }
        }
    }

    /** Android 10+: through MediaStore, hidden until fully written and removed if writing fails. */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun insert(args: FileArgs, bytes: ByteArray, downloads: Boolean) {
        val resolver = activity.contentResolver
        val collection = if (downloads) {
            MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        }
        val folder = if (downloads) Environment.DIRECTORY_DOWNLOADS else Environment.DIRECTORY_PICTURES
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, args.name)
            put(MediaStore.MediaColumns.MIME_TYPE, args.mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, "$folder/$SAVE_DIR")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values) ?: throw IOException("The picture could not be saved")
        try {
            resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IOException("The picture could not be saved")
            resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (e: Throwable) {
            resolver.delete(uri, null, null)
            throw e
        }
    }

    /** Android 7-9: a new file in the public folder, never over an existing one, then scanned. */
    @Suppress("DEPRECATION")
    private fun write(args: FileArgs, bytes: ByteArray, downloads: Boolean) {
        val folder = if (downloads) Environment.DIRECTORY_DOWNLOADS else Environment.DIRECTORY_PICTURES
        val dir = File(Environment.getExternalStoragePublicDirectory(folder), SAVE_DIR)
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("The folder could not be created")
        val dot = args.name.lastIndexOf('.').let { if (it > 0) it else args.name.length }
        var file = File(dir, args.name)
        var n = 1
        while (!file.createNewFile()) file = File(dir, "${args.name.substring(0, dot)} (${n++})${args.name.substring(dot)}")
        try {
            file.writeBytes(bytes)
        } catch (e: Throwable) {
            file.delete()
            throw e
        }
        MediaScannerConnection.scanFile(activity, arrayOf(file.absolutePath), arrayOf(args.mime), null)
    }

    /** Opens the share sheet on a cached copy of the picture; copies older than an hour are dropped. */
    @Command
    fun imageShare(invoke: Invoke) {
        share(invoke, imageArgs(invoke) ?: return)
    }

    /** The same for a text file (the connection log). */
    @Command
    fun textShare(invoke: Invoke) {
        val args = invoke.parseArgs(FileArgs::class.java)
        args.name = safeName(args.name)
        args.mime = "text/plain"
        share(invoke, args)
    }

    private fun share(invoke: Invoke, args: FileArgs) {
        worker.execute {
            try {
                val shared = File(activity.cacheDir, SHARED_DIR)
                val old = System.currentTimeMillis() - SHARED_TTL_MS
                shared.listFiles()?.filter { it.lastModified() < old }?.forEach { it.deleteRecursively() }
                // Its own folder, so the name stays and a picture still being read is not overwritten.
                val dir = File(shared, UUID.randomUUID().toString())
                if (!dir.mkdirs()) throw IOException("The file could not be prepared")
                val file = File(dir, args.name)
                file.writeBytes(Base64.decode(args.data, Base64.DEFAULT))
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
                val send = Intent(Intent.ACTION_SEND)
                    .setType(args.mime)
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                send.clipData = ClipData.newRawUri(args.name, uri)
                activity.runOnUiThread {
                    try {
                        activity.startActivity(Intent.createChooser(send, null))
                        invoke.resolve(JSObject())
                    } catch (e: Exception) {
                        invoke.reject(e.message ?: "The file could not be shared")
                    }
                }
            } catch (e: Throwable) {
                invoke.reject(e.message ?: "The file could not be shared")
            }
        }
    }
}
