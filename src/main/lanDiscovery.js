const dgram = require('dgram');
const EventEmitter = require('events');

const DISCOVERY_PORT = 48905;
const MAGIC_PREFIX = 'WATCHTOGETHER_V1:';

class LanDiscovery extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.broadcastTimer = null;
    this.pruneTimer = null;
    this.hostedRoomProvider = null;
    this.discoveredRooms = new Map();
    this.instanceId = Math.random().toString(36).slice(2, 10);
  }

  start() {
    if (this.socket) return;

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;

    socket.on('error', () => {
      // Non-fatal: LAN discovery is convenience only
    });

    socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!text.startsWith(MAGIC_PREFIX)) return;
      try {
        const packet = JSON.parse(text.slice(MAGIC_PREFIX.length));
        if (packet.instanceId === this.instanceId) return;

        if (packet.type === 'probe') {
          this.sendAnnouncement(rinfo.address);
          return;
        }

        if (packet.type === 'room' && packet.roomId && packet.port) {
          const key = `${rinfo.address}:${packet.port}:${packet.roomId}`;
          this.discoveredRooms.set(key, {
            ...packet,
            address: rinfo.address,
            wsUrl: `ws://${rinfo.address}:${packet.port}/ws`,
            httpUrl: `http://${rinfo.address}:${packet.port}/`,
            lastSeen: Date.now(),
          });
          this.emitRooms();
        } else if (packet.type === 'bye' && packet.roomId) {
          for (const [key, room] of this.discoveredRooms.entries()) {
            if (room.roomId === packet.roomId && room.address === rinfo.address) {
              this.discoveredRooms.delete(key);
            }
          }
          this.emitRooms();
        }
      } catch {
        // Ignore malformed packets
      }
    });

    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // ignore
      }
      this.probe();
    });

    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [key, room] of this.discoveredRooms.entries()) {
        if (now - room.lastSeen > 8000) {
          this.discoveredRooms.delete(key);
          changed = true;
        }
      }
      if (changed) this.emitRooms();
    }, 3000);
  }

  setHostedRoomProvider(providerFn) {
    this.hostedRoomProvider = providerFn;
    if (this.broadcastTimer) {
      clearInterval(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (providerFn) {
      this.sendAnnouncement();
      this.broadcastTimer = setInterval(() => {
        this.sendAnnouncement();
      }, 2500);
    }
  }

  clearHostedRoom(roomId) {
    if (this.broadcastTimer) {
      clearInterval(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    this.hostedRoomProvider = null;
    if (roomId && this.socket) {
      this.sendPacket({ type: 'bye', roomId, instanceId: this.instanceId });
    }
  }

  probe() {
    this.sendPacket({ type: 'probe', instanceId: this.instanceId });
  }

  sendAnnouncement(targetAddress = '255.255.255.255') {
    if (!this.hostedRoomProvider) return;
    const info = this.hostedRoomProvider();
    if (!info) return;
    this.sendPacket(
      {
        type: 'room',
        instanceId: this.instanceId,
        ...info,
      },
      targetAddress
    );
  }

  sendPacket(obj, targetAddress = '255.255.255.255') {
    if (!this.socket) return;
    const payload = Buffer.from(`${MAGIC_PREFIX}${JSON.stringify(obj)}`, 'utf8');
    try {
      this.socket.send(payload, 0, payload.length, DISCOVERY_PORT, targetAddress);
    } catch {
      // ignore send errors on offline networks
    }
  }

  getRooms() {
    return Array.from(this.discoveredRooms.values()).sort(
      (a, b) => b.lastSeen - a.lastSeen
    );
  }

  emitRooms() {
    this.emit('rooms-updated', this.getRooms());
  }

  stop() {
    if (this.broadcastTimer) clearInterval(this.broadcastTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.broadcastTimer = null;
    this.pruneTimer = null;
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }
}

module.exports = {
  LanDiscovery,
  DISCOVERY_PORT,
};
