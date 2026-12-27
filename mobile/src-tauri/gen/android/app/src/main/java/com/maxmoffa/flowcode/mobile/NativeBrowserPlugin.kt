package com.maxmoffa.flowcode.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Environment
import android.os.Message
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.math.roundToInt

private const val TAG = "NativeBrowser"
private const val MAX_POPUPS = 3
/** How long a request waits for its port to be tunnelled. */
private const val PORT_WAIT_SECONDS = 6L
private const val FREEZE_SCALE = 0.5f
private const val FREEZE_QUALITY = 70

private val LOOPBACK_V4 = Regex("""127\.\d{1,3}\.\d{1,3}\.\d{1,3}""")

/**
 * Whether `host` is the device itself. `0.0.0.0`, `::` and the IPv4-mapped form
 * connect there too, so an outside page must not get through with them.
 */
internal fun isLoopbackHost(host: String?): Boolean {
    val name = host?.lowercase()?.removePrefix("[")?.removeSuffix("]")?.removeSuffix(".") ?: return false
    return name == "localhost" || name.endsWith(".localhost") || name == "::1" || name == "::" || name == "0.0.0.0" ||
        name.startsWith("::ffff:7f") || LOOPBACK_V4.matches(name)
}

internal enum class Gate {
    /** Let the request go as it is. */
    PASS,
    /** Let it go once its port is tunnelled, opening the tunnel if needed. */
    TUNNEL,
    DENY,
}

/**
 * What a request to a loopback address may do. A main-frame navigation always
 * goes (an OAuth callback comes from outside), but only the PC's own pages open
 * tunnels; anything else from an outside page or origin is refused.
 */
internal fun loopbackGate(mainFrame: Boolean, topIsLoopback: Boolean, origin: String?, originIsLoopback: Boolean): Gate = when {
    mainFrame -> if (topIsLoopback) Gate.TUNNEL else Gate.PASS
    topIsLoopback && (origin == null || originIsLoopback) -> Gate.TUNNEL
    else -> Gate.DENY
}

private fun isWeb(url: String?): Boolean =
    url != null && (url.startsWith("http://", true) || url.startsWith("https://", true))

private fun isLoopbackUrl(url: String?): Boolean = url != null && isLoopbackHost(Uri.parse(url).host)

/** The port of a web address of the device itself, else null. */
private fun loopbackPort(uri: Uri): Int? {
    if (!isLoopbackHost(uri.host)) return null
    if (uri.port > 0) return uri.port
    return when (uri.scheme?.lowercase()) {
        "http" -> 80
        "https" -> 443
        else -> null
    }
}

private fun withoutFragment(url: String?) = url?.substringBefore('#')

@InvokeArg
class BrowserBounds {
    var x: Double = 0.0
    var y: Double = 0.0
    var w: Double = 0.0
    var h: Double = 0.0
}

@InvokeArg
class BrowserArgs {
    var owner: String = ""
    var url: String? = null
    var clear: Boolean = false
    var bounds: BrowserBounds? = null
    var visible: Boolean = true
    var action: String? = null
}

@InvokeArg
class PortReadyArgs {
    var port: Int = 0
    var ok: Boolean = false
}

/** One page view: the main one or a popup over it. */
private class Page(val view: WebView) {
    /** The address of the top page, read off the UI thread by the request gate. */
    @Volatile var topUrl: String? = null
    /** The address whose load failed, until another navigation starts. */
    @Volatile var failedUrl: String? = null
    var loading = false
    /** Set by `open` with `clear`: the address whose commit drops the history. */
    var clearFor: String? = null
}

/**
 * The phone browser's native page view, laid over the drawer's body (see
 * docs/design/mobile-native-browser-plan.md). It shows outside sites and the
 * PC's dev servers, so it gets no JavaScript interface and no Tauri bridge.
 * Views are only touched on the main thread.
 */
@TauriPlugin
class NativeBrowserPlugin(private val activity: Activity) : Plugin(activity) {
    private var mainView: WebView? = null
    private var container: FrameLayout? = null
    /** The main page first, popups stacked over it. */
    private val pages = mutableListOf<Page>()
    private var bounds = BrowserBounds()
    private var visible = true
    private var keyboardOpen = false
    /** An `ime` event said open and none has said closed yet. */
    private var keyboardReported = false
    private var lastPage: String? = null
    @Volatile private var owner = ""

    /** Ports known to be tunnelled, and the requests waiting for one. */
    private val readyPorts: MutableSet<Int> = ConcurrentHashMap.newKeySet()
    private val pendingPorts = ConcurrentHashMap<Int, CountDownLatch>()

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var fileLauncher: ActivityResultLauncher<Intent>? = null
    private var fileRequests = 0

    private val layoutListener = View.OnLayoutChangeListener { view, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
        // Posted: asking for a layout from inside one is dropped.
        if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) view.post { applyBounds() }
    }
    private val keyboardListener = ViewTreeObserver.OnGlobalLayoutListener { checkKeyboard() }

    override fun load(webView: WebView) {
        mainView = webView
    }

    // ---- commands ----

    @Command
    fun open(invoke: Invoke) {
        val args = invoke.parseArgs(BrowserArgs::class.java)
        onMain(invoke) {
            val url = args.url
            if (url == null || !isWeb(url)) {
                invoke.reject("Not a web address")
                return@onMain
            }
            val box = ensureContainer()
            if (box == null) {
                invoke.reject("No window to show the page in")
                return@onMain
            }
            owner = args.owner
            args.bounds?.let { bounds = it }
            // JavaScript made this tunnel before asking for the page.
            loopbackPort(Uri.parse(url))?.let { portDone(it, true) }
            if (pages.isEmpty()) addPage(box, null)
            while (pages.size > 1) removeTop()
            val page = pages.first()
            page.failedUrl = null
            page.clearFor = if (args.clear) url else null
            lastPage = null
            show(args.visible)
            applyBounds()
            page.view.loadUrl(url)
            invoke.resolve()
        }
    }

    @Command
    fun bounds(invoke: Invoke) = owned(invoke) { args ->
        args.bounds?.let { bounds = it }
        applyBounds()
    }

    @Command
    fun visible(invoke: Invoke) = owned(invoke) { args -> show(args.visible) }

    @Command
    fun go(invoke: Invoke) = owned(invoke) { args ->
        val page = pages.lastOrNull() ?: return@owned
        when (args.action) {
            "back" -> if (page.view.canGoBack()) {
                page.failedUrl = null
                page.view.goBack()
            } else if (pages.size > 1) {
                removeTop()
                emitPage()
            }
            "forward" -> if (page.view.canGoForward()) {
                page.failedUrl = null
                page.view.goForward()
            }
            "reload" -> {
                page.failedUrl = null
                page.view.reload()
            }
            "stop" -> {
                page.view.stopLoading()
                page.loading = false
                emitPage()
            }
        }
    }

    @Command
    fun close(invoke: Invoke) = owned(invoke) { destroyAll() }

    @Command
    fun freeze(invoke: Invoke) {
        val args = invoke.parseArgs(BrowserArgs::class.java)
        activity.runOnUiThread {
            val shot = try {
                if (args.owner == owner) snapshot() else null
            } catch (e: Throwable) {
                // Including out of memory: the body then stays without a picture.
                Log.w(TAG, "could not draw the page: ${e.message}")
                null
            }
            if (shot == null) {
                invoke.resolve(JSObject())
                return@runOnUiThread
            }
            thread {
                val reply = JSObject()
                try {
                    val bytes = ByteArrayOutputStream()
                    shot.compress(Bitmap.CompressFormat.JPEG, FREEZE_QUALITY, bytes)
                    reply.put("data", "data:image/jpeg;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
                } catch (e: Throwable) {
                    Log.w(TAG, "could not encode the page: ${e.message}")
                }
                shot.recycle()
                invoke.resolve(reply)
            }
        }
    }

    @Command
    fun portReady(invoke: Invoke) {
        val args = invoke.parseArgs(PortReadyArgs::class.java)
        portDone(args.port, args.ok)
        invoke.resolve()
    }

    private fun onMain(invoke: Invoke, work: () -> Unit) {
        activity.runOnUiThread {
            try {
                work()
            } catch (e: Exception) {
                Log.w(TAG, "${invoke.command} failed: ${e.message}")
                invoke.reject("${invoke.command} failed: ${e.message}")
            }
        }
    }

    /** A command of the current owner; any other one is ignored. */
    private fun owned(invoke: Invoke, work: (BrowserArgs) -> Unit) {
        val args = invoke.parseArgs(BrowserArgs::class.java)
        onMain(invoke) {
            if (args.owner == owner) work(args)
            invoke.resolve()
        }
    }

    // ---- lifecycle ----

    override fun onPause(activity: AppCompatActivity) {
        activity.runOnUiThread { pages.forEach { it.view.onPause() } }
    }

    override fun onResume(activity: AppCompatActivity) {
        activity.runOnUiThread { pages.forEach { it.view.onResume() } }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (activity === this.activity) destroyAll()
    }

    // ---- views and layout ----

    private fun ensureContainer(): FrameLayout? {
        container?.let { return it }
        val main = mainView ?: return null
        val parent = main.parent as? ViewGroup ?: return null
        val box = FrameLayout(activity)
        // Only listens: the insets go on untouched, and the main webview keeps its own listener.
        ViewCompat.setOnApplyWindowInsetsListener(box) { view, insets ->
            view.post { checkKeyboard() }
            insets
        }
        parent.addView(box, FrameLayout.LayoutParams(0, 0, Gravity.TOP or Gravity.LEFT))
        main.addOnLayoutChangeListener(layoutListener)
        // Where insets stop at an earlier sibling (before Android 11), a layout pass still tells.
        main.viewTreeObserver.addOnGlobalLayoutListener(keyboardListener)
        container = box
        return box
    }

    private fun keyboardHeight(): Int {
        val main = mainView ?: return 0
        val insets = ViewCompat.getRootWindowInsets(main) ?: return 0
        if (!insets.isVisible(WindowInsetsCompat.Type.ime())) return 0
        return insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
    }

    private fun checkKeyboard() {
        if (container == null) return
        val open = keyboardHeight() > 0
        if (open == keyboardOpen) return
        keyboardOpen = open
        applyBounds()
        if (open && container?.hasFocus() == true) {
            keyboardReported = true
            event("ime") { put("open", true) }
        } else if (!open && keyboardReported) {
            keyboardReported = false
            event("ime") { put("open", false) }
        }
    }

    private fun applyBounds() {
        val main = mainView ?: return
        val box = container ?: return
        val parent = box.parent as? ViewGroup ?: return
        val width = main.width
        val height = main.height
        val left = (bounds.x * width).roundToInt()
        val top = (bounds.y * height).roundToInt()
        var bottom = ((bounds.y + bounds.h) * height).roundToInt()
        val keyboard = keyboardHeight()
        if (keyboard > 0) {
            val origin = IntArray(2)
            main.getLocationInWindow(origin)
            bottom = minOf(bottom, main.rootView.height - keyboard - origin[1])
        }
        val params = box.layoutParams as? FrameLayout.LayoutParams ?: FrameLayout.LayoutParams(0, 0)
        params.gravity = Gravity.TOP or Gravity.LEFT
        params.width = (bounds.w * width).roundToInt().coerceAtLeast(0)
        params.height = (bottom - top).coerceAtLeast(0)
        params.leftMargin = main.left - parent.paddingLeft + left
        params.topMargin = main.top - parent.paddingTop + top
        box.layoutParams = params
    }

    private fun show(next: Boolean) {
        visible = next
        val box = container ?: return
        if (!next && box.hasFocus()) {
            // The keyboard would stay up, typing into a page nobody sees.
            val keyboard = activity.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            keyboard.hideSoftInputFromWindow(box.windowToken, 0)
            mainView?.requestFocus()
        }
        box.visibility = if (next) View.VISIBLE else View.INVISIBLE
    }

    private fun snapshot(): Bitmap? {
        if (!visible) return null
        val view = pages.lastOrNull()?.view ?: return null
        val width = (view.width * FREEZE_SCALE).toInt()
        val height = (view.height * FREEZE_SCALE).toInt()
        if (width <= 0 || height <= 0) return null
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.RGB_565)
        val canvas = Canvas(bitmap)
        canvas.scale(FREEZE_SCALE, FREEZE_SCALE)
        canvas.translate(-view.scrollX.toFloat(), -view.scrollY.toFloat())
        view.draw(canvas)
        return bitmap
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun addPage(box: FrameLayout, opener: Page?): Page {
        val view = WebView(activity)
        val page = Page(view)
        page.topUrl = opener?.topUrl
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = true
            displayZoomControls = false
            allowFileAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            setSupportMultipleWindows(true)
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        view.webViewClient = client(page)
        view.webChromeClient = chrome(page)
        view.setDownloadListener { url, userAgent, disposition, mimeType, _ -> download(page, url, userAgent, disposition, mimeType) }
        box.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        pages.add(page)
        return page
    }

    private fun destroy(page: Page) {
        (page.view.parent as? ViewGroup)?.removeView(page.view)
        page.view.stopLoading()
        page.view.destroy()
    }

    private fun removeTop() {
        // A chooser belongs to the page on top.
        cancelFileChooser()
        destroy(pages.removeAt(pages.lastIndex))
        lastPage = null
    }

    private fun destroyAll() {
        cancelFileChooser()
        pages.toList().forEach { destroy(it) }
        pages.clear()
        container?.let { (it.parent as? ViewGroup)?.removeView(it) }
        container = null
        mainView?.let { main ->
            main.removeOnLayoutChangeListener(layoutListener)
            main.viewTreeObserver.removeOnGlobalLayoutListener(keyboardListener)
        }
        keyboardOpen = false
        keyboardReported = false
        lastPage = null
        // Idle tunnels close while no browser keeps them alive: ask again next time.
        readyPorts.clear()
        pendingPorts.values.forEach { it.countDown() }
        pendingPorts.clear()
    }

    // ---- events ----

    private fun event(type: String, fill: JSObject.() -> Unit) {
        trigger("event", JSObject().apply {
            put("owner", owner)
            put("type", type)
            fill()
        })
    }

    /** The state of the page on top, sent when it differs from the last one. */
    private fun emitPage() {
        val page = pages.lastOrNull() ?: return
        // A failed load still "finishes": that must not read as success.
        if (page.failedUrl != null) return
        val popup = pages.size > 1
        val state = JSObject().apply {
            put("owner", owner)
            put("type", "page")
            put("url", page.view.url ?: "")
            put("title", page.view.title ?: "")
            put("loading", page.loading)
            put("canBack", popup || page.view.canGoBack())
            put("canForward", page.view.canGoForward())
            put("popup", popup)
        }
        val text = state.toString()
        if (text == lastPage) return
        lastPage = text
        trigger("event", state)
    }

    /** Events of a page under a popup say nothing about what is on screen. */
    private fun changed(page: Page) {
        if (pages.lastOrNull() === page) emitPage()
    }

    private fun fail(page: Page, url: String, code: Int, description: String) {
        page.loading = false
        if (pages.lastOrNull() === page) {
            // First the state (back button, address), then the error over it.
            page.failedUrl = null
            emitPage()
            event("error") {
                put("url", url)
                put("code", code)
                put("description", description)
            }
        }
        page.failedUrl = url
        lastPage = null
    }

    // ---- ports ----

    private fun portDone(port: Int, ok: Boolean) {
        if (ok) readyPorts.add(port)
        pendingPorts.remove(port)?.countDown()
    }

    /** Blocks a request's thread until the port is tunnelled, refused or late. Never on the UI thread. */
    private fun awaitPort(port: Int) {
        if (port in readyPorts) return
        val fresh = CountDownLatch(1)
        val latch = pendingPorts.putIfAbsent(port, fresh) ?: fresh
        if (latch === fresh) {
            trigger("port", JSObject().apply {
                put("owner", owner)
                put("port", port)
            })
        }
        try {
            latch.await(PORT_WAIT_SECONDS, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        // Unanswered: the next request asks again.
        pendingPorts.remove(port, latch)
    }

    // ---- clients ----

    private fun forbidden() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun commitClear(page: Page) {
        if (page.clearFor == null) return
        page.clearFor = null
        page.view.clearHistory()
    }

    private fun client(page: Page) = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            when (url.scheme?.lowercase()) {
                "http", "https", "about" -> return false
                // Frames built by the page itself.
                "data", "blob" -> return request.isForMainFrame
                "mailto", "tel" -> if (request.hasGesture()) {
                    try {
                        activity.startActivity(Intent(Intent.ACTION_VIEW, url))
                    } catch (e: Exception) {
                        Log.w(TAG, "nothing opens ${url.scheme}: ${e.message}")
                    }
                }
            }
            return true
        }

        // Off the UI thread: the view must not be touched here.
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            val scheme = url.scheme?.lowercase()
            if (scheme != "http" && scheme != "https") {
                return if (scheme == "data" || scheme == "blob") null else forbidden()
            }
            val mainFrame = request.isForMainFrame
            val port = loopbackPort(url)
            var gate = Gate.PASS
            if (port != null) {
                val origin = request.requestHeaders.entries.firstOrNull { it.key.equals("Origin", true) }?.value
                gate = loopbackGate(mainFrame, isLoopbackUrl(page.topUrl), origin, isLoopbackUrl(origin))
            }
            if (gate == Gate.DENY) return forbidden()
            // Only now: the decision above is about the page that asked.
            if (mainFrame) {
                page.topUrl = url.toString()
                page.failedUrl = null
            }
            if (gate == Gate.TUNNEL && port != null) awaitPort(port)
            return null
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (isWeb(url)) page.topUrl = url
            // The error page of a failed load "starts" too.
            if (url != page.failedUrl) {
                page.failedUrl = null
                page.loading = true
                changed(page)
            }
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            if (isWeb(url)) page.topUrl = url
            changed(page)
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            commitClear(page)
            changed(page)
        }

        override fun onPageFinished(view: WebView, url: String) {
            // A jump within the same document commits nothing new to see.
            if (url == page.clearFor) commitClear(page)
            page.loading = false
            changed(page)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            val description = error.description?.toString() ?: ""
            // Stopped, or turned into a download.
            if (description.contains("ERR_ABORTED")) return
            // The tunnel may have closed for idleness: ask for it again next time.
            if (description.contains("ERR_CONNECTION_REFUSED")) loopbackPort(request.url)?.let { readyPorts.remove(it) }
            fail(page, request.url.toString(), error.errorCode, description)
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (withoutFragment(error.url) == withoutFragment(page.topUrl)) {
                fail(page, error.url, error.primaryError, "SSL certificate error")
            }
        }

        // False (the default) would let Android kill the whole app.
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (pages.any { it.view === view }) {
                destroyAll()
                event("gone") {}
            }
            return true
        }
    }

    private fun chrome(page: Page) = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            page.loading = newProgress < 100
            changed(page)
        }

        override fun onReceivedTitle(view: WebView, title: String?) = changed(page)

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            val box = container ?: return false
            if (!isUserGesture || pages.size > MAX_POPUPS) return false
            val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
            cancelFileChooser()
            val popup = addPage(box, page)
            lastPage = null
            // Handing the view over keeps a real `window.opener`.
            transport.webView = popup.view
            resultMsg.sendToTarget()
            popup.view.requestFocus()
            emitPage()
            return true
        }

        override fun onCloseWindow(window: WebView) {
            val index = pages.indexOfFirst { it.view === window }
            if (index <= 0) return
            if (index == pages.lastIndex) removeTop() else destroy(pages.removeAt(index))
            emitPage()
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            callback.invoke(origin, false, false)
        }

        override fun onShowFileChooser(webView: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean =
            chooseFiles(callback, params)
    }

    // ---- files and downloads ----

    private fun answerFiles(files: Array<Uri>?) {
        val callback = fileCallback
        fileCallback = null
        fileLauncher?.unregister()
        fileLauncher = null
        callback?.onReceiveValue(files)
    }

    private fun cancelFileChooser() = answerFiles(null)

    private fun chooseFiles(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
        cancelFileChooser()
        val host = activity as? ComponentActivity ?: return false
        fileCallback = callback
        try {
            val intent = params.createIntent()
            val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
            if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            val key = "native-browser-file-${++fileRequests}"
            val launcher = host.activityResultRegistry.register(key, ActivityResultContracts.StartActivityForResult()) { result ->
                val clip = result.data?.clipData
                val files = if (multiple && result.resultCode == Activity.RESULT_OK && clip != null) {
                    Array(clip.itemCount) { clip.getItemAt(it).uri }
                } else {
                    WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
                }
                answerFiles(files)
            }
            fileLauncher = launcher
            launcher.launch(intent)
        } catch (e: Exception) {
            Log.w(TAG, "could not open the file chooser: ${e.message}")
            answerFiles(null)
        }
        return true
    }

    private fun download(page: Page, url: String, userAgent: String?, disposition: String?, mimeType: String?) {
        var name = ""
        var ok = false
        try {
            name = URLUtil.guessFileName(url, disposition, mimeType)
            if (isWeb(url)) {
                val request = DownloadManager.Request(Uri.parse(url))
                    .setTitle(name)
                    .setMimeType(mimeType)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
                userAgent?.let { request.addRequestHeader("User-Agent", it) }
                // Up to Android 9 the public folder needs a storage permission.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                } else {
                    request.setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, name)
                }
                (activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
                ok = true
            }
        } catch (e: Exception) {
            Log.w(TAG, "download failed: ${e.message}")
        }
        event("download") {
            put("name", name)
            put("ok", ok)
        }
        // The navigation became a file: the page shown is still the old one.
        page.topUrl = page.view.url ?: page.topUrl
        page.loading = false
        // A popup opened just for the file has nothing to show. Posted: not from inside its own callback.
        page.view.post {
            if (pages.size > 1 && pages.last() === page && page.view.copyBackForwardList().size == 0) removeTop()
            changed(pages.lastOrNull() ?: return@post)
        }
    }
}
