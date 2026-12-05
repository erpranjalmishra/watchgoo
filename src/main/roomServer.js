const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const { srtToVtt } = require('./subtitles');
const { generateLocalHttpsCert } = require('./localCert');

function collectLocalIpv4Addresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && item.family === 'IPv4' && item.address) {
        out.push(item.address);
      }
    }
  }
  return out;
}

const VIDEO_MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.ts': 'video/mp2t',
};

const WEB_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_SHARED_FILE_BYTES = 250 * 1024 * 1024;
const MAX_UPLOAD_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_UPLOAD_SUB_BYTES = 4 * 1024 * 1024;
const MAX_CHAT_HISTORY = 200;
const MAX_ATTACHMENTS_PER_ROOM = 30;
const MAX_SHARED_FILES_PER_ROOM = 30;

function randomId(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[crypto.randomInt(0, chars.length)];
  }
  return out;
}

function computeLiveTime(syncState) {
  if (!syncState) return 0;
  const base = Number(syncState.currentTime) || 0;
  if (!syncState.playing) return base;
  const elapsedSec = Math.max(0, (Date.now() - (syncState.updatedAt || Date.now())) / 1000);
  const rate = Number(syncState.playbackRate) || 1;
  return Number((base + elapsedSec * rate).toFixed(3));
}

function createInitialSyncState() {
  return {
    mode: 'idle', // 'idle' | 'local-file' | 'cobrowse' | 'screen-share' | 'audio-share'
    fileName: '',
    fileSize: 0,
    hasSubtitle: false,
    localStreamMethod: 'http', // 'http' | 'webrtc'
    mediaVersion: 0,
    url: '',
    title: '',
    audioOnly: false,
    broadcasterId: '',
    cobrowseMethod: 'sync', // 'sync' | 'stream'
    playing: false,
    currentTime: 0,
    playbackRate: 1,
    hostLock: false,
    entryLocked: false,
    screenSharers: [],
    updatedAt: Date.now(),
    updatedBy: null,
    seq: 0,
  };
}

class RoomServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.webDir = options.webDir || path.resolve(__dirname, '../web');
    this.sharedDir = options.sharedDir || path.resolve(__dirname, '../shared');
    this.relayMode = Boolean(options.relayMode);
    this.tcpServer = null;
    this.httpServer = null;
    this.httpsServer = null;
    this.wss = null;
    this.port = 0;
    this.rooms = new Map();
    this.defaultRoomId = null;
    this.activeHttpSockets = new Set();
    this.closedHttpBytesIn = 0;
    this.closedHttpBytesOut = 0;
    this._lastTrafficSample = null;

    // Host / room local media file paths
    this.mediaCounter = 0;
    this.uploadedMediaDir = null;
    this.uploadedTempFiles = new Set();
    this.localMedia = {
      videoPath: null,
      subtitlePath: null,
      mediaVersion: 0,
    };
  }

  createRoom({ roomId, roomName, hostName, passcode = '' }) {
    const id = (roomId || generateRoomCode()).toUpperCase();
    const room = {
      roomId: id,
      roomName: (roomName || 'Movie Night').trim().slice(0, 60),
      hostName: (hostName || 'Host').trim().slice(0, 32),
      passcode: String(passcode || ''),
      entryLocked: false,
      createdAt: Date.now(),
      peers: new Map(), // peerId -> { id, ws, name, color, clientType, isHost, state, token }
      validTokens: new Set(),
      localMedia: {
        videoPath: null,
        subtitlePath: null,
        mediaVersion: 0,
      },
      syncState: createInitialSyncState(),
      chatHistory: [],
      attachments: new Map(),
      attachmentOrder: [],
      sharedFiles: new Map(),
      sharedFileOrder: [],
    };
    this.rooms.set(id, room);
    if (!this.defaultRoomId) {
      this.defaultRoomId = id;
    }
    return room;
  }

  getDefaultRoom() {
    if (this.defaultRoomId && this.rooms.has(this.defaultRoomId)) {
      return this.rooms.get(this.defaultRoomId);
    }
    const first = this.rooms.values().next();
    return first.done ? null : first.value;
  }

  findRoomForRequest(roomParam, token) {
    if (roomParam && this.rooms.has(roomParam)) {
      return this.rooms.get(roomParam);
    }
    if (token) {
      for (const room of this.rooms.values()) {
        if (room.validTokens.has(token)) {
          return room;
        }
      }
    }
    return this.getDefaultRoom();
  }

  getEffectiveMedia(room) {
    if (room && room.localMedia && (room.localMedia.videoPath || room.localMedia.subtitlePath)) {
      return room.localMedia;
    }
    return this.localMedia;
  }

  cleanupTempFileIfOwned(filePath) {
    if (!filePath || !this.uploadedTempFiles.has(filePath)) return;
    this.uploadedTempFiles.delete(filePath);
    fs.unlink(filePath, () => {});
  }

  cleanupAllTempUploads() {
    for (const p of Array.from(this.uploadedTempFiles)) {
      fs.unlink(p, () => {});
    }
    this.uploadedTempFiles.clear();
    if (this.uploadedMediaDir) {
      try {
        fs.rmSync(this.uploadedMediaDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      this.uploadedMediaDir = null;
    }
  }

  ensureUploadDir() {
    if (!this.uploadedMediaDir) {
      this.uploadedMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-media-'));
    }
    return this.uploadedMediaDir;
  }

  setLocalMedia({ videoPath, subtitlePath }) {
    this.mediaCounter += 1;
    const prevVideo = this.localMedia.videoPath;
    const prevSub = this.localMedia.subtitlePath;
    if (prevVideo && prevVideo !== videoPath) this.cleanupTempFileIfOwned(prevVideo);
    if (prevSub && prevSub !== subtitlePath) this.cleanupTempFileIfOwned(prevSub);

    this.localMedia.videoPath = videoPath || null;
    this.localMedia.subtitlePath = subtitlePath || null;
    this.localMedia.mediaVersion = this.mediaCounter;

    const defRoom = this.getDefaultRoom();
    if (defRoom) {
      defRoom.localMedia = {
        videoPath: this.localMedia.videoPath,
        subtitlePath: this.localMedia.subtitlePath,
        mediaVersion: this.mediaCounter,
      };
      defRoom.syncState.mediaVersion = this.mediaCounter;
    }
  }

  clearLocalMedia() {
    this.mediaCounter += 1;
    this.localMedia.videoPath = null;
    this.localMedia.subtitlePath = null;
    this.localMedia.mediaVersion = this.mediaCounter;
    this.cleanupAllTempUploads();
  }

  async start({ port = 48900, host = '0.0.0.0', roomName, hostName, passcode, roomId } = {}) {
    if (this.tcpServer || this.httpServer) {
      await this.stop();
    }

    if (!this.relayMode) {
      this.createRoom({
        roomId: roomId || generateRoomCode(),
        roomName,
        hostName,
        passcode,
      });
    }

    const requestHandler = (req, res) => {
      this.handleHttpRequest(req, res);
    };

    this.httpServer = http.createServer(requestHandler);
    this.httpsServer = null;
    try {
      const tlsCreds = generateLocalHttpsCert({
        ips: collectLocalIpv4Addresses(),
        hosts: ['localhost'],
      });
      this.httpsServer = https.createServer(
        {
          key: tlsCreds.key,
          cert: tlsCreds.cert,
        },
        requestHandler
      );
      this.httpsServer.on('tlsClientError', () => {
        // Ignore browser preflight / canceled TLS handshakes cleanly
      });
    } catch {
      this.httpsServer = null;
    }

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 });

    const attachUpgradeHandler = (server) => {
      if (!server) return;
      server.on('upgrade', (req, socket, head) => {
        const urlObj = new URL(req.url, 'http://localhost');
        if (urlObj.pathname !== '/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleWsConnection(ws, urlObj);
        });
      });
    };
    attachUpgradeHandler(this.httpServer);
    attachUpgradeHandler(this.httpsServer);

    this.tcpServer = net.createServer({ allowHalfOpen: false }, (sock) => {
      this.activeHttpSockets.add(sock);
      sock.once('close', () => {
        this.closedHttpBytesIn += Number(sock.bytesRead) || 0;
        this.closedHttpBytesOut += Number(sock.bytesWritten) || 0;
        this.activeHttpSockets.delete(sock);
      });

      let routed = false;
      const cleanupPeek = () => {
        sock.removeListener('readable', onReadable);
        sock.removeListener('error', onErr);
        sock.removeListener('close', onErr);
      };
      const onErr = () => cleanupPeek();
      const onReadable = () => {
        if (routed) return;
        const chunk = sock.read(1);
        if (!chunk || chunk.length === 0) return;
        routed = true;
        cleanupPeek();
        sock.unshift(chunk);
        if (chunk[0] === 0x16 && this.httpsServer) {
          this.httpsServer.emit('connection', sock);
        } else if (this.httpServer) {
          this.httpServer.emit('connection', sock);
        } else {
          sock.destroy();
        }
      };
      sock.on('readable', onReadable);
      sock.on('error', onErr);
      sock.on('close', onErr);
    });

    const listenPort = await new Promise((resolve, reject) => {
      const tryListen = (candidatePort, retriesLeft) => {
        const onError = (err) => {
          if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && retriesLeft > 0) {
            tryListen(candidatePort + 1, retriesLeft - 1);
          } else {
            reject(err);
          }
        };
        this.tcpServer.once('error', onError);
        this.tcpServer.listen(candidatePort, host, () => {
          this.tcpServer.removeListener('error', onError);
          const addr = this.tcpServer.address();
          resolve(addr ? addr.port : candidatePort);
        });
      };
      tryListen(port, port === 0 ? 0 : 15);
    });

    this.port = listenPort;
    return {
      port: this.port,
      httpsReady: Boolean(this.httpsServer),
      room: this.getDefaultRoom() ? this.getRoomSummary(this.getDefaultRoom()) : null,
    };
  }

  async stop() {
    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
      this.wss.close();
      this.wss = null;
    }

    if (this.httpServer) {
      try {
        this.httpServer.closeAllConnections?.();
        this.httpServer.close();
      } catch {}
      this.httpServer = null;
    }

    if (this.httpsServer) {
      try {
        this.httpsServer.closeAllConnections?.();
        this.httpsServer.close();
      } catch {}
      this.httpsServer = null;
    }

    for (const sock of this.activeHttpSockets) {
      try {
        sock.destroy();
      } catch {}
    }

    if (this.tcpServer) {
      await new Promise((resolve) => {
        this.tcpServer.close(() => resolve());
      });
      this.tcpServer = null;
    }

    this.rooms.clear();
    this.defaultRoomId = null;
    this.activeHttpSockets.clear();
    this.closedHttpBytesIn = 0;
    this.closedHttpBytesOut = 0;
    this._lastTrafficSample = null;
    this.clearLocalMedia();
    this.port = 0;
  }

  getTrafficStats() {
    let activeIn = 0;
    let activeOut = 0;
    for (const sock of this.activeHttpSockets) {
      activeIn += Number(sock.bytesRead) || 0;
      activeOut += Number(sock.bytesWritten) || 0;
    }
    const totalBytesIn = this.closedHttpBytesIn + activeIn;
    const totalBytesOut = this.closedHttpBytesOut + activeOut;
    const now = Date.now();
    let httpOutKbps = 0;
    let httpInKbps = 0;
    if (this._lastTrafficSample) {
      const dt = Math.max(0.25, (now - this._lastTrafficSample.ts) / 1000);
      httpOutKbps = Math.round((Math.max(0, totalBytesOut - this._lastTrafficSample.out) * 8) / dt / 1000);
      httpInKbps = Math.round((Math.max(0, totalBytesIn - this._lastTrafficSample.in) * 8) / dt / 1000);
    }
    this._lastTrafficSample = { ts: now, in: totalBytesIn, out: totalBytesOut };
    return {
      httpOutKbps,
      httpInKbps,
      totalBytesOut,
      totalBytesIn,
    };
  }

  getRoomSummary(room) {
    if (!room) return null;
    return {
      roomId: room.roomId,
      roomName: room.roomName,
      hostName: room.hostName,
      requiresPasscode: Boolean(room.passcode),
      entryLocked: Boolean(room.entryLocked),
      participantCount: room.peers.size,
      mode: room.syncState.mode,
      mediaVersion: this.getEffectiveMedia(room).mediaVersion,
      port: this.port,
      httpsReady: Boolean(this.httpsServer),
    };
  }

  serializePeers(room) {
    const list = [];
    for (const peer of room.peers.values()) {
      list.push({
        id: peer.id,
        name: peer.name,
        color: peer.color,
        avatar: peer.avatar || '',
        clientType: peer.clientType,
        isHost: peer.isHost,
        state: peer.state,
        joinedAt: peer.joinedAt,
      });
    }
    return list;
  }

  sendWs(ws, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore closed socket
    }
  }

  broadcast(room, payload, excludePeerId = null) {
    const encoded = JSON.stringify(payload);
    for (const peer of room.peers.values()) {
      if (excludePeerId && peer.id === excludePeerId) continue;
      if (peer.ws.readyState === WebSocket.OPEN) {
        try {
          peer.ws.send(encoded);
        } catch {
          // ignore
        }
      }
    }
  }

  validateToken(room, token) {
    if (!room) return false;
    if (!token) return false;
    return room.validTokens.has(token);
  }

  handleHttpRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-File-Name, X-File-Size');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname;
    const roomParam = (urlObj.searchParams.get('room') || '').toUpperCase();
    const tokenParam = urlObj.searchParams.get('token');
    const room = this.findRoomForRequest(roomParam, tokenParam);

    if (req.method === 'GET' && pathname === '/api/health') {
      this.sendJson(res, 200, {
        ok: true,
        relayMode: this.relayMode,
        rooms: this.rooms.size,
        httpsReady: Boolean(this.httpsServer),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/room') {
      if (!room) {
        this.sendJson(res, 404, { error: 'Room not found' });
        return;
      }
      this.sendJson(res, 200, this.getRoomSummary(room));
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/media/current') {
      if (!room || !this.validateToken(room, tokenParam)) {
        this.sendJson(res, 403, { error: 'Unauthorized media access' });
        return;
      }
      this.serveLocalVideo(req, res, room, req.method === 'HEAD');
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/media/subtitle') {
      if (!room || !this.validateToken(room, tokenParam)) {
        this.sendJson(res, 403, { error: 'Unauthorized subtitle access' });
        return;
      }
      this.serveLocalSubtitle(res, room, req.method === 'HEAD');
      return;
    }

    if (req.method === 'POST' && pathname === '/api/media/upload') {
      if (!room || !this.validateToken(room, tokenParam)) {
        this.sendJson(res, 403, { error: 'Unauthorized media upload' });
        return;
      }
      this.handleMediaUpload(req, res, urlObj, room);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/media/subtitle') {
      if (!room || !this.validateToken(room, tokenParam)) {
        this.sendJson(res, 403, { error: 'Unauthorized subtitle upload' });
        return;
      }
      this.handleSubtitleUpload(req, res, urlObj, room);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/attachments') {
      const token = urlObj.searchParams.get('token');
      if (!room || !this.validateToken(room, token)) {
        this.sendJson(res, 403, { error: 'Unauthorized attachment upload' });
        return;
      }
      this.handleAttachmentUpload(req, res, room);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/attachments/')) {
      const token = urlObj.searchParams.get('token');
      if (!room || !this.validateToken(room, token)) {
        this.sendJson(res, 403, { error: 'Unauthorized attachment access' });
        return;
      }
      const attId = pathname.slice('/api/attachments/'.length);
      const attachment = room.attachments.get(attId);
      if (!attachment) {
        this.sendJson(res, 404, { error: 'Attachment not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': attachment.mimeType,
        'Content-Length': attachment.buffer.length,
        'Cache-Control': 'private, max-age=3600',
      });
      res.end(attachment.buffer);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/files/upload') {
      if (!room || !this.validateToken(room, tokenParam)) {
        this.sendJson(res, 403, { error: 'Unauthorized file upload' });
        return;
      }
      this.handleSharedFileUpload(req, res, urlObj, room);
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/files/')) {
      if (!room || !this.validateToken(room, tokenParam)) {
        this.sendJson(res, 403, { error: 'Unauthorized file access' });
        return;
      }
      const fileId = pathname.slice('/api/files/'.length);
      this.serveSharedFile(res, room, fileId, req.method === 'HEAD');
      return;
    }

    // Serve shared client modules under /shared/*
    if (req.method === 'GET' && pathname.startsWith('/shared/')) {
      this.serveDirectoryFile(this.sharedDir, pathname.slice('/shared/'.length), res);
      return;
    }

    // Serve static web companion files
    if (req.method === 'GET') {
      this.serveWebStatic(pathname, res);
      return;
    }

    this.sendJson(res, 404, { error: 'Not found' });
  }

  sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  serveDirectoryFile(baseDir, rel, res) {
    let cleanRel = path.posix.normalize('/' + rel).replace(/^(\.\.(\/|\\|$))+/, '');
    if (cleanRel.startsWith('/')) cleanRel = cleanRel.slice(1);
    const resolvedBase = path.resolve(baseDir);
    const fullPath = path.resolve(resolvedBase, cleanRel);
    if (!fullPath.startsWith(resolvedBase)) {
      this.sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    fs.stat(fullPath, (err, stat) => {
      if (err || !stat.isFile()) {
        this.sendJson(res, 404, { error: 'Not found' });
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const mime = WEB_MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(fullPath).pipe(res);
    });
  }

  serveWebStatic(pathname, res) {
    let relPath = pathname === '/' ? '/index.html' : pathname;
    relPath = path.posix.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    if (relPath.startsWith('/')) relPath = relPath.slice(1);
    const fullPath = path.resolve(this.webDir, relPath);
    const resolvedBase = path.resolve(this.webDir);
    if (!fullPath.startsWith(resolvedBase)) {
      this.sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    fs.stat(fullPath, (err, stat) => {
      if (err || !stat.isFile()) {
        // Fallback to index.html for unknown web routes
        const fallback = path.join(resolvedBase, 'index.html');
        fs.readFile(fallback, (fbErr, data) => {
          if (fbErr) {
            this.sendJson(res, 404, { error: 'Web companion not found' });
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(data);
        });
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const mime = WEB_MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(fullPath).pipe(res);
    });
  }

  serveLocalVideo(req, res, room, isHead = false) {
    const media = this.getEffectiveMedia(room);
    const filePath = media ? media.videoPath : null;
    if (!filePath) {
      this.sendJson(res, 404, { error: 'No local video selected' });
      return;
    }

    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        this.sendJson(res, 404, { error: 'Video file missing' });
        return;
      }

      const fileSize = stat.size;
      const ext = path.extname(filePath).toLowerCase();
      const contentType = VIDEO_MIME_TYPES[ext] || 'application/octet-stream';
      const rangeHeader = req.headers.range;

      if (!rangeHeader) {
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': fileSize,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        if (isHead) {
          res.end();
          return;
        }
        const stream = fs.createReadStream(filePath);
        stream.on('error', () => {
          if (!res.writableEnded) res.destroy();
        });
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }

      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }

      let start;
      let end;
      if (match[1] === '' && match[2] !== '') {
        const suffix = Number(match[2]);
        start = Math.max(0, fileSize - suffix);
        end = fileSize - 1;
      } else {
        start = Number(match[1]);
        end = match[2] !== '' ? Number(match[2]) : fileSize - 1;
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= fileSize || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }

      end = Math.min(end, fileSize - 1);
      const chunkSize = end - start + 1;

      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Cache-Control': 'no-store',
      });
      if (isHead) {
        res.end();
        return;
      }

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
  }

  serveLocalSubtitle(res, room, isHead = false) {
    const media = this.getEffectiveMedia(room);
    const subPath = media ? media.subtitlePath : null;
    if (!subPath) {
      this.sendJson(res, 404, { error: 'No subtitle selected' });
      return;
    }

    fs.readFile(subPath, 'utf8', (err, text) => {
      if (err) {
        this.sendJson(res, 404, { error: 'Subtitle file missing' });
        return;
      }
      const ext = path.extname(subPath).toLowerCase();
      const vtt = ext === '.srt' ? srtToVtt(text) : text;
      const buf = Buffer.from(vtt, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      if (isHead) {
        res.end();
        return;
      }
      res.end(buf);
    });
  }

  handleMediaUpload(req, res, urlObj, room) {
    const rawName = urlObj.searchParams.get('name') || req.headers['x-file-name'] || 'movie.mp4';
    const baseName = path.basename(String(rawName)).slice(0, 180) || 'movie.mp4';
    let ext = path.extname(baseName).toLowerCase();
    if (!VIDEO_MIME_TYPES[ext]) {
      const cType = String(req.headers['content-type'] || '').toLowerCase();
      if (cType.includes('webm')) ext = '.webm';
      else if (cType.includes('quicktime')) ext = '.mov';
      else if (cType.includes('matroska')) ext = '.mkv';
      else if (cType.includes('video/')) ext = '.mp4';
      else {
        this.sendJson(res, 400, { error: 'Unsupported video format. Please upload MP4, WebM, MKV, or MOV.' });
        return;
      }
    }

    const declaredLength = Number(req.headers['content-length'] || 0);
    if (declaredLength > MAX_UPLOAD_VIDEO_BYTES) {
      this.sendJson(res, 413, { error: 'Video exceeds 4 GB upload limit.' });
      return;
    }

    const uploadDir = this.ensureUploadDir();
    const destPath = path.join(uploadDir, `${room.roomId}-${randomId(6)}${ext}`);
    const fileStream = fs.createWriteStream(destPath);
    let totalBytes = 0;
    let failed = false;

    const abortUpload = (status, message) => {
      if (failed) return;
      failed = true;
      req.unpipe(fileStream);
      fileStream.destroy();
      fs.unlink(destPath, () => {});
      if (!res.headersSent) {
        this.sendJson(res, status, { error: message });
      }
    };

    req.on('aborted', () => {
      if (!failed && !res.headersSent) {
        failed = true;
        fileStream.destroy();
        fs.unlink(destPath, () => {});
      }
    });

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_VIDEO_BYTES) {
        abortUpload(413, 'Video exceeds 4 GB upload limit.');
        req.destroy();
      }
    });

    fileStream.on('error', () => {
      abortUpload(500, 'Could not write uploaded video to disk.');
    });

    req.pipe(fileStream);

    fileStream.on('finish', () => {
      if (failed) return;
      if (totalBytes === 0) {
        fs.unlink(destPath, () => {});
        this.sendJson(res, 400, { error: 'Uploaded video file was empty.' });
        return;
      }

      this.uploadedTempFiles.add(destPath);
      this.mediaCounter += 1;
      const nextVersion = this.mediaCounter;

      const prevRoomVideo = room.localMedia?.videoPath;
      const prevRoomSub = room.localMedia?.subtitlePath;
      if (prevRoomVideo) this.cleanupTempFileIfOwned(prevRoomVideo);
      if (prevRoomSub) this.cleanupTempFileIfOwned(prevRoomSub);

      room.localMedia = {
        videoPath: destPath,
        subtitlePath: null,
        mediaVersion: nextVersion,
      };
      room.syncState.mediaVersion = nextVersion;

      if (!this.relayMode && room === this.getDefaultRoom()) {
        if (this.localMedia.videoPath) this.cleanupTempFileIfOwned(this.localMedia.videoPath);
        if (this.localMedia.subtitlePath) this.cleanupTempFileIfOwned(this.localMedia.subtitlePath);
        this.localMedia = {
          videoPath: destPath,
          subtitlePath: null,
          mediaVersion: nextVersion,
        };
      }

      this.sendJson(res, 200, {
        ok: true,
        fileName: baseName,
        fileSize: totalBytes,
        mediaVersion: nextVersion,
      });
    });
  }

  handleSubtitleUpload(req, res, urlObj, room) {
    const rawName = urlObj.searchParams.get('name') || 'subtitles.srt';
    const ext = path.extname(String(rawName)).toLowerCase() === '.vtt' ? '.vtt' : '.srt';
    let total = 0;
    const chunks = [];
    let aborted = false;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_UPLOAD_SUB_BYTES) {
        aborted = true;
        this.sendJson(res, 413, { error: 'Subtitle exceeds 4 MB limit' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const uploadDir = this.ensureUploadDir();
      const destPath = path.join(uploadDir, `${room.roomId}-sub-${randomId(5)}${ext}`);
      fs.writeFile(destPath, Buffer.concat(chunks), (err) => {
        if (err) {
          this.sendJson(res, 500, { error: 'Failed to save subtitle file' });
          return;
        }
        this.uploadedTempFiles.add(destPath);
        this.mediaCounter += 1;
        const nextVersion = this.mediaCounter;
        const prevSub = room.localMedia?.subtitlePath;
        if (prevSub) this.cleanupTempFileIfOwned(prevSub);

        const currentVideo = this.getEffectiveMedia(room)?.videoPath || null;
        room.localMedia = {
          videoPath: currentVideo,
          subtitlePath: destPath,
          mediaVersion: nextVersion,
        };
        room.syncState.mediaVersion = nextVersion;

        if (!this.relayMode && room === this.getDefaultRoom()) {
          this.localMedia.subtitlePath = destPath;
          this.localMedia.mediaVersion = nextVersion;
        }

        this.sendJson(res, 200, {
          ok: true,
          subtitleName: path.basename(String(rawName)),
          mediaVersion: nextVersion,
        });
      });
    });
  }

  handleAttachmentUpload(req, res, room) {
    let total = 0;
    const chunks = [];
    let aborted = false;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_ATTACHMENT_BYTES + 2 * 1024 * 1024) {
        aborted = true;
        this.sendJson(res, 413, { error: 'Attachment exceeds 8 MB limit' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw);
        const mimeType = String(body.mimeType || 'image/png');
        const allowed = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
        if (!allowed.includes(mimeType)) {
          this.sendJson(res, 400, { error: 'Only PNG, JPEG, GIF, and WebP images are allowed' });
          return;
        }
        const b64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
        const buffer = Buffer.from(b64, 'base64');
        if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) {
          this.sendJson(res, 400, { error: 'Invalid or oversized image' });
          return;
        }

        const id = randomId(8);
        const name = String(body.fileName || 'image.png').slice(0, 80);
        room.attachments.set(id, { id, name, mimeType, buffer });
        room.attachmentOrder.push(id);
        while (room.attachmentOrder.length > MAX_ATTACHMENTS_PER_ROOM) {
          const oldest = room.attachmentOrder.shift();
          room.attachments.delete(oldest);
        }

        this.sendJson(res, 200, { id, name, mimeType, size: buffer.length });
      } catch {
        this.sendJson(res, 400, { error: 'Invalid attachment payload' });
      }
    });
  }

  handleSharedFileUpload(req, res, urlObj, room) {
    let rawName = urlObj.searchParams.get('name') || '';
    if (!rawName && req.headers['x-file-name']) {
      try {
        rawName = decodeURIComponent(String(req.headers['x-file-name']));
      } catch {
        rawName = String(req.headers['x-file-name']);
      }
    }
    const cleanName = path.basename(String(rawName || 'shared-file')).slice(0, 120) || 'shared-file';
    const mimeType = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
    const declaredLength = Number(req.headers['content-length'] || 0);
    if (declaredLength > MAX_SHARED_FILE_BYTES) {
      this.sendJson(res, 413, { error: 'Shared file exceeds 250 MB limit' });
      return;
    }

    const uploadDir = this.ensureUploadDir();
    const id = randomId(8);
    const ext = path.extname(cleanName).slice(0, 16);
    const destPath = path.join(uploadDir, `share-${room.roomId}-${id}${ext}`);
    const fileStream = fs.createWriteStream(destPath);
    let totalBytes = 0;
    let failed = false;

    const abort = (status, message) => {
      if (failed) return;
      failed = true;
      req.unpipe(fileStream);
      fileStream.destroy();
      fs.unlink(destPath, () => {});
      if (!res.headersSent) {
        this.sendJson(res, status, { error: message });
      }
    };

    req.on('aborted', () => {
      if (!failed && !res.headersSent) {
        failed = true;
        fileStream.destroy();
        fs.unlink(destPath, () => {});
      }
    });

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_SHARED_FILE_BYTES) {
        abort(413, 'Shared file exceeds 250 MB limit');
        req.destroy();
      }
    });

    fileStream.on('error', () => {
      abort(500, 'Could not write shared file to disk');
    });

    req.pipe(fileStream);

    fileStream.on('finish', () => {
      if (failed) return;
      if (totalBytes === 0) {
        fs.unlink(destPath, () => {});
        this.sendJson(res, 400, { error: 'Uploaded file was empty' });
        return;
      }

      this.uploadedTempFiles.add(destPath);
      const entry = {
        id,
        name: cleanName,
        mimeType,
        size: totalBytes,
        filePath: destPath,
      };
      room.sharedFiles.set(id, entry);
      room.sharedFileOrder.push(id);
      while (room.sharedFileOrder.length > MAX_SHARED_FILES_PER_ROOM) {
        const oldestId = room.sharedFileOrder.shift();
        const oldest = room.sharedFiles.get(oldestId);
        room.sharedFiles.delete(oldestId);
        if (oldest && oldest.filePath) {
          this.cleanupTempFileIfOwned(oldest.filePath);
        }
      }

      this.sendJson(res, 200, {
        id: entry.id,
        name: entry.name,
        mimeType: entry.mimeType,
        size: entry.size,
      });
    });
  }

  serveSharedFile(res, room, fileId, isHead = false) {
    const fileEntry = room.sharedFiles && room.sharedFiles.get(fileId);
    if (!fileEntry || !fileEntry.filePath) {
      this.sendJson(res, 404, { error: 'Shared file not found' });
      return;
    }

    fs.stat(fileEntry.filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        this.sendJson(res, 404, { error: 'Shared file no longer available' });
        return;
      }
      const safeDownloadName = fileEntry.name.replace(/["\\\r\n]/g, '_');
      res.writeHead(200, {
        'Content-Type': fileEntry.mimeType || 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${safeDownloadName}"`,
        'Cache-Control': 'private, max-age=3600',
      });
      if (isHead) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(fileEntry.filePath);
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
  }

  handleWsConnection(ws, urlObj) {
    let joinedRoom = null;
    let currentPeer = null;

    const pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, 20000);

    ws.on('close', () => {
      clearInterval(pingInterval);
      if (joinedRoom && currentPeer) {
        joinedRoom.peers.delete(currentPeer.id);
        joinedRoom.validTokens.delete(currentPeer.token);

        // Remove from active screen sharers if applicable
        if (joinedRoom.syncState.screenSharers.includes(currentPeer.id)) {
          joinedRoom.syncState.screenSharers = joinedRoom.syncState.screenSharers.filter(
            (id) => id !== currentPeer.id
          );
          if (
            joinedRoom.syncState.screenSharers.length === 0 &&
            (joinedRoom.syncState.mode === 'screen-share' || joinedRoom.syncState.mode === 'audio-share')
          ) {
            joinedRoom.syncState.mode = 'idle';
            joinedRoom.syncState.audioOnly = false;
            joinedRoom.syncState.broadcasterId = '';
            joinedRoom.syncState.updatedAt = Date.now();
            this.broadcast(joinedRoom, {
              type: 'sync-state',
              syncState: {
                ...joinedRoom.syncState,
                liveTime: computeLiveTime(joinedRoom.syncState),
              },
            });
          }
        }

        // In relay mode, promote next peer to host if host left
        if (this.relayMode && currentPeer.isHost && joinedRoom.peers.size > 0) {
          const nextPeer = joinedRoom.peers.values().next().value;
          nextPeer.isHost = true;
          this.broadcast(joinedRoom, {
            type: 'host-changed',
            hostPeerId: nextPeer.id,
          });
        } else if (this.relayMode && joinedRoom.peers.size === 0) {
          this.rooms.delete(joinedRoom.roomId);
        }

        this.broadcast(joinedRoom, {
          type: 'peer-left',
          peerId: currentPeer.id,
          name: currentPeer.name,
        });
        this.emit('peers-changed', this.getRoomSummary(joinedRoom));
      }
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'join') {
        if (currentPeer) return;
        const requestedRoomId = (msg.roomId || urlObj.searchParams.get('room') || '').toUpperCase();
        let room = requestedRoomId ? this.rooms.get(requestedRoomId) : this.getDefaultRoom();

        if (!room && this.relayMode && requestedRoomId) {
          room = this.createRoom({
            roomId: requestedRoomId,
            roomName: msg.roomName || `Room ${requestedRoomId}`,
            hostName: msg.name || 'Host',
            passcode: msg.passcode || '',
          });
        }

        if (!room) {
          this.sendWs(ws, { type: 'join-error', error: 'Room not found or ended.' });
          ws.close(1008, 'Room not found');
          return;
        }

        if (room.entryLocked && !msg.isLocalHost) {
          this.sendWs(ws, { type: 'join-error', error: 'Room entry is locked by the Host.' });
          ws.close(1008, 'Room locked');
          return;
        }

        if (room.passcode && String(msg.passcode || '') !== room.passcode) {
          this.sendWs(ws, { type: 'join-error', error: 'Incorrect room passcode.' });
          ws.close(1008, 'Invalid passcode');
          return;
        }

        const peerId = randomId(6);
        const token = randomId(12);
        room.validTokens.add(token);

        const isHost = this.relayMode
          ? room.peers.size === 0
          : Boolean(msg.isLocalHost) && room.peers.size === 0;

        const avatar =
          typeof msg.avatar === 'string' &&
          /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(msg.avatar) &&
          msg.avatar.length <= 180000
            ? msg.avatar
            : '';

        currentPeer = {
          id: peerId,
          ws,
          token,
          name: String(msg.name || 'Guest').trim().slice(0, 32) || 'Guest',
          color: String(msg.color || '#0a84ff'),
          avatar,
          clientType: msg.clientType === 'desktop' ? 'desktop' : 'web',
          isHost,
          joinedAt: Date.now(),
          state: {
            camOn: Boolean(msg.camOn),
            micOn: Boolean(msg.micOn),
            speaking: false,
            screenSharing: false,
          },
        };

        joinedRoom = room;
        room.peers.set(peerId, currentPeer);

        this.sendWs(ws, {
          type: 'welcome',
          peerId,
          token,
          isHost,
          room: this.getRoomSummary(room),
          peers: this.serializePeers(room),
          syncState: {
            ...room.syncState,
            mediaVersion: this.getEffectiveMedia(room).mediaVersion,
            liveTime: computeLiveTime(room.syncState),
          },
          chatHistory: room.chatHistory,
        });

        this.broadcast(
          room,
          {
            type: 'peer-joined',
            peer: {
              id: currentPeer.id,
              name: currentPeer.name,
              color: currentPeer.color,
              avatar: currentPeer.avatar,
              clientType: currentPeer.clientType,
              isHost: currentPeer.isHost,
              state: currentPeer.state,
              joinedAt: currentPeer.joinedAt,
            },
          },
          peerId
        );
        this.emit('peers-changed', this.getRoomSummary(room));
        return;
      }

      if (msg.type === 'ping') {
        this.sendWs(ws, { type: 'pong', ts: msg.ts });
        return;
      }

      if (!joinedRoom || !currentPeer) {
        return;
      }

      switch (msg.type) {
        case 'peer-state': {
          currentPeer.state = {
            ...currentPeer.state,
            ...(msg.state || {}),
          };
          if (typeof msg.name === 'string' && msg.name.trim()) {
            currentPeer.name = msg.name.trim().slice(0, 32);
          }
          // Track screen sharing list
          const idx = joinedRoom.syncState.screenSharers.indexOf(currentPeer.id);
          if (currentPeer.state.screenSharing && idx === -1) {
            joinedRoom.syncState.screenSharers.push(currentPeer.id);
          } else if (!currentPeer.state.screenSharing && idx !== -1) {
            joinedRoom.syncState.screenSharers.splice(idx, 1);
          }
          this.broadcast(joinedRoom, {
            type: 'peer-state',
            peerId: currentPeer.id,
            name: currentPeer.name,
            state: currentPeer.state,
          });
          break;
        }

        case 'rtc-signal': {
          const targetPeer = joinedRoom.peers.get(msg.targetPeerId);
          if (!targetPeer) return;
          this.sendWs(targetPeer.ws, {
            type: 'rtc-signal',
            fromPeerId: currentPeer.id,
            signalType: msg.signalType,
            payload: msg.payload,
          });
          break;
        }

        case 'sync-update': {
          const state = joinedRoom.syncState;
          if (state.hostLock && !currentPeer.isHost) {
            this.sendWs(ws, {
              type: 'sync-rejected',
              reason: 'Host has locked playback controls.',
              syncState: { ...state, liveTime: computeLiveTime(state) },
            });
            return;
          }

          const patch = msg.patch || {};
          const allowedModes = ['idle', 'local-file', 'cobrowse', 'screen-share', 'audio-share'];
          if (patch.mode && allowedModes.includes(patch.mode)) {
            state.mode = patch.mode;
            if (patch.mode !== 'audio-share' && patch.audioOnly === undefined) {
              state.audioOnly = false;
            }
          }
          if (typeof patch.audioOnly === 'boolean') state.audioOnly = patch.audioOnly;
          if (typeof patch.broadcasterId === 'string') state.broadcasterId = patch.broadcasterId.slice(0, 64);
          if (typeof patch.fileName === 'string') state.fileName = patch.fileName.slice(0, 180);
          if (typeof patch.fileSize === 'number') state.fileSize = patch.fileSize;
          if (typeof patch.hasSubtitle === 'boolean') state.hasSubtitle = patch.hasSubtitle;
          if (patch.localStreamMethod === 'http' || patch.localStreamMethod === 'webrtc') {
            state.localStreamMethod = patch.localStreamMethod;
          }
          if (typeof patch.url === 'string') state.url = patch.url.slice(0, 2048);
          if (typeof patch.title === 'string') state.title = patch.title.slice(0, 200);
          if (patch.cobrowseMethod === 'sync' || patch.cobrowseMethod === 'stream') {
            state.cobrowseMethod = patch.cobrowseMethod;
          }
          if (typeof patch.playing === 'boolean') state.playing = patch.playing;
          if (typeof patch.currentTime === 'number' && Number.isFinite(patch.currentTime)) {
            state.currentTime = Math.max(0, patch.currentTime);
          }
          if (typeof patch.playbackRate === 'number' && patch.playbackRate >= 0.25 && patch.playbackRate <= 4) {
            state.playbackRate = patch.playbackRate;
          }
          if (typeof patch.hostLock === 'boolean' && currentPeer.isHost) {
            state.hostLock = patch.hostLock;
          }
          if (typeof patch.mediaVersion === 'number') {
            if (!joinedRoom.localMedia) joinedRoom.localMedia = { videoPath: null, subtitlePath: null, mediaVersion: 0 };
            joinedRoom.localMedia.mediaVersion = patch.mediaVersion;
            joinedRoom.syncState.mediaVersion = patch.mediaVersion;
            this.mediaCounter = Math.max(this.mediaCounter, patch.mediaVersion);
            this.localMedia.mediaVersion = this.mediaCounter;
          }

          state.updatedAt = Date.now();
          state.updatedBy = currentPeer.id;
          state.seq += 1;

          const broadcastPayload = {
            type: 'sync-state',
            action: msg.action || 'update',
            senderId: currentPeer.id,
            senderName: currentPeer.name,
            syncState: {
              ...state,
              liveTime: computeLiveTime(state),
              mediaVersion: this.getEffectiveMedia(joinedRoom).mediaVersion,
            },
          };

          this.broadcast(joinedRoom, broadcastPayload);
          break;
        }

        case 'chat-message': {
          const text = String(msg.text || '').trim().slice(0, 2000);
          const attachment = msg.attachment && msg.attachment.id ? {
            id: String(msg.attachment.id),
            name: String(msg.attachment.name || 'image').slice(0, 80),
            mimeType: String(msg.attachment.mimeType || 'image/png'),
          } : null;
          const sharedFile = msg.sharedFile && msg.sharedFile.id ? {
            id: String(msg.sharedFile.id),
            name: String(msg.sharedFile.name || 'file').slice(0, 120),
            mimeType: String(msg.sharedFile.mimeType || 'application/octet-stream'),
            size: Number(msg.sharedFile.size) || 0,
          } : null;

          if (!text && !attachment && !sharedFile) return;

          const chatEntry = {
            id: randomId(8),
            senderId: currentPeer.id,
            senderName: currentPeer.name,
            senderColor: currentPeer.color,
            text,
            spoiler: Boolean(msg.spoiler),
            movieTimestamp: typeof msg.movieTimestamp === 'number' ? msg.movieTimestamp : null,
            replyTo: msg.replyTo
              ? {
                  id: String(msg.replyTo.id || ''),
                  senderName: String(msg.replyTo.senderName || '').slice(0, 32),
                  text: String(msg.replyTo.text || '').slice(0, 120),
                }
              : null,
            attachment,
            sharedFile,
            createdAt: Date.now(),
          };

          joinedRoom.chatHistory.push(chatEntry);
          if (joinedRoom.chatHistory.length > MAX_CHAT_HISTORY) {
            joinedRoom.chatHistory.shift();
          }

          this.broadcast(joinedRoom, {
            type: 'chat-message',
            message: chatEntry,
          });
          break;
        }

        case 'chat-reaction': {
          const emoji = String(msg.emoji || '').trim().slice(0, 16);
          if (!emoji) return;
          this.broadcast(joinedRoom, {
            type: 'chat-reaction',
            emoji,
            senderId: currentPeer.id,
            senderName: currentPeer.name,
            createdAt: Date.now(),
          });
          break;
        }

        case 'chat-typing': {
          this.broadcast(
            joinedRoom,
            {
              type: 'chat-typing',
              senderId: currentPeer.id,
              senderName: currentPeer.name,
              isTyping: Boolean(msg.isTyping),
            },
            currentPeer.id
          );
          break;
        }

        case 'host-action': {
          if (!currentPeer.isHost) return;
          const act = String(msg.action || '');

          if (act === 'mute-all') {
            for (const p of joinedRoom.peers.values()) {
              if (p.id === currentPeer.id || p.isHost) continue;
              p.state.micOn = false;
              this.broadcast(joinedRoom, {
                type: 'peer-state',
                peerId: p.id,
                name: p.name,
                state: p.state,
              });
              this.sendWs(p.ws, {
                type: 'host-command',
                command: 'mute-mic',
                by: currentPeer.name,
              });
            }
            return;
          }

          if (act === 'toggle-entry-lock') {
            joinedRoom.entryLocked = typeof msg.value === 'boolean' ? msg.value : !joinedRoom.entryLocked;
            joinedRoom.syncState.entryLocked = joinedRoom.entryLocked;
            joinedRoom.syncState.updatedAt = Date.now();
            joinedRoom.syncState.updatedBy = currentPeer.id;
            joinedRoom.syncState.seq += 1;
            this.broadcast(joinedRoom, {
              type: 'sync-state',
              action: 'entry-lock',
              senderId: currentPeer.id,
              senderName: currentPeer.name,
              syncState: {
                ...joinedRoom.syncState,
                liveTime: computeLiveTime(joinedRoom.syncState),
                mediaVersion: this.getEffectiveMedia(joinedRoom).mediaVersion,
              },
            });
            return;
          }

          if (act === 'clear-stage') {
            joinedRoom.syncState.mode = 'idle';
            joinedRoom.syncState.playing = false;
            joinedRoom.syncState.url = '';
            joinedRoom.syncState.title = '';
            joinedRoom.syncState.audioOnly = false;
            joinedRoom.syncState.broadcasterId = '';
            joinedRoom.syncState.screenSharers = [];
            joinedRoom.syncState.updatedAt = Date.now();
            joinedRoom.syncState.updatedBy = currentPeer.id;
            joinedRoom.syncState.seq += 1;
            for (const p of joinedRoom.peers.values()) {
              if (p.state.screenSharing) {
                p.state.screenSharing = false;
                this.broadcast(joinedRoom, {
                  type: 'peer-state',
                  peerId: p.id,
                  name: p.name,
                  state: p.state,
                });
              }
              if (p.id !== currentPeer.id) {
                this.sendWs(p.ws, {
                  type: 'host-command',
                  command: 'stop-share',
                  by: currentPeer.name,
                });
              }
            }
            this.broadcast(joinedRoom, {
              type: 'sync-state',
              action: 'clear-stage',
              senderId: currentPeer.id,
              senderName: currentPeer.name,
              syncState: {
                ...joinedRoom.syncState,
                liveTime: 0,
                mediaVersion: this.getEffectiveMedia(joinedRoom).mediaVersion,
              },
            });
            return;
          }

          const target = joinedRoom.peers.get(msg.targetPeerId);
          if (!target || target.id === currentPeer.id) return;

          if (act === 'force-mute') {
            target.state.micOn = false;
            this.broadcast(joinedRoom, {
              type: 'peer-state',
              peerId: target.id,
              name: target.name,
              state: target.state,
            });
            this.sendWs(target.ws, {
              type: 'host-command',
              command: 'mute-mic',
              by: currentPeer.name,
            });
          } else if (act === 'force-cam-off') {
            target.state.camOn = false;
            this.broadcast(joinedRoom, {
              type: 'peer-state',
              peerId: target.id,
              name: target.name,
              state: target.state,
            });
            this.sendWs(target.ws, {
              type: 'host-command',
              command: 'cam-off',
              by: currentPeer.name,
            });
          } else if (act === 'make-host') {
            currentPeer.isHost = false;
            target.isHost = true;
            joinedRoom.hostName = target.name;
            this.broadcast(joinedRoom, {
              type: 'host-changed',
              hostPeerId: target.id,
              by: currentPeer.name,
            });
          } else if (act === 'kick') {
            this.sendWs(target.ws, {
              type: 'host-command',
              command: 'kicked',
              by: currentPeer.name,
            });
            setTimeout(() => {
              try {
                target.ws.close(1008, 'Removed by host');
              } catch {
                // ignore
              }
            }, 100);
          }
          break;
        }

        default:
          break;
      }
    });
  }
}

module.exports = {
  RoomServer,
  computeLiveTime,
  generateRoomCode,
};
