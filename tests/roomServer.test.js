const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocket } = require('ws');

const { RoomServer, computeLiveTime } = require('../src/main/roomServer');

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function connectWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const queue = [];
    const waiters = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8'));
      if (waiters.length > 0) {
        const next = waiters.shift();
        next(parsed);
      } else {
        queue.push(parsed);
      }
    });

    ws.nextMessage = (predicate = null, timeoutMs = 4000) => {
      return new Promise((resMsg, rejMsg) => {
        const checkQueue = () => {
          const idx = predicate ? queue.findIndex(predicate) : 0;
          if (idx !== -1 && queue.length > 0) {
            const [item] = queue.splice(idx, 1);
            clearTimeout(timer);
            resMsg(item);
            return true;
          }
          return false;
        };

        const timer = setTimeout(() => {
          rejMsg(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);

        if (checkQueue()) return;

        const listener = (msg) => {
          if (!predicate || predicate(msg)) {
            clearTimeout(timer);
            resMsg(msg);
          } else {
            queue.push(msg);
            waiters.push(listener);
          }
        };
        waiters.push(listener);
      });
    };

    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('RoomServer serves web companion, enforces passcode, streams Range video & converts SRT subtitles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-test-'));
  const sampleVideoPath = path.join(tmpDir, 'sample-movie.mp4');
  const sampleSrtPath = path.join(tmpDir, 'sample-movie.srt');

  const fakeMp4Bytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
  fs.writeFileSync(sampleVideoPath, fakeMp4Bytes);
  fs.writeFileSync(
    sampleSrtPath,
    '1\r\n00:00:01,250 --> 00:00:04,500\r\nHello WatchTogether!\r\n\r\n2\r\n00:00:05,000 --> 00:00:07,200\r\nSecond line\r\n'
  );

  const server = new RoomServer();
  const started = await server.start({
    port: 0,
    host: '127.0.0.1',
    roomName: 'Sci-Fi Marathon',
    hostName: 'Alex',
    passcode: 'secret123',
    roomId: 'SCIFI1',
  });

  try {
    const baseUrl = `http://127.0.0.1:${started.port}`;
    const wsUrl = `ws://127.0.0.1:${started.port}/ws?room=SCIFI1`;

    // Web companion HTML & shared client script served cleanly
    const webRes = await httpRequest(`${baseUrl}/`);
    assert.equal(webRes.status, 200);
    assert.match(webRes.body.toString('utf8'), /WatchTogether/);

    const sharedRes = await httpRequest(`${baseUrl}/shared/rtcRoomClient.js`);
    assert.equal(sharedRes.status, 200);
    assert.match(sharedRes.body.toString('utf8'), /WatchTogetherClient/);

    const manifestRes = await httpRequest(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.body.toString('utf8'), /"display": "standalone"/);

    // Reject wrong passcode
    const badWs = new WebSocket(wsUrl);
    await new Promise((res) => badWs.once('open', res));
    badWs.send(JSON.stringify({ type: 'join', roomId: 'SCIFI1', name: 'Intruder', passcode: 'wrong' }));
    const errMsg = await new Promise((res) => badWs.once('message', (d) => res(JSON.parse(d))));
    assert.equal(errMsg.type, 'join-error');
    badWs.close();

    // Host and Guest join with correct passcode
    const hostWs = await connectWs(wsUrl);
    hostWs.send(
      JSON.stringify({
        type: 'join',
        roomId: 'SCIFI1',
        name: 'Alex',
        passcode: 'secret123',
        isLocalHost: true,
        clientType: 'desktop',
      })
    );
    const hostWelcome = await hostWs.nextMessage((m) => m.type === 'welcome');
    assert.equal(hostWelcome.isHost, true);
    assert.ok(hostWelcome.token);

    const guestWs = await connectWs(wsUrl);
    guestWs.send(
      JSON.stringify({
        type: 'join',
        roomId: 'SCIFI1',
        name: 'Sam',
        passcode: 'secret123',
        clientType: 'web',
      })
    );
    const guestWelcome = await guestWs.nextMessage((m) => m.type === 'welcome');
    assert.equal(guestWelcome.isHost, false);
    assert.equal(guestWelcome.peers.length, 2);

    // Set local movie + subtitle and test HTTP Range & auth token enforcement
    server.setLocalMedia({ videoPath: sampleVideoPath, subtitlePath: sampleSrtPath });

    const unauthMedia = await httpRequest(`${baseUrl}/media/current`);
    assert.equal(unauthMedia.status, 403);

    const rangeRes = await httpRequest(`${baseUrl}/media/current?token=${guestWelcome.token}`, {
      headers: { Range: 'bytes=10-19' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers['content-range'], `bytes 10-19/${fakeMp4Bytes.length}`);
    assert.equal(rangeRes.body.toString('utf8'), 'ABCDEFGHIJ');

    const invalidRangeRes = await httpRequest(`${baseUrl}/media/current?token=${guestWelcome.token}`, {
      headers: { Range: 'bytes=9999-10010' },
    });
    assert.equal(invalidRangeRes.status, 416);

    const subRes = await httpRequest(`${baseUrl}/media/subtitle?token=${guestWelcome.token}`);
    assert.equal(subRes.status, 200);
    const subText = subRes.body.toString('utf8');
    assert.match(subText, /^WEBVTT/);
    assert.match(subText, /00:00:01\.250 --> 00:00:04\.500/);
    assert.match(subText, /Hello WatchTogether!/);

    // Sync state + Host Lock
    hostWs.send(
      JSON.stringify({
        type: 'sync-update',
        action: 'navigate',
        patch: {
          mode: 'cobrowse',
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          playing: true,
          currentTime: 42.5,
          hostLock: true,
        },
      })
    );
    const synced = await guestWs.nextMessage((m) => m.type === 'sync-state');
    assert.equal(synced.syncState.mode, 'cobrowse');
    assert.equal(synced.syncState.hostLock, true);
    assert.equal(synced.syncState.currentTime, 42.5);

    // Guest tries to pause while hostLock is active -> rejected
    guestWs.send(
      JSON.stringify({
        type: 'sync-update',
        action: 'pause',
        patch: { playing: false },
      })
    );
    const rejected = await guestWs.nextMessage((m) => m.type === 'sync-rejected');
    assert.match(rejected.reason, /locked/i);

    // Chat message + image attachment + reaction
    const png1x1Base64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const uploadRes = await httpRequest(
      `${baseUrl}/api/attachments?room=SCIFI1&token=${hostWelcome.token}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'meme.png',
          mimeType: 'image/png',
          dataBase64: png1x1Base64,
        }),
      }
    );
    assert.equal(uploadRes.status, 200);
    const uploaded = JSON.parse(uploadRes.body.toString('utf8'));
    assert.ok(uploaded.id);

    hostWs.send(
      JSON.stringify({
        type: 'chat-message',
        text: 'Watch out!',
        spoiler: true,
        movieTimestamp: 95,
        attachment: uploaded,
      })
    );
    const guestChat = await guestWs.nextMessage((m) => m.type === 'chat-message');
    assert.equal(guestChat.message.text, 'Watch out!');
    assert.equal(guestChat.message.spoiler, true);
    assert.equal(guestChat.message.movieTimestamp, 95);
    assert.equal(guestChat.message.attachment.id, uploaded.id);

    const fetchedAtt = await httpRequest(
      `${baseUrl}/api/attachments/${uploaded.id}?room=SCIFI1&token=${guestWelcome.token}`
    );
    assert.equal(fetchedAtt.status, 200);
    assert.equal(fetchedAtt.headers['content-type'], 'image/png');

    // In-theater general file sharing (POST /api/files/upload + GET/HEAD /api/files/:id + chat broadcast)
    const sampleZipPayload = Buffer.from('PK\x03\x04-WATCHTOGETHER-SHARED-SUBTITLES-ARCHIVE');
    const fileUpRes = await httpRequest(
      `${baseUrl}/api/files/upload?room=SCIFI1&token=${hostWelcome.token}&name=${encodeURIComponent('movie-notes.zip')}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(sampleZipPayload.length),
        },
        body: sampleZipPayload,
      }
    );
    assert.equal(fileUpRes.status, 200);
    const sharedFileMeta = JSON.parse(fileUpRes.body.toString('utf8'));
    assert.ok(sharedFileMeta.id);
    assert.equal(sharedFileMeta.name, 'movie-notes.zip');
    assert.equal(sharedFileMeta.size, sampleZipPayload.length);

    hostWs.send(
      JSON.stringify({
        type: 'chat-message',
        text: 'Here are the extra files',
        sharedFile: sharedFileMeta,
      })
    );
    const guestSharedMsg = await guestWs.nextMessage((m) => m.type === 'chat-message' && m.message.sharedFile);
    assert.equal(guestSharedMsg.message.sharedFile.id, sharedFileMeta.id);
    assert.equal(guestSharedMsg.message.sharedFile.name, 'movie-notes.zip');

    const headFileRes = await httpRequest(
      `${baseUrl}/api/files/${sharedFileMeta.id}?room=SCIFI1&token=${guestWelcome.token}`,
      { method: 'HEAD' }
    );
    assert.equal(headFileRes.status, 200);

    const fetchedFile = await httpRequest(
      `${baseUrl}/api/files/${sharedFileMeta.id}?room=SCIFI1&token=${guestWelcome.token}`
    );
    assert.equal(fetchedFile.status, 200);
    assert.match(fetchedFile.headers['content-disposition'], /attachment; filename="movie-notes\.zip"/);
    assert.deepEqual(fetchedFile.body, sampleZipPayload);

    // WebRTC signaling relay
    hostWs.send(
      JSON.stringify({
        type: 'rtc-signal',
        targetPeerId: guestWelcome.peerId,
        signalType: 'stream-meta',
        payload: { callStreamId: 'call1', stageStreamId: 'stage1' },
      })
    );
    const rtcMsg = await guestWs.nextMessage((m) => m.type === 'rtc-signal');
    assert.equal(rtcMsg.fromPeerId, hostWelcome.peerId);
    assert.equal(rtcMsg.payload.stageStreamId, 'stage1');

    hostWs.close();
    guestWs.close();
  } finally {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RoomServer relayMode isolates multiple rooms and promotes host on disconnect', async () => {
  const relay = new RoomServer({ relayMode: true });
  const { port } = await relay.start({ port: 0, host: '127.0.0.1' });

  try {
    const ws1 = await connectWs(`ws://127.0.0.1:${port}/ws?room=ALPHA`);
    ws1.send(JSON.stringify({ type: 'join', roomId: 'ALPHA', name: 'HostA' }));
    const w1 = await ws1.nextMessage((m) => m.type === 'welcome');
    assert.equal(w1.isHost, true);

    const ws2 = await connectWs(`ws://127.0.0.1:${port}/ws?room=ALPHA`);
    ws2.send(JSON.stringify({ type: 'join', roomId: 'ALPHA', name: 'GuestB' }));
    const w2 = await ws2.nextMessage((m) => m.type === 'welcome');
    assert.equal(w2.isHost, false);

    // Different room BETA
    const wsOther = await connectWs(`ws://127.0.0.1:${port}/ws?room=BETA`);
    wsOther.send(JSON.stringify({ type: 'join', roomId: 'BETA', name: 'SoloC' }));
    const wOther = await wsOther.nextMessage((m) => m.type === 'welcome');
    assert.equal(wOther.isHost, true);
    assert.equal(wOther.peers.length, 1);

    // HostA disconnects -> GuestB becomes host
    ws1.close();
    const promoted = await ws2.nextMessage((m) => m.type === 'host-changed');
    assert.equal(promoted.hostPeerId, w2.peerId);

    ws2.close();
    wsOther.close();
  } finally {
    await relay.stop();
  }
});

test('RoomServer streams uploaded guest video & subtitles over HTTP Range and sets late-joiner mediaVersion', async () => {
  const relay = new RoomServer({ relayMode: true });
  const { port } = await relay.start({ port: 0, host: '127.0.0.1' });

  let uploadedTempPath = null;
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws?room=MOV1`;

    const ws1 = await connectWs(wsUrl);
    ws1.send(JSON.stringify({ type: 'join', roomId: 'MOV1', name: 'HostA' }));
    const w1 = await ws1.nextMessage((m) => m.type === 'welcome');

    const ws2 = await connectWs(wsUrl);
    ws2.send(JSON.stringify({ type: 'join', roomId: 'MOV1', name: 'GuestB' }));
    const w2 = await ws2.nextMessage((m) => m.type === 'welcome');

    const fakeVideo = Buffer.from('ftypmp42-FAKE-FULL-HD-VIDEO-STREAM-PAYLOAD-1234567890');
    const upRes = await httpRequest(
      `${baseUrl}/api/media/upload?room=MOV1&token=${w2.token}&name=${encodeURIComponent('demo-clip.mp4')}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(fakeVideo.length),
        },
        body: fakeVideo,
      }
    );
    assert.equal(upRes.status, 200);
    const upJson = JSON.parse(upRes.body.toString('utf8'));
    assert.equal(upJson.ok, true);
    assert.equal(upJson.fileName, 'demo-clip.mp4');
    assert.equal(upJson.fileSize, fakeVideo.length);
    assert.ok(upJson.mediaVersion >= 1);

    const roomObj = relay.rooms.get('MOV1');
    uploadedTempPath = roomObj.localMedia.videoPath;
    assert.ok(uploadedTempPath && fs.existsSync(uploadedTempPath));

    const subSrt = '1\n00:00:01,000 --> 00:00:03,000\nUploaded subtitle test\n';
    const subUpRes = await httpRequest(
      `${baseUrl}/api/media/subtitle?room=MOV1&token=${w2.token}&name=demo-clip.srt`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'Content-Length': String(Buffer.byteLength(subSrt)) },
        body: subSrt,
      }
    );
    assert.equal(subUpRes.status, 200);
    const subUpJson = JSON.parse(subUpRes.body.toString('utf8'));
    assert.equal(subUpJson.ok, true);

    ws2.send(
      JSON.stringify({
        type: 'sync-update',
        action: 'load-movie',
        patch: {
          mode: 'local-file',
          fileName: 'demo-clip.mp4',
          fileSize: fakeVideo.length,
          hasSubtitle: true,
          localStreamMethod: 'http',
          mediaVersion: subUpJson.mediaVersion,
        },
      })
    );
    await ws1.nextMessage((m) => m.type === 'sync-state' && m.syncState.mode === 'local-file');

    // HEAD request supported cleanly without body
    const headRes = await httpRequest(
      `${baseUrl}/media/current?token=${w1.token}&v=${subUpJson.mediaVersion}`,
      { method: 'HEAD' }
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers['accept-ranges'], 'bytes');
    assert.equal(Number(headRes.headers['content-length']), fakeVideo.length);
    assert.equal(headRes.body.length, 0);

    // Token-only lookup even without &room= query parameter serves Range bytes
    const rangeRes = await httpRequest(
      `${baseUrl}/media/current?token=${w1.token}&v=${subUpJson.mediaVersion}`,
      { headers: { Range: 'bytes=9-17' } }
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.body.toString('utf8'), 'FAKE-FULL');

    // Late joiner receives latest mediaVersion immediately in welcome.syncState
    const ws3 = await connectWs(wsUrl);
    ws3.send(JSON.stringify({ type: 'join', roomId: 'MOV1', name: 'LateC' }));
    const w3 = await ws3.nextMessage((m) => m.type === 'welcome');
    assert.equal(w3.syncState.mode, 'local-file');
    assert.equal(w3.syncState.mediaVersion, subUpJson.mediaVersion);

    ws1.close();
    ws2.close();
    ws3.close();
  } finally {
    await relay.stop();
    if (uploadedTempPath) {
      assert.equal(fs.existsSync(uploadedTempPath), false);
    }
  }
});

test('computeLiveTime advances when playing and stays fixed when paused', () => {
  const now = Date.now();
  const playingState = {
    playing: true,
    currentTime: 100,
    playbackRate: 2,
    updatedAt: now - 5000,
  };
  const live = computeLiveTime(playingState);
  assert.ok(live >= 109.5 && live <= 112);

  const pausedState = {
    playing: false,
    currentTime: 100,
    playbackRate: 2,
    updatedAt: now - 5000,
  };
  assert.equal(computeLiveTime(pausedState), 100);
});

test('RoomServer host admin actions: mute-all, force-cam-off, clear-stage, entry-lock, make-host', async () => {
  const server = new RoomServer({ relayMode: false });
  const room = server.createRoom({ roomId: 'ADM1', roomName: 'Admin Room', hostName: 'HostOne' });
  const { port } = await server.start({ port: 0, host: '127.0.0.1' });

  try {
    const wsUrl = `ws://127.0.0.1:${port}/ws?room=${room.roomId}`;
    const wsHost = await connectWs(wsUrl);
    wsHost.send(JSON.stringify({ type: 'join', roomId: room.roomId, name: 'HostOne', isLocalHost: true }));
    const wh = await wsHost.nextMessage((m) => m.type === 'welcome');
    assert.equal(wh.isHost, true);

    const wsGuest = await connectWs(wsUrl);
    wsGuest.send(JSON.stringify({ type: 'join', roomId: room.roomId, name: 'GuestTwo' }));
    const wg = await wsGuest.nextMessage((m) => m.type === 'welcome');
    assert.equal(wg.isHost, false);

    // Guest enables mic, cam, and screenSharing
    wsGuest.send(JSON.stringify({ type: 'peer-state', state: { micOn: true, camOn: true, screenSharing: true } }));
    await wsHost.nextMessage((m) => m.type === 'peer-state' && m.peerId === wg.peerId && m.state.micOn === true);

    // Host mutes all guests
    wsHost.send(JSON.stringify({ type: 'host-action', action: 'mute-all', targetPeerId: '*' }));
    const muteCmd = await wsGuest.nextMessage((m) => m.type === 'host-command' && m.command === 'mute-mic');
    assert.equal(muteCmd.by, 'HostOne');
    const mutedState = await wsHost.nextMessage((m) => m.type === 'peer-state' && m.peerId === wg.peerId && m.state.micOn === false);
    assert.equal(mutedState.state.micOn, false);

    // Host forces guest camera off
    wsHost.send(JSON.stringify({ type: 'host-action', action: 'force-cam-off', targetPeerId: wg.peerId }));
    const camCmd = await wsGuest.nextMessage((m) => m.type === 'host-command' && m.command === 'cam-off');
    assert.equal(camCmd.by, 'HostOne');

    // Host clears stage
    wsHost.send(JSON.stringify({ type: 'host-action', action: 'clear-stage', targetPeerId: '*' }));
    const stopCmd = await wsGuest.nextMessage((m) => m.type === 'host-command' && m.command === 'stop-share');
    assert.equal(stopCmd.by, 'HostOne');
    const clearedSync = await wsGuest.nextMessage((m) => m.type === 'sync-state' && m.action === 'clear-stage');
    assert.equal(clearedSync.syncState.mode, 'idle');

    // Host locks room entry
    wsHost.send(JSON.stringify({ type: 'host-action', action: 'toggle-entry-lock', targetPeerId: '*', value: true }));
    const lockSync = await wsGuest.nextMessage((m) => m.type === 'sync-state' && m.syncState.entryLocked === true);
    assert.equal(lockSync.syncState.entryLocked, true);

    const wsBlocked = await connectWs(wsUrl);
    wsBlocked.send(JSON.stringify({ type: 'join', roomId: room.roomId, name: 'LateGuest' }));
    const joinErr = await wsBlocked.nextMessage((m) => m.type === 'join-error');
    assert.match(joinErr.error, /locked by the host/i);
    wsBlocked.close();

    // Host transfers Host role to GuestTwo
    wsHost.send(JSON.stringify({ type: 'host-action', action: 'make-host', targetPeerId: wg.peerId }));
    const promoted = await wsGuest.nextMessage((m) => m.type === 'host-changed');
    assert.equal(promoted.hostPeerId, wg.peerId);

    wsHost.close();
    wsGuest.close();
  } finally {
    await server.stop();
  }
});
