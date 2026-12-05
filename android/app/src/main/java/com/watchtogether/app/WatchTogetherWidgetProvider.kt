package com.watchtogether.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

class WatchTogetherWidgetProvider : AppWidgetProvider() {

    companion object {
        const val ACTION_WIDGET_PLAY_PAUSE = "com.novatrail.watchgo.WIDGET_PLAY_PAUSE"
        const val ACTION_WIDGET_REWIND = "com.novatrail.watchgo.WIDGET_REWIND"
        const val ACTION_WIDGET_FORWARD = "com.novatrail.watchgo.WIDGET_FORWARD"

        fun updateAllWidgets(context: Context) {
            val appCtx = context.applicationContext
            val manager = AppWidgetManager.getInstance(appCtx) ?: return
            val ids = manager.getAppWidgetIds(
                ComponentName(appCtx, WatchTogetherWidgetProvider::class.java)
            )
            if (ids == null || ids.isEmpty()) return
            for (id in ids) {
                manager.updateAppWidget(id, buildRemoteViews(appCtx))
            }
        }

        private fun buildRemoteViews(context: Context): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_watchtogether)
            val srv = HostSessionManager.server
            val inRoom = HostSessionManager.inRoomSession
            val playing = HostSessionManager.activeMediaPlaying

            val title = when {
                inRoom -> HostSessionManager.activeMediaTitle.ifBlank { srv?.roomName ?: "WatchTogether" }
                srv != null && srv.isRunning -> "Hosting: ${srv.roomName}"
                else -> "WatchTogether"
            }
            val subtitle = when {
                inRoom && playing -> "Playing · ${HostSessionManager.activeMediaSubtitle}"
                inRoom -> "Paused · ${HostSessionManager.activeMediaSubtitle}"
                srv != null && srv.isRunning -> "Room ${srv.roomId} Live · Tap to open"
                else -> "Ready · Tap to open theater"
            }

            views.setTextViewText(R.id.widgetTitle, title)
            views.setTextViewText(R.id.widgetSubtitle, subtitle)
            views.setImageViewResource(
                R.id.widgetPlayPauseBtn,
                if (playing) R.drawable.ic_wt_pause else R.drawable.ic_wt_play
            )

            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openPending = PendingIntent.getActivity(
                context,
                100,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widgetAppIcon, openPending)
            views.setOnClickPendingIntent(R.id.widgetInfoArea, openPending)

            views.setOnClickPendingIntent(
                R.id.widgetRewBtn,
                broadcastPending(context, ACTION_WIDGET_REWIND, 101)
            )
            views.setOnClickPendingIntent(
                R.id.widgetPlayPauseBtn,
                broadcastPending(context, ACTION_WIDGET_PLAY_PAUSE, 102)
            )
            views.setOnClickPendingIntent(
                R.id.widgetFwdBtn,
                broadcastPending(context, ACTION_WIDGET_FORWARD, 103)
            )
            return views
        }

        private fun broadcastPending(context: Context, action: String, reqCode: Int): PendingIntent {
            val intent = Intent(context, WatchTogetherWidgetProvider::class.java).apply {
                this.action = action
            }
            return PendingIntent.getBroadcast(
                context,
                reqCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
    }

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateAllWidgets(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        val action = intent.action ?: return

        when (action) {
            AndroidHostService.ACTION_STOP_HOST -> {
                HostSessionManager.server?.stopRoomOnly()
                if (HostSessionManager.server?.isHttpAlive != true) {
                    HostSessionManager.server = null
                }
                HostSessionManager.notifyStateChanged()
                HostSessionManager.requestPlaybackUiRefresh()
                updateAllWidgets(context)
                return
            }
            AndroidHostService.ACTION_LEAVE_ROOM -> {
                HostSessionManager.inRoomSession = false
                HostSessionManager.activeMediaPlaying = false
                HostSessionManager.dispatchMediaCommand("leave", 0L)
                HostSessionManager.requestPlaybackUiRefresh()
                updateAllWidgets(context)
                return
            }
            AndroidHostService.ACTION_STOP_SERVICE -> {
                HostSessionManager.inRoomSession = false
                HostSessionManager.activeMediaPlaying = false
                HostSessionManager.server?.stop()
                HostSessionManager.server = null
                HostSessionManager.notifyStateChanged()
                HostSessionManager.requestPlaybackUiRefresh()
                updateAllWidgets(context)
                return
            }
        }

        val cmd = when (action) {
            ACTION_WIDGET_PLAY_PAUSE,
            AndroidHostService.ACTION_MEDIA_PLAY_PAUSE -> "toggle"
            ACTION_WIDGET_REWIND,
            AndroidHostService.ACTION_MEDIA_REWIND -> "rewind"
            ACTION_WIDGET_FORWARD,
            AndroidHostService.ACTION_MEDIA_FORWARD -> "forward"
            else -> null
        } ?: return

        if (HostSessionManager.inRoomSession) {
            HostSessionManager.dispatchMediaCommand(cmd, 0L)
            HostSessionManager.requestPlaybackUiRefresh()
            updateAllWidgets(context)
        } else {
            val launch = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            try {
                context.startActivity(launch)
            } catch (_: Exception) {
            }
        }
    }
}
