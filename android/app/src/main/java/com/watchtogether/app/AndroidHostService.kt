package com.watchtogether.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.content.ContextCompat

class AndroidHostService : Service() {

    companion object {
        const val CHANNEL_ID = "wt_host_service"
        const val NOTIFICATION_ID = 48901

        const val ACTION_START_HOST = "com.novatrail.watchgo.ACTION_START_HOST"
        const val ACTION_SYNC_SESSION = "com.novatrail.watchgo.ACTION_SYNC_SESSION"
        const val ACTION_STOP_HOST = "com.novatrail.watchgo.ACTION_STOP_HOST"
        const val ACTION_LEAVE_ROOM = "com.novatrail.watchgo.ACTION_LEAVE_ROOM"
        const val ACTION_STOP_SERVICE = "com.novatrail.watchgo.ACTION_STOP_SERVICE"

        const val ACTION_MEDIA_PLAY_PAUSE = "com.novatrail.watchgo.ACTION_MEDIA_PLAY_PAUSE"
        const val ACTION_MEDIA_REWIND = "com.novatrail.watchgo.ACTION_MEDIA_REWIND"
        const val ACTION_MEDIA_FORWARD = "com.novatrail.watchgo.ACTION_MEDIA_FORWARD"

        const val EXTRA_ROOM_TITLE = "room_title"
        const val EXTRA_ROOM_URL = "room_url"
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var mediaSession: MediaSession? = null
    private var albumArtBitmap: Bitmap? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private var lastForegroundTypeMask: Int = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        albumArtBitmap = try {
            BitmapFactory.decodeResource(resources, R.mipmap.ic_launcher)
        } catch (_: Exception) {
            null
        }
        setupMediaSession()
        HostSessionManager.onRefreshPlaybackUi = {
            mainHandler.post { refreshNotificationAndWidgetInPlace() }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_HOST -> {
                HostSessionManager.server?.stopRoomOnly()
                if (HostSessionManager.server?.isHttpAlive != true) {
                    HostSessionManager.server = null
                }
                HostSessionManager.notifyStateChanged()
                if (!shouldStayAlive()) {
                    shutdownService()
                    return START_NOT_STICKY
                }
            }
            ACTION_LEAVE_ROOM -> {
                HostSessionManager.inRoomSession = false
                HostSessionManager.activeMediaPlaying = false
                HostSessionManager.dispatchMediaCommand("leave", 0L)
                if (!shouldStayAlive()) {
                    shutdownService()
                    return START_NOT_STICKY
                }
            }
            ACTION_STOP_SERVICE -> {
                shutdownService()
                return START_NOT_STICKY
            }
            ACTION_MEDIA_PLAY_PAUSE -> {
                HostSessionManager.dispatchMediaCommand("toggle", 0L)
            }
            ACTION_MEDIA_REWIND -> {
                HostSessionManager.dispatchMediaCommand("rewind", 0L)
            }
            ACTION_MEDIA_FORWARD -> {
                HostSessionManager.dispatchMediaCommand("forward", 0L)
            }
        }

        if (!shouldStayAlive()) {
            shutdownService()
            return START_NOT_STICKY
        }

        acquireLocks()
        updateMediaSessionState()
        WatchTogetherWidgetProvider.updateAllWidgets(this)

        val notification = buildMediaNotification()
        val fgType = computeForegroundServiceTypeMask()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, fgType)
                lastForegroundTypeMask = fgType
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (_: Exception) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    )
                    lastForegroundTypeMask = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                }
            } catch (_: Exception) {
            }
        }
        return START_STICKY
    }

    private fun computeForegroundServiceTypeMask(): Int {
        var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
            HostSessionManager.inRoomSession &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        ) {
            type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        return type
    }

    private fun refreshNotificationAndWidgetInPlace() {
        if (!shouldStayAlive()) {
            shutdownService()
            return
        }
        updateMediaSessionState()
        WatchTogetherWidgetProvider.updateAllWidgets(this)
        val notification = buildMediaNotification()
        val desiredType = computeForegroundServiceTypeMask()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && desiredType != lastForegroundTypeMask) {
            try {
                startForeground(NOTIFICATION_ID, notification, desiredType)
                lastForegroundTypeMask = desiredType
                return
            } catch (_: Exception) {
            }
        }
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIFICATION_ID, notification)
        } catch (_: Exception) {
        }
    }

    override fun onDestroy() {
        HostSessionManager.onRefreshPlaybackUi = null
        releaseLocks()
        try {
            mediaSession?.isActive = false
            mediaSession?.release()
        } catch (_: Exception) {
        }
        mediaSession = null
        super.onDestroy()
    }

    private fun shouldStayAlive(): Boolean {
        val srv = HostSessionManager.server
        return HostSessionManager.inRoomSession ||
            (srv != null && (srv.isRunning || srv.listQuickShareFiles().isNotEmpty()))
    }

    private fun shutdownService() {
        releaseLocks()
        WatchTogetherWidgetProvider.updateAllWidgets(this)
        stopForegroundCompat()
        stopSelf()
    }

    private fun setupMediaSession() {
        mediaSession = MediaSession(this, "WatchTogetherSession").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() {
                    HostSessionManager.dispatchMediaCommand("play", 0L)
                }

                override fun onPause() {
                    HostSessionManager.dispatchMediaCommand("pause", 0L)
                }

                override fun onSkipToPrevious() {
                    HostSessionManager.dispatchMediaCommand("rewind", 0L)
                }

                override fun onSkipToNext() {
                    HostSessionManager.dispatchMediaCommand("forward", 0L)
                }

                override fun onSeekTo(pos: Long) {
                    HostSessionManager.dispatchMediaCommand("seek", pos)
                }

                override fun onStop() {
                    HostSessionManager.dispatchMediaCommand("pause", 0L)
                }
            }, mainHandler)
            isActive = true
        }
    }

    private fun updateMediaSessionState() {
        val session = mediaSession ?: return
        val srv = HostSessionManager.server
        val title = HostSessionManager.activeMediaTitle.ifBlank {
            srv?.roomName ?: "WatchTogether"
        }
        val subtitle = buildString {
            append(HostSessionManager.activeMediaSubtitle.ifBlank { "Background Playback Ready" })
            if (srv != null && srv.isRunning) {
                append(" • Host Code ${srv.roomId}")
            }
        }

        val metaBuilder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, subtitle)
        if (HostSessionManager.activeMediaDurationMs > 0L) {
            metaBuilder.putLong(MediaMetadata.METADATA_KEY_DURATION, HostSessionManager.activeMediaDurationMs)
        }
        albumArtBitmap?.let { bmp ->
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bmp)
        }
        session.setMetadata(metaBuilder.build())

        val pbState = if (HostSessionManager.activeMediaPlaying) {
            PlaybackState.STATE_PLAYING
        } else {
            PlaybackState.STATE_PAUSED
        }
        val actions = PlaybackState.ACTION_PLAY or
            PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_SKIP_TO_NEXT or
            PlaybackState.ACTION_SEEK_TO or
            PlaybackState.ACTION_STOP

        session.setPlaybackState(
            PlaybackState.Builder()
                .setActions(actions)
                .setState(
                    pbState,
                    HostSessionManager.activeMediaPositionMs,
                    if (HostSessionManager.activeMediaPlaying) 1.0f else 0.0f
                )
                .build()
        )
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "WatchTogether Playback & Hosting",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps background audio, video sync, and room hosting connected with media controls."
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)
        }
    }

    private fun makeActionPending(actionStr: String, reqCode: Int): PendingIntent {
        val intent = Intent(this, WatchTogetherWidgetProvider::class.java).apply {
            action = actionStr
        }
        return PendingIntent.getBroadcast(
            this,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    @Suppress("DEPRECATION")
    private fun buildMediaNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val srv = HostSessionManager.server
        val isPlaying = HostSessionManager.activeMediaPlaying
        val isInRoom = HostSessionManager.inRoomSession
        val qFiles = srv?.listQuickShareFiles()?.size ?: 0

        val title = when {
            isInRoom -> HostSessionManager.activeMediaTitle.ifBlank { srv?.roomName ?: "WatchTogether" }
            srv != null && srv.isRunning -> "Hosting: ${srv.roomName} (${srv.roomId})"
            else -> "WatchTogether File Share ($qFiles files)"
        }
        val subtitle = when {
            isInRoom && srv != null && srv.isRunning ->
                "${HostSessionManager.activeMediaSubtitle} • ${srv.getPrimaryLanUrl()}"
            isInRoom -> HostSessionManager.activeMediaSubtitle.ifBlank { "Tap Play/Pause or switch apps freely" }
            srv != null && srv.isRunning -> srv.getPrimaryLanUrl()
            else -> srv?.getQuickShareHubUrl() ?: "Ready on Wi-Fi / Hotspot"
        }

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            Notification.Builder(this)
        }

        builder
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(subtitle)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(openPending)

        albumArtBitmap?.let { builder.setLargeIcon(it) }

        val rewAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_rew),
            "-10s",
            makeActionPending(ACTION_MEDIA_REWIND, 11)
        ).build()

        val playPauseIcon = if (isPlaying) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
        val playPauseLabel = if (isPlaying) "Pause" else "Play"
        val playPauseAction = Notification.Action.Builder(
            Icon.createWithResource(this, playPauseIcon),
            playPauseLabel,
            makeActionPending(ACTION_MEDIA_PLAY_PAUSE, 12)
        ).build()

        val fwdAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_ff),
            "+10s",
            makeActionPending(ACTION_MEDIA_FORWARD, 13)
        ).build()

        if (isInRoom) {
            builder.addAction(rewAction)
            builder.addAction(playPauseAction)
            builder.addAction(fwdAction)
            builder.addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "Leave",
                    makeActionPending(ACTION_LEAVE_ROOM, 14)
                ).build()
            )
            mediaSession?.let { sess ->
                builder.style = Notification.MediaStyle()
                    .setMediaSession(sess.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            }
        } else if (srv != null && srv.isRunning) {
            builder.addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "Stop Host",
                    makeActionPending(ACTION_STOP_HOST, 15)
                ).build()
            )
        } else {
            builder.addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "Stop Share",
                    makeActionPending(ACTION_STOP_SERVICE, 16)
                ).build()
            )
        }

        return builder.build()
    }

    @Suppress("DEPRECATION")
    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WatchTogether:MediaWake")
                    .apply { setReferenceCounted(false) }
            }
            if (wakeLock?.isHeld == false) wakeLock?.acquire(10L * 60L * 60L * 1000L)
        } catch (_: Exception) {
        }
        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val lockMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm?.createWifiLock(lockMode, "WatchTogether:MediaWifi")
                    ?.apply { setReferenceCounted(false) }
            }
            if (wifiLock?.isHeld == false) wifiLock?.acquire()
        } catch (_: Exception) {
        }
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Exception) {
        }
    }

    @Suppress("DEPRECATION")
    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            stopForeground(true)
        }
    }
}
