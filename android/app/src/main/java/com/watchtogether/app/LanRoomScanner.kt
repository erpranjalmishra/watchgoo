package com.watchtogether.app

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

data class DiscoveredRoom(
    val roomId: String,
    val roomName: String,
    val hostName: String,
    val address: String,
    val port: Int,
    val participantCount: Int,
    val requiresPasscode: Boolean,
    val lastSeenMs: Long
) {
    fun joinUrl(): String = "http://$address:$port/?room=$roomId"
}

data class HostedRoomBeacon(
    val roomId: String,
    val roomName: String,
    val hostName: String,
    val port: Int,
    val participantCount: Int,
    val requiresPasscode: Boolean
)

class LanRoomScanner(
    context: Context,
    private val onRoomsUpdated: (List<DiscoveredRoom>) -> Unit
) {
    companion object {
        private const val DISCOVERY_PORT = 48905
        private const val MAGIC_PREFIX = "WATCHTOGETHER_V1:"

        fun getLocalIpv4Addresses(): List<String> {
            val preferred = mutableListOf<String>()
            val secondary = mutableListOf<String>()
            try {
                val ifaces = NetworkInterface.getNetworkInterfaces() ?: return listOf("127.0.0.1")
                for (iface in ifaces) {
                    if (!iface.isUp || iface.isLoopback || iface.isVirtual) continue
                    val name = iface.name.lowercase()
                    val isWifiOrAp = name.startsWith("wlan") || name.startsWith("ap") ||
                        name.startsWith("swlan") || name.startsWith("softap") ||
                        name.startsWith("eth") || name.startsWith("rndis")
                    val addrs = iface.inetAddresses
                    while (addrs.hasMoreElements()) {
                        val addr = addrs.nextElement()
                        if (addr is Inet4Address && !addr.isLoopbackAddress) {
                            val ip = addr.hostAddress ?: continue
                            if (isWifiOrAp) preferred.add(ip) else secondary.add(ip)
                        }
                    }
                }
            } catch (_: Exception) {
            }
            val combined = (preferred + secondary).distinct()
            return if (combined.isNotEmpty()) combined else listOf("127.0.0.1")
        }

        fun getDirectedBroadcastAddresses(): List<InetAddress> {
            val out = mutableListOf<InetAddress>()
            try {
                val ifaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
                for (iface in ifaces) {
                    if (!iface.isUp || iface.isLoopback) continue
                    for (ifaceAddr in iface.interfaceAddresses) {
                        val bcast = ifaceAddr.broadcast
                        if (bcast is Inet4Address) {
                            out.add(bcast)
                        }
                    }
                }
            } catch (_: Exception) {
            }
            return out.distinct()
        }
    }

    private val wifiManager =
        context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val running = AtomicBoolean(false)
    private val rooms = ConcurrentHashMap<String, DiscoveredRoom>()
    private val instanceId = "android-" + UUID.randomUUID().toString().take(8)
    @Volatile
    private var hostedRoomProvider: (() -> HostedRoomBeacon?)? = null
    private var socket: DatagramSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var listenThread: Thread? = null
    private var broadcastThread: Thread? = null

    fun setHostedRoomProvider(provider: (() -> HostedRoomBeacon?)?) {
        hostedRoomProvider = provider
        if (provider != null) {
            Thread { sendAnnouncement() }.start()
        }
    }

    fun sendBye(roomId: String) {
        Thread {
            try {
                val sock = socket ?: return@Thread
                val payload = JSONObject().apply {
                    put("type", "bye")
                    put("roomId", roomId)
                    put("instanceId", instanceId)
                }
                sendUdpPacket(sock, payload, null)
            } catch (_: Exception) {
            }
        }.start()
    }

    fun start() {
        if (running.getAndSet(true)) return

        try {
            multicastLock = wifiManager?.createMulticastLock("WatchTogetherLanLock")?.apply {
                setReferenceCounted(true)
                acquire()
            }
        } catch (_: Exception) {
        }

        listenThread = Thread {
            try {
                val sock = DatagramSocket(null).apply {
                    reuseAddress = true
                    broadcast = true
                    soTimeout = 2000
                    bind(InetSocketAddress(DISCOVERY_PORT))
                }
                socket = sock
                sendProbeInternal(sock)

                val buf = ByteArray(4096)
                while (running.get()) {
                    try {
                        val packet = DatagramPacket(buf, buf.size)
                        sock.receive(packet)
                        val text = String(packet.data, 0, packet.length, Charsets.UTF_8)
                        val addr = packet.address.hostAddress ?: continue
                        handlePacket(text, addr, packet.address)
                    } catch (_: Exception) {
                        pruneExpired()
                    }
                }
            } catch (_: Exception) {
            }
        }.apply { start() }

        broadcastThread = Thread {
            while (running.get()) {
                try {
                    if (hostedRoomProvider != null) {
                        sendAnnouncement()
                    }
                    Thread.sleep(2400)
                } catch (_: InterruptedException) {
                    break
                } catch (_: Exception) {
                }
            }
        }.apply { start() }
    }

    fun probe() {
        Thread {
            val sock = socket ?: return@Thread
            sendProbeInternal(sock)
        }.start()
    }

    private fun sendAnnouncement(targetAddr: InetAddress? = null) {
        val sock = socket ?: return
        val info = hostedRoomProvider?.invoke() ?: return
        val obj = JSONObject().apply {
            put("type", "room")
            put("roomId", info.roomId)
            put("roomName", info.roomName)
            put("hostName", info.hostName)
            put("port", info.port)
            put("requiresPasscode", info.requiresPasscode)
            put("participantCount", info.participantCount)
            put("instanceId", instanceId)
        }
        sendUdpPacket(sock, obj, targetAddr)
    }

    private fun sendUdpPacket(sock: DatagramSocket, json: JSONObject, specificTarget: InetAddress?) {
        try {
            val data = (MAGIC_PREFIX + json.toString()).toByteArray(Charsets.UTF_8)
            if (specificTarget != null) {
                sock.send(DatagramPacket(data, data.size, specificTarget, DISCOVERY_PORT))
                return
            }
            val targets = mutableListOf<InetAddress>()
            targets.addAll(getDirectedBroadcastAddresses())
            try {
                targets.add(InetAddress.getByName("255.255.255.255"))
            } catch (_: Exception) {
            }
            for (target in targets.distinct()) {
                try {
                    sock.send(DatagramPacket(data, data.size, target, DISCOVERY_PORT))
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun sendProbeInternal(sock: DatagramSocket) {
        val obj = JSONObject().apply {
            put("type", "probe")
            put("instanceId", instanceId)
        }
        sendUdpPacket(sock, obj, null)
    }

    private fun handlePacket(text: String, senderAddress: String, senderInet: InetAddress) {
        if (!text.startsWith(MAGIC_PREFIX)) return
        try {
            val obj = JSONObject(text.substring(MAGIC_PREFIX.length))
            val pktInstance = obj.optString("instanceId")
            if (pktInstance == instanceId) return

            val type = obj.optString("type")
            if (type == "probe") {
                if (hostedRoomProvider != null) {
                    sendAnnouncement(senderInet)
                }
                return
            }

            val roomId = obj.optString("roomId")
            if (roomId.isEmpty()) return

            if (type == "bye") {
                rooms.keys.filter { it.endsWith(":$roomId") }.forEach { rooms.remove(it) }
                notifyRooms()
                return
            }

            if (type == "room") {
                val port = obj.optInt("port", 48900)
                val key = "$senderAddress:$port:$roomId"
                rooms[key] = DiscoveredRoom(
                    roomId = roomId,
                    roomName = obj.optString("roomName", "Movie Night"),
                    hostName = obj.optString("hostName", "Host"),
                    address = senderAddress,
                    port = port,
                    participantCount = obj.optInt("participantCount", 1),
                    requiresPasscode = obj.optBoolean("requiresPasscode", false),
                    lastSeenMs = System.currentTimeMillis()
                )
                notifyRooms()
            }
        } catch (_: Exception) {
        }
    }

    private fun pruneExpired() {
        val now = System.currentTimeMillis()
        var changed = false
        val iter = rooms.entries.iterator()
        while (iter.hasNext()) {
            if (now - iter.next().value.lastSeenMs > 9000) {
                iter.remove()
                changed = true
            }
        }
        if (changed) notifyRooms()
    }

    private fun notifyRooms() {
        val sorted = rooms.values.sortedByDescending { it.lastSeenMs }
        mainHandler.post { onRoomsUpdated(sorted) }
    }

    fun stop() {
        running.set(false)
        broadcastThread?.interrupt()
        broadcastThread = null
        listenThread = null
        try {
            socket?.close()
        } catch (_: Exception) {
        }
        socket = null
        try {
            if (multicastLock?.isHeld == true) multicastLock?.release()
        } catch (_: Exception) {
        }
    }
}
