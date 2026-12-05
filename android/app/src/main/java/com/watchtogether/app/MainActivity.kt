package com.watchtogether.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.appwidget.AppWidgetManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import kotlin.math.max

class MainActivity : AppCompatActivity() {

    private lateinit var rootFrame: FrameLayout
    private lateinit var lobbyContainer: View
    private lateinit var lobbyInner: LinearLayout
    private lateinit var theaterContainer: View
    private lateinit var theaterTopBar: LinearLayout
    private lateinit var webViewHostFrame: FrameLayout
    private lateinit var exitFullscreenPill: Button
    private lateinit var fullscreenContainer: FrameLayout
    private lateinit var androidGuideOverlay: View
    private lateinit var guideScrollView: View
    private lateinit var welcomeOverlay: View
    private lateinit var welcomeContent: View

    private lateinit var userNameEdit: EditText
    private lateinit var hostRoomNameEdit: EditText
    private lateinit var hostPasscodeEdit: EditText
    private lateinit var hostSetupGroup: View
    private lateinit var hostActiveGroup: View
    private lateinit var hostBadgeText: TextView
    private lateinit var hostLiveStatusText: TextView
    private lateinit var hostShareUrlText: TextView

    private lateinit var quickShareHubUrlText: TextView
    private lateinit var quickShareEmptyText: TextView
    private lateinit var quickShareListContainer: LinearLayout

    private lateinit var inviteUrlEdit: EditText
    private lateinit var lanEmptyText: TextView
    private lateinit var lanRoomsContainer: LinearLayout
    private lateinit var activeRoomTitle: TextView
    private lateinit var speakerToggleBtn: Button
    private lateinit var rotateToggleBtn: Button
    private lateinit var theaterPickMediaBtn: Button
    private lateinit var roomWebView: BackgroundWebView

    private lateinit var lanScanner: LanRoomScanner
    private lateinit var audioManager: AudioManager

    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private val pendingWebPermissionRequests = mutableListOf<PermissionRequest>()
    private var permissionPromptInFlight = false
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var audioProfile = "hifi" // "hifi" | "call-speaker" | "call-earpiece"
    private var isImmersiveFullscreen = false
    private var isLandscapeLocked = false
    private var currentRoomUrl = ""
    private var shareableRoomUrl = ""
    private var proxiedOriginPrefix = ""
    private val lanLocalProxy = LanLocalProxy()
    private val mainHandler = Handler(Looper.getMainLooper())

    private val mediaPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        permissionPromptInFlight = false
        val camGranted = grants[Manifest.permission.CAMERA] == true ||
            hasPermission(Manifest.permission.CAMERA)
        val micGranted = grants[Manifest.permission.RECORD_AUDIO] == true ||
            hasPermission(Manifest.permission.RECORD_AUDIO)

        val pendingList = pendingWebPermissionRequests.toList()
        pendingWebPermissionRequests.clear()
        for (pending in pendingList) {
            val allowedResources = mutableListOf<String>()
            for (res in pending.resources) {
                if (res == PermissionRequest.RESOURCE_VIDEO_CAPTURE && camGranted) {
                    allowedResources.add(res)
                } else if (res == PermissionRequest.RESOURCE_AUDIO_CAPTURE && micGranted) {
                    allowedResources.add(res)
                }
            }
            try {
                if (allowedResources.isNotEmpty()) {
                    pending.grant(allowedResources.toTypedArray())
                } else {
                    pending.deny()
                }
            } catch (_: Exception) {
            }
        }
        if (micGranted && HostSessionManager.inRoomSession) {
            syncBackgroundService()
        }
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        permissionPromptInFlight = false
        // Hosting works even if notification permission is declined
    }

    private val webFileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val data = result.data
        var uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
        if (uris == null && result.resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            if (clip != null && clip.itemCount > 0) {
                uris = Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
            } else if (data.data != null) {
                uris = arrayOf(data.data!!)
            }
        }
        filePathCallback?.onReceiveValue(uris)
        filePathCallback = null
    }

    private val hostPickMediaLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri ->
        if (uri == null) return@registerForActivityResult
        val srv = HostSessionManager.server
        if (srv == null || !srv.isRunning) {
            Toast.makeText(this, "Start hosting a room first.", Toast.LENGTH_SHORT).show()
            return@registerForActivityResult
        }
        try {
            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: Exception) {
        }
        try {
            val media = srv.setLocalSafMedia(uri)
            HostSessionManager.activeMediaTitle = media.fileName
            HostSessionManager.activeMediaSubtitle = "Ready to stream"
            HostSessionManager.activeMediaPlaying = false
            syncBackgroundService()
            Toast.makeText(this, "Ready to stream: ${media.fileName}", Toast.LENGTH_SHORT).show()
            if (theaterContainer.visibility != View.VISIBLE) {
                openRoomUrl(srv.getHostSelfJoinUrl(getDisplayName()))
            }
        } catch (e: Exception) {
            Toast.makeText(this, "Could not load selected media: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private val quickShareFilesLauncher = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isEmpty()) return@registerForActivityResult
        requestNotificationPermissionIfNeeded()
        try {
            val srv = HostSessionManager.server ?: AndroidRoomServer(this).also {
                HostSessionManager.server = it
            }
            for (uri in uris) {
                try {
                    contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                } catch (_: Exception) {
                }
                srv.addQuickShareFile(uri)
            }
            syncBackgroundService()
            refreshQuickShareUi()
            val hubUrl = srv.getQuickShareHubUrl()
            copyTextToClipboard(hubUrl, "${uris.size} file(s) ready! Share Hub link copied.")
        } catch (e: Exception) {
            Toast.makeText(this, "Could not share files: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    @Suppress("DEPRECATION")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        setContentView(R.layout.activity_main)

        rootFrame = findViewById(R.id.rootFrame)
        lobbyContainer = findViewById(R.id.lobbyContainer)
        lobbyInner = findViewById(R.id.lobbyInner)
        theaterContainer = findViewById(R.id.theaterContainer)
        theaterTopBar = findViewById(R.id.theaterTopBar)
        webViewHostFrame = findViewById(R.id.webViewHostFrame)
        exitFullscreenPill = findViewById(R.id.exitFullscreenPill)
        fullscreenContainer = findViewById(R.id.fullscreenContainer)
        androidGuideOverlay = findViewById(R.id.androidGuideOverlay)
        guideScrollView = findViewById(R.id.guideScrollView)
        welcomeOverlay = findViewById(R.id.welcomeOverlay)
        welcomeContent = findViewById(R.id.welcomeContent)

        userNameEdit = findViewById(R.id.userNameEdit)
        hostRoomNameEdit = findViewById(R.id.hostRoomNameEdit)
        hostPasscodeEdit = findViewById(R.id.hostPasscodeEdit)
        hostSetupGroup = findViewById(R.id.hostSetupGroup)
        hostActiveGroup = findViewById(R.id.hostActiveGroup)
        hostBadgeText = findViewById(R.id.hostBadgeText)
        hostLiveStatusText = findViewById(R.id.hostLiveStatusText)
        hostShareUrlText = findViewById(R.id.hostShareUrlText)

        quickShareHubUrlText = findViewById(R.id.quickShareHubUrlText)
        quickShareEmptyText = findViewById(R.id.quickShareEmptyText)
        quickShareListContainer = findViewById(R.id.quickShareListContainer)

        inviteUrlEdit = findViewById(R.id.inviteUrlEdit)
        lanEmptyText = findViewById(R.id.lanEmptyText)
        lanRoomsContainer = findViewById(R.id.lanRoomsContainer)
        activeRoomTitle = findViewById(R.id.activeRoomTitle)
        speakerToggleBtn = findViewById(R.id.speakerToggleBtn)
        rotateToggleBtn = findViewById(R.id.rotateToggleBtn)
        theaterPickMediaBtn = findViewById(R.id.theaterPickMediaBtn)
        roomWebView = findViewById(R.id.roomWebView)

        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager

        setupWindowInsets()
        setupWelcomeSplash()
        setupWebView()
        setupButtons()
        setupBackNavigation()

        lanScanner = LanRoomScanner(this) { rooms ->
            renderDiscoveredRooms(rooms)
        }
        HostSessionManager.onHostedStateChanged = {
            runOnUiThread {
                refreshHostUi()
                refreshQuickShareUi()
            }
        }
        HostSessionManager.onMediaControlCommand = { action, valueMs ->
            runOnUiThread { handleMediaControlCommand(action, valueMs) }
        }
        HostSessionManager.onDropFileReceived = { fileName ->
            runOnUiThread {
                Toast.makeText(this, "Saved \"$fileName\" to Downloads!", Toast.LENGTH_LONG).show()
            }
        }

        val prefs = getSharedPreferences("wt_prefs", Context.MODE_PRIVATE)
        val savedName = prefs.getString("last_name", "") ?: ""
        if (savedName.isNotEmpty()) userNameEdit.setText(savedName)
        val savedRoomName = prefs.getString("last_host_room_name", "") ?: ""
        if (savedRoomName.isNotEmpty()) hostRoomNameEdit.setText(savedRoomName)
        val savedUrl = prefs.getString("last_url", "") ?: ""
        if (savedUrl.isNotEmpty()) inviteUrlEdit.setText(savedUrl)

        refreshHostUi()
        refreshQuickShareUi()
        handleIncomingIntent(intent)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun setupWindowInsets() {
        val baseLobbyL = lobbyInner.paddingLeft
        val baseLobbyT = lobbyInner.paddingTop
        val baseLobbyR = lobbyInner.paddingRight
        val baseLobbyB = lobbyInner.paddingBottom
        val baseWelcomePad = dp(28)
        val baseGuidePad = dp(18)

        ViewCompat.setOnApplyWindowInsetsListener(rootFrame) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val bottomSafe = max(bars.bottom, ime.bottom)

            lobbyInner.setPadding(
                baseLobbyL + bars.left,
                baseLobbyT + bars.top,
                baseLobbyR + bars.right,
                baseLobbyB + bottomSafe
            )

            welcomeContent.setPadding(
                baseWelcomePad + bars.left,
                baseWelcomePad + bars.top,
                baseWelcomePad + bars.right,
                baseWelcomePad + bars.bottom
            )

            guideScrollView.setPadding(
                baseGuidePad + bars.left,
                baseGuidePad + bars.top,
                baseGuidePad + bars.right,
                baseGuidePad + bottomSafe
            )

            val fullActive = isImmersiveFullscreen || customView != null
            if (fullActive) {
                theaterTopBar.visibility = View.GONE
                webViewHostFrame.setPadding(0, 0, 0, ime.bottom)
                val pillLp = exitFullscreenPill.layoutParams as FrameLayout.LayoutParams
                pillLp.topMargin = max(dp(12), bars.top + dp(6))
                pillLp.rightMargin = max(dp(12), bars.right + dp(6))
                exitFullscreenPill.layoutParams = pillLp
            } else {
                theaterTopBar.visibility = View.VISIBLE
                theaterTopBar.setPadding(
                    max(dp(6), bars.left),
                    bars.top + dp(2),
                    max(dp(6), bars.right),
                    dp(4)
                )
                webViewHostFrame.setPadding(bars.left, 0, bars.right, bottomSafe)
            }

            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(rootFrame)
    }

    private fun setupWelcomeSplash() {
        welcomeContent.scaleX = 0.88f
        welcomeContent.scaleY = 0.88f
        welcomeContent.alpha = 0f
        welcomeContent.animate()
            .scaleX(1f)
            .scaleY(1f)
            .alpha(1f)
            .setDuration(500L)
            .setInterpolator(DecelerateInterpolator())
            .start()

        val dismissSplash = {
            if (welcomeOverlay.visibility == View.VISIBLE) {
                welcomeOverlay.animate()
                    .alpha(0f)
                    .setDuration(320L)
                    .withEndAction { welcomeOverlay.visibility = View.GONE }
                    .start()
            }
        }
        findViewById<Button>(R.id.welcomeSkipBtn).setOnClickListener { dismissSplash() }
        welcomeOverlay.setOnClickListener { dismissSplash() }
        mainHandler.postDelayed(dismissSplash, 1750L)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        ViewCompat.requestApplyInsets(rootFrame)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        lanScanner.setHostedRoomProvider { HostSessionManager.server?.getBeaconInfo() }
        lanScanner.start()
        roomWebView.onResume()
        refreshHostUi()
        refreshQuickShareUi()
    }

    override fun onPause() {
        super.onPause()
        val keepRunning = HostSessionManager.inRoomSession ||
            HostSessionManager.server?.isRunning == true ||
            (HostSessionManager.server?.listQuickShareFiles()?.isNotEmpty() == true)
        if (!keepRunning) {
            lanScanner.stop()
        }
        if (!roomWebView.keepAliveInBackground) {
            roomWebView.onPause()
        }
    }

    override fun onDestroy() {
        HostSessionManager.onHostedStateChanged = null
        HostSessionManager.onMediaControlCommand = null
        HostSessionManager.onDropFileReceived = null
        clearPendingWebPermissions()
        exitFullscreenView()
        roomWebView.keepAliveInBackground = false
        roomWebView.destroy()
        audioManager.mode = AudioManager.MODE_NORMAL
        if (isFinishing) {
            lanLocalProxy.stop()
            HostSessionManager.inRoomSession = false
            HostSessionManager.activeMediaPlaying = false
            stopAllServerAndService()
            lanScanner.stop()
        }
        super.onDestroy()
    }

    private fun hasPermission(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun getDisplayName(): String {
        return userNameEdit.text.toString().trim().ifEmpty {
            Build.MODEL?.takeIf { it.isNotBlank() } ?: "Phone"
        }.take(28)
    }

    inner class WtDownloadBridge {
        @JavascriptInterface
        fun saveBase64File(dataUrl: String, fileName: String, mimeType: String) {
            runOnUiThread {
                try {
                    val commaIdx = dataUrl.indexOf(',')
                    val pureB64 = if (commaIdx >= 0) dataUrl.substring(commaIdx + 1) else dataUrl
                    val bytes = Base64.decode(pureB64, Base64.DEFAULT)
                    val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_")
                        .ifBlank { "WatchTogether_file_${System.currentTimeMillis()}" }
                    val mime = mimeType.ifBlank { "application/octet-stream" }

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val values = ContentValues().apply {
                            put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                            put(MediaStore.Downloads.MIME_TYPE, mime)
                            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                        }
                        val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        if (uri != null) {
                            contentResolver.openOutputStream(uri)?.use { out -> out.write(bytes) }
                            Toast.makeText(this@MainActivity, "Saved $safeName to Downloads", Toast.LENGTH_SHORT).show()
                        }
                    } else {
                        @Suppress("DEPRECATION")
                        val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                        dir.mkdirs()
                        FileOutputStream(File(dir, safeName)).use { it.write(bytes) }
                        Toast.makeText(this@MainActivity, "Saved $safeName to Downloads", Toast.LENGTH_SHORT).show()
                    }
                } catch (e: Exception) {
                    Toast.makeText(this@MainActivity, "Could not save file: ${e.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }

        @JavascriptInterface
        fun getShareUrl(): String {
            if (proxiedOriginPrefix.isNotEmpty()) {
                return shareableRoomUrl.ifBlank { currentRoomUrl }
            }
            val srv = HostSessionManager.server
            val baseUrl = shareableRoomUrl.ifBlank { currentRoomUrl }
            if (srv != null && srv.isRunning && (baseUrl.contains("127.0.0.1") || baseUrl.contains("localhost"))) {
                return srv.getPrimaryLanUrl()
            }
            return baseUrl
        }

        @JavascriptInterface
        fun shareRoomLink(url: String) {
            runOnUiThread {
                val cleanUrl = url.ifBlank { getShareUrl() }
                if (cleanUrl.isNotEmpty()) {
                    copyTextToClipboard(cleanUrl, "Room invite link copied! Send it to PC or friends.")
                }
            }
        }

        @JavascriptInterface
        fun setImmersiveFullscreen(enable: Boolean) {
            runOnUiThread {
                setImmersiveMode(enable, preferLandscape = false)
            }
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            runOnUiThread {
                if (url.startsWith("http://", true) || url.startsWith("https://", true)) {
                    openBrowserUrl(url)
                }
            }
        }

        @JavascriptInterface
        fun pickHostVideoMedia(): Boolean {
            val srv = HostSessionManager.server
            val isLocalHost = proxiedOriginPrefix.isEmpty() && srv != null && srv.isRunning &&
                (currentRoomUrl.contains("127.0.0.1") || currentRoomUrl.contains("localhost"))
            if (!isLocalHost) return false
            runOnUiThread {
                hostPickMediaLauncher.launch(arrayOf("video/*", "audio/*"))
            }
            return true
        }

        @JavascriptInterface
        fun updateMediaSession(
            title: String,
            subtitle: String,
            playing: Boolean,
            posSec: Double,
            durSec: Double,
            mode: String
        ) {
            HostSessionManager.activeMediaTitle = title.ifBlank { "WatchTogether" }
            HostSessionManager.activeMediaSubtitle = subtitle.ifBlank { "Background Playback" }
            HostSessionManager.activeMediaPlaying = playing
            HostSessionManager.activeMediaPositionMs = max(0L, (posSec * 1000.0).toLong())
            HostSessionManager.activeMediaDurationMs = max(0L, (durSec * 1000.0).toLong())
            HostSessionManager.activeMediaMode = mode
            runOnUiThread {
                if (HostSessionManager.onRefreshPlaybackUi != null) {
                    HostSessionManager.requestPlaybackUiRefresh()
                } else {
                    syncBackgroundService()
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val settings = roomWebView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        roomWebView.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        roomWebView.isHorizontalScrollBarEnabled = false

        roomWebView.addJavascriptInterface(WtDownloadBridge(), "WtAndroidBridge")

        roomWebView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            try {
                val guessedName = URLUtil.guessFileName(url, contentDisposition, mimetype)
                if (url.startsWith("data:") || url.startsWith("blob:")) {
                    val safeFile = JSONObject.quote(guessedName)
                    val safeMime = JSONObject.quote(mimetype ?: "application/octet-stream")
                    if (url.startsWith("data:")) {
                        roomWebView.evaluateJavascript(
                            "window.WtAndroidBridge.saveBase64File(${JSONObject.quote(url)}, $safeFile, $safeMime);",
                            null
                        )
                    } else {
                        roomWebView.evaluateJavascript(
                            """
                            fetch(${JSONObject.quote(url)}).then(r => r.blob()).then(b => {
                              const fr = new FileReader();
                              fr.onload = () => window.WtAndroidBridge.saveBase64File(fr.result, $safeFile, b.type || $safeMime);
                              fr.readAsDataURL(b);
                            }).catch(() => {});
                            """.trimIndent(),
                            null
                        )
                    }
                    return@setDownloadListener
                }

                val request = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimetype)
                    val cookie = CookieManager.getInstance().getCookie(url)
                    if (!cookie.isNullOrEmpty()) addRequestHeader("Cookie", cookie)
                    if (!userAgent.isNullOrEmpty()) addRequestHeader("User-Agent", userAgent)
                    setTitle(guessedName)
                    setDescription("WatchTogether Shared File")
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, guessedName)
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(request)
                Toast.makeText(this, "Downloading $guessedName...", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                Toast.makeText(this, "Download failed: ${e.message}", Toast.LENGTH_SHORT).show()
            }
        }

        roomWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val currentHost = Uri.parse(view?.url ?: "").host
                val targetHost = request?.url?.host
                if (currentHost != null && targetHost != null && currentHost != targetHost) {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!url.isNullOrBlank() && url != "about:blank") {
                    currentRoomUrl = url
                    if (proxiedOriginPrefix.isEmpty() || !url.startsWith(proxiedOriginPrefix)) {
                        shareableRoomUrl = url
                    }
                }
                val srv = HostSessionManager.server
                activeRoomTitle.text = if (proxiedOriginPrefix.isEmpty() && srv != null && srv.isRunning && (url?.contains("127.0.0.1") == true)) {
                    "${srv.roomName} • ${srv.roomId}"
                } else {
                    view?.title ?: shareableRoomUrl.ifBlank { url ?: "WatchTogether" }
                }
                val savedName = userNameEdit.text.toString().trim()
                if (savedName.isNotEmpty() && url != null && url != "about:blank") {
                    val quoted = JSONObject.quote(savedName)
                    view?.evaluateJavascript(
                        "(function(){ const el = document.getElementById('webNameInput'); if (el && !el.dataset.wtPrefilled) { el.value = $quoted; el.dataset.wtPrefilled = '1'; } })();",
                        null
                    )
                }
            }
        }

        roomWebView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val reqResources = request.resources ?: emptyArray()
                    val wantsCam = reqResources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    val wantsMic = reqResources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                    val needsCam = wantsCam && !hasPermission(Manifest.permission.CAMERA)
                    val needsMic = wantsMic && !hasPermission(Manifest.permission.RECORD_AUDIO)

                    if (needsCam || needsMic) {
                        pendingWebPermissionRequests.add(request)
                        val toAsk = mutableListOf<String>()
                        if (needsCam) toAsk.add(Manifest.permission.CAMERA)
                        if (needsMic) toAsk.add(Manifest.permission.RECORD_AUDIO)
                        if (!permissionPromptInFlight && toAsk.isNotEmpty()) {
                            permissionPromptInFlight = true
                            mediaPermissionLauncher.launch(toAsk.toTypedArray())
                        }
                    } else {
                        val allowed = reqResources.filter {
                            it == PermissionRequest.RESOURCE_VIDEO_CAPTURE ||
                                it == PermissionRequest.RESOURCE_AUDIO_CAPTURE
                        }.toTypedArray()
                        try {
                            if (allowed.isNotEmpty()) {
                                request.grant(allowed)
                            } else {
                                request.grant(reqResources)
                            }
                        } catch (_: Exception) {
                        }
                    }
                }
            }

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view == null) return
                if (customView != null) {
                    callback?.onCustomViewHidden()
                    return
                }
                customView = view
                customViewCallback = callback
                fullscreenContainer.removeAllViews()
                fullscreenContainer.addView(
                    view,
                    FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                fullscreenContainer.visibility = View.VISIBLE
                setImmersiveMode(true, preferLandscape = true)
            }

            override fun onHideCustomView() {
                exitFullscreenView()
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                val accept = fileChooserParams?.acceptTypes?.joinToString(",") ?: ""
                val chooserIntent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (accept.contains("video", true) && !accept.contains("audio", true)) {
                        "video/*"
                    } else if (accept.contains("image", true) && !accept.contains("video", true)) {
                        "image/*"
                    } else {
                        "*/*"
                    }
                    if (accept.contains("video", true) && accept.contains("audio", true)) {
                        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("video/*", "audio/*"))
                    }
                }
                try {
                    webFileChooserLauncher.launch(Intent.createChooser(chooserIntent, "Choose File"))
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = null
                    return false
                }
                return true
            }
        }
    }

    private fun setImmersiveMode(enable: Boolean, preferLandscape: Boolean) {
        isImmersiveFullscreen = enable
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (enable) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
            if (preferLandscape && !isLandscapeLocked) {
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            }
            exitFullscreenPill.visibility = if (customView == null) View.VISIBLE else View.GONE
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
            requestedOrientation = if (isLandscapeLocked) {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            } else {
                ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
            exitFullscreenPill.visibility = View.GONE
        }
        ViewCompat.requestApplyInsets(rootFrame)
    }

    private fun exitFullscreenView() {
        customView?.let {
            fullscreenContainer.removeView(it)
            fullscreenContainer.visibility = View.GONE
            customViewCallback?.onCustomViewHidden()
            customView = null
            customViewCallback = null
        }
        setImmersiveMode(false, preferLandscape = false)
    }

    private fun applyAudioProfile() {
        when (audioProfile) {
            "call-speaker" -> {
                audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = true
                speakerToggleBtn.text = "Spkr"
            }
            "call-earpiece" -> {
                audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = false
                speakerToggleBtn.text = "Ear"
            }
            else -> {
                audioManager.mode = AudioManager.MODE_NORMAL
                speakerToggleBtn.text = "Hi-Fi"
            }
        }
    }

    private fun setupButtons() {
        findViewById<Button>(R.id.startHostBtn).setOnClickListener {
            startHostingFromPhone()
        }
        findViewById<Button>(R.id.openHostedRoomBtn).setOnClickListener {
            val srv = HostSessionManager.server ?: return@setOnClickListener
            if (srv.isRunning) {
                openRoomUrl(srv.getHostSelfJoinUrl(getDisplayName()))
            }
        }
        findViewById<Button>(R.id.hostPickMediaBtn).setOnClickListener {
            hostPickMediaLauncher.launch(arrayOf("video/*", "audio/*"))
        }
        theaterPickMediaBtn.setOnClickListener {
            hostPickMediaLauncher.launch(arrayOf("video/*", "audio/*"))
        }
        findViewById<Button>(R.id.hostCopyLinkBtn).setOnClickListener {
            val srv = HostSessionManager.server ?: return@setOnClickListener
            copyTextToClipboard(srv.getPrimaryLanUrl(), "Room invite link copied!")
        }
        findViewById<Button>(R.id.hostShareLinkBtn).setOnClickListener {
            val srv = HostSessionManager.server ?: return@setOnClickListener
            shareTextSheet(srv.getPrimaryLanUrl(), srv.roomName, srv.passcode)
        }
        findViewById<Button>(R.id.stopHostBtn).setOnClickListener {
            stopHostingInternal()
            Toast.makeText(this, "Hosted room stopped.", Toast.LENGTH_SHORT).show()
        }

        findViewById<Button>(R.id.pickQuickShareBtn).setOnClickListener {
            quickShareFilesLauncher.launch(arrayOf("*/*"))
        }
        findViewById<Button>(R.id.shareQuickHubBtn).setOnClickListener {
            requestNotificationPermissionIfNeeded()
            val srv = HostSessionManager.server ?: AndroidRoomServer(this).also {
                HostSessionManager.server = it
            }
            srv.ensureFileShareServer(48900)
            syncBackgroundService()
            refreshQuickShareUi()
            shareTextSheet(srv.getQuickShareHubUrl(), "WatchTogether File Share Hub", "")
        }

        findViewById<Button>(R.id.pasteUrlBtn).setOnClickListener {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clipText = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()?.trim()
            if (!clipText.isNullOrEmpty()) {
                inviteUrlEdit.setText(clipText)
            } else {
                Toast.makeText(this, "Clipboard is empty", Toast.LENGTH_SHORT).show()
            }
        }

        findViewById<Button>(R.id.joinRoomBtn).setOnClickListener {
            val raw = inviteUrlEdit.text.toString().trim()
            if (raw.isEmpty()) {
                Toast.makeText(this, "Paste a WatchTogether room link first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            openRoomUrl(normalizeInviteUrl(raw))
        }

        findViewById<Button>(R.id.scanWifiBtn).setOnClickListener {
            lanScanner.probe()
            Toast.makeText(this, "Scanning Wi-Fi for active rooms...", Toast.LENGTH_SHORT).show()
        }

        findViewById<Button>(R.id.pinWidgetBtn).setOnClickListener {
            requestPinHomeWidget()
        }
        findViewById<Button>(R.id.guideAppBtn).setOnClickListener {
            androidGuideOverlay.visibility = View.VISIBLE
            ViewCompat.requestApplyInsets(rootFrame)
        }
        findViewById<Button>(R.id.theaterGuideBtn).setOnClickListener {
            androidGuideOverlay.visibility = View.VISIBLE
            ViewCompat.requestApplyInsets(rootFrame)
        }
        findViewById<Button>(R.id.closeGuideBtn).setOnClickListener {
            androidGuideOverlay.visibility = View.GONE
        }
        findViewById<Button>(R.id.guideDoneBtn).setOnClickListener {
            androidGuideOverlay.visibility = View.GONE
        }
        findViewById<View>(R.id.downloadPcGithubBtn).setOnClickListener {
            openBrowserUrl("https://github.com/erpranjalmishra/watchgoo")
        }
        findViewById<View>(R.id.lobbyCreatorLink).setOnClickListener {
            openBrowserUrl("https://pranjalmishra.dev")
        }
        findViewById<View>(R.id.welcomeCreatorBadge).setOnClickListener {
            openBrowserUrl("https://pranjalmishra.dev")
        }
        findViewById<View>(R.id.guideCreatorLink).setOnClickListener {
            openBrowserUrl("https://pranjalmishra.dev")
        }

        findViewById<Button>(R.id.resetAppBtn).setOnClickListener {
            resetAndroidAppState()
        }

        findViewById<Button>(R.id.backToLobbyBtn).setOnClickListener {
            leaveRoomToLobby()
        }

        findViewById<Button>(R.id.theaterShareBtn).setOnClickListener {
            val srv = HostSessionManager.server
            val urlToShare = if (srv != null && srv.isRunning && (currentRoomUrl.contains("127.0.0.1") || currentRoomUrl.contains("localhost"))) {
                srv.getPrimaryLanUrl()
            } else {
                currentRoomUrl
            }
            if (urlToShare.isNotEmpty()) {
                shareTextSheet(urlToShare, srv?.roomName ?: "WatchTogether", srv?.passcode ?: "")
            } else {
                Toast.makeText(this, "Join or host a room first.", Toast.LENGTH_SHORT).show()
            }
        }

        rotateToggleBtn.setOnClickListener {
            isLandscapeLocked = !isLandscapeLocked
            requestedOrientation = if (isLandscapeLocked) {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            } else {
                ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
            rotateToggleBtn.text = if (isLandscapeLocked) "Auto" else "Land"
        }

        findViewById<Button>(R.id.fullscreenToggleBtn).setOnClickListener {
            setImmersiveMode(!isImmersiveFullscreen, preferLandscape = false)
        }

        exitFullscreenPill.setOnClickListener {
            if (customView != null) {
                exitFullscreenView()
            } else {
                setImmersiveMode(false, preferLandscape = false)
            }
            roomWebView.evaluateJavascript(
                "(function(){ if (document.fullscreenElement) document.exitFullscreen(); document.getElementById('webTheaterView')?.classList.remove('stage-expanded'); document.getElementById('webExitExpandBtn')?.classList.add('hidden'); })();",
                null
            )
        }

        findViewById<Button>(R.id.reloadRoomBtn).setOnClickListener {
            roomWebView.reload()
        }

        speakerToggleBtn.setOnClickListener {
            audioProfile = when (audioProfile) {
                "hifi" -> "call-speaker"
                "call-speaker" -> "call-earpiece"
                else -> "hifi"
            }
            applyAudioProfile()
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !hasPermission(Manifest.permission.POST_NOTIFICATIONS) &&
            !permissionPromptInFlight
        ) {
            permissionPromptInFlight = true
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun clearPendingWebPermissions() {
        val list = pendingWebPermissionRequests.toList()
        pendingWebPermissionRequests.clear()
        for (req in list) {
            try {
                req.deny()
            } catch (_: Exception) {
            }
        }
    }

    private fun handleMediaControlCommand(action: String, valueMs: Long) {
        if (action == "leave") {
            if (theaterContainer.visibility == View.VISIBLE) {
                leaveRoomToLobby()
            }
            return
        }
        if (theaterContainer.visibility != View.VISIBLE) return
        val quoted = JSONObject.quote(action)
        roomWebView.evaluateJavascript(
            "window.__wtAndroidMediaControl && window.__wtAndroidMediaControl($quoted, $valueMs);",
            null
        )
    }

    private fun requestPinHomeWidget() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val awm = getSystemService(AppWidgetManager::class.java)
            if (awm != null && awm.isRequestPinAppWidgetSupported) {
                val provider = ComponentName(this, WatchTogetherWidgetProvider::class.java)
                awm.requestPinAppWidget(provider, null, null)
                Toast.makeText(this, "Approve the prompt to add WatchTogether Widget to Home Screen.", Toast.LENGTH_LONG).show()
                return
            }
        }
        Toast.makeText(this, "Long-press your Home Screen -> Widgets -> WatchTogether to add it.", Toast.LENGTH_LONG).show()
    }

    private fun syncBackgroundService() {
        val srv = HostSessionManager.server
        val shouldKeep = HostSessionManager.inRoomSession ||
            (srv != null && (srv.isRunning || srv.listQuickShareFiles().isNotEmpty()))
        WatchTogetherWidgetProvider.updateAllWidgets(this)
        val intent = Intent(this, AndroidHostService::class.java).apply {
            action = if (shouldKeep) AndroidHostService.ACTION_SYNC_SESSION else AndroidHostService.ACTION_STOP_SERVICE
        }
        try {
            if (shouldKeep) {
                ContextCompat.startForegroundService(this, intent)
            } else {
                startService(intent)
            }
        } catch (_: Exception) {
        }
    }

    private fun stopAllServerAndService() {
        val srv = HostSessionManager.server
        val oldRoomId = srv?.roomId ?: ""
        if (oldRoomId.isNotEmpty()) {
            lanScanner.sendBye(oldRoomId)
        }
        lanScanner.setHostedRoomProvider(null)
        srv?.stop()
        HostSessionManager.server = null
        syncBackgroundService()
    }

    private fun refreshQuickShareUi() {
        val srv = HostSessionManager.server
        val files = srv?.listQuickShareFiles() ?: emptyList()
        val hubAlive = srv != null && srv.isHttpAlive && (files.isNotEmpty() || !srv.isRunning)
        quickShareListContainer.removeAllViews()
        quickShareEmptyText.visibility = if (files.isEmpty()) View.VISIBLE else View.GONE
        if (srv != null && srv.isHttpAlive && files.isNotEmpty()) {
            quickShareHubUrlText.visibility = View.VISIBLE
            quickShareHubUrlText.text = "Share Hub: ${srv.getQuickShareHubUrl()}"
        } else if (hubAlive && srv != null && srv.port > 0) {
            quickShareHubUrlText.visibility = View.VISIBLE
            quickShareHubUrlText.text = "Receive / Hub URL: ${srv.getQuickShareHubUrl()}"
        } else {
            quickShareHubUrlText.visibility = View.GONE
        }

        for (file in files) {
            val sizeText = when {
                file.size < 1024L -> "${file.size} B"
                file.size < 1048576L -> String.format("%.1f KB", file.size / 1024.0)
                else -> String.format("%.1f MB", file.size / 1048576.0)
            }
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(20, 16, 20, 16)
                setBackgroundResource(R.drawable.bg_room_row)
                val lp = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
                lp.bottomMargin = 12
                layoutParams = lp
            }
            val label = TextView(this).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "${file.name}\n$sizeText"
                setTextColor(getColor(R.color.wt_text_main))
                textSize = 12.5f
            }
            val copyBtn = Button(this).apply {
                text = "Copy"
                setPadding(18, 0, 18, 0)
                setOnClickListener {
                    val dlUrl = srv?.getQuickShareDownloadUrl(file.id) ?: return@setOnClickListener
                    copyTextToClipboard(dlUrl, "Download link copied for ${file.name}")
                }
            }
            val delBtn = Button(this).apply {
                text = "X"
                setPadding(16, 0, 16, 0)
                setOnClickListener {
                    srv?.removeQuickShareFile(file.id)
                    syncBackgroundService()
                    refreshQuickShareUi()
                }
            }
            row.addView(label)
            row.addView(copyBtn)
            row.addView(delBtn)
            quickShareListContainer.addView(row)
        }
    }

    private fun startHostingFromPhone() {
        val displayName = getDisplayName()
        val roomName = hostRoomNameEdit.text.toString().trim().ifEmpty { "$displayName's Room" }
        val passcode = hostPasscodeEdit.text.toString().trim()

        getSharedPreferences("wt_prefs", Context.MODE_PRIVATE)
            .edit()
            .putString("last_name", displayName)
            .putString("last_host_room_name", roomName)
            .apply()

        requestNotificationPermissionIfNeeded()

        try {
            val srv = HostSessionManager.server ?: AndroidRoomServer(this).also {
                HostSessionManager.server = it
            }
            srv.start(
                preferredPort = 48900,
                roomName = roomName,
                hostName = displayName,
                passcode = passcode
            )
            lanScanner.setHostedRoomProvider { srv.getBeaconInfo() }
            lanScanner.start()

            syncBackgroundService()
            refreshHostUi()
            Toast.makeText(
                this,
                "Room ${srv.roomId} is LIVE on Wi-Fi/Hotspot!",
                Toast.LENGTH_SHORT
            ).show()
            openRoomUrl(srv.getHostSelfJoinUrl(displayName))
        } catch (e: Exception) {
            Toast.makeText(this, "Could not start host server: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun stopHostingInternal() {
        val srv = HostSessionManager.server
        val oldRoomId = srv?.roomId ?: ""
        if (oldRoomId.isNotEmpty()) {
            lanScanner.sendBye(oldRoomId)
        }
        lanScanner.setHostedRoomProvider(null)
        srv?.stopRoomOnly()
        if (srv?.isHttpAlive != true) {
            HostSessionManager.server = null
        }
        syncBackgroundService()
        refreshHostUi()
        refreshQuickShareUi()
    }

    private fun refreshHostUi() {
        val srv = HostSessionManager.server
        val active = srv != null && srv.isRunning
        hostSetupGroup.visibility = if (active) View.GONE else View.VISIBLE
        hostActiveGroup.visibility = if (active) View.VISIBLE else View.GONE
        theaterPickMediaBtn.visibility = if (active) View.VISIBLE else View.GONE

        if (active && srv != null) {
            val lanUrl = srv.getPrimaryLanUrl()
            val count = srv.peerCount
            hostBadgeText.text = "LIVE"
            hostBadgeText.setTextColor(getColor(R.color.wt_green))
            hostLiveStatusText.text = "LIVE • CODE ${srv.roomId} • $count in room" +
                if (srv.passcode.isNotEmpty()) " • Passcode: ${srv.passcode}" else ""
            hostShareUrlText.text = lanUrl
        } else {
            hostBadgeText.text = "Wi-Fi / Hotspot"
            hostBadgeText.setTextColor(getColor(R.color.wt_accent))
        }
    }

    private fun copyTextToClipboard(text: String, toastMessage: String) {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("WatchTogether Link", text))
        Toast.makeText(this, toastMessage, Toast.LENGTH_SHORT).show()
    }

    private fun shareTextSheet(url: String, roomName: String, passcode: String) {
        copyTextToClipboard(url, "Link copied!")
        val msg = if (passcode.isNotEmpty()) {
            "Join \"$roomName\" on WatchTogether!\nLink: $url\nPasscode: $passcode"
        } else {
            "Join \"$roomName\" on WatchTogether!\nLink: $url"
        }
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, msg)
        }
        startActivity(Intent.createChooser(intent, "Share WatchTogether Room"))
    }

    private fun resetAndroidAppState() {
        stopAllServerAndService()
        refreshHostUi()
        refreshQuickShareUi()
        getSharedPreferences("wt_prefs", Context.MODE_PRIVATE).edit().clear().apply()
        userNameEdit.setText("")
        hostRoomNameEdit.setText("Phone Cinema")
        hostPasscodeEdit.setText("")
        inviteUrlEdit.setText("")
        roomWebView.clearCache(true)
        roomWebView.clearHistory()
        WebStorage.getInstance().deleteAllData()
        CookieManager.getInstance().removeAllCookies(null)
        Toast.makeText(this, "WatchTogether Android cache & saved profile cleared.", Toast.LENGTH_SHORT).show()
    }

    private fun openBrowserUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            Toast.makeText(this, url, Toast.LENGTH_SHORT).show()
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (androidGuideOverlay.visibility == View.VISIBLE) {
                    androidGuideOverlay.visibility = View.GONE
                    return
                }
                if (welcomeOverlay.visibility == View.VISIBLE) {
                    welcomeOverlay.visibility = View.GONE
                    return
                }
                if (customView != null) {
                    exitFullscreenView()
                    return
                }
                if (isImmersiveFullscreen) {
                    setImmersiveMode(false, preferLandscape = false)
                    return
                }
                if (theaterContainer.visibility == View.VISIBLE) {
                    if (roomWebView.canGoBack()) {
                        roomWebView.goBack()
                    } else {
                        leaveRoomToLobby()
                    }
                    return
                }
                isEnabled = false
                onBackPressedDispatcher.onBackPressed()
            }
        })
    }

    private fun normalizeInviteUrl(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true)) {
            trimmed
        } else if (trimmed.startsWith("watchtogether://", true)) {
            trimmed.replaceFirst("watchtogether://", "https://", ignoreCase = true)
        } else {
            "http://$trimmed"
        }
    }

    private fun openRoomUrl(url: String) {
        val chosenName = userNameEdit.text.toString().trim()
        val parsed = Uri.parse(url)
        val scheme = parsed.scheme?.lowercase(Locale.ROOT) ?: "http"
        val host = parsed.host ?: ""
        val isLoopback = host.equals("127.0.0.1", ignoreCase = true) || host.equals("localhost", ignoreCase = true)

        shareableRoomUrl = url
        val loadTargetUrl = if (scheme == "http" && host.isNotBlank() && !isLoopback) {
            val remotePort = if (parsed.port > 0) parsed.port else 80
            val proxyPort = lanLocalProxy.ensureStarted(host, remotePort)
            proxiedOriginPrefix = "http://127.0.0.1:$proxyPort"
            Uri.Builder()
                .scheme("http")
                .encodedAuthority("127.0.0.1:$proxyPort")
                .encodedPath(parsed.encodedPath?.takeIf { it.isNotEmpty() } ?: "/")
                .encodedQuery(parsed.encodedQuery)
                .encodedFragment(parsed.encodedFragment)
                .build()
                .toString()
        } else {
            proxiedOriginPrefix = ""
            lanLocalProxy.stop()
            url
        }

        currentRoomUrl = loadTargetUrl
        getSharedPreferences("wt_prefs", Context.MODE_PRIVATE)
            .edit()
            .putString("last_name", chosenName)
            .apply {
                if (!isLoopback) {
                    putString("last_url", shareableRoomUrl)
                }
            }
            .apply()

        requestCallPermissionsUpfront(includeNotifications = true)
        applyAudioProfile()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        HostSessionManager.inRoomSession = true
        HostSessionManager.activeMediaTitle = HostSessionManager.server?.let {
            if (it.isRunning) it.roomName else "WatchTogether"
        } ?: "WatchTogether"
        HostSessionManager.activeMediaSubtitle = "Connected in Room"
        roomWebView.keepAliveInBackground = true
        syncBackgroundService()

        welcomeOverlay.visibility = View.GONE
        lobbyContainer.visibility = View.GONE
        theaterContainer.visibility = View.VISIBLE
        activeRoomTitle.text = shareableRoomUrl
        roomWebView.loadUrl(loadTargetUrl)
        ViewCompat.requestApplyInsets(rootFrame)
    }

    private fun leaveRoomToLobby() {
        clearPendingWebPermissions()
        exitFullscreenView()
        isLandscapeLocked = false
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        rotateToggleBtn.text = "Land"

        lanLocalProxy.stop()
        proxiedOriginPrefix = ""
        shareableRoomUrl = ""
        currentRoomUrl = ""

        HostSessionManager.inRoomSession = false
        HostSessionManager.activeMediaPlaying = false
        roomWebView.keepAliveInBackground = false
        syncBackgroundService()

        roomWebView.loadUrl("about:blank")
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        audioManager.mode = AudioManager.MODE_NORMAL
        theaterContainer.visibility = View.GONE
        lobbyContainer.visibility = View.VISIBLE
        refreshHostUi()
        refreshQuickShareUi()
        ViewCompat.requestApplyInsets(rootFrame)
    }

    private fun requestCallPermissionsUpfront(includeNotifications: Boolean = false) {
        if (permissionPromptInFlight) return
        val missing = mutableListOf<String>()
        if (!hasPermission(Manifest.permission.CAMERA)) missing.add(Manifest.permission.CAMERA)
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) missing.add(Manifest.permission.RECORD_AUDIO)
        if (includeNotifications &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !hasPermission(Manifest.permission.POST_NOTIFICATIONS)
        ) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (missing.isNotEmpty()) {
            permissionPromptInFlight = true
            mediaPermissionLauncher.launch(missing.toTypedArray())
        }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        val data = intent?.data ?: return
        val url = normalizeInviteUrl(data.toString())
        inviteUrlEdit.setText(url)
        openRoomUrl(url)
    }

    private fun renderDiscoveredRooms(rooms: List<DiscoveredRoom>) {
        lanRoomsContainer.removeAllViews()
        lanEmptyText.visibility = if (rooms.isEmpty()) View.VISIBLE else View.GONE

        for (room in rooms) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(24, 20, 24, 20)
                setBackgroundResource(R.drawable.bg_room_row)
                val lp = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
                lp.bottomMargin = 16
                layoutParams = lp
            }

            val info = TextView(this).apply {
                val lp = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                layoutParams = lp
                text = "${room.roomName} (${room.roomId})\nHost: ${room.hostName} • ${room.address}:${room.port}"
                setTextColor(getColor(R.color.wt_text_main))
                textSize = 13f
            }

            val joinBtn = Button(this).apply {
                text = "Join"
                setOnClickListener { openRoomUrl(room.joinUrl()) }
            }

            row.addView(info)
            row.addView(joinBtn)
            lanRoomsContainer.addView(row)
        }
    }
}
