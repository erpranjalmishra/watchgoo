package com.watchtogether.app

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Looper
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.max
import kotlin.math.min

object HostSessionManager {
    @Volatile
    var server: AndroidRoomServer? = null

    @Volatile
    var onHostedStateChanged: (() -> Unit)? = null

    @Volatile
    var onMediaControlCommand: ((action: String, valueMs: Long) -> Unit)? = null

    @Volatile
    var onDropFileReceived: ((fileName: String) -> Unit)? = null

    @Volatile
    var onRefreshPlaybackUi: (() -> Unit)? = null

    @Volatile
    var inRoomSession: Boolean = false

    @Volatile
    var activeMediaTitle: String = "WatchTogether"

    @Volatile
    var activeMediaSubtitle: String = "Ready"

    @Volatile
    var activeMediaPlaying: Boolean = false

    @Volatile
    var activeMediaPositionMs: Long = 0L

    @Volatile
    var activeMediaDurationMs: Long = 0L

    @Volatile
    var activeMediaMode: String = "room"

    fun notifyStateChanged() {
        onHostedStateChanged?.invoke()
    }

    fun dispatchMediaCommand(action: String, valueMs: Long = 0L) {
        onMediaControlCommand?.invoke(action, valueMs)
    }

    fun notifyDropReceived(fileName: String) {
        onDropFileReceived?.invoke(fileName)
    }

    fun requestPlaybackUiRefresh() {
        onRefreshPlaybackUi?.invoke()
    }
}

class AndroidRoomServer(context: Context) {

    companion object {
        private const val WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        private const val MAX_WS_PAYLOAD = 12L * 1024L * 1024L
        private const val MAX_ATTACHMENT_BYTES = 8L * 1024L * 1024L
        private const val MAX_SHARED_FILE_BYTES = 250L * 1024L * 1024L
        private const val MAX_UPLOAD_VIDEO_BYTES = 4L * 1024L * 1024L * 1024L
        private const val MAX_UPLOAD_SUB_BYTES = 4L * 1024L * 1024L
        private const val MAX_CHAT_HISTORY = 200
        private const val MAX_ITEMS_PER_ROOM = 30

        private val CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        private val SECURE_RANDOM = SecureRandom()

        private val VIDEO_MIME_TYPES = mapOf(
            ".mp4" to "video/mp4",
            ".m4v" to "video/mp4",
            ".webm" to "video/webm",
            ".mkv" to "video/x-matroska",
            ".mov" to "video/quicktime",
            ".avi" to "video/x-msvideo",
            ".ogv" to "video/ogg",
            ".ogg" to "audio/ogg",
            ".mp3" to "audio/mpeg",
            ".m4a" to "audio/mp4",
            ".wav" to "audio/wav",
            ".flac" to "audio/flac",
            ".ts" to "video/mp2t"
        )

        private val WEB_MIME_TYPES = mapOf(
            ".html" to "text/html; charset=utf-8",
            ".css" to "text/css; charset=utf-8",
            ".js" to "application/javascript; charset=utf-8",
            ".json" to "application/json; charset=utf-8",
            ".webmanifest" to "application/manifest+json; charset=utf-8",
            ".svg" to "image/svg+xml",
            ".png" to "image/png"
        )

        fun generateRoomCode(): String {
            val sb = StringBuilder(6)
            repeat(6) {
                sb.append(CODE_CHARS[SECURE_RANDOM.nextInt(CODE_CHARS.length)])
            }
            return sb.toString()
        }

        private fun randomHex(byteCount: Int): String {
            val buf = ByteArray(byteCount)
            SECURE_RANDOM.nextBytes(buf)
            return buf.joinToString("") { "%02x".format(it) }
        }

        fun srtToVtt(rawContent: String): String {
            val cleaned = rawContent
                .replace("\uFEFF", "")
                .replace("\r\n", "\n")
                .replace('\r', '\n')
                .trim()
            if (cleaned.isEmpty()) return "WEBVTT\n\n"
            if (Regex("^WEBVTT\\b", RegexOption.IGNORE_CASE).containsMatchIn(cleaned)) {
                return if (cleaned.endsWith("\n")) cleaned else "$cleaned\n"
            }
            val blocks = cleaned.split(Regex("\\n{2,}"))
            val vttBlocks = mutableListOf<String>()
            val timeArrowRegex = Regex("(\\d{1,2}:\\d{2}:\\d{2}),(\\d{3})")
            for (block in blocks) {
                val lines = block.split('\n').map { it.trimEnd() }
                if (lines.isEmpty()) continue
                var timeIdx = 0
                if (lines[0].trim().all { it.isDigit() } && lines[0].trim().isNotEmpty() && lines.size > 1) {
                    timeIdx = 1
                }
                val timeLine = lines[timeIdx]
                if (!timeLine.contains("-->")) continue
                val convertedTime = timeLine.replace(timeArrowRegex, "$1.$2")
                val captionLines = lines.drop(timeIdx + 1)
                if (captionLines.isEmpty()) continue
                vttBlocks.add("$convertedTime\n${captionLines.joinToString("\n")}")
            }
            return "WEBVTT\n\n${vttBlocks.joinToString("\n\n")}\n"
        }
    }

    data class ActiveMedia(
        val uri: Uri? = null,
        val file: File? = null,
        val fileName: String = "",
        val fileSize: Long = 0L,
        val mimeType: String = "video/mp4",
        val mediaVersion: Int = 0
    )

    data class QuickShareFile(
        val id: String,
        val uri: Uri,
        val name: String,
        val size: Long,
        val mimeType: String,
        val addedAt: Long
    )

    data class AttachmentEntry(
        val id: String,
        val name: String,
        val mimeType: String,
        val bytes: ByteArray
    )

    data class SharedFileEntry(
        val id: String,
        val name: String,
        val mimeType: String,
        val size: Long,
        val file: File
    )

    data class PeerSession(
        val id: String,
        var name: String,
        val color: String,
        val avatar: String,
        val clientType: String,
        var isHost: Boolean,
        val joinedAt: Long,
        val token: String,
        val socket: Socket,
        val output: OutputStream
    ) {
        val writeLock = Any()
        var camOn: Boolean = false
        var micOn: Boolean = false
        var speaking: Boolean = false
        var screenSharing: Boolean = false
        @Volatile var open: Boolean = true
    }

    private val appContext = context.applicationContext
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private var executor: ExecutorService? = null
    private val uploadTempDir = File(appContext.cacheDir, "wt_host_media")

    var port: Int = 0
        private set
    var roomId: String = ""
        private set
    var roomName: String = "Movie Night"
        private set
    var hostName: String = "Host"
        private set
    var passcode: String = ""
        private set

    private val mediaCounter = AtomicInteger(0)
    @Volatile
    private var activeMedia: ActiveMedia? = null
    @Volatile
    private var activeSubtitleVtt: ByteArray? = null
    @Volatile
    private var roomHosted: Boolean = false

    private val stateLock = Any()
    private val peers = ConcurrentHashMap<String, PeerSession>()
    private val validTokens = ConcurrentHashMap.newKeySet<String>()
    private val chatHistory = CopyOnWriteArrayList<JSONObject>()
    private val attachments = ConcurrentHashMap<String, AttachmentEntry>()
    private val attachmentOrder = mutableListOf<String>()
    private val sharedFiles = ConcurrentHashMap<String, SharedFileEntry>()
    private val sharedFileOrder = mutableListOf<String>()
    private val quickShareFiles = ConcurrentHashMap<String, QuickShareFile>()
    private val quickShareOrder = CopyOnWriteArrayList<String>()

    // Sync state
    private var syncMode: String = "idle"
    private var syncFileName: String = ""
    private var syncFileSize: Long = 0L
    private var syncHasSubtitle: Boolean = false
    private var syncLocalMethod: String = "http"
    private var syncMediaVersion: Int = 0
    private var syncUrl: String = ""
    private var syncTitle: String = ""
    private var syncAudioOnly: Boolean = false
    private var syncBroadcasterId: String = ""
    private var syncCobrowseMethod: String = "sync"
    private var syncPlaying: Boolean = false
    private var syncCurrentTime: Double = 0.0
    private var syncPlaybackRate: Double = 1.0
    private var syncHostLock: Boolean = false
    private var syncEntryLocked: Boolean = false
    private val screenSharers = mutableListOf<String>()
    private var syncUpdatedAt: Long = System.currentTimeMillis()
    private var syncUpdatedBy: String? = null
    private var syncSeq: Int = 0

    val isRunning: Boolean
        get() = running.get() && roomHosted

    val isHttpAlive: Boolean
        get() = running.get()

    val peerCount: Int
        get() = peers.size

    private fun ensureSocketServerStarted(preferredPort: Int = 48900): Int {
        if (running.get() && serverSocket != null && port > 0) {
            return port
        }
        uploadTempDir.mkdirs()

        var boundSocket: ServerSocket? = null
        var chosenPort = preferredPort
        for (offset in 0..15) {
            try {
                val candidate = ServerSocket()
                candidate.reuseAddress = true
                candidate.bind(InetSocketAddress("0.0.0.0", preferredPort + offset), 64)
                boundSocket = candidate
                chosenPort = candidate.localPort
                break
            } catch (_: IOException) {
            }
        }
        val srv = boundSocket ?: throw IOException("Could not bind Android server port.")
        serverSocket = srv
        port = chosenPort
        executor = Executors.newCachedThreadPool()
        running.set(true)

        acceptThread = Thread({
            while (running.get() && !srv.isClosed) {
                try {
                    val client = srv.accept()
                    client.tcpNoDelay = true
                    client.keepAlive = true
                    executor?.execute { handleClientSocket(client) }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }, "WtAndroidHttpAccept").apply { start() }

        return chosenPort
    }

    fun ensureFileShareServer(preferredPort: Int = 48900): Int {
        return ensureSocketServerStarted(preferredPort)
    }

    fun start(
        preferredPort: Int = 48900,
        roomName: String = "Phone Watch Party",
        hostName: String = "Host",
        passcode: String = ""
    ): Int {
        closeAllRoomPeers()
        uploadTempDir.mkdirs()

        this.roomId = generateRoomCode()
        this.roomName = roomName.trim().ifEmpty { "Phone Watch Party" }.take(60)
        this.hostName = hostName.trim().ifEmpty { "Host" }.take(32)
        this.passcode = passcode.take(24)

        resetRoomState()
        roomHosted = true
        return ensureSocketServerStarted(preferredPort)
    }

    fun stopRoomOnly() {
        roomHosted = false
        closeAllRoomPeers()
        resetRoomState()
        if (quickShareFiles.isEmpty()) {
            stop()
        }
    }

    private fun closeAllRoomPeers() {
        for (peer in peers.values) {
            peer.open = false
            try {
                peer.socket.close()
            } catch (_: Exception) {
            }
        }
        peers.clear()
        validTokens.clear()
    }

    fun stop() {
        roomHosted = false
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        acceptThread = null

        closeAllRoomPeers()
        quickShareFiles.clear()
        quickShareOrder.clear()
        executor?.shutdownNow()
        executor = null
        cleanupCacheDir()
        port = 0
    }

    private fun resetRoomState() {
        synchronized(stateLock) {
            peers.clear()
            validTokens.clear()
            chatHistory.clear()
            attachments.clear()
            attachmentOrder.clear()
            sharedFiles.clear()
            sharedFileOrder.clear()
            activeMedia = null
            activeSubtitleVtt = null
            mediaCounter.set(0)
            syncMode = "idle"
            syncFileName = ""
            syncFileSize = 0L
            syncHasSubtitle = false
            syncLocalMethod = "http"
            syncMediaVersion = 0
            syncUrl = ""
            syncTitle = ""
            syncAudioOnly = false
            syncBroadcasterId = ""
            syncCobrowseMethod = "sync"
            syncPlaying = false
            syncCurrentTime = 0.0
            syncPlaybackRate = 1.0
            syncHostLock = false
            syncEntryLocked = false
            screenSharers.clear()
            syncUpdatedAt = System.currentTimeMillis()
            syncUpdatedBy = null
            syncSeq = 0
        }
    }

    private fun cleanupCacheDir() {
        try {
            uploadTempDir.deleteRecursively()
        } catch (_: Exception) {
        }
    }

    fun getPrimaryLanUrl(): String {
        val ip = LanRoomScanner.getLocalIpv4Addresses().firstOrNull() ?: "127.0.0.1"
        return "http://$ip:$port/?room=$roomId"
    }

    fun getQuickShareHubUrl(): String {
        val ip = LanRoomScanner.getLocalIpv4Addresses().firstOrNull() ?: "127.0.0.1"
        return "http://$ip:$port/files"
    }

    fun getQuickShareDownloadUrl(fileId: String): String {
        val ip = LanRoomScanner.getLocalIpv4Addresses().firstOrNull() ?: "127.0.0.1"
        return "http://$ip:$port/dl/$fileId"
    }

    fun getHostSelfJoinUrl(displayName: String): String {
        val encoded = Uri.encode(displayName.trim().ifEmpty { hostName })
        return "http://127.0.0.1:$port/?room=$roomId&host=1&autojoin=1&name=$encoded"
    }

    fun getBeaconInfo(): HostedRoomBeacon? {
        if (!running.get() || !roomHosted || port <= 0 || roomId.isEmpty()) return null
        return HostedRoomBeacon(
            roomId = roomId,
            roomName = roomName,
            hostName = hostName,
            port = port,
            participantCount = max(1, peers.size),
            requiresPasscode = passcode.isNotEmpty()
        )
    }

    private fun inspectUriMeta(uri: Uri, fallbackName: String): Triple<String, Long, String> {
        var displayName = fallbackName
        var size = -1L
        try {
            appContext.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        displayName = cursor.getString(nameIdx) ?: displayName
                    }
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        size = cursor.getLong(sizeIdx)
                    }
                }
            }
        } catch (_: Exception) {
        }
        if (size <= 0L) {
            try {
                appContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                    val afdLen = if (afd.length >= 0) afd.length else afd.parcelFileDescriptor.statSize
                    if (afdLen > 0) size = afdLen
                }
            } catch (_: Exception) {
            }
        }
        val mimeFromResolver = try {
            appContext.contentResolver.getType(uri)
        } catch (_: Exception) {
            null
        }
        val ext = if (displayName.contains('.')) {
            "." + displayName.substringAfterLast('.').lowercase(Locale.ROOT)
        } else ""
        val mime = mimeFromResolver ?: VIDEO_MIME_TYPES[ext] ?: "application/octet-stream"
        return Triple(displayName.take(180), max(0L, size), mime)
    }

    fun addQuickShareFile(uri: Uri): QuickShareFile {
        ensureFileShareServer(48900)
        val (displayName, size, mime) = inspectUriMeta(uri, "Shared_${System.currentTimeMillis()}")
        val id = randomHex(6)
        val entry = QuickShareFile(
            id = id,
            uri = uri,
            name = displayName,
            size = size,
            mimeType = mime,
            addedAt = System.currentTimeMillis()
        )
        quickShareFiles[id] = entry
        quickShareOrder.add(0, id)
        return entry
    }

    fun removeQuickShareFile(id: String) {
        quickShareFiles.remove(id)
        quickShareOrder.remove(id)
        if (!roomHosted && quickShareFiles.isEmpty()) {
            stop()
        }
    }

    fun listQuickShareFiles(): List<QuickShareFile> {
        return quickShareOrder.mapNotNull { quickShareFiles[it] }
    }

    fun setLocalSafMedia(uri: Uri): ActiveMedia {
        val (displayName, size, mimeRaw) = inspectUriMeta(uri, "Phone_Media_${System.currentTimeMillis()}.mp4")
        val mime = if (mimeRaw == "application/octet-stream") "video/mp4" else mimeRaw

        val nextVersion = mediaCounter.incrementAndGet()
        val media = ActiveMedia(
            uri = uri,
            file = null,
            fileName = displayName.take(180),
            fileSize = max(0L, size),
            mimeType = mime,
            mediaVersion = nextVersion
        )
        activeMedia = media
        activeSubtitleVtt = null

        val syncPayload: JSONObject
        synchronized(stateLock) {
            syncMode = "local-file"
            syncFileName = media.fileName
            syncFileSize = media.fileSize
            syncHasSubtitle = false
            syncLocalMethod = "http"
            syncMediaVersion = nextVersion
            syncPlaying = false
            syncCurrentTime = 0.0
            syncPlaybackRate = 1.0
            syncUpdatedAt = System.currentTimeMillis()
            syncUpdatedBy = "host-local"
            syncSeq += 1
            syncPayload = JSONObject().apply {
                put("type", "sync-state")
                put("action", "load-movie")
                put("senderId", "host-local")
                put("senderName", hostName)
                put("syncState", buildSyncStateJsonLocked())
            }
        }
        broadcastJson(syncPayload, null)
        return media
    }

    private fun computeLiveTimeLocked(): Double {
        if (!syncPlaying) return syncCurrentTime
        val elapsedSec = max(0.0, (System.currentTimeMillis() - syncUpdatedAt) / 1000.0)
        return syncCurrentTime + elapsedSec * syncPlaybackRate
    }

    private fun buildRoomSummaryJson(): JSONObject {
        val currentVersion = activeMedia?.mediaVersion ?: syncMediaVersion
        return JSONObject().apply {
            put("roomId", roomId)
            put("roomName", roomName)
            put("hostName", hostName)
            put("requiresPasscode", passcode.isNotEmpty())
            put("entryLocked", syncEntryLocked)
            put("participantCount", peers.size)
            put("mode", syncMode)
            put("mediaVersion", currentVersion)
            put("port", port)
        }
    }

    private fun buildSyncStateJsonLocked(): JSONObject {
        val effVer = activeMedia?.mediaVersion ?: syncMediaVersion
        return JSONObject().apply {
            put("mode", syncMode)
            put("fileName", syncFileName)
            put("fileSize", syncFileSize)
            put("hasSubtitle", syncHasSubtitle && activeSubtitleVtt != null)
            put("localStreamMethod", syncLocalMethod)
            put("mediaVersion", effVer)
            put("url", syncUrl)
            put("title", syncTitle)
            put("audioOnly", syncAudioOnly)
            put("broadcasterId", syncBroadcasterId)
            put("cobrowseMethod", syncCobrowseMethod)
            put("playing", syncPlaying)
            put("currentTime", syncCurrentTime)
            put("liveTime", computeLiveTimeLocked())
            put("playbackRate", syncPlaybackRate)
            put("hostLock", syncHostLock)
            put("entryLocked", syncEntryLocked)
            put("screenSharers", JSONArray(screenSharers))
            put("updatedAt", syncUpdatedAt)
            put("updatedBy", syncUpdatedBy ?: JSONObject.NULL)
            put("seq", syncSeq)
        }
    }

    private fun serializePeer(peer: PeerSession): JSONObject {
        return JSONObject().apply {
            put("id", peer.id)
            put("name", peer.name)
            put("color", peer.color)
            put("avatar", peer.avatar)
            put("clientType", peer.clientType)
            put("isHost", peer.isHost)
            put("joinedAt", peer.joinedAt)
            put("state", JSONObject().apply {
                put("camOn", peer.camOn)
                put("micOn", peer.micOn)
                put("speaking", peer.speaking)
                put("screenSharing", peer.screenSharing)
            })
        }
    }

    private fun handleClientSocket(socket: Socket) {
        try {
            val input = BufferedInputStream(socket.getInputStream(), 65536)
            val output = socket.getOutputStream()

            val headerBytes = readHttpHeaderBytes(input) ?: run {
                socket.close()
                return
            }
            val headerText = String(headerBytes, Charsets.UTF_8)
            val lines = headerText.split("\r\n")
            if (lines.isEmpty()) {
                socket.close()
                return
            }

            val reqParts = lines[0].trim().split(' ')
            if (reqParts.size < 2) {
                socket.close()
                return
            }
            val method = reqParts[0].uppercase(Locale.ROOT)
            val rawTarget = reqParts[1]

            val headers = HashMap<String, String>()
            for (i in 1 until lines.size) {
                val idx = lines[i].indexOf(':')
                if (idx > 0) {
                    val key = lines[i].substring(0, idx).trim().lowercase(Locale.ROOT)
                    val valStr = lines[i].substring(idx + 1).trim()
                    headers[key] = valStr
                }
            }

            if (headers["expect"]?.contains("100-continue", ignoreCase = true) == true) {
                output.write("HTTP/1.1 100 Continue\r\n\r\n".toByteArray(Charsets.US_ASCII))
                output.flush()
            }

            val qIdx = rawTarget.indexOf('?')
            val pathname = if (qIdx >= 0) rawTarget.substring(0, qIdx) else rawTarget
            val queryParams = parseQueryParams(if (qIdx >= 0) rawTarget.substring(qIdx + 1) else "")

            val upgradeHeader = headers["upgrade"] ?: ""
            if (upgradeHeader.equals("websocket", ignoreCase = true)) {
                if (pathname != "/ws") {
                    writeSimpleHttpResponse(output, 404, "Not Found", "text/plain", "Not Found".toByteArray())
                    socket.close()
                    return
                }
                handleWebSocketConnection(socket, input, output, headers, queryParams)
                return
            }

            handleHttpRoute(method, pathname, queryParams, headers, input, output)
            socket.close()
        } catch (_: Exception) {
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun readHttpHeaderBytes(input: BufferedInputStream): ByteArray? {
        val baos = ByteArrayOutputStream(1024)
        var prev3 = 0
        var prev2 = 0
        var prev1 = 0
        while (baos.size() < 65536) {
            val b = input.read()
            if (b == -1) return null
            baos.write(b)
            if (prev3 == '\r'.code && prev2 == '\n'.code && prev1 == '\r'.code && b == '\n'.code) {
                return baos.toByteArray()
            }
            prev3 = prev2
            prev2 = prev1
            prev1 = b
        }
        return null
    }

    private fun parseQueryParams(rawQuery: String): Map<String, String> {
        val map = HashMap<String, String>()
        if (rawQuery.isBlank()) return map
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val k = if (eq >= 0) decodeUrl(pair.substring(0, eq)) else decodeUrl(pair)
            val v = if (eq >= 0) decodeUrl(pair.substring(eq + 1)) else ""
            map[k] = v
        }
        return map
    }

    private fun decodeUrl(s: String): String {
        return try {
            URLDecoder.decode(s, "UTF-8")
        } catch (_: Exception) {
            s
        }
    }

    private fun validateToken(token: String?): Boolean {
        return !token.isNullOrEmpty() && validTokens.contains(token)
    }

    private fun handleHttpRoute(
        method: String,
        pathname: String,
        query: Map<String, String>,
        headers: Map<String, String>,
        input: BufferedInputStream,
        output: OutputStream
    ) {
        if (method == "OPTIONS") {
            writeCorsHeadersOnly(output, 204, "No Content")
            return
        }

        val tokenParam = query["token"]

        if (method == "GET" && pathname == "/api/health") {
            val body = JSONObject().apply {
                put("ok", true)
                put("relayMode", false)
                put("rooms", 1)
                put("platform", "android")
            }
            sendJson(output, 200, body)
            return
        }

        if (method == "GET" && pathname == "/api/room") {
            if (!roomHosted) {
                sendJson(output, 404, JSONObject().put("error", "No active watch party room"))
                return
            }
            val requestedRoom = (query["room"] ?: "").uppercase(Locale.ROOT)
            if (requestedRoom.isNotEmpty() && requestedRoom != roomId) {
                sendJson(output, 404, JSONObject().put("error", "Room not found"))
                return
            }
            sendJson(output, 200, buildRoomSummaryJson())
            return
        }

        if (method == "GET" && (pathname == "/files" || pathname == "/drop")) {
            serveQuickShareHubHtml(output)
            return
        }

        if ((method == "GET" || method == "HEAD") && pathname.startsWith("/dl/")) {
            val fileId = pathname.removePrefix("/dl/")
            val qFile = quickShareFiles[fileId]
            if (qFile == null) {
                sendJson(output, 404, JSONObject().put("error", "File no longer shared"))
                return
            }
            serveUriOrFileWithRange(
                uri = qFile.uri,
                file = null,
                knownSize = qFile.size,
                mimeType = qFile.mimeType,
                downloadFileName = qFile.name,
                rangeHeader = headers["range"],
                output = output,
                isHead = (method == "HEAD")
            )
            return
        }

        if (method == "POST" && pathname == "/api/drop/upload") {
            handleDropUploadToDownloads(query, headers, input, output)
            return
        }

        if ((method == "GET" || method == "HEAD") && pathname == "/media/current") {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized media access"))
                return
            }
            serveLocalMedia(headers["range"], output, method == "HEAD")
            return
        }

        if ((method == "GET" || method == "HEAD") && pathname == "/media/subtitle") {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized subtitle access"))
                return
            }
            val sub = activeSubtitleVtt
            if (sub == null) {
                sendJson(output, 404, JSONObject().put("error", "No subtitle selected"))
                return
            }
            writeHttpHeaders(
                output,
                200,
                "OK",
                mapOf(
                    "Content-Type" to "text/vtt; charset=utf-8",
                    "Content-Length" to sub.size.toString(),
                    "Cache-Control" to "no-store"
                )
            )
            if (method != "HEAD") {
                output.write(sub)
            }
            output.flush()
            return
        }

        if (method == "POST" && pathname == "/api/media/upload") {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized media upload"))
                return
            }
            handleMediaUpload(query, headers, input, output)
            return
        }

        if (method == "POST" && pathname == "/api/media/subtitle") {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized subtitle upload"))
                return
            }
            handleSubtitleUpload(query, headers, input, output)
            return
        }

        if (method == "POST" && pathname == "/api/attachments") {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized attachment upload"))
                return
            }
            handleAttachmentUpload(headers, input, output)
            return
        }

        if (method == "GET" && pathname.startsWith("/api/attachments/")) {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized attachment access"))
                return
            }
            val attId = pathname.removePrefix("/api/attachments/")
            val att = attachments[attId]
            if (att == null) {
                sendJson(output, 404, JSONObject().put("error", "Attachment not found"))
                return
            }
            writeSimpleHttpResponse(output, 200, "OK", att.mimeType, att.bytes)
            return
        }

        if (method == "POST" && pathname == "/api/files/upload") {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized file upload"))
                return
            }
            handleSharedFileUpload(query, headers, input, output)
            return
        }

        if ((method == "GET" || method == "HEAD") && pathname.startsWith("/api/files/")) {
            if (!validateToken(tokenParam)) {
                sendJson(output, 403, JSONObject().put("error", "Unauthorized file access"))
                return
            }
            val fileId = pathname.removePrefix("/api/files/")
            serveSharedFile(fileId, output, method == "HEAD")
            return
        }

        if (method == "GET" && pathname.startsWith("/shared/")) {
            val rel = normalizeAssetRel(pathname.removePrefix("/shared/"))
            serveAsset("shared/$rel", output, fallbackHtml = false)
            return
        }

        if (method == "GET") {
            val rel = if (pathname == "/" || pathname.isEmpty()) "index.html" else normalizeAssetRel(pathname.trimStart('/'))
            serveAsset("web/$rel", output, fallbackHtml = true)
            return
        }

        sendJson(output, 404, JSONObject().put("error", "Not found"))
    }

    private fun normalizeAssetRel(raw: String): String {
        val parts = raw.split('/').filter { it.isNotEmpty() && it != "." && it != ".." }
        return parts.joinToString("/")
    }

    private fun serveAsset(assetPath: String, output: OutputStream, fallbackHtml: Boolean) {
        var resolvedPath = assetPath
        val bytes: ByteArray? = try {
            appContext.assets.open(resolvedPath).use { it.readBytes() }
        } catch (_: Exception) {
            if (fallbackHtml) {
                resolvedPath = "web/index.html"
                try {
                    appContext.assets.open(resolvedPath).use { it.readBytes() }
                } catch (_: Exception) {
                    null
                }
            } else {
                null
            }
        }
        if (bytes == null) {
            sendJson(output, 404, JSONObject().put("error", "Not found"))
            return
        }
        val ext = if (resolvedPath.contains('.')) "." + resolvedPath.substringAfterLast('.').lowercase(Locale.ROOT) else ""
        val mime = WEB_MIME_TYPES[ext] ?: "application/octet-stream"
        writeHttpHeaders(
            output,
            200,
            "OK",
            mapOf(
                "Content-Type" to mime,
                "Content-Length" to bytes.size.toString(),
                "Cache-Control" to "no-cache"
            )
        )
        output.write(bytes)
        output.flush()
    }

    private fun serveLocalMedia(rangeHeader: String?, output: OutputStream, isHead: Boolean) {
        val media = activeMedia
        if (media == null) {
            sendJson(output, 404, JSONObject().put("error", "No local video selected"))
            return
        }
        serveUriOrFileWithRange(
            uri = media.uri,
            file = media.file,
            knownSize = media.fileSize,
            mimeType = media.mimeType,
            downloadFileName = null,
            rangeHeader = rangeHeader,
            output = output,
            isHead = isHead
        )
    }

    private fun serveUriOrFileWithRange(
        uri: Uri?,
        file: File?,
        knownSize: Long,
        mimeType: String,
        downloadFileName: String?,
        rangeHeader: String?,
        output: OutputStream,
        isHead: Boolean
    ) {
        var fileSize = file?.length() ?: knownSize
        if (fileSize <= 0L && uri != null) {
            try {
                appContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                    val afdLen = if (afd.length >= 0) afd.length else afd.parcelFileDescriptor.statSize
                    if (afdLen > 0) fileSize = afdLen
                }
            } catch (_: Exception) {
            }
        }
        if (fileSize <= 0L) {
            sendJson(output, 404, JSONObject().put("error", "File unavailable"))
            return
        }

        val mediaDesc = ActiveMedia(uri = uri, file = file, fileSize = fileSize, mimeType = mimeType)
        val extra = HashMap<String, String>()
        extra["Content-Type"] = mimeType
        extra["Accept-Ranges"] = "bytes"
        extra["Cache-Control"] = "no-store"
        if (!downloadFileName.isNullOrBlank()) {
            val safeName = downloadFileName.replace(Regex("[\"\\\\\\r\\n]"), "_")
            extra["Content-Disposition"] = "attachment; filename=\"$safeName\""
        }

        if (rangeHeader.isNullOrBlank()) {
            extra["Content-Length"] = fileSize.toString()
            writeHttpHeaders(output, 200, "OK", extra)
            if (isHead) {
                output.flush()
                return
            }
            streamMediaRange(mediaDesc, 0L, fileSize - 1L, output)
            return
        }

        val match = Regex("^bytes=(\\d*)-(\\d*)$", RegexOption.IGNORE_CASE).matchEntire(rangeHeader.trim())
        if (match == null) {
            writeHttpHeaders(output, 416, "Range Not Satisfiable", mapOf("Content-Range" to "bytes */$fileSize"))
            output.flush()
            return
        }

        val startStr = match.groupValues[1]
        val endStr = match.groupValues[2]
        val start: Long
        var end: Long
        if (startStr.isEmpty() && endStr.isNotEmpty()) {
            val suffix = endStr.toLongOrNull() ?: -1L
            if (suffix <= 0L) {
                writeHttpHeaders(output, 416, "Range Not Satisfiable", mapOf("Content-Range" to "bytes */$fileSize"))
                output.flush()
                return
            }
            start = max(0L, fileSize - suffix)
            end = fileSize - 1L
        } else {
            start = startStr.toLongOrNull() ?: -1L
            end = if (endStr.isNotEmpty()) (endStr.toLongOrNull() ?: -1L) else (fileSize - 1L)
        }

        if (start < 0L || start >= fileSize || end < start) {
            writeHttpHeaders(output, 416, "Range Not Satisfiable", mapOf("Content-Range" to "bytes */$fileSize"))
            output.flush()
            return
        }
        end = min(end, fileSize - 1L)
        val chunkSize = end - start + 1L

        extra["Content-Range"] = "bytes $start-$end/$fileSize"
        extra["Content-Length"] = chunkSize.toString()
        writeHttpHeaders(output, 206, "Partial Content", extra)
        if (isHead) {
            output.flush()
            return
        }
        streamMediaRange(mediaDesc, start, end, output)
    }

    private fun escapeHtmlBasic(s: String): String {
        return s.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
    }

    private fun formatSizeHuman(bytes: Long): String {
        if (bytes < 1024L) return "$bytes B"
        val kb = bytes / 1024.0
        if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
        val mb = kb / 1024.0
        if (mb < 1024.0) return String.format(Locale.US, "%.1f MB", mb)
        return String.format(Locale.US, "%.2f GB", mb / 1024.0)
    }

    private fun serveQuickShareHubHtml(output: OutputStream) {
        val files = listQuickShareFiles()
        val rows = if (files.isEmpty()) {
            "<p class=\"empty\">No files shared from phone yet. Use the WatchTogether app to add files, or send a file below.</p>"
        } else {
            files.joinToString("\n") { f ->
                val name = escapeHtmlBasic(f.name)
                val sizeStr = formatSizeHuman(f.size)
                "<div class=\"row\"><div class=\"meta\"><strong>$name</strong><span>$sizeStr</span></div>" +
                    "<a class=\"btn\" href=\"/dl/${f.id}\">Download</a></div>"
            }
        }
        val html = """
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1.0" />
<title>WatchTogether Local File Share</title>
<style>
  body { margin:0; font-family:-apple-system,system-ui,sans-serif; background:#07080d; color:#f5f5f7; padding:20px; }
  .wrap { max-width:560px; margin:0 auto; }
  .card { background:#161820; border:1px solid rgba(255,255,255,0.1); border-radius:18px; padding:18px; margin-bottom:16px; }
  h1 { margin:0 0 4px; font-size:20px; }
  .muted { color:#9e9ea8; font-size:13px; margin:0 0 14px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px; background:#22242c; border-radius:12px; margin-bottom:10px; }
  .meta { min-width:0; display:flex; flex-direction:column; gap:2px; }
  .meta strong { font-size:14px; word-break:break-word; }
  .meta span { font-size:12px; color:#9e9ea8; }
  .btn { background:#0a84ff; color:#fff; border:none; border-radius:999px; padding:8px 15px; font-size:13px; font-weight:600; text-decoration:none; cursor:pointer; flex-shrink:0; }
  .empty { color:#9e9ea8; font-size:13px; }
  #status { margin-top:10px; font-size:13px; color:#30d158; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>WatchTogether File Share</h1>
    <p class="muted">Direct Wi-Fi / Hotspot file sharing from phone. Downloads run at full local speed.</p>
    $rows
  </div>
  <div class="card">
    <h1 style="font-size:16px;">Send a File to This Phone</h1>
    <p class="muted">Pick any file from your PC or browser to save directly into the phone's Downloads folder.</p>
    <input type="file" id="upInput" style="display:block;width:100%;margin-bottom:12px;color:#f5f5f7;" />
    <button class="btn" id="upBtn" type="button">Send File</button>
    <div id="status"></div>
  </div>
  <p style="text-align:center;font-size:12px;color:#9e9ea8;">
    WatchTogether by <a href="https://pranjalmishra.dev" target="_blank" rel="noopener" style="color:#64d2ff;text-decoration:none;font-weight:600;">Pranjal Mishra</a>
  </p>
</div>
<script>
document.getElementById('upBtn').onclick = function() {
  var inp = document.getElementById('upInput');
  var file = inp.files && inp.files[0];
  var st = document.getElementById('status');
  if (!file) { st.style.color='#ff453a'; st.textContent='Choose a file first.'; return; }
  st.style.color='#64d2ff';
  var xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/drop/upload?name=' + encodeURIComponent(file.name), true);
  xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
  xhr.upload.onprogress = function(ev) {
    if (ev.lengthComputable) st.textContent = 'Sending ' + Math.round((ev.loaded/ev.total)*100) + '%...';
  };
  xhr.onload = function() {
    if (xhr.status >= 200 && xhr.status < 300) {
      st.style.color='#30d158'; st.textContent = 'Saved "' + file.name + '" to phone Downloads!';
    } else {
      st.style.color='#ff453a'; st.textContent = 'Upload failed (' + xhr.status + ')';
    }
  };
  xhr.onerror = function() { st.style.color='#ff453a'; st.textContent='Network error'; };
  xhr.send(file);
};
</script>
</body>
</html>
        """.trimIndent()
        val bytes = html.toByteArray(Charsets.UTF_8)
        writeSimpleHttpResponse(output, 200, "OK", "text/html; charset=utf-8", bytes)
    }

    private fun handleDropUploadToDownloads(
        query: Map<String, String>,
        headers: Map<String, String>,
        input: BufferedInputStream,
        output: OutputStream
    ) {
        val rawName = query["name"] ?: headers["x-file-name"]?.let { decodeUrl(it) } ?: "received-file"
        val cleanName = sanitizeFileName(rawName, "received-file").take(120)
        val mime = (headers["content-type"] ?: "application/octet-stream").substringBefore(';').trim()
            .ifEmpty { "application/octet-stream" }

        try {
            val totalBytes: Long
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, cleanName)
                    put(MediaStore.Downloads.MIME_TYPE, mime)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = appContext.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw IOException("Could not create Download entry")
                totalBytes = appContext.contentResolver.openOutputStream(uri)?.use { out ->
                    copyRequestBody(input, headers, out, MAX_SHARED_FILE_BYTES)
                } ?: throw IOException("Could not write Download stream")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                appContext.contentResolver.update(uri, values, null, null)
            } else {
                @Suppress("DEPRECATION")
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                dir.mkdirs()
                val dest = File(dir, cleanName)
                totalBytes = FileOutputStream(dest).use { fos ->
                    copyRequestBody(input, headers, fos, MAX_SHARED_FILE_BYTES)
                }
            }
            HostSessionManager.notifyDropReceived(cleanName)
            sendJson(output, 200, JSONObject().apply {
                put("ok", true)
                put("name", cleanName)
                put("size", totalBytes)
            })
        } catch (e: Exception) {
            sendJson(output, 500, JSONObject().put("error", e.message ?: "Drop upload failed"))
        }
    }

    private fun streamMediaRange(media: ActiveMedia, start: Long, end: Long, output: OutputStream) {
        val remainingInit = end - start + 1L
        val buffer = ByteArray(65536)

        if (media.file != null && media.file.exists()) {
            FileInputStream(media.file).use { fis ->
                fis.channel.position(start)
                copyBounded(fis, output, remainingInit, buffer)
            }
            output.flush()
            return
        }

        val uri = media.uri ?: return
        var streamedWithChannel = false
        try {
            appContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                if (afd.startOffset == 0L) {
                    FileInputStream(afd.fileDescriptor).use { fis ->
                        fis.channel.position(start)
                        copyBounded(fis, output, remainingInit, buffer)
                        streamedWithChannel = true
                    }
                }
            }
        } catch (_: Exception) {
        }

        if (!streamedWithChannel) {
            appContext.contentResolver.openInputStream(uri)?.use { stream ->
                skipExact(stream, start)
                copyBounded(stream, output, remainingInit, buffer)
            }
        }
        output.flush()
    }

    private fun skipExact(stream: InputStream, bytesToSkip: Long) {
        var remaining = bytesToSkip
        val skipBuf = ByteArray(16384)
        while (remaining > 0L) {
            val skipped = stream.skip(remaining)
            if (skipped > 0L) {
                remaining -= skipped
            } else {
                val r = stream.read(skipBuf, 0, min(skipBuf.size.toLong(), remaining).toInt())
                if (r <= 0) break
                remaining -= r
            }
        }
    }

    private fun copyBounded(input: InputStream, output: OutputStream, byteCount: Long, buffer: ByteArray) {
        var remaining = byteCount
        while (remaining > 0L) {
            val toRead = min(buffer.size.toLong(), remaining).toInt()
            val n = input.read(buffer, 0, toRead)
            if (n <= 0) break
            output.write(buffer, 0, n)
            remaining -= n
        }
    }

    private fun copyRequestBody(
        input: BufferedInputStream,
        headers: Map<String, String>,
        destOut: OutputStream,
        maxBytes: Long
    ): Long {
        val transferEnc = (headers["transfer-encoding"] ?: "").lowercase(Locale.ROOT)
        var total = 0L
        val buf = ByteArray(65536)

        if (transferEnc.contains("chunked")) {
            while (true) {
                val sizeLine = readAsciiLine(input) ?: break
                val hexSize = sizeLine.substringBefore(';').trim()
                val chunkLen = hexSize.toLongOrNull(16) ?: break
                if (chunkLen <= 0L) {
                    // consume trailing CRLF / trailer
                    readAsciiLine(input)
                    break
                }
                var rem = chunkLen
                while (rem > 0L) {
                    val r = input.read(buf, 0, min(buf.size.toLong(), rem).toInt())
                    if (r <= 0) throw EOFException("Unexpected EOF in chunked upload")
                    total += r
                    if (total > maxBytes) throw IllegalArgumentException("Payload exceeds size limit")
                    destOut.write(buf, 0, r)
                    rem -= r
                }
                readAsciiLine(input) // trailing CRLF after chunk
            }
            return total
        }

        val contentLength = headers["content-length"]?.toLongOrNull() ?: 0L
        if (contentLength > maxBytes) {
            throw IllegalArgumentException("Payload exceeds size limit")
        }
        var rem = contentLength
        while (rem > 0L) {
            val r = input.read(buf, 0, min(buf.size.toLong(), rem).toInt())
            if (r <= 0) break
            total += r
            if (total > maxBytes) throw IllegalArgumentException("Payload exceeds size limit")
            destOut.write(buf, 0, r)
            rem -= r
        }
        return total
    }

    private fun readAsciiLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val b = input.read()
            if (b == -1) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) {
                if (sb.isNotEmpty() && sb[sb.length - 1] == '\r') {
                    sb.deleteCharAt(sb.length - 1)
                }
                return sb.toString()
            }
            sb.append(b.toChar())
        }
    }

    private fun sanitizeFileName(raw: String, fallback: String): String {
        val cleaned = raw.substringAfterLast('/').substringAfterLast('\\').trim().take(180)
        return cleaned.ifEmpty { fallback }
    }

    private fun handleMediaUpload(
        query: Map<String, String>,
        headers: Map<String, String>,
        input: BufferedInputStream,
        output: OutputStream
    ) {
        val rawName = query["name"] ?: headers["x-file-name"]?.let { decodeUrl(it) } ?: "movie.mp4"
        val baseName = sanitizeFileName(rawName, "movie.mp4")
        var ext = if (baseName.contains('.')) "." + baseName.substringAfterLast('.').lowercase(Locale.ROOT) else ""
        if (!VIDEO_MIME_TYPES.containsKey(ext)) {
            val ctype = (headers["content-type"] ?: "").lowercase(Locale.ROOT)
            ext = when {
                ctype.contains("webm") -> ".webm"
                ctype.contains("quicktime") -> ".mov"
                ctype.contains("matroska") -> ".mkv"
                ctype.contains("mp3") || ctype.contains("mpeg") -> ".mp3"
                ctype.contains("audio/") -> ".m4a"
                ctype.contains("video/") -> ".mp4"
                else -> {
                    sendJson(output, 400, JSONObject().put("error", "Unsupported media format."))
                    return
                }
            }
        }

        uploadTempDir.mkdirs()
        val destFile = File(uploadTempDir, "$roomId-${randomHex(6)}$ext")
        try {
            val totalBytes = FileOutputStream(destFile).use { fos ->
                copyRequestBody(input, headers, fos, MAX_UPLOAD_VIDEO_BYTES)
            }
            if (totalBytes <= 0L) {
                destFile.delete()
                sendJson(output, 400, JSONObject().put("error", "Uploaded media file was empty."))
                return
            }
            val prevFile = activeMedia?.file
            val nextVer = mediaCounter.incrementAndGet()
            val mime = VIDEO_MIME_TYPES[ext] ?: "video/mp4"
            activeMedia = ActiveMedia(
                uri = null,
                file = destFile,
                fileName = baseName,
                fileSize = totalBytes,
                mimeType = mime,
                mediaVersion = nextVer
            )
            activeSubtitleVtt = null
            if (prevFile != null && prevFile.absolutePath != destFile.absolutePath) {
                prevFile.delete()
            }
            val syncPayload: JSONObject
            synchronized(stateLock) {
                syncMode = "local-file"
                syncFileName = baseName
                syncFileSize = totalBytes
                syncHasSubtitle = false
                syncLocalMethod = "http"
                syncMediaVersion = nextVer
                syncPlaying = false
                syncCurrentTime = 0.0
                syncPlaybackRate = 1.0
                syncUpdatedAt = System.currentTimeMillis()
                syncUpdatedBy = "upload"
                syncSeq += 1
                syncPayload = JSONObject().apply {
                    put("type", "sync-state")
                    put("action", "load-movie")
                    put("senderId", "upload")
                    put("senderName", hostName)
                    put("syncState", buildSyncStateJsonLocked())
                }
            }
            sendJson(output, 200, JSONObject().apply {
                put("ok", true)
                put("fileName", baseName)
                put("fileSize", totalBytes)
                put("mediaVersion", nextVer)
            })
            broadcastJson(syncPayload, null)
        } catch (e: IllegalArgumentException) {
            destFile.delete()
            sendJson(output, 413, JSONObject().put("error", e.message ?: "Media exceeds upload limit"))
        } catch (e: Exception) {
            destFile.delete()
            sendJson(output, 500, JSONObject().put("error", "Upload failed: ${e.message}"))
        }
    }

    private fun handleSubtitleUpload(
        query: Map<String, String>,
        headers: Map<String, String>,
        input: BufferedInputStream,
        output: OutputStream
    ) {
        val rawName = query["name"] ?: "subtitles.srt"
        val baseName = sanitizeFileName(rawName, "subtitles.srt")
        val baos = ByteArrayOutputStream()
        try {
            copyRequestBody(input, headers, baos, MAX_UPLOAD_SUB_BYTES)
            val rawText = String(baos.toByteArray(), Charsets.UTF_8)
            val ext = if (baseName.contains('.')) "." + baseName.substringAfterLast('.').lowercase(Locale.ROOT) else ".srt"
            val vttText = if (ext == ".srt") srtToVtt(rawText) else rawText
            val vttBytes = vttText.toByteArray(Charsets.UTF_8)
            val nextVer = mediaCounter.incrementAndGet()
            activeSubtitleVtt = vttBytes
            activeMedia = activeMedia?.copy(mediaVersion = nextVer)
            synchronized(stateLock) {
                syncHasSubtitle = true
                syncMediaVersion = nextVer
            }
            sendJson(output, 200, JSONObject().apply {
                put("ok", true)
                put("subtitleName", baseName)
                put("mediaVersion", nextVer)
            })
        } catch (e: Exception) {
            sendJson(output, 400, JSONObject().put("error", e.message ?: "Invalid subtitle"))
        }
    }

    private fun handleAttachmentUpload(
        headers: Map<String, String>,
        input: BufferedInputStream,
        output: OutputStream
    ) {
        val baos = ByteArrayOutputStream()
        try {
            copyRequestBody(input, headers, baos, MAX_ATTACHMENT_BYTES + 2L * 1024L * 1024L)
            val json = JSONObject(String(baos.toByteArray(), Charsets.UTF_8))
            val mimeType = json.optString("mimeType", "image/png")
            val allowed = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
            if (!allowed.contains(mimeType)) {
                sendJson(output, 400, JSONObject().put("error", "Only PNG, JPEG, GIF, and WebP images are allowed"))
                return
            }
            val b64 = json.optString("dataBase64", "").replace(Regex("^data:[^;]+;base64,"), "")
            val bytes = Base64.decode(b64, Base64.DEFAULT)
            if (bytes.isEmpty() || bytes.size > MAX_ATTACHMENT_BYTES) {
                sendJson(output, 400, JSONObject().put("error", "Invalid or oversized image"))
                return
            }
            val id = randomHex(8)
            val name = json.optString("fileName", "image.png").take(80)
            synchronized(stateLock) {
                attachments[id] = AttachmentEntry(id, name, mimeType, bytes)
                attachmentOrder.add(id)
                while (attachmentOrder.size > MAX_ITEMS_PER_ROOM) {
                    val oldest = attachmentOrder.removeAt(0)
                    attachments.remove(oldest)
                }
            }
            sendJson(output, 200, JSONObject().apply {
                put("id", id)
                put("name", name)
                put("mimeType", mimeType)
                put("size", bytes.size)
            })
        } catch (e: Exception) {
            sendJson(output, 400, JSONObject().put("error", "Invalid attachment payload"))
        }
    }

    private fun handleSharedFileUpload(
        query: Map<String, String>,
        headers: Map<String, String>,
        input: BufferedInputStream,
        output: OutputStream
    ) {
        val rawName = query["name"] ?: headers["x-file-name"]?.let { decodeUrl(it) } ?: "shared-file"
        val cleanName = sanitizeFileName(rawName, "shared-file").take(120)
        val mimeType = (headers["content-type"] ?: "application/octet-stream").substringBefore(';').trim()
            .ifEmpty { "application/octet-stream" }
        val ext = if (cleanName.contains('.')) "." + cleanName.substringAfterLast('.').take(15) else ""
        val id = randomHex(8)

        uploadTempDir.mkdirs()
        val destFile = File(uploadTempDir, "share-$roomId-$id$ext")
        try {
            val totalBytes = FileOutputStream(destFile).use { fos ->
                copyRequestBody(input, headers, fos, MAX_SHARED_FILE_BYTES)
            }
            if (totalBytes <= 0L) {
                destFile.delete()
                sendJson(output, 400, JSONObject().put("error", "Uploaded file was empty"))
                return
            }
            synchronized(stateLock) {
                sharedFiles[id] = SharedFileEntry(id, cleanName, mimeType, totalBytes, destFile)
                sharedFileOrder.add(id)
                while (sharedFileOrder.size > MAX_ITEMS_PER_ROOM) {
                    val oldestId = sharedFileOrder.removeAt(0)
                    val removed = sharedFiles.remove(oldestId)
                    removed?.file?.delete()
                }
            }
            sendJson(output, 200, JSONObject().apply {
                put("id", id)
                put("name", cleanName)
                put("mimeType", mimeType)
                put("size", totalBytes)
            })
        } catch (e: IllegalArgumentException) {
            destFile.delete()
            sendJson(output, 413, JSONObject().put("error", e.message ?: "Shared file exceeds 250 MB limit"))
        } catch (e: Exception) {
            destFile.delete()
            sendJson(output, 500, JSONObject().put("error", "Could not save shared file"))
        }
    }

    private fun serveSharedFile(fileId: String, output: OutputStream, isHead: Boolean) {
        val entry = sharedFiles[fileId]
        if (entry == null || !entry.file.exists()) {
            sendJson(output, 404, JSONObject().put("error", "Shared file not found"))
            return
        }
        val safeDownloadName = entry.name.replace(Regex("[\"\\\\\\r\\n]"), "_")
        writeHttpHeaders(
            output,
            200,
            "OK",
            mapOf(
                "Content-Type" to entry.mimeType,
                "Content-Length" to entry.file.length().toString(),
                "Content-Disposition" to "attachment; filename=\"$safeDownloadName\"",
                "Cache-Control" to "private, max-age=3600"
            )
        )
        if (!isHead) {
            val buf = ByteArray(65536)
            FileInputStream(entry.file).use { fis ->
                copyBounded(fis, output, entry.file.length(), buf)
            }
        }
        output.flush()
    }

    // ==================== RFC 6455 WEBSOCKET HANDLER ====================

    private fun handleWebSocketConnection(
        socket: Socket,
        input: BufferedInputStream,
        output: OutputStream,
        headers: Map<String, String>,
        query: Map<String, String>
    ) {
        val wsKey = headers["sec-websocket-key"]
        if (wsKey.isNullOrEmpty()) {
            writeSimpleHttpResponse(output, 400, "Bad Request", "text/plain", "Missing Sec-WebSocket-Key".toByteArray())
            socket.close()
            return
        }

        val sha1 = MessageDigest.getInstance("SHA-1").digest((wsKey + WS_MAGIC).toByteArray(Charsets.US_ASCII))
        val acceptKey = Base64.encodeToString(sha1, Base64.NO_WRAP)

        val handshake = StringBuilder()
            .append("HTTP/1.1 101 Switching Protocols\r\n")
            .append("Upgrade: websocket\r\n")
            .append("Connection: Upgrade\r\n")
            .append("Sec-WebSocket-Accept: ").append(acceptKey).append("\r\n\r\n")
        output.write(handshake.toString().toByteArray(Charsets.US_ASCII))
        output.flush()

        var peer: PeerSession? = null
        val dataIn = DataInputStream(input)
        val fragBuffer = ByteArrayOutputStream()
        var fragOpcode = -1

        try {
            while (running.get() && !socket.isClosed) {
                val b1 = dataIn.readUnsignedByte()
                val b2 = dataIn.readUnsignedByte()
                val fin = (b1 and 0x80) != 0
                val opcode = b1 and 0x0F
                val masked = (b2 and 0x80) != 0
                var len = (b2 and 0x7F).toLong()
                if (len == 126L) {
                    len = dataIn.readUnsignedShort().toLong()
                } else if (len == 127L) {
                    len = dataIn.readLong()
                }
                if (len < 0L || len > MAX_WS_PAYLOAD) {
                    sendCloseFrame(output, 1009, "Message too big")
                    break
                }

                val maskKey = if (masked) {
                    ByteArray(4).also { dataIn.readFully(it) }
                } else null

                val payload = ByteArray(len.toInt())
                if (len > 0L) {
                    dataIn.readFully(payload)
                    if (maskKey != null) {
                        for (i in payload.indices) {
                            payload[i] = (payload[i].toInt() xor (maskKey[i % 4].toInt() and 0xFF)).toByte()
                        }
                    }
                }

                when (opcode) {
                    0x8 -> { // Close
                        try {
                            sendCloseFrame(output, 1000, "Normal closure")
                        } catch (_: Exception) {
                        }
                        break
                    }
                    0x9 -> { // Ping -> Pong
                        sendWsRaw(output, peer?.writeLock ?: output, 0xA, payload)
                    }
                    0xA -> { // Pong
                    }
                    0x1, 0x2 -> {
                        if (fin) {
                            val text = String(payload, Charsets.UTF_8)
                            peer = handleWsTextMessage(text, peer, socket, output, query) ?: peer
                            if (socket.isClosed) break
                        } else {
                            fragOpcode = opcode
                            fragBuffer.reset()
                            fragBuffer.write(payload)
                        }
                    }
                    0x0 -> { // Continuation
                        if (fragOpcode != -1) {
                            if (fragBuffer.size().toLong() + payload.size > MAX_WS_PAYLOAD) {
                                sendCloseFrame(output, 1009, "Message too big")
                                break
                            }
                            fragBuffer.write(payload)
                            if (fin) {
                                val text = String(fragBuffer.toByteArray(), Charsets.UTF_8)
                                fragOpcode = -1
                                fragBuffer.reset()
                                peer = handleWsTextMessage(text, peer, socket, output, query) ?: peer
                                if (socket.isClosed) break
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) {
        } finally {
            if (peer != null) {
                peer.open = false
                peers.remove(peer.id)
                synchronized(stateLock) {
                    screenSharers.remove(peer.id)
                }
                broadcastJson(JSONObject().apply {
                    put("type", "peer-left")
                    put("peerId", peer.id)
                    put("name", peer.name)
                }, peer.id)
                HostSessionManager.notifyStateChanged()
            }
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun handleWsTextMessage(
        raw: String,
        existingPeer: PeerSession?,
        socket: Socket,
        output: OutputStream,
        query: Map<String, String>
    ): PeerSession? {
        val msg = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return null
        }
        val type = msg.optString("type")
        if (type.isEmpty()) return null

        if (type == "join") {
            if (existingPeer != null) return null
            val requestedRoom = msg.optString("roomId", query["room"] ?: "").uppercase(Locale.ROOT)
            if (requestedRoom.isNotEmpty() && requestedRoom != roomId) {
                sendWsDirect(output, JSONObject().apply {
                    put("type", "join-error")
                    put("error", "Room not found or ended.")
                })
                sendCloseFrame(output, 1008, "Room not found")
                socket.close()
                return null
            }

            val isLoopback = socket.inetAddress?.isLoopbackAddress == true
            if (syncEntryLocked && !(msg.optBoolean("isLocalHost", false) && isLoopback)) {
                sendWsDirect(output, JSONObject().apply {
                    put("type", "join-error")
                    put("error", "Room entry is locked by the Host.")
                })
                sendCloseFrame(output, 1008, "Room locked")
                socket.close()
                return null
            }

            if (passcode.isNotEmpty() && msg.optString("passcode", "") != passcode) {
                sendWsDirect(output, JSONObject().apply {
                    put("type", "join-error")
                    put("error", "Incorrect room passcode.")
                })
                sendCloseFrame(output, 1008, "Invalid passcode")
                socket.close()
                return null
            }

            val peerId = randomHex(6)
            val token = randomHex(12)
            validTokens.add(token)

            val isHost = msg.optBoolean("isLocalHost", false) && isLoopback && peers.values.none { it.isHost }
            val avatarRaw = msg.optString("avatar", "")
            val safeAvatar = if (
                avatarRaw.length <= 180000 &&
                Regex("^data:image/(png|jpeg|jpg|webp|gif);base64,", RegexOption.IGNORE_CASE).containsMatchIn(avatarRaw)
            ) avatarRaw else ""

            val createdPeer = PeerSession(
                id = peerId,
                name = msg.optString("name", "Guest").trim().take(32).ifEmpty { "Guest" },
                color = msg.optString("color", "#0a84ff"),
                avatar = safeAvatar,
                clientType = if (msg.optString("clientType") == "desktop") "desktop" else "web",
                isHost = isHost,
                joinedAt = System.currentTimeMillis(),
                token = token,
                socket = socket,
                output = output
            ).apply {
                camOn = msg.optBoolean("camOn", false)
                micOn = msg.optBoolean("micOn", false)
            }
            peers[peerId] = createdPeer

            val welcomePayload = synchronized(stateLock) {
                val peerArr = JSONArray()
                for (p in peers.values) {
                    peerArr.put(serializePeer(p))
                }
                val chatArr = JSONArray()
                for (entry in chatHistory) {
                    chatArr.put(entry)
                }
                JSONObject().apply {
                    put("type", "welcome")
                    put("peerId", peerId)
                    put("token", token)
                    put("isHost", isHost)
                    put("room", buildRoomSummaryJson())
                    put("peers", peerArr)
                    put("syncState", buildSyncStateJsonLocked())
                    put("chatHistory", chatArr)
                }
            }
            sendPeerJson(createdPeer, welcomePayload)

            broadcastJson(JSONObject().apply {
                put("type", "peer-joined")
                put("peer", serializePeer(createdPeer))
            }, peerId)
            HostSessionManager.notifyStateChanged()
            return createdPeer
        }

        if (type == "ping") {
            val pong = JSONObject().apply {
                put("type", "pong")
                put("ts", msg.opt("ts") ?: System.currentTimeMillis())
            }
            if (existingPeer != null) sendPeerJson(existingPeer, pong) else sendWsDirect(output, pong)
            return null
        }

        val currentPeer = existingPeer ?: return null

        when (type) {
            "peer-state" -> {
                val st = msg.optJSONObject("state")
                if (st != null) {
                    if (st.has("camOn")) currentPeer.camOn = st.optBoolean("camOn", currentPeer.camOn)
                    if (st.has("micOn")) currentPeer.micOn = st.optBoolean("micOn", currentPeer.micOn)
                    if (st.has("speaking")) currentPeer.speaking = st.optBoolean("speaking", currentPeer.speaking)
                    if (st.has("screenSharing")) currentPeer.screenSharing = st.optBoolean("screenSharing", currentPeer.screenSharing)
                }
                val newName = msg.optString("name", "").trim().take(32)
                if (newName.isNotEmpty()) currentPeer.name = newName

                synchronized(stateLock) {
                    if (currentPeer.screenSharing && !screenSharers.contains(currentPeer.id)) {
                        screenSharers.add(currentPeer.id)
                    } else if (!currentPeer.screenSharing) {
                        screenSharers.remove(currentPeer.id)
                    }
                }
                broadcastJson(JSONObject().apply {
                    put("type", "peer-state")
                    put("peerId", currentPeer.id)
                    put("name", currentPeer.name)
                    put("state", JSONObject().apply {
                        put("camOn", currentPeer.camOn)
                        put("micOn", currentPeer.micOn)
                        put("speaking", currentPeer.speaking)
                        put("screenSharing", currentPeer.screenSharing)
                    })
                }, null)
            }

            "rtc-signal" -> {
                val targetId = msg.optString("targetPeerId")
                val target = peers[targetId] ?: return null
                sendPeerJson(target, JSONObject().apply {
                    put("type", "rtc-signal")
                    put("fromPeerId", currentPeer.id)
                    put("signalType", msg.optString("signalType"))
                    put("payload", msg.opt("payload") ?: JSONObject.NULL)
                })
            }

            "sync-update" -> {
                var rejectedPayload: JSONObject? = null
                var broadcastPayload: JSONObject? = null
                synchronized(stateLock) {
                    if (syncHostLock && !currentPeer.isHost) {
                        rejectedPayload = JSONObject().apply {
                            put("type", "sync-rejected")
                            put("reason", "Host has locked playback controls.")
                            put("syncState", buildSyncStateJsonLocked())
                        }
                    } else {
                        val patch = msg.optJSONObject("patch") ?: JSONObject()
                        val modeVal = patch.optString("mode", "")
                        if (modeVal in listOf("idle", "local-file", "cobrowse", "screen-share", "audio-share")) {
                            syncMode = modeVal
                            if (modeVal != "audio-share" && !patch.has("audioOnly")) {
                                syncAudioOnly = false
                            }
                        }
                        if (patch.has("audioOnly")) syncAudioOnly = patch.optBoolean("audioOnly", syncAudioOnly)
                        if (patch.has("broadcasterId")) syncBroadcasterId = patch.optString("broadcasterId", "").take(64)
                        if (patch.has("fileName")) syncFileName = patch.optString("fileName", "").take(180)
                        if (patch.has("fileSize")) syncFileSize = patch.optLong("fileSize", syncFileSize)
                        if (patch.has("hasSubtitle")) syncHasSubtitle = patch.optBoolean("hasSubtitle", syncHasSubtitle)
                        val lMethod = patch.optString("localStreamMethod", "")
                        if (lMethod == "http" || lMethod == "webrtc") syncLocalMethod = lMethod
                        if (patch.has("url")) syncUrl = patch.optString("url", "").take(2048)
                        if (patch.has("title")) syncTitle = patch.optString("title", "").take(200)
                        val cMethod = patch.optString("cobrowseMethod", "")
                        if (cMethod == "sync" || cMethod == "stream") syncCobrowseMethod = cMethod
                        if (patch.has("playing")) syncPlaying = patch.optBoolean("playing", syncPlaying)
                        if (patch.has("currentTime")) {
                            val t = patch.optDouble("currentTime", syncCurrentTime)
                            if (t.isFinite()) syncCurrentTime = max(0.0, t)
                        }
                        if (patch.has("playbackRate")) {
                            val r = patch.optDouble("playbackRate", syncPlaybackRate)
                            if (r in 0.25..4.0) syncPlaybackRate = r
                        }
                        if (patch.has("hostLock") && currentPeer.isHost) {
                            syncHostLock = patch.optBoolean("hostLock", syncHostLock)
                        }
                        if (patch.has("mediaVersion")) {
                            val mv = patch.optInt("mediaVersion", syncMediaVersion)
                            syncMediaVersion = mv
                            if (mv > mediaCounter.get()) mediaCounter.set(mv)
                        }

                        syncUpdatedAt = System.currentTimeMillis()
                        syncUpdatedBy = currentPeer.id
                        syncSeq += 1

                        broadcastPayload = JSONObject().apply {
                            put("type", "sync-state")
                            put("action", msg.optString("action", "update"))
                            put("senderId", currentPeer.id)
                            put("senderName", currentPeer.name)
                            put("syncState", buildSyncStateJsonLocked())
                        }
                    }
                }
                rejectedPayload?.let { sendPeerJson(currentPeer, it) }
                broadcastPayload?.let { broadcastJson(it, null) }
            }

            "chat-message" -> {
                val text = msg.optString("text", "").trim().take(2000)
                val attIn = msg.optJSONObject("attachment")
                val safeAtt = if (attIn != null && attIn.optString("id").isNotEmpty()) {
                    JSONObject().apply {
                        put("id", attIn.optString("id"))
                        put("name", attIn.optString("name", "image").take(80))
                        put("mimeType", attIn.optString("mimeType", "image/png"))
                    }
                } else null

                val sfIn = msg.optJSONObject("sharedFile")
                val safeSf = if (sfIn != null && sfIn.optString("id").isNotEmpty()) {
                    JSONObject().apply {
                        put("id", sfIn.optString("id"))
                        put("name", sfIn.optString("name", "file").take(120))
                        put("mimeType", sfIn.optString("mimeType", "application/octet-stream"))
                        put("size", sfIn.optLong("size", 0L))
                    }
                } else null

                if (text.isEmpty() && safeAtt == null && safeSf == null) return null

                val replyIn = msg.optJSONObject("replyTo")
                val safeReply = if (replyIn != null) {
                    JSONObject().apply {
                        put("id", replyIn.optString("id", ""))
                        put("senderName", replyIn.optString("senderName", "").take(32))
                        put("text", replyIn.optString("text", "").take(120))
                    }
                } else null

                val entry = JSONObject().apply {
                    put("id", randomHex(8))
                    put("senderId", currentPeer.id)
                    put("senderName", currentPeer.name)
                    put("senderColor", currentPeer.color)
                    put("text", text)
                    put("spoiler", msg.optBoolean("spoiler", false))
                    if (msg.has("movieTimestamp") && !msg.isNull("movieTimestamp")) {
                        put("movieTimestamp", msg.optDouble("movieTimestamp"))
                    } else {
                        put("movieTimestamp", JSONObject.NULL)
                    }
                    put("replyTo", safeReply ?: JSONObject.NULL)
                    put("attachment", safeAtt ?: JSONObject.NULL)
                    put("sharedFile", safeSf ?: JSONObject.NULL)
                    put("createdAt", System.currentTimeMillis())
                }
                synchronized(stateLock) {
                    chatHistory.add(entry)
                    while (chatHistory.size > MAX_CHAT_HISTORY) {
                        chatHistory.removeAt(0)
                    }
                }
                broadcastJson(JSONObject().apply {
                    put("type", "chat-message")
                    put("message", entry)
                }, null)
            }

            "chat-reaction" -> {
                val emoji = msg.optString("emoji", "").trim().take(16)
                if (emoji.isEmpty()) return null
                broadcastJson(JSONObject().apply {
                    put("type", "chat-reaction")
                    put("emoji", emoji)
                    put("senderId", currentPeer.id)
                    put("senderName", currentPeer.name)
                    put("createdAt", System.currentTimeMillis())
                }, null)
            }

            "chat-typing" -> {
                broadcastJson(JSONObject().apply {
                    put("type", "chat-typing")
                    put("senderId", currentPeer.id)
                    put("senderName", currentPeer.name)
                    put("isTyping", msg.optBoolean("isTyping", false))
                }, currentPeer.id)
            }

            "host-action" -> {
                if (!currentPeer.isHost) return null
                val action = msg.optString("action")
                if (action == "mute-all") {
                    for (p in peers.values) {
                        if (p.id == currentPeer.id || p.isHost) continue
                        p.micOn = false
                        broadcastJson(JSONObject().apply {
                            put("type", "peer-state")
                            put("peerId", p.id)
                            put("name", p.name)
                            put("state", JSONObject().apply {
                                put("camOn", p.camOn)
                                put("micOn", p.micOn)
                                put("speaking", p.speaking)
                                put("screenSharing", p.screenSharing)
                            })
                        }, null)
                        sendPeerJson(p, JSONObject().apply {
                            put("type", "host-command")
                            put("command", "mute-mic")
                            put("by", currentPeer.name)
                        })
                    }
                    return null
                }
                if (action == "toggle-entry-lock") {
                    val syncPayload: JSONObject
                    synchronized(stateLock) {
                        syncEntryLocked = if (msg.has("value")) msg.optBoolean("value", !syncEntryLocked) else !syncEntryLocked
                        syncUpdatedAt = System.currentTimeMillis()
                        syncUpdatedBy = currentPeer.id
                        syncSeq += 1
                        syncPayload = JSONObject().apply {
                            put("type", "sync-state")
                            put("action", "entry-lock")
                            put("senderId", currentPeer.id)
                            put("senderName", currentPeer.name)
                            put("syncState", buildSyncStateJsonLocked())
                        }
                    }
                    broadcastJson(syncPayload, null)
                    return null
                }
                if (action == "clear-stage") {
                    val syncPayload: JSONObject
                    synchronized(stateLock) {
                        syncMode = "idle"
                        syncPlaying = false
                        syncUrl = ""
                        syncTitle = ""
                        syncAudioOnly = false
                        syncBroadcasterId = ""
                        screenSharers.clear()
                        syncUpdatedAt = System.currentTimeMillis()
                        syncUpdatedBy = currentPeer.id
                        syncSeq += 1
                        syncPayload = JSONObject().apply {
                            put("type", "sync-state")
                            put("action", "clear-stage")
                            put("senderId", currentPeer.id)
                            put("senderName", currentPeer.name)
                            put("syncState", buildSyncStateJsonLocked())
                        }
                    }
                    for (p in peers.values) {
                        if (p.screenSharing) {
                            p.screenSharing = false
                            broadcastJson(JSONObject().apply {
                                put("type", "peer-state")
                                put("peerId", p.id)
                                put("name", p.name)
                                put("state", JSONObject().apply {
                                    put("camOn", p.camOn)
                                    put("micOn", p.micOn)
                                    put("speaking", p.speaking)
                                    put("screenSharing", false)
                                })
                            }, null)
                        }
                        if (p.id != currentPeer.id) {
                            sendPeerJson(p, JSONObject().apply {
                                put("type", "host-command")
                                put("command", "stop-share")
                                put("by", currentPeer.name)
                            })
                        }
                    }
                    broadcastJson(syncPayload, null)
                    return null
                }

                val target = peers[msg.optString("targetPeerId")] ?: return null
                if (target.id == currentPeer.id) return null
                when (action) {
                    "force-mute" -> {
                        target.micOn = false
                        broadcastJson(JSONObject().apply {
                            put("type", "peer-state")
                            put("peerId", target.id)
                            put("name", target.name)
                            put("state", JSONObject().apply {
                                put("camOn", target.camOn)
                                put("micOn", false)
                                put("speaking", target.speaking)
                                put("screenSharing", target.screenSharing)
                            })
                        }, null)
                        sendPeerJson(target, JSONObject().apply {
                            put("type", "host-command")
                            put("command", "mute-mic")
                            put("by", currentPeer.name)
                        })
                    }
                    "force-cam-off" -> {
                        target.camOn = false
                        broadcastJson(JSONObject().apply {
                            put("type", "peer-state")
                            put("peerId", target.id)
                            put("name", target.name)
                            put("state", JSONObject().apply {
                                put("camOn", false)
                                put("micOn", target.micOn)
                                put("speaking", target.speaking)
                                put("screenSharing", target.screenSharing)
                            })
                        }, null)
                        sendPeerJson(target, JSONObject().apply {
                            put("type", "host-command")
                            put("command", "cam-off")
                            put("by", currentPeer.name)
                        })
                    }
                    "make-host" -> {
                        currentPeer.isHost = false
                        target.isHost = true
                        hostName = target.name
                        broadcastJson(JSONObject().apply {
                            put("type", "host-changed")
                            put("hostPeerId", target.id)
                            put("by", currentPeer.name)
                        }, null)
                    }
                    "kick" -> {
                        sendPeerJson(target, JSONObject().apply {
                            put("type", "host-command")
                            put("command", "kicked")
                            put("by", currentPeer.name)
                        })
                        try {
                            sendCloseFrame(target.output, 1008, "Removed by host")
                            target.socket.close()
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }
        return null
    }

    private fun broadcastJson(payload: JSONObject, excludePeerId: String?) {
        val bytes = payload.toString().toByteArray(Charsets.UTF_8)
        val task = Runnable {
            for (peer in peers.values) {
                if (excludePeerId != null && peer.id == excludePeerId) continue
                if (!peer.open) continue
                try {
                    sendWsRaw(peer.output, peer.writeLock, 0x1, bytes)
                } catch (_: Exception) {
                }
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val exec = executor
            if (exec != null) exec.execute(task) else Thread(task, "WtBroadcast").start()
        } else {
            task.run()
        }
    }

    private fun sendPeerJson(peer: PeerSession, payload: JSONObject) {
        if (!peer.open) return
        val bytes = payload.toString().toByteArray(Charsets.UTF_8)
        val task = Runnable {
            try {
                sendWsRaw(peer.output, peer.writeLock, 0x1, bytes)
            } catch (_: Exception) {
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val exec = executor
            if (exec != null) exec.execute(task) else Thread(task, "WtPeerSend").start()
        } else {
            task.run()
        }
    }

    private fun sendWsDirect(output: OutputStream, payload: JSONObject) {
        sendWsRaw(output, output, 0x1, payload.toString().toByteArray(Charsets.UTF_8))
    }

    private fun sendCloseFrame(output: OutputStream, code: Int, reason: String) {
        val reasonBytes = reason.toByteArray(Charsets.UTF_8)
        val payload = ByteArray(2 + reasonBytes.size)
        payload[0] = ((code shr 8) and 0xFF).toByte()
        payload[1] = (code and 0xFF).toByte()
        System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.size)
        sendWsRaw(output, output, 0x8, payload)
    }

    private fun sendWsRaw(output: OutputStream, lock: Any, opcode: Int, payload: ByteArray) {
        synchronized(lock) {
            val len = payload.size
            val header = ByteArrayOutputStream(10)
            header.write(0x80 or (opcode and 0x0F))
            when {
                len < 126 -> {
                    header.write(len)
                }
                len <= 65535 -> {
                    header.write(126)
                    header.write((len shr 8) and 0xFF)
                    header.write(len and 0xFF)
                }
                else -> {
                    header.write(127)
                    val len64 = len.toLong()
                    for (shift in 56 downTo 0 step 8) {
                        header.write(((len64 ushr shift) and 0xFFL).toInt())
                    }
                }
            }
            output.write(header.toByteArray())
            output.write(payload)
            output.flush()
        }
    }

    private fun sendJson(output: OutputStream, status: Int, obj: JSONObject) {
        val bytes = obj.toString().toByteArray(Charsets.UTF_8)
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            403 -> "Forbidden"
            404 -> "Not Found"
            413 -> "Payload Too Large"
            500 -> "Internal Server Error"
            else -> "Error"
        }
        writeSimpleHttpResponse(output, status, reason, "application/json; charset=utf-8", bytes)
    }

    private fun writeCorsHeadersOnly(output: OutputStream, status: Int, reason: String) {
        writeHttpHeaders(output, status, reason, emptyMap())
        output.flush()
    }

    private fun writeSimpleHttpResponse(
        output: OutputStream,
        status: Int,
        reason: String,
        contentType: String,
        bytes: ByteArray
    ) {
        writeHttpHeaders(
            output,
            status,
            reason,
            mapOf(
                "Content-Type" to contentType,
                "Content-Length" to bytes.size.toString(),
                "Cache-Control" to "no-store"
            )
        )
        output.write(bytes)
        output.flush()
    }

    private fun writeHttpHeaders(
        output: OutputStream,
        status: Int,
        reason: String,
        extraHeaders: Map<String, String>
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        sb.append("Access-Control-Allow-Origin: *\r\n")
        sb.append("Access-Control-Allow-Headers: Content-Type, Range, X-File-Name, X-File-Size\r\n")
        sb.append("Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n")
        sb.append("Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS\r\n")
        sb.append("Connection: close\r\n")
        for ((k, v) in extraHeaders) {
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        sb.append("\r\n")
        output.write(sb.toString().toByteArray(Charsets.US_ASCII))
    }
}
