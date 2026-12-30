package com.maxmoffa.flowcode.mobile

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Log
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.atomic.AtomicInteger

private const val TAG = "BackgroundPlugin"
private const val PERMISSION_ALIAS = "notifications"
private val TRANSPORTS = listOf(
    NetworkCapabilities.TRANSPORT_WIFI,
    NetworkCapabilities.TRANSPORT_CELLULAR,
    NetworkCapabilities.TRANSPORT_ETHERNET,
)

@InvokeArg
class ArmArgs {
    var armed: Boolean = false
    var title: String = ""
    var text: String = ""
    var capMinutes: Int = 0
}

@InvokeArg
class NotifyArgs {
    lateinit var title: String
    lateinit var body: String
    var tabId: String? = null
}

/**
 * "Stay connected in the background": while armed, pausing the app starts
 * `ConnectionService` (so the link to the PC survives) and resuming stops it.
 * Also posts the PC's agent notifications and reports which tab a tapped
 * notification was about.
 */
@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = PERMISSION_ALIAS)])
class BackgroundPlugin(private val activity: Activity) : Plugin(activity) {
    private class Arm(val armed: Boolean, val title: String, val text: String, val capMinutes: Int)

    /** Written by the command thread, read on the UI thread: one immutable snapshot. */
    @Volatile
    private var arm = Arm(false, "", "", 0)
    private val nextId = AtomicInteger(1000)

    /** Permission requests whose dialog is still up; see `onDestroy`. */
    private val pendingPermission = mutableListOf<Invoke>()

    /** Tab of the notification that opened the app, until the app takes it. */
    @Volatile
    private var pendingTab: String? = null

    /** Declared above `init`, which assigns it: a later initializer would reset it to null. */
    private var multicastLock: WifiManager.MulticastLock? = null

    init {
        ensureChannels(activity)
        takeTab(activity.intent)
        instance = this
        registerNetworkCallback()
        // The plugin can load after the activity's first onResume.
        holdMulticast(true)
    }

    // Without this lock Android drops incoming multicast, and mDNS never finds the computer on the Wi-Fi.
    // Held only while the app is in front, to spare the battery.
    private fun holdMulticast(hold: Boolean) {
        try {
            val lock = multicastLock
                ?: (activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
                    .createMulticastLock("flowcode-mdns")
                    .apply { setReferenceCounted(false) }
                    .also { multicastLock = it }
            if (hold) lock.acquire() else if (lock.isHeld) lock.release()
        } catch (e: Exception) {
            Log.w(TAG, "could not ${if (hold) "take" else "release"} the multicast lock: ${e.message}")
        }
    }

    /** Reports network changes to Rust natively: the webview's JS listener is frozen while the app is hidden. */
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private fun registerNetworkCallback() {
        try {
            val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val callback = object : ConnectivityManager.NetworkCallback() {
                // Only a new default network counts: Rust cuts the link and any older dial for it. A loss
                // is not reported, there is nothing to dial on until the next network, which is.
                private var current: Network? = null
                /** What `current` runs on; behind a VPN the network stays the same and only this changes. */
                private var transports: List<Int>? = null

                override fun onAvailable(network: Network) {
                    if (network == current) return
                    // The first callback after registering reports the network already in use.
                    val first = current == null
                    current = network
                    transports = null
                    if (!first) report()
                }

                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                    if (network != current) return
                    val now = TRANSPORTS.filter { capabilities.hasTransport(it) }
                    val before = transports
                    transports = now
                    // A VPN between two networks may have none for a moment: the next one is the change.
                    if (now.isEmpty()) transports = before
                    else if (before != null && before != now) report()
                }

                private fun report() {
                    try {
                        trigger("network", JSObject())
                    } catch (e: Exception) {
                        Log.w(TAG, "could not report the network change to Rust: ${e.message}")
                    }
                }
            }
            cm.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        } catch (e: Exception) {
            Log.w(TAG, "could not watch the network: ${e.message}")
        }
    }

    /** Starts the connection service once, if background mode is armed. Safe to call from onUserLeaveHint and onStop. */
    private fun startServiceIfArmed(reason: String) {
        val a = arm
        if (!a.armed || ConnectionService.started) return
        val intent = Intent(activity, ConnectionService::class.java)
            .putExtra(EXTRA_TITLE, a.title)
            .putExtra(EXTRA_TEXT, a.text)
            .putExtra(EXTRA_CAP_MINUTES, a.capMinutes)
        try {
            ContextCompat.startForegroundService(activity, intent)
            ConnectionService.started = true
        } catch (e: Exception) {
            // On Android 12+ this is ForegroundServiceStartNotAllowedException when the app is no longer allowed to start it.
            Log.w(TAG, "could not start the connection service ($reason): ${e.message}")
        }
    }

    companion object {
        /** For `ConnectionService` and `MainActivity`, which have no handle on the plugin; replaced by the next plugin init (not cleared on destroy, so a stop from the notification still reaches Rust). */
        @Volatile
        private var instance: BackgroundPlugin? = null

        /** The service stopped itself (cap, notification button): tell Rust so the link stops too. */
        fun notifyCapped() {
            val plugin = instance ?: return
            try {
                plugin.trigger("capped", JSObject())
            } catch (e: Exception) {
                Log.w(TAG, "could not report the stop to Rust: ${e.message}")
            }
        }

        /** The user is leaving (Home, Recents): the activity is still the top one, so the foreground service may start now. */
        fun onUserLeaving() {
            try {
                instance?.startServiceIfArmed("user leaving")
            } catch (e: Exception) {
                Log.w(TAG, "could not start the service on leaving: ${e.message}")
            }
        }
    }

    private fun takeTab(intent: Intent?) {
        val tab = intent?.getStringExtra(EXTRA_TAB_ID) ?: return
        // Consumed: a recreated activity gets the same intent back.
        intent.removeExtra(EXTRA_TAB_ID)
        pendingTab = tab
    }

    private fun granted(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun grantedReply() = JSObject().apply { put("granted", granted()) }

    override fun onNewIntent(intent: Intent) {
        takeTab(intent)
    }

    // Not onPause: that also fires for the photo picker, permission dialogs and
    // the scanner, which would start the service (and flash its notification)
    // while the app is still in front. By onStop the app really left. Android 12+
    // allows the start here only because the app just left the foreground.
    override fun onStop(activity: AppCompatActivity) {
        try {
            trigger("stopped", JSObject())
        } catch (e: Exception) {
            Log.w(TAG, "could not report the stop to Rust: ${e.message}")
        }
        // Fallback for leaving without onUserLeaveHint (screen off, incoming call); a no-op when it already started.
        startServiceIfArmed("stop")
    }

    override fun onPause(activity: AppCompatActivity) {
        holdMulticast(false)
    }

    override fun onResume(activity: AppCompatActivity) {
        holdMulticast(true)
        try {
            trigger("resumed", JSObject())
        } catch (e: Exception) {
            Log.w(TAG, "could not report the resume to Rust: ${e.message}")
        }
        // Cleared by the service itself when it ended on its own (cap, notification button).
        if (!ConnectionService.started) return
        ConnectionService.started = false
        try {
            // stopService right after startForegroundService can beat startForeground
            // (ForegroundServiceDidNotStartInTimeException): ask the service to stop itself.
            ContextCompat.startForegroundService(
                activity,
                Intent(activity, ConnectionService::class.java).setAction(ACTION_STOP),
            )
        } catch (e: Exception) {
            Log.w(TAG, "could not stop the connection service: ${e.message}")
        }
    }

    @Command
    fun setArmed(invoke: Invoke) {
        val args = invoke.parseArgs(ArmArgs::class.java)
        arm = Arm(args.armed, args.title, args.text, args.capMinutes)
        invoke.resolve()
    }

    @Command
    fun notify(invoke: Invoke) {
        val args = invoke.parseArgs(NotifyArgs::class.java)
        if (!granted()) {
            invoke.resolve()
            return
        }
        try {
            val id = nextId.getAndIncrement()
            val notification = NotificationCompat.Builder(activity, CHANNEL_AGENTS)
                .setSmallIcon(R.mipmap.ic_launcher_monochrome)
                .setContentTitle(args.title)
                .setContentText(args.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(args.body))
                .setContentIntent(openAppIntent(activity, id, args.tabId))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .build()
            activity.getSystemService(NotificationManager::class.java).notify(id, notification)
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject("Notify failed: ${e.message}")
        }
    }

    /** The tab a tapped notification was about, once; `{}` when there is none. */
    @Command
    fun takePendingTab(invoke: Invoke) {
        val tab = pendingTab
        pendingTab = null
        invoke.resolve(JSObject().apply { if (tab != null) put("tabId", tab) })
    }

    @Command
    fun notificationPermission(invoke: Invoke) {
        invoke.resolve(grantedReply())
    }

    @Command
    fun requestNotificationPermission(invoke: Invoke) {
        if (granted()) {
            invoke.resolve(grantedReply())
        } else {
            synchronized(pendingPermission) { pendingPermission.add(invoke) }
            requestPermissionForAlias(PERMISSION_ALIAS, invoke, "notificationPermissionResult")
        }
    }

    @PermissionCallback
    fun notificationPermissionResult(invoke: Invoke) {
        synchronized(pendingPermission) { pendingPermission.remove(invoke) }
        invoke.resolve(grantedReply())
    }

    // The activity can die while the system dialog is up, and the callback
    // never comes: answer with the current state so the caller is not left
    // blocked forever.
    override fun onDestroy(activity: AppCompatActivity) {
        networkCallback?.let {
            try {
                (activity.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it)
            } catch (e: Exception) {
                Log.w(TAG, "could not stop watching the network: ${e.message}")
            }
        }
        networkCallback = null
        val waiting = synchronized(pendingPermission) { pendingPermission.toList().also { pendingPermission.clear() } }
        for (invoke in waiting) {
            try {
                invoke.resolve(grantedReply())
            } catch (e: Exception) {
                Log.w(TAG, "could not resolve a pending permission request: ${e.message}")
            }
        }
    }
}
