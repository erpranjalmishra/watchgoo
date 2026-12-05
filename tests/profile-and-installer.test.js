const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ProfileStore,
  DEFAULT_PROFILE,
  sanitizeProfile,
  MAX_AVATAR_DATA_URL_CHARS,
} = require('../src/main/profileStore');
const { getDefaultInstallDir, getAppDataUserDir } = require('../src/main/windowsInstaller');
const { getBootstrapperSource } = require('../scripts/build-installer');
const { WatchTogetherClient, Helpers } = require('../src/shared/rtcRoomClient');

test('ProfileStore persists name, circular avatar data URL, color, and flags cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-profile-'));
  try {
    const store = new ProfileStore(tmpDir);
    assert.deepEqual(store.load(), DEFAULT_PROFILE);

    const validDataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(120);
    const saved = store.save({
      name: '  Pranjal Mishra  ',
      color: '#5e5ce6',
      avatarDataUrl: validDataUrl,
      onboarded: true,
      pinPromptDismissed: false,
    });

    assert.equal(saved.name, 'Pranjal Mishra');
    assert.equal(saved.color, '#5e5ce6');
    assert.equal(saved.avatarDataUrl, validDataUrl);
    assert.equal(saved.onboarded, true);
    assert.equal(saved.pinPromptDismissed, false);

    const reloaded = new ProfileStore(tmpDir).load();
    assert.equal(reloaded.name, 'Pranjal Mishra');
    assert.equal(reloaded.color, '#5e5ce6');
    assert.equal(reloaded.avatarDataUrl, validDataUrl);
    assert.equal(reloaded.onboarded, true);

    const updated = store.save({ pinPromptDismissed: true });
    assert.equal(updated.name, 'Pranjal Mishra');
    assert.equal(updated.avatarDataUrl, validDataUrl);
    assert.equal(updated.pinPromptDismissed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sanitizeProfile enforces limits, strips invalid avatars, and accepts legacy field aliases', () => {
  const aliased = sanitizeProfile({
    displayName: 'A very long display name exceeding twenty eight characters',
    avatarColor: '#30d158',
    avatarDataUrl: 'javascript:alert(1)',
    onboarded: 1,
  });
  assert.equal(aliased.name.length, 28);
  assert.equal(aliased.color, '#30d158');
  assert.equal(aliased.avatarDataUrl, '');
  assert.equal(aliased.onboarded, true);

  const oversized = sanitizeProfile({
    name: 'Tester',
    avatarDataUrl: 'data:image/png;base64,' + 'B'.repeat(MAX_AVATAR_DATA_URL_CHARS + 100),
  });
  assert.equal(oversized.avatarDataUrl, '');
});

test('windowsInstaller paths and installer UI assets follow repo standards', () => {
  const defaultDir = getDefaultInstallDir();
  assert.ok(defaultDir.endsWith(path.join('Programs', 'WatchTogether')));
  assert.ok(getAppDataUserDir().endsWith('WatchTogether'));

  const csSource = getBootstrapperSource();
  assert.match(csSource, /WTSETUP1/);
  assert.match(csSource, /--installer --source=/);
  assert.match(csSource, /OffsetSubStream/);

  const emojiRx = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/u;
  const installerFiles = [
    path.resolve(__dirname, '../src/installer/index.html'),
    path.resolve(__dirname, '../src/installer/styles.css'),
    path.resolve(__dirname, '../src/installer/app.js'),
  ];
  for (const file of installerFiles) {
    assert.ok(fs.existsSync(file), `Missing ${file}`);
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(emojiRx.test(content), false, `Found Unicode emoji in ${path.basename(file)}`);
  }
});

test('PC Audio Only helpers and client music bitrate presets boost stereo Opus cleanly', () => {
  const audioOnlyMock = {
    getTracks: () => [{ kind: 'audio', readyState: 'live' }],
    getAudioTracks: () => [{ kind: 'audio', readyState: 'live' }],
    getVideoTracks: () => [],
  };
  const screenWithAudioMock = {
    getTracks: () => [
      { kind: 'video', readyState: 'live' },
      { kind: 'audio', readyState: 'live' },
    ],
    getAudioTracks: () => [{ kind: 'audio', readyState: 'live' }],
    getVideoTracks: () => [{ kind: 'video', readyState: 'live' }],
  };

  assert.equal(Helpers.isAudioOnlyStream(audioOnlyMock), true);
  assert.equal(Helpers.isAudioOnlyStream(screenWithAudioMock), false);
  assert.equal(Helpers.isAudioOnlyStream(null), false);

  const client = new WatchTogetherClient();
  client.localStageStream = audioOnlyMock;
  const preset = client.getStreamQualityPreset();
  const sdpOpts = client.getOpusSdpOptions();
  assert.equal(preset.maxAudioBitrate, 320000);
  assert.equal(sdpOpts.maxBitrateBps, 320000);
  assert.equal(sdpOpts.stereo, true);
  assert.equal(sdpOpts.disableDtx, true);
});

test('Adaptive quality chooses network-appropriate presets, formatBitrate formats cleanly, and welcome has no horizon line', () => {
  assert.equal(Helpers.formatBitrate(512), '512 kbps');
  assert.equal(Helpers.formatBitrate(2450), '2.5 Mbps');

  const ultra = Helpers.chooseAdaptiveQualityTier({
    avgRttMs: 14,
    packetLossPct: 0,
    availableOutKbps: 12000,
    navigatorDownlinkMbps: 25,
  });
  assert.equal(ultra.callQuality, 'hd');
  assert.equal(ultra.streamQuality, 'fhd60');

  const poor = Helpers.chooseAdaptiveQualityTier({
    avgRttMs: 240,
    packetLossPct: 6.5,
    availableOutKbps: 500,
    navigatorDownlinkMbps: 1.5,
  });
  assert.equal(poor.callQuality, 'low');
  assert.equal(poor.streamQuality, 'low');

  const rendererHtml = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
  const rendererCss = fs.readFileSync(path.resolve(__dirname, '../src/renderer/styles.css'), 'utf8');
  assert.equal(rendererHtml.includes('welcome-horizon'), false);
  assert.equal(rendererCss.includes('welcome-horizon'), false);
  assert.equal(rendererHtml.includes('&#10084;'), false);
  assert.equal(rendererHtml.includes('iMessage'), false);

  const idMatches = [...rendererHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const seenIds = new Set();
  const duplicateIds = [];
  for (const id of idMatches) {
    if (seenIds.has(id)) duplicateIds.push(id);
    seenIds.add(id);
  }
  assert.deepEqual(duplicateIds, [], `Duplicate HTML IDs found: ${duplicateIds.join(', ')}`);
});

test('RoomServer preserves uploaded mediaVersion and file metadata across audio-share and local-file switches', async () => {
  const WebSocket = require('ws');
  const { RoomServer } = require('../src/main/roomServer');
  const srv = new RoomServer();
  const tmpFile = path.join(os.tmpdir(), `wt-switch-${Date.now()}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.from('00000018667479706d703432', 'hex'));

  let ws;
  try {
    const started = await srv.start({ port: 0, roomName: 'Resume Test', hostName: 'Host' });
    srv.setLocalMedia({ videoPath: tmpFile });
    const urlBase = `http://127.0.0.1:${started.port}`;

    ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws?room=${started.room.roomId}`);
    await new Promise((res) => ws.once('open', res));

    const messages = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    ws.send(JSON.stringify({ type: 'join', name: 'Host', isHostIntent: true }));
    await new Promise((r) => setTimeout(r, 80));

    ws.send(JSON.stringify({
      type: 'sync-update',
      action: 'load-movie',
      patch: {
        mode: 'local-file',
        fileName: 'concert.mp4',
        fileSize: 12,
        mediaVersion: srv.localMedia.mediaVersion,
        currentTime: 35,
      },
    }));
    await new Promise((r) => setTimeout(r, 50));

    ws.send(JSON.stringify({
      type: 'sync-update',
      action: 'audio-share',
      patch: { mode: 'audio-share', audioOnly: true, title: 'PC Music' },
    }));
    await new Promise((r) => setTimeout(r, 50));

    const audioMsg = messages.filter((m) => m.type === 'sync-state').pop();
    assert.equal(audioMsg.syncState.mode, 'audio-share');
    assert.equal(audioMsg.syncState.audioOnly, true);
    assert.equal(audioMsg.syncState.fileName, 'concert.mp4');
    assert.equal(audioMsg.syncState.mediaVersion, srv.localMedia.mediaVersion);

    ws.send(JSON.stringify({
      type: 'sync-update',
      action: 'resume-movie',
      patch: { mode: 'local-file', currentTime: 35, playing: true },
    }));
    await new Promise((r) => setTimeout(r, 50));

    const resumeMsg = messages.filter((m) => m.type === 'sync-state').pop();
    assert.equal(resumeMsg.syncState.mode, 'local-file');
    assert.equal(resumeMsg.syncState.fileName, 'concert.mp4');
    assert.equal(resumeMsg.syncState.audioOnly, false);

    const headRes = await fetch(`${urlBase}/media/current?token=${started.room ? messages[0].token : ''}&v=${srv.localMedia.mediaVersion}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);

    // Verify WS ping/pong latency probe and RoomServer HTTP traffic counter
    const pongPromise = new Promise((res) => {
      const handler = (d) => {
        const parsed = JSON.parse(d.toString());
        if (parsed.type === 'pong') {
          ws.off('message', handler);
          res(parsed);
        }
      };
      ws.on('message', handler);
    });
    const pingTs = Date.now();
    ws.send(JSON.stringify({ type: 'ping', ts: pingTs }));
    const pong = await pongPromise;
    assert.equal(pong.ts, pingTs);

    await fetch(`${urlBase}/api/room?room=${started.room.roomId}`);
    const traffic = srv.getTrafficStats();
    assert.ok(traffic.totalBytesOut > 0, 'Expected non-zero HTTP server bytes out');

    // Verify ProfileStore.reset() clears persisted profile cleanly
    const tmpProf = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-reset-'));
    try {
      const ps = new ProfileStore(tmpProf);
      ps.save({ name: 'ResetMe', onboarded: true });
      const resetState = ps.reset();
      assert.equal(resetState.name, DEFAULT_PROFILE.name);
      assert.equal(resetState.onboarded, false);
    } finally {
      fs.rmSync(tmpProf, { recursive: true, force: true });
    }
  } finally {
    if (ws) ws.close();
    await srv.stop();
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});
