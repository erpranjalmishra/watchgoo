const test = require('node:test');
const assert = require('node:assert/strict');

const { srtToVtt } = require('../src/main/subtitles');
const { classifyAdapter, getNetworkAdapters, getPreferredLanIp } = require('../src/main/networkInfo');
const { LanDiscovery } = require('../src/main/lanDiscovery');
const { extractTryCloudflareUrl, TunnelHelper } = require('../src/main/tunnelHelper');
const { Helpers } = require('../src/shared/rtcRoomClient');

test('srtToVtt converts SubRip timestamps and strips BOM cleanly', () => {
  const srt = '\uFEFF1\r\n00:01:02,340 --> 00:01:05,789\r\nLine 1\r\nLine 2\r\n\r\n2\r\n00:02:00,000 --> 00:02:02,500\r\nDone\r\n';
  const vtt = srtToVtt(srt);
  assert.match(vtt, /^WEBVTT\n\n/);
  assert.match(vtt, /00:01:02\.340 --> 00:01:05\.789\nLine 1\nLine 2/);
  assert.match(vtt, /00:02:00\.000 --> 00:02:02\.500\nDone/);

  const alreadyVtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi';
  assert.equal(srtToVtt(alreadyVtt), `${alreadyVtt}\n`);
});

test('networkInfo classifies virtual vs physical vs overlay VPN adapters', () => {
  assert.equal(classifyAdapter('Wi-Fi'), 'wifi');
  assert.equal(classifyAdapter('Ethernet 2'), 'ethernet');
  assert.equal(classifyAdapter('vEthernet (WSL)'), 'virtual');
  assert.equal(classifyAdapter('Tailscale'), 'vpn-mesh');

  const ip = getPreferredLanIp();
  assert.equal(typeof ip, 'string');
  assert.ok(ip.length > 0);
  assert.ok(Array.isArray(getNetworkAdapters()));
});

test('parseInviteString handles HTTP, HTTPS, WS, WSS, bare IP, and room codes', () => {
  const p1 = Helpers.parseInviteString('http://192.168.1.50:48900/?room=AB12CD');
  assert.equal(p1.httpBase, 'http://192.168.1.50:48900');
  assert.equal(p1.wsUrl, 'ws://192.168.1.50:48900/ws?room=AB12CD');
  assert.equal(p1.roomId, 'AB12CD');

  const p2 = Helpers.parseInviteString('https://watch.trycloudflare.com/?room=XYZ999');
  assert.equal(p2.httpBase, 'https://watch.trycloudflare.com');
  assert.equal(p2.wsUrl, 'wss://watch.trycloudflare.com/ws?room=XYZ999');
  assert.equal(p2.roomId, 'XYZ999');

  const p3 = Helpers.parseInviteString('10.0.0.15#NIGHT1');
  assert.equal(p3.httpBase, 'http://10.0.0.15:48900');
  assert.equal(p3.wsUrl, 'ws://10.0.0.15:48900/ws?room=NIGHT1');
  assert.equal(p3.roomId, 'NIGHT1');
});

test('formatTimecode and direct P2P token encoding round-trip cleanly', () => {
  assert.equal(Helpers.formatTimecode(65), '01:05');
  assert.equal(Helpers.formatTimecode(3665), '1:01:05');

  const payload = { v: 1, kind: 'offer', name: 'Alex 🍿', sdp: { type: 'offer', sdp: 'v=0...' } };
  const token = Helpers.encodeDirectToken(payload);
  assert.ok(token.startsWith('WT1:'));
  const decoded = Helpers.decodeDirectToken(token);
  assert.deepEqual(decoded, payload);
});

test('LanDiscovery announces and discovers hosted room over UDP loopback', async () => {
  const hostDisc = new LanDiscovery();
  const guestDisc = new LanDiscovery();
  hostDisc.start();
  guestDisc.start();

  try {
    const foundPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LAN discovery timeout')), 3500);
      guestDisc.on('rooms-updated', (rooms) => {
        const match = rooms.find((r) => r.roomId === 'LAN99');
        if (match) {
          clearTimeout(timer);
          resolve(match);
        }
      });
    });

    hostDisc.setHostedRoomProvider(() => ({
      roomId: 'LAN99',
      roomName: 'Living Room Cinema',
      hostName: 'Alex',
      port: 48912,
      requiresPasscode: false,
      participantCount: 1,
    }));
    hostDisc.sendAnnouncement('127.0.0.1');

    const discovered = await foundPromise;
    assert.equal(discovered.roomName, 'Living Room Cinema');
    assert.equal(discovered.port, 48912);
  } finally {
    hostDisc.stop();
    guestDisc.stop();
  }
});

test('extractTryCloudflareUrl parses Cloudflare Quick Tunnel URLs cleanly', () => {
  const log = '2026-12-05 INF |  https://cinema-river-moon.trycloudflare.com  |';
  assert.equal(extractTryCloudflareUrl(log), 'https://cinema-river-moon.trycloudflare.com');
  assert.equal(extractTryCloudflareUrl('no url here'), null);

  const helper = new TunnelHelper({ binDir: 'C:\\nonexistent-bin' });
  assert.match(helper.getBundledBinaryPath(), /cloudflared/);
});

test('Call and Stream quality presets expose expected bitrates and resolutions', () => {
  assert.ok(Helpers.CALL_QUALITY_PRESETS.low.maxVideoBitrate < Helpers.CALL_QUALITY_PRESETS.hd.maxVideoBitrate);
  assert.equal(Helpers.CALL_QUALITY_PRESETS.hd.height, 720);
  assert.equal(Helpers.STREAM_QUALITY_PRESETS.fhd60.frameRate, 60);
  assert.equal(Helpers.STREAM_QUALITY_PRESETS.fhd60.height, 1080);
  assert.equal(Helpers.STREAM_QUALITY_PRESETS.source.maxVideoBitrate, 25_000_000);

  const { WatchTogetherClient } = require('../src/shared/rtcRoomClient');
  const client = new WatchTogetherClient();
  client.httpBase = 'http://127.0.0.1:48900';
  client.token = 'tok123';
  client.room = { roomId: 'AB12CD' };
  assert.equal(
    client.getMediaUrl(3),
    'http://127.0.0.1:48900/media/current?room=AB12CD&token=tok123&v=3'
  );
  assert.equal(
    client.getMediaUploadUrl('my movie.mp4'),
    'http://127.0.0.1:48900/api/media/upload?room=AB12CD&token=tok123&name=my%20movie.mp4'
  );
});

test('enhanceMusicOpusSdp enables 48kHz stereo, 256kbps bitrate, and disables DTX gating', () => {
  const sampleSdp = [
    'v=0',
    'o=- 123 2 IN IP4 127.0.0.1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 103',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=rtpmap:103 ISAC/16000',
  ].join('\r\n');

  const enhanced = Helpers.enhanceMusicOpusSdp(sampleSdp);
  assert.match(enhanced, /a=fmtp:111 .*stereo=1/);
  assert.match(enhanced, /sprop-stereo=1/);
  assert.match(enhanced, /maxaveragebitrate=256000/);
  assert.match(enhanced, /maxplaybackrate=48000/);
  assert.match(enhanced, /useinbandfec=1/);
  assert.match(enhanced, /usedtx=0/);

  const noFmtpSdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
  ].join('\n');
  const injected = Helpers.enhanceMusicOpusSdp(noFmtpSdp);
  assert.match(injected, /a=fmtp:111 stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;useinbandfec=1;usedtx=0/);
});

test('Audio constraints disable noise suppression and AGC in music-safe, studio, and display capture modes', async () => {
  const musicSafe = Helpers.buildMicAudioConstraints('music-safe', 'usb-mic-1');
  assert.equal(musicSafe.echoCancellation, true);
  assert.equal(musicSafe.noiseSuppression, false);
  assert.equal(musicSafe.autoGainControl, false);
  assert.equal(musicSafe.voiceIsolation, false);
  assert.deepEqual(musicSafe.channelCount, { ideal: 2 });
  assert.deepEqual(musicSafe.sampleRate, { ideal: 48000 });
  assert.deepEqual(musicSafe.deviceId, { ideal: 'usb-mic-1' });

  const studio = Helpers.buildMicAudioConstraints('studio');
  assert.equal(studio.echoCancellation, false);
  assert.equal(studio.noiseSuppression, false);
  assert.equal(studio.autoGainControl, false);
  assert.equal(studio.voiceIsolation, false);

  const voice = Helpers.buildMicAudioConstraints('voice');
  assert.equal(voice.noiseSuppression, true);
  assert.equal(voice.autoGainControl, true);

  const displayAudio = Helpers.buildDisplayAudioConstraints(true);
  assert.equal(displayAudio.echoCancellation, false);
  assert.equal(displayAudio.noiseSuppression, false);
  assert.equal(displayAudio.autoGainControl, false);
  assert.equal(Helpers.buildDisplayAudioConstraints(false), false);

  const { WatchTogetherClient } = require('../src/shared/rtcRoomClient');
  const client = new WatchTogetherClient();
  assert.equal(client.getCallQualityPreset().maxAudioBitrate, 256000);
  await client.setAudioMusicMode(false);
  assert.equal(client.getCallQualityPreset().maxAudioBitrate, Helpers.CALL_QUALITY_PRESETS.sd.maxAudioBitrate);
});

test('WatchTogetherIcons renders vector SVGs safely and source UI files contain zero emojis', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const Icons = require('../src/shared/svgIcons');

  const micSvg = Icons.icon('mic', { size: 15 });
  assert.match(micSvg, /^<svg[^>]*viewBox="0 0 24 24"/);
  assert.match(micSvg, /width="15"/);

  const labelHtml = Icons.label('lock', '<Host>');
  assert.match(labelHtml, /^<svg/);
  assert.match(labelHtml, /&lt;Host&gt;/);

  assert.equal(Icons.resolveReactionKey('fire'), 'fire');
  assert.equal(Icons.resolveReactionKey(':popcorn:'), 'popcorn');
  assert.match(Icons.reaction('love', { size: 20 }), /wt-reaction-svg/);

  const emojiRx = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/u;
  const uiFiles = [
    path.resolve(__dirname, '../src/renderer/index.html'),
    path.resolve(__dirname, '../src/renderer/app.js'),
    path.resolve(__dirname, '../src/renderer/styles.css'),
    path.resolve(__dirname, '../src/web/index.html'),
    path.resolve(__dirname, '../src/web/app.js'),
    path.resolve(__dirname, '../src/web/styles.css'),
    path.resolve(__dirname, '../src/shared/svgIcons.js'),
  ];
  for (const file of uiFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(emojiRx.test(text), false, `Found Unicode emoji in ${path.basename(file)}`);
  }
});

test('createSpeechActivityDetector rejects steady background noise and low rumble, triggers on real speech', () => {
  const detector = Helpers.createSpeechActivityDetector();
  // 128 frequency bins at 48kHz / fftSize=256 (187.5 Hz per bin): bins 0..1 are <375 Hz, bins 2..17 are ~375..3200 Hz
  const fanHumBins = new Array(128).fill(8);
  fanHumBins[0] = 65;
  fanHumBins[1] = 48;

  // Sustained background fan/AC hum across 10 frames must never falsely trigger speaking
  let now = 1000;
  for (let f = 0; f < 10; f++) {
    now += 100;
    const res = detector.evaluate(fanHumBins, { sampleRate: 48000, fftSize: 256, now });
    assert.equal(res.speaking, false);
  }

  // Single transient click in speech band must be debounced (needs confirmFrames >= 2)
  const transientBins = [...fanHumBins];
  for (let b = 2; b <= 15; b++) transientBins[b] = 52;
  now += 100;
  assert.equal(detector.evaluate(transientBins, { sampleRate: 48000, fftSize: 256, now }).speaking, false);

  // Return to fan hum -> still false
  now += 100;
  assert.equal(detector.evaluate(fanHumBins, { sampleRate: 48000, fftSize: 256, now }).speaking, false);

  // Two consecutive frames of actual speech in 300-3400Hz band triggers speaking=true
  now += 100;
  assert.equal(detector.evaluate(transientBins, { sampleRate: 48000, fftSize: 256, now }).speaking, false);
  now += 100;
  assert.equal(detector.evaluate(transientBins, { sampleRate: 48000, fftSize: 256, now }).speaking, true);

  // Holds smoothly briefly, then releases cleanly after holdMs when silent again
  now += 1200;
  assert.equal(detector.evaluate(fanHumBins, { sampleRate: 48000, fftSize: 256, now }).speaking, false);
});
