package com.watchtogether.app

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Lightweight loopback HTTP + WebSocket proxy so Android WebView loads LAN http:// rooms
 * under http://127.0.0.1:<port>/ (a valid Secure Context where navigator.mediaDevices works).
 */
class LanLocalProxy {
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private var executor: ExecutorService? = null
    private val lock = Any()

    @Volatile
    var targetHost: String = ""
        private set

    @Volatile
    var targetPort: Int = 0
        private set

    @Volatile
    var localPort: Int = 0
        private set

    fun ensureStarted(host: String, port: Int): Int {
        synchronized(lock) {
            targetHost = host
            targetPort = port
            val existing = serverSocket
            if (running.get() && existing != null && !existing.isClosed && localPort > 0) {
                return localPort
            }
            stopLocked()
            val ss = ServerSocket()
            ss.reuseAddress = true
            ss.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 128)
            serverSocket = ss
            localPort = ss.localPort
            val threadId = AtomicInteger(1)
            val pool = Executors.newCachedThreadPool { r ->
                Thread(r, "wt-lan-proxy-${threadId.getAndIncrement()}").apply { isDaemon = true }
            }
            executor = pool
            running.set(true)
            acceptThread = Thread({
                while (running.get()) {
                    try {
                        val client = ss.accept()
                        try {
                            pool.execute { handleClient(client) }
                        } catch (_: Exception) {
                            closeQuietly(client)
                        }
                    } catch (_: Exception) {
                        if (!running.get()) break
                    }
                }
            }, "wt-lan-proxy-accept").apply {
                isDaemon = true
                start()
            }
            return localPort
        }
    }

    fun stop() {
        synchronized(lock) {
            stopLocked()
        }
    }

    private fun stopLocked() {
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        localPort = 0
        try {
            acceptThread?.interrupt()
        } catch (_: Exception) {
        }
        acceptThread = null
        try {
            executor?.shutdownNow()
        } catch (_: Exception) {
        }
        executor = null
    }

    private fun handleClient(client: Socket) {
        val host = targetHost
        val port = targetPort
        if (host.isBlank() || port <= 0) {
            closeQuietly(client)
            return
        }

        var upstream: Socket? = null
        try {
            client.tcpNoDelay = true
            val clientIn = BufferedInputStream(client.getInputStream(), 65536)
            val clientOut = client.getOutputStream()

            val headerBytes = readHttpHeaderBytes(clientIn)
            if (headerBytes == null) {
                closeQuietly(client)
                return
            }

            val headerText = String(headerBytes, Charsets.ISO_8859_1)
            val lines = headerText.split("\r\n")
            if (lines.isEmpty()) {
                closeQuietly(client)
                return
            }

            val requestLine = lines[0]
            var isWebSocket = false
            for (i in 1 until lines.size) {
                val line = lines[i]
                val colon = line.indexOf(':')
                if (colon > 0) {
                    val name = line.substring(0, colon).trim().lowercase(Locale.ROOT)
                    val value = line.substring(colon + 1).trim()
                    if (name == "upgrade" && value.equals("websocket", ignoreCase = true)) {
                        isWebSocket = true
                        break
                    }
                }
            }

            val hostHeader = if (port == 80) host else "$host:$port"
            val upstreamOrigin = "http://$hostHeader"
            val originPrefixRegex = Regex("^https?://(?:127\\.0\\.0\\.1|localhost)(?::\\d+)?", RegexOption.IGNORE_CASE)

            val rewrittenReq = StringBuilder(headerText.length + 128)
            rewrittenReq.append(requestLine).append("\r\n")
            var hasHost = false
            for (i in 1 until lines.size) {
                val line = lines[i]
                if (line.isEmpty()) continue
                val colon = line.indexOf(':')
                if (colon <= 0) {
                    rewrittenReq.append(line).append("\r\n")
                    continue
                }
                val rawName = line.substring(0, colon).trim()
                val name = rawName.lowercase(Locale.ROOT)
                val value = line.substring(colon + 1).trim()
                when (name) {
                    "host" -> {
                        rewrittenReq.append("Host: ").append(hostHeader).append("\r\n")
                        hasHost = true
                    }
                    "origin" -> {
                        rewrittenReq.append("Origin: ").append(upstreamOrigin).append("\r\n")
                    }
                    "referer" -> {
                        val updatedRef = originPrefixRegex.replace(value, upstreamOrigin)
                        rewrittenReq.append("Referer: ").append(updatedRef).append("\r\n")
                    }
                    "connection", "proxy-connection", "keep-alive" -> {
                        if (isWebSocket && name == "connection") {
                            rewrittenReq.append("Connection: ").append(value).append("\r\n")
                        }
                    }
                    else -> {
                        rewrittenReq.append(rawName).append(": ").append(value).append("\r\n")
                    }
                }
            }
            if (!hasHost) {
                rewrittenReq.append("Host: ").append(hostHeader).append("\r\n")
            }
            if (!isWebSocket) {
                rewrittenReq.append("Connection: close\r\n")
            }
            rewrittenReq.append("\r\n")

            val up = Socket()
            upstream = up
            up.tcpNoDelay = true
            up.connect(InetSocketAddress(host, port), 5000)
            val upIn = BufferedInputStream(up.getInputStream(), 65536)
            val upOut = up.getOutputStream()

            upOut.write(rewrittenReq.toString().toByteArray(Charsets.ISO_8859_1))
            upOut.flush()

            // Forward client -> upstream (request body or WebSocket frames) on worker pool.
            val pumpTask = Runnable {
                try {
                    pumpStream(clientIn, upOut)
                    try {
                        up.shutdownOutput()
                    } catch (_: Exception) {
                    }
                } catch (_: Exception) {
                    closeQuietly(up)
                    closeQuietly(client)
                }
            }
            val pool = executor
            if (pool != null) {
                pool.execute(pumpTask)
            } else {
                Thread(pumpTask, "wt-lan-proxy-up").apply {
                    isDaemon = true
                    start()
                }
            }

            if (isWebSocket) {
                // Full-duplex raw byte stream after handshake.
                pumpStream(upIn, clientOut)
            } else {
                // Ensure non-WS responses carry Connection: close so WebView never reuses sockets.
                val respHeadBytes = readHttpHeaderBytes(upIn)
                if (respHeadBytes != null) {
                    val respText = String(respHeadBytes, Charsets.ISO_8859_1)
                    val respLines = respText.split("\r\n")
                    if (respLines.isNotEmpty()) {
                        val rewrittenResp = StringBuilder(respText.length + 64)
                        rewrittenResp.append(respLines[0]).append("\r\n")
                        for (i in 1 until respLines.size) {
                            val rLine = respLines[i]
                            if (rLine.isEmpty()) continue
                            val c = rLine.indexOf(':')
                            if (c > 0) {
                                val rName = rLine.substring(0, c).trim().lowercase(Locale.ROOT)
                                if (rName == "connection" || rName == "keep-alive") continue
                            }
                            rewrittenResp.append(rLine).append("\r\n")
                        }
                        rewrittenResp.append("Connection: close\r\n\r\n")
                        clientOut.write(rewrittenResp.toString().toByteArray(Charsets.ISO_8859_1))
                        clientOut.flush()
                    }
                }
                pumpStream(upIn, clientOut)
            }
        } catch (_: Exception) {
        } finally {
            closeQuietly(upstream)
            closeQuietly(client)
        }
    }

    private fun readHttpHeaderBytes(input: InputStream): ByteArray? {
        val baos = ByteArrayOutputStream(512)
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
            if (prev1 == '\n'.code && b == '\n'.code) {
                return baos.toByteArray()
            }
            prev3 = prev2
            prev2 = prev1
            prev1 = b
        }
        return null
    }

    @Throws(IOException::class)
    private fun pumpStream(input: InputStream, output: OutputStream) {
        val buf = ByteArray(65536)
        while (true) {
            val read = try {
                input.read(buf)
            } catch (_: EOFException) {
                -1
            }
            if (read <= 0) break
            output.write(buf, 0, read)
            if (input.available() == 0) {
                output.flush()
            }
        }
        try {
            output.flush()
        } catch (_: Exception) {
        }
    }

    private fun closeQuietly(socket: Socket?) {
        try {
            socket?.close()
        } catch (_: Exception) {
        }
    }
}
