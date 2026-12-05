(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const exported = factory();
    root.WatchTogetherClient = exported.WatchTogetherClient;
    root.WatchTogetherHelpers = exported.Helpers;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  const CALL_QUALITY_PRESETS = {
    low: {
      label: 'Data Saver (240p · 15fps)',
      width: 426,
      height: 240,
      frameRate: 15,
      maxVideoBitrate: 250_000,
      maxAudioBitrate: 32_000,
    },
    sd: {
      label: 'Balanced (360p · 24fps)',
      width: 640,
      height: 360,
      frameRate: 24,
      maxVideoBitrate: 650_000,
      maxAudioBitrate: 48_000,
    },
    hd: {
      label: 'HD (720p · 30fps)',
      width: 1280,
      height: 720,
      frameRate: 30,
      maxVideoBitrate: 1_500_000,
      maxAudioBitrate: 64_000,
    },
    fhd: {
      label: 'Full HD (1080p · 30fps)',
      width: 1920,
      height: 1080,
      frameRate: 30,
      maxVideoBitrate: 3_000_000,
      maxAudioBitrate: 96_000,
    },
  };

  const STREAM_QUALITY_PRESETS = {
    low: {
      label: 'Smooth Saver (480p · 24fps)',
      width: 854,
      height: 480,
      frameRate: 24,
      maxVideoBitrate: 1_200_000,
      maxAudioBitrate: 64_000,
    },
    hd: {
      label: 'Standard HD (720p · 30fps)',
      width: 1280,
      height: 720,
      frameRate: 30,
      maxVideoBitrate: 2_800_000,
      maxAudioBitrate: 128_000,
    },
    hd60: {
      label: 'Cinema HD (720p · 60fps)',
      width: 1280,
      height: 720,
      frameRate: 60,
      maxVideoBitrate: 4_500_000,
      maxAudioBitrate: 128_000,
    },
    fhd: {
      label: 'Full HD (1080p · 30fps)',
      width: 1920,
      height: 1080,
      frameRate: 30,
      maxVideoBitrate: 6_000_000,
      maxAudioBitrate: 160_000,
    },
    fhd60: {
      label: 'Ultra Cinema (1080p · 60fps)',
      width: 1920,
      height: 1080,
      frameRate: 60,
      maxVideoBitrate: 10_000_000,
      maxAudioBitrate: 256_000,
    },
    source: {
      label: 'Original / Cinema Max (Up to 4K · 25 Mbps)',
      width: 3840,
      height: 2160,
      frameRate: 60,
      maxVideoBitrate: 25_000_000,
      maxAudioBitrate: 256_000,
    },
  };

  class MiniEmitter {
    constructor() {
      this._listeners = new Map();
    }
    on(event, fn) {
      if (!this._listeners.has(event)) this._listeners.set(event, new Set());
      this._listeners.get(event).add(fn);
      return () => this.off(event, fn);
    }
    off(event, fn) {
      const set = this._listeners.get(event);
      if (set) set.delete(fn);
    }
    emit(event, payload) {
      const set = this._listeners.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try {
          fn(payload);
        } catch (err) {
          console.error(`Listener error on "${event}":`, err);
        }
      }
    }
  }

  function formatTimecode(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function parseInviteString(rawInput, defaultPort = 48900) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) return null;

    let candidate = trimmed;
    let hashRoom = '';
    const hashIdx = candidate.indexOf('#');
    if (hashIdx !== -1) {
      hashRoom = candidate.slice(hashIdx + 1).trim();
      candidate = candidate.slice(0, hashIdx);
    }

    if (!/^[a-z]+:\/\//i.test(candidate)) {
      candidate = `http://${candidate}`;
    }

    try {
      const url = new URL(candidate);
      const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '' : String(defaultPort));
      const hostWithPort = port && !url.host.includes(':') ? `${url.hostname}:${port}` : url.host;
      const isSecure = url.protocol === 'https:' || url.protocol === 'wss:';
      const httpProto = isSecure ? 'https:' : 'http:';
      const wsProto = isSecure ? 'wss:' : 'ws:';

      const roomId = (url.searchParams.get('room') || hashRoom || '').trim().toUpperCase();

      return {
        httpBase: `${httpProto}//${hostWithPort}`,
        wsUrl: `${wsProto}//${hostWithPort}/ws${roomId ? `?room=${encodeURIComponent(roomId)}` : ''}`,
        roomId,
      };
    } catch {
      return null;
    }
  }

  function encodeDirectToken(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return 'WT1:' + btoa(bin);
  }

  function decodeDirectToken(token) {
    const clean = String(token || '').trim();
    if (!clean.startsWith('WT1:')) {
      throw new Error('Invalid Direct P2P code format (expected WT1:...).');
    }
    const bin = atob(clean.slice(4));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json);
  }

  function waitForIceGathering(pc, timeoutMs = 2500) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }, timeoutMs);
      function onState() {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(timer);
          pc.removeEventListener('icegatheringstatechange', onState);
          resolve();
        }
      }
      pc.addEventListener('icegatheringstatechange', onState);
    });
  }

  function createSpeechActivityDetector({
    minSpeechLevel = 16,
    noiseMargin = 10,
    snrRatio = 1.45,
    rumbleRatio = 0.5,
    confirmFrames = 2,
    holdMs = 900,
  } = {}) {
    let noiseFloor = 0;
    let calibrated = false;
    let activeStreak = 0;
    let lastSpeechAt = 0;
    let speaking = false;

    return {
      reset() {
        noiseFloor = 0;
        calibrated = false;
        activeStreak = 0;
        lastSpeechAt = 0;
        speaking = false;
      },
      getNoiseFloor() {
        return noiseFloor;
      },
      evaluate(bins, { sampleRate = 48000, fftSize = 256, now = Date.now() } = {}) {
        if (!bins || bins.length === 0) {
          return { speaking: false, speechLevel: 0, noiseFloor, threshold: minSpeechLevel };
        }
        const safeRate = Number(sampleRate) > 0 ? Number(sampleRate) : 48000;
        const safeFft = Number(fftSize) > 0 ? Number(fftSize) : bins.length * 2;
        const binHz = safeRate / safeFft;

        let lowSum = 0;
        let lowCount = 0;
        let speechSum = 0;
        let speechCount = 0;

        for (let i = 0; i < bins.length; i++) {
          const val = Number(bins[i]) || 0;
          const hz = (i + 0.5) * binHz;
          if (hz < 220) {
            lowSum += val;
            lowCount += 1;
          } else if (hz >= 300 && hz <= 3400) {
            speechSum += val;
            speechCount += 1;
          }
        }

        const lowAvg = lowCount > 0 ? lowSum / lowCount : 0;
        const speechAvg = speechCount > 0 ? speechSum / speechCount : 0;

        if (!calibrated) {
          noiseFloor = Math.min(42, speechAvg);
          calibrated = true;
        }

        const adaptiveThreshold = Math.max(minSpeechLevel, noiseFloor + noiseMargin, noiseFloor * snrRatio);
        const notLowRumble = speechAvg > lowAvg * rumbleRatio;
        const speechCandidate = speechAvg >= adaptiveThreshold && notLowRumble;

        if (speechCandidate) {
          activeStreak += 1;
          if (activeStreak >= confirmFrames) {
            lastSpeechAt = now;
            speaking = true;
          }
        } else {
          activeStreak = 0;
          // Track ambient room noise slowly when voice is absent (or steady low-frequency fan/AC hum dominates)
          const alpha = speechAvg < noiseFloor ? 0.16 : 0.06;
          noiseFloor = Math.min(55, noiseFloor * (1 - alpha) + speechAvg * alpha);
          if (speaking && now - lastSpeechAt > holdMs) {
            speaking = false;
          }
        }

        return {
          speaking,
          speechLevel: speechAvg,
          lowLevel: lowAvg,
          noiseFloor,
          threshold: adaptiveThreshold,
        };
      },
    };
  }

  function enhanceMusicOpusSdp(sdp, { stereo = true, maxBitrateBps = 256000, disableDtx = true } = {}) {
    if (!sdp || typeof sdp !== 'string') return sdp;
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);

    // Find Opus payload type (e.g. a=rtpmap:111 opus/48000/2)
    let opusPt = null;
    for (const line of lines) {
      const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
      if (m) {
        opusPt = m[1];
        break;
      }
    }
    if (!opusPt) return sdp;

    const fmtpPrefix = `a=fmtp:${opusPt} `;
    let foundFmtp = false;

    const updated = lines.map((line) => {
      if (!line.startsWith(fmtpPrefix)) return line;
      foundFmtp = true;
      const rawParams = line.slice(fmtpPrefix.length).split(';').map((p) => p.trim()).filter(Boolean);
      const map = new Map();
      for (const p of rawParams) {
        const eq = p.indexOf('=');
        if (eq !== -1) map.set(p.slice(0, eq).trim(), p.slice(eq + 1).trim());
      }
      if (stereo) {
        map.set('stereo', '1');
        map.set('sprop-stereo', '1');
      }
      map.set('maxaveragebitrate', String(maxBitrateBps));
      map.set('maxplaybackrate', '48000');
      map.set('useinbandfec', '1');
      if (disableDtx) {
        map.set('usedtx', '0');
      }
      const joined = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join(';');
      return `${fmtpPrefix}${joined}`;
    });

    if (!foundFmtp) {
      const rtpmapIdx = updated.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
      if (rtpmapIdx !== -1) {
        const extra = [
          stereo ? 'stereo=1;sprop-stereo=1' : '',
          `maxaveragebitrate=${maxBitrateBps}`,
          'maxplaybackrate=48000',
          'useinbandfec=1',
          disableDtx ? 'usedtx=0' : '',
        ]
          .filter(Boolean)
          .join(';');
        updated.splice(rtpmapIdx + 1, 0, `${fmtpPrefix}${extra}`);
      }
    }

    return updated.join(eol);
  }

  const AUDIO_MODE_PROFILES = {
    'music-safe': {
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      voiceIsolation: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
    },
    studio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      voiceIsolation: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
    },
    voice: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: { ideal: 1 },
      sampleRate: { ideal: 48000 },
    },
  };

  function buildMicAudioConstraints(mode = 'music-safe', deviceId = '') {
    const profile = AUDIO_MODE_PROFILES[mode] || AUDIO_MODE_PROFILES['music-safe'];
    const base = {
      echoCancellation: profile.echoCancellation,
      noiseSuppression: profile.noiseSuppression,
      autoGainControl: profile.autoGainControl,
      channelCount: { ...profile.channelCount },
      sampleRate: { ...profile.sampleRate },
    };
    if ('voiceIsolation' in profile) {
      base.voiceIsolation = profile.voiceIsolation;
    }
    if (deviceId) {
      base.deviceId = { ideal: deviceId };
    }
    return base;
  }

  function buildDisplayAudioConstraints(shareAudio = true) {
    if (!shareAudio) return false;
    return {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      voiceIsolation: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
    };
  }

  function isAudioOnlyStream(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return false;
    const audioTracks = stream.getAudioTracks ? stream.getAudioTracks().filter((t) => t.readyState !== 'ended') : [];
    const videoTracks = stream.getVideoTracks ? stream.getVideoTracks().filter((t) => t.readyState !== 'ended') : [];
    return audioTracks.length > 0 && videoTracks.length === 0;
  }

  function formatBitrate(kbps) {
    const val = Math.max(0, Number(kbps) || 0);
    if (val >= 1000) {
      return `${(val / 1000).toFixed(1)} Mbps`;
    }
    return `${Math.round(val)} kbps`;
  }

  function chooseAdaptiveQualityTier({
    avgRttMs = null,
    packetLossPct = 0,
    availableOutKbps = null,
    navigatorDownlinkMbps = null,
  } = {}) {
    const loss = Number(packetLossPct) || 0;
    const rtt = typeof avgRttMs === 'number' ? avgRttMs : null;
    const avail = typeof availableOutKbps === 'number' && availableOutKbps > 0 ? availableOutKbps : null;
    const downlink = typeof navigatorDownlinkMbps === 'number' && navigatorDownlinkMbps > 0 ? navigatorDownlinkMbps : null;

    if (loss >= 5 || (rtt !== null && rtt >= 180) || (avail !== null && avail < 800) || (downlink !== null && downlink < 2.2)) {
      return {
        tier: 'saver',
        label: 'Data Saver',
        callQuality: 'low',
        streamQuality: 'low',
      };
    }
    if (loss >= 2 || (rtt !== null && rtt >= 95) || (avail !== null && avail < 2500) || (downlink !== null && downlink < 5)) {
      return {
        tier: 'balanced',
        label: 'Balanced HD',
        callQuality: 'sd',
        streamQuality: 'hd',
      };
    }
    if ((rtt !== null && rtt <= 32 && loss < 0.8) && (avail === null || avail >= 6500) && (downlink === null || downlink >= 9.5)) {
      return {
        tier: 'ultra',
        label: 'Ultra Network',
        callQuality: 'hd',
        streamQuality: 'fhd60',
      };
    }
    return {
      tier: 'high',
      label: 'Full HD',
      callQuality: 'hd',
      streamQuality: 'fhd',
    };
  }

  async function applySenderQuality(sender, kind, preset, contentHint = null) {
    if (!sender || !preset || typeof sender.getParameters !== 'function') return;
    try {
      if (sender.track && contentHint && 'contentHint' in sender.track) {
        sender.track.contentHint = contentHint;
      }
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      if (kind === 'video') {
        params.encodings[0].maxBitrate = preset.maxVideoBitrate;
        params.encodings[0].maxFramerate = preset.frameRate;
        params.degradationPreference =
          contentHint === 'detail' || preset.maxVideoBitrate >= 10_000_000
            ? 'maintain-resolution'
            : 'balanced';
      } else if (kind === 'audio') {
        params.encodings[0].maxBitrate = preset.maxAudioBitrate;
      }
      await sender.setParameters(params);
    } catch {
      // Ignore unsupported parameter fields in older browsers
    }
  }

  class WatchTogetherClient extends MiniEmitter {
    constructor(options = {}) {
      super();
      this.iceServers = options.iceServers || DEFAULT_ICE_SERVERS;
      this.ws = null;
      this.mode = 'disconnected';
      this.peerId = null;
      this.token = null;
      this.httpBase = '';
      this.wsUrl = '';
      this.isHost = false;
      this.room = null;
      this.selfProfile = {
        name: 'Guest',
        color: '#6366f1',
        clientType: 'desktop',
      };
      this.selfState = {
        camOn: false,
        micOn: false,
        speaking: false,
        screenSharing: false,
      };
      this.callQualityKey = 'sd';
      this.streamQualityKey = 'hd';
      this.streamContentHint = 'motion';
      this.audioMusicMode = true;
      this.peers = new Map();
      this.rtcPeers = new Map();
      this.localCallStream = null;
      this.localStageStream = null;
      this.syncState = null;

      this.directPeerId = 'direct-peer';
      this.directChannel = null;
      this.wsPingMs = null;
      this._wsPingTimer = null;
    }

    getCallQualityPreset() {
      const base = CALL_QUALITY_PRESETS[this.callQualityKey] || CALL_QUALITY_PRESETS.sd;
      if (this.audioMusicMode) {
        return { ...base, maxAudioBitrate: Math.max(base.maxAudioBitrate, 256_000) };
      }
      return base;
    }

    getStreamQualityPreset() {
      const base = STREAM_QUALITY_PRESETS[this.streamQualityKey] || STREAM_QUALITY_PRESETS.hd;
      const minMusicBps = isAudioOnlyStream(this.localStageStream) ? 320_000 : 256_000;
      return { ...base, maxAudioBitrate: Math.max(base.maxAudioBitrate, minMusicBps) };
    }

    getOpusSdpOptions() {
      const stageAudioOnly = isAudioOnlyStream(this.localStageStream);
      const hasStageAudio = Boolean(
        this.localStageStream &&
        this.localStageStream.getAudioTracks().some((t) => t.readyState !== 'ended')
      );
      const musicActive = this.audioMusicMode || hasStageAudio;
      return {
        stereo: true,
        maxBitrateBps: stageAudioOnly ? 320000 : musicActive ? 256000 : this.getCallQualityPreset().maxAudioBitrate,
        disableDtx: musicActive,
      };
    }

    async setAudioMusicMode(enabled) {
      this.audioMusicMode = Boolean(enabled);
      const preset = this.getCallQualityPreset();
      for (const entry of this.rtcPeers.values()) {
        if (entry.callSenders.audio) await applySenderQuality(entry.callSenders.audio, 'audio', preset);
        if (entry.pc.signalingState === 'stable') {
          await this.runNegotiation(entry);
        }
      }
    }

    async setCallQuality(presetKey) {
      if (CALL_QUALITY_PRESETS[presetKey]) {
        this.callQualityKey = presetKey;
      }
      const preset = this.getCallQualityPreset();
      for (const entry of this.rtcPeers.values()) {
        if (entry.callSenders.video) await applySenderQuality(entry.callSenders.video, 'video', preset);
        if (entry.callSenders.audio) await applySenderQuality(entry.callSenders.audio, 'audio', preset);
      }
    }

    async setStreamQuality(presetKey, contentHint = null) {
      if (STREAM_QUALITY_PRESETS[presetKey]) {
        this.streamQualityKey = presetKey;
      }
      if (contentHint === 'motion' || contentHint === 'detail') {
        this.streamContentHint = contentHint;
      }
      const preset = this.getStreamQualityPreset();
      for (const entry of this.rtcPeers.values()) {
        if (entry.stageSenders.video) {
          await applySenderQuality(entry.stageSenders.video, 'video', preset, this.streamContentHint);
        }
        if (entry.stageSenders.audio) {
          await applySenderQuality(entry.stageSenders.audio, 'audio', preset);
        }
      }
    }

    getMediaUrl(version = 0) {
      if (!this.httpBase || !this.token) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/media/current?${roomQ}token=${encodeURIComponent(this.token)}&v=${version}`;
    }

    getSubtitleUrl(version = 0) {
      if (!this.httpBase || !this.token) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/media/subtitle?${roomQ}token=${encodeURIComponent(this.token)}&v=${version}`;
    }

    getMediaUploadUrl(fileName = 'movie.mp4') {
      if (!this.httpBase || !this.token) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/api/media/upload?${roomQ}token=${encodeURIComponent(this.token)}&name=${encodeURIComponent(fileName)}`;
    }

    getSubtitleUploadUrl(fileName = 'subtitles.srt') {
      if (!this.httpBase || !this.token) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/api/media/subtitle?${roomQ}token=${encodeURIComponent(this.token)}&name=${encodeURIComponent(fileName)}`;
    }

    getAttachmentUrl(attachmentId) {
      if (!this.httpBase || !this.token || !attachmentId) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/api/attachments/${encodeURIComponent(attachmentId)}?${roomQ}token=${encodeURIComponent(this.token)}`;
    }

    getSharedFileUploadUrl(fileName = 'file') {
      if (!this.httpBase || !this.token) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/api/files/upload?${roomQ}token=${encodeURIComponent(this.token)}&name=${encodeURIComponent(fileName)}`;
    }

    getSharedFileUrl(fileId) {
      if (!this.httpBase || !this.token || !fileId) return '';
      const roomQ = this.room?.roomId ? `room=${encodeURIComponent(this.room.roomId)}&` : '';
      return `${this.httpBase}/api/files/${encodeURIComponent(fileId)}?${roomQ}token=${encodeURIComponent(this.token)}`;
    }

    connectRoom({
      wsUrl,
      httpBase,
      roomId = '',
      roomName = '',
      name = 'Guest',
      color = '#0a84ff',
      avatar = '',
      passcode = '',
      clientType = 'desktop',
      isLocalHost = false,
      iceServers = null,
    }) {
      this.disconnect();
      if (Array.isArray(iceServers) && iceServers.length > 0) {
        this.iceServers = iceServers;
      }

      this.mode = 'server';
      this.wsUrl = wsUrl;
      this.httpBase = httpBase || '';
      this.selfProfile = { name, color, avatar, clientType };

      return new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(wsUrl);
        this.ws = ws;

        ws.addEventListener('open', () => {
          if (this._wsPingTimer) clearInterval(this._wsPingTimer);
          this.sendTransport({ type: 'ping', ts: Date.now() });
          this._wsPingTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              this.sendTransport({ type: 'ping', ts: Date.now() });
            }
          }, 2500);
          ws.send(
            JSON.stringify({
              type: 'join',
              roomId,
              roomName,
              name,
              color,
              avatar,
              passcode,
              clientType,
              isLocalHost,
              camOn: this.selfState.camOn,
              micOn: this.selfState.micOn,
            })
          );
        });

        ws.addEventListener('error', () => {
          if (!settled) {
            settled = true;
            reject(new Error('Could not connect to room server. Check IP/URL and firewall settings.'));
          }
        });

        ws.addEventListener('close', (ev) => {
          const reason = ev.reason || 'Disconnected from room';
          const wasConnected = settled;
          if (!settled) {
            settled = true;
            reject(new Error(reason));
          }
          if (this.ws === ws) {
            this.cleanupConnections();
            if (wasConnected) {
              this.emit('disconnected', { reason });
            }
          }
        });

        ws.addEventListener('message', (event) => {
          let msg;
          try {
            msg = JSON.parse(event.data);
          } catch {
            return;
          }

          if (msg.type === 'pong') {
            if (typeof msg.ts === 'number') {
              this.wsPingMs = Math.max(1, Date.now() - msg.ts);
            }
            return;
          }

          if (msg.type === 'join-error') {
            if (!settled) {
              settled = true;
              reject(new Error(msg.error || 'Failed to join room'));
            }
            return;
          }

          if (msg.type === 'welcome') {
            settled = true;
            this.peerId = msg.peerId;
            this.token = msg.token;
            this.isHost = Boolean(msg.isHost);
            this.room = msg.room;
            this.syncState = msg.syncState;
            this.peers.clear();
            for (const p of msg.peers || []) {
              this.peers.set(p.id, p);
              if (p.id !== this.peerId) {
                this.ensurePeerConnection(p.id);
              }
            }
            this.emit('joined', msg);
            resolve(msg);
            return;
          }

          this.handleServerMessage(msg);
        });
      });
    }

    handleServerMessage(msg) {
      switch (msg.type) {
        case 'peer-joined': {
          const peer = msg.peer;
          if (!peer) return;
          this.peers.set(peer.id, peer);
          this.emit('peers-changed', Array.from(this.peers.values()));
          this.emit('peer-joined', peer);
          if (peer.id !== this.peerId) {
            this.ensurePeerConnection(peer.id);
          }
          break;
        }
        case 'peer-left': {
          const peer = this.peers.get(msg.peerId);
          this.peers.delete(msg.peerId);
          this.closePeerConnection(msg.peerId);
          this.emit('peers-changed', Array.from(this.peers.values()));
          this.emit('peer-left', { peerId: msg.peerId, name: msg.name || peer?.name || 'Guest' });
          break;
        }
        case 'peer-state': {
          const peer = this.peers.get(msg.peerId);
          if (peer) {
            peer.state = msg.state;
            if (msg.name) peer.name = msg.name;
            const entry = this.rtcPeers.get(msg.peerId);
            if (entry) this.reclassifyRemoteStreams(entry);
            this.emit('peer-state', { peerId: msg.peerId, peer });
            this.emit('peers-changed', Array.from(this.peers.values()));
          }
          break;
        }
        case 'host-changed': {
          for (const p of this.peers.values()) {
            p.isHost = p.id === msg.hostPeerId;
          }
          this.isHost = this.peerId === msg.hostPeerId;
          this.emit('host-changed', { hostPeerId: msg.hostPeerId, isHost: this.isHost });
          this.emit('peers-changed', Array.from(this.peers.values()));
          break;
        }
        case 'rtc-signal': {
          this.handleRtcSignal(msg.fromPeerId, msg.signalType, msg.payload);
          break;
        }
        case 'sync-state': {
          this.syncState = msg.syncState;
          this.emit('sync-state', msg);
          break;
        }
        case 'sync-rejected': {
          this.syncState = msg.syncState;
          this.emit('sync-rejected', msg);
          break;
        }
        case 'chat-message': {
          this.emit('chat-message', msg.message);
          break;
        }
        case 'chat-reaction': {
          this.emit('chat-reaction', msg);
          break;
        }
        case 'chat-typing': {
          this.emit('chat-typing', msg);
          break;
        }
        case 'host-command': {
          this.emit('host-command', msg);
          break;
        }
        default:
          break;
      }
    }

    sendTransport(payload) {
      if (this.mode === 'server' && this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(payload));
        return true;
      }
      if (this.mode === 'direct-p2p' && this.directChannel && this.directChannel.readyState === 'open') {
        this.directChannel.send(JSON.stringify(payload));
        return true;
      }
      return false;
    }

    sendSignal(targetPeerId, signalType, payload) {
      if (this.mode === 'server') {
        this.sendTransport({
          type: 'rtc-signal',
          targetPeerId,
          signalType,
          payload,
        });
      } else if (this.mode === 'direct-p2p') {
        this.sendTransport({
          type: 'rtc-signal',
          fromPeerId: this.peerId,
          signalType,
          payload,
        });
      }
    }

    ensurePeerConnection(remotePeerId) {
      if (this.rtcPeers.has(remotePeerId)) {
        return this.rtcPeers.get(remotePeerId);
      }

      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      const polite = this.peerId ? this.peerId > remotePeerId : true;

      const entry = {
        remotePeerId,
        pc,
        polite,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        needsRenegotiation: false,
        pendingIceCandidates: [],
        callSenders: { audio: null, video: null },
        stageSenders: { streamId: null, audio: null, video: null },
        streamMeta: {
          callStreamId: null,
          stageStreamId: null,
          callTrackIds: [],
          stageTrackIds: [],
          callMids: [],
          stageMids: [],
        },
        remoteStreamsById: new Map(),
        _callStream: null,
        _stageStream: null,
        activeCallSig: '',
        activeStageSig: '',
        activeCallStreamId: null,
        activeStageStreamId: null,
        _lastNetSample: null,
      };
      this.rtcPeers.set(remotePeerId, entry);

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          this.sendSignal(remotePeerId, 'ice', event.candidate.toJSON());
        }
      };

      pc.onnegotiationneeded = () => {
        this.runNegotiation(entry);
      };

      pc.ontrack = (event) => {
        let stream = event.streams && event.streams[0];
        if (!stream) {
          stream = new MediaStream([event.track]);
        }
        entry.remoteStreamsById.set(stream.id, stream);

        event.track.addEventListener('ended', () => {
          this.reclassifyRemoteStreams(entry);
        });
        event.track.addEventListener('mute', () => {
          this.reclassifyRemoteStreams(entry);
        });
        event.track.addEventListener('unmute', () => {
          this.reclassifyRemoteStreams(entry);
        });
        stream.addEventListener('removetrack', () => {
          if (stream.getTracks().length === 0) {
            entry.remoteStreamsById.delete(stream.id);
          }
          this.reclassifyRemoteStreams(entry);
        });

        this.reclassifyRemoteStreams(entry);
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') {
          try {
            pc.restartIce();
          } catch {
            // ignore
          }
        }
        this.emit('rtc-connection-state', {
          peerId: remotePeerId,
          state: pc.connectionState,
        });
      };

      this.syncLocalTracksToPeer(entry).then(() => {
        if (!polite && pc.signalingState !== 'closed') {
          try {
            pc.createDataChannel('wt-control');
          } catch {
            // ignore
          }
        }
        this.sendStreamMeta(remotePeerId);
        if (entry.needsRenegotiation && pc.signalingState === 'stable') {
          this.runNegotiation(entry);
        }
      }).catch(() => {});

      return entry;
    }

    async runNegotiation(entry) {
      const { pc, remotePeerId } = entry;
      if (pc.signalingState === 'closed') return;
      if (entry.makingOffer || pc.signalingState !== 'stable') {
        entry.needsRenegotiation = true;
        return;
      }

      try {
        entry.makingOffer = true;
        entry.needsRenegotiation = false;
        this.sendStreamMeta(remotePeerId);
        const opusOpts = this.getOpusSdpOptions();
        try {
          const offer = await pc.createOffer();
          offer.sdp = enhanceMusicOpusSdp(offer.sdp, opusOpts);
          await pc.setLocalDescription(offer);
        } catch {
          await pc.setLocalDescription();
        }
        this.sendStreamMeta(remotePeerId);
        const desc = pc.localDescription.toJSON();
        desc.sdp = enhanceMusicOpusSdp(desc.sdp, opusOpts);
        this.sendSignal(remotePeerId, 'description', desc);
      } catch (err) {
        console.warn('Negotiation error:', err);
      } finally {
        entry.makingOffer = false;
        if (entry.needsRenegotiation && pc.signalingState === 'stable') {
          this.runNegotiation(entry);
        }
      }
    }

    getSenderMid(pc, sender) {
      if (!pc || !sender || typeof pc.getTransceivers !== 'function') return null;
      const tr = pc.getTransceivers().find((t) => t.sender === sender);
      return tr && tr.mid != null ? String(tr.mid) : null;
    }

    sendStreamMeta(remotePeerId) {
      const entry = this.rtcPeers.get(remotePeerId);
      const pc = entry?.pc;
      const callMids = [];
      const stageMids = [];
      if (entry && pc) {
        const ca = this.getSenderMid(pc, entry.callSenders?.audio);
        const cv = this.getSenderMid(pc, entry.callSenders?.video);
        const sa = this.getSenderMid(pc, entry.stageSenders?.audio);
        const sv = this.getSenderMid(pc, entry.stageSenders?.video);
        if (ca) callMids.push(ca);
        if (cv) callMids.push(cv);
        if (sa) stageMids.push(sa);
        if (sv) stageMids.push(sv);
      }
      this.sendSignal(remotePeerId, 'stream-meta', {
        callStreamId: this.localCallStream ? this.localCallStream.id : null,
        stageStreamId: this.localStageStream ? this.localStageStream.id : null,
        callTrackIds: this.localCallStream ? this.localCallStream.getTracks().map((t) => t.id) : [],
        stageTrackIds: this.localStageStream ? this.localStageStream.getTracks().map((t) => t.id) : [],
        callMids,
        stageMids,
      });
    }

    syncCompositeStream(existingStream, targetTracks) {
      if (targetTracks.length === 0) return null;
      const out = existingStream || new MediaStream();
      const targetIds = new Set(targetTracks.map((t) => t.id));
      for (const cur of out.getTracks()) {
        if (!targetIds.has(cur.id)) {
          out.removeTrack(cur);
        }
      }
      const curIds = new Set(out.getTracks().map((t) => t.id));
      for (const t of targetTracks) {
        if (!curIds.has(t.id)) {
          out.addTrack(t);
        }
      }
      return out;
    }

    reclassifyRemoteStreams(entry) {
      const { remotePeerId, streamMeta, remoteStreamsById, pc } = entry;

      const stageTrackSet = new Set(streamMeta.stageTrackIds || []);
      const callTrackSet = new Set(streamMeta.callTrackIds || []);
      const stageMidSet = new Set(streamMeta.stageMids || []);
      const callMidSet = new Set(streamMeta.callMids || []);
      const peer = this.peers.get(remotePeerId);

      // Collect live receiver tracks along with their WebRTC mid and owning stream IDs
      const trackRecords = new Map();
      const registerTrack = (track, streamId = null, mid = null) => {
        if (!track || track.readyState !== 'live') return;
        let rec = trackRecords.get(track.id);
        if (!rec) {
          rec = { track, streamIds: new Set(), mid: null };
          trackRecords.set(track.id, rec);
        }
        if (streamId) rec.streamIds.add(streamId);
        if (mid != null) rec.mid = String(mid);
      };

      if (pc && typeof pc.getTransceivers === 'function') {
        for (const tr of pc.getTransceivers()) {
          const track = tr.receiver?.track;
          if (!track || track.readyState !== 'live') continue;
          const trDir = tr.currentDirection || tr.direction || '';
          if (trDir === 'inactive' || trDir === 'sendonly') continue;
          registerTrack(track, null, tr.mid);
        }
      }

      for (const [id, stream] of remoteStreamsById.entries()) {
        for (const t of stream.getTracks()) {
          registerTrack(t, id, null);
        }
      }

      const stageTracks = [];
      const callTracks = [];
      const fallbackTracks = [];

      for (const rec of trackRecords.values()) {
        const { track, streamIds, mid } = rec;
        const isStage =
          (mid !== null && stageMidSet.has(mid)) ||
          stageTrackSet.has(track.id) ||
          (streamMeta.stageStreamId && streamIds.has(streamMeta.stageStreamId));
        if (isStage) {
          stageTracks.push(track);
          continue;
        }

        const isExplicitCall =
          (mid !== null && callMidSet.has(mid)) ||
          callTrackSet.has(track.id) ||
          (streamMeta.callStreamId && streamIds.has(streamMeta.callStreamId));
        if (isExplicitCall) {
          callTracks.push(track);
          continue;
        }

        fallbackTracks.push(rec);
      }

      // Any live non-stage track belongs to call unless peer is exclusively screen-sharing before metadata arrives
      for (const rec of fallbackTracks) {
        const onlySharing =
          stageTracks.length === 0 &&
          callTracks.length === 0 &&
          stageMidSet.size === 0 &&
          callMidSet.size === 0 &&
          peer?.state?.screenSharing &&
          !peer?.state?.camOn &&
          !peer?.state?.micOn;
        if (onlySharing) {
          stageTracks.push(rec.track);
        } else {
          callTracks.push(rec.track);
        }
      }

      const nextCall = this.syncCompositeStream(entry._callStream, callTracks);
      const nextStage = this.syncCompositeStream(entry._stageStream, stageTracks);
      entry._callStream = nextCall;
      entry._stageStream = nextStage;

      const buildSig = (arr) =>
        arr
          .map((t) => `${t.id}:${t.kind}:${t.muted ? 'm' : 'u'}`)
          .sort()
          .join('|');
      const callSig = buildSig(callTracks);
      const stageSig = buildSig(stageTracks);

      if (callSig !== entry.activeCallSig || (nextCall && !entry.activeCallStreamId)) {
        entry.activeCallSig = callSig;
        entry.activeCallStreamId = nextCall ? nextCall.id : null;
        this.emit('remote-call-stream', { peerId: remotePeerId, stream: nextCall });
      }
      if (stageSig !== entry.activeStageSig || (nextStage && !entry.activeStageStreamId)) {
        entry.activeStageSig = stageSig;
        entry.activeStageStreamId = nextStage ? nextStage.id : null;
        this.emit('remote-stage-stream', { peerId: remotePeerId, stream: nextStage });
      }
    }

    async handleRtcSignal(fromPeerId, signalType, payload) {
      const entry = this.ensurePeerConnection(fromPeerId);
      const { pc, polite } = entry;

      if (signalType === 'stream-meta') {
        entry.streamMeta = {
          callStreamId: null,
          stageStreamId: null,
          callTrackIds: [],
          stageTrackIds: [],
          callMids: [],
          stageMids: [],
          ...(payload || {}),
        };
        this.reclassifyRemoteStreams(entry);
        return;
      }

      if (signalType === 'ice') {
        if (!payload) return;
        if (!pc.remoteDescription) {
          entry.pendingIceCandidates.push(payload);
          return;
        }
        try {
          await pc.addIceCandidate(payload);
        } catch (err) {
          if (!entry.ignoreOffer) {
            console.warn('ICE add error:', err);
          }
        }
        return;
      }

      if (signalType === 'description' && payload) {
        try {
          const readyForOffer =
            !entry.makingOffer &&
            (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
          const offerCollision = payload.type === 'offer' && !readyForOffer;

          entry.ignoreOffer = !polite && offerCollision;
          if (entry.ignoreOffer) return;

          entry.isSettingRemoteAnswerPending = payload.type === 'answer';
          const opusOpts = this.getOpusSdpOptions();
          const enhancedRemote = {
            ...payload,
            sdp: enhanceMusicOpusSdp(payload.sdp, opusOpts),
          };
          await pc.setRemoteDescription(enhancedRemote);
          entry.isSettingRemoteAnswerPending = false;

          // Flush queued ICE candidates that arrived before SDP
          while (entry.pendingIceCandidates.length > 0) {
            const candidate = entry.pendingIceCandidates.shift();
            try {
              await pc.addIceCandidate(candidate);
            } catch {
              // ignore stale candidate
            }
          }

          if (payload.type === 'offer') {
            this.sendStreamMeta(fromPeerId);
            try {
              const answer = await pc.createAnswer();
              answer.sdp = enhanceMusicOpusSdp(answer.sdp, opusOpts);
              await pc.setLocalDescription(answer);
            } catch {
              await pc.setLocalDescription();
            }
            this.sendStreamMeta(fromPeerId);
            const desc = pc.localDescription.toJSON();
            desc.sdp = enhanceMusicOpusSdp(desc.sdp, opusOpts);
            this.sendSignal(fromPeerId, 'description', desc);
          }
          if (entry.needsRenegotiation && pc.signalingState === 'stable') {
            setTimeout(() => {
              if (pc.signalingState === 'stable') {
                this.runNegotiation(entry);
              }
            }, 0);
          }
        } catch (err) {
          entry.isSettingRemoteAnswerPending = false;
          console.warn('SDP description error:', err);
        }
      }
    }

    async syncLocalTracksToPeer(entry) {
      const { pc, callSenders, stageSenders } = entry;
      if (pc.signalingState === 'closed') return;

      const ensureSendDirection = (sender) => {
        if (!sender || typeof pc.getTransceivers !== 'function') return;
        const tr = pc.getTransceivers().find((t) => t.sender === sender);
        if (!tr) return;
        if (tr.direction === 'recvonly') tr.direction = 'sendrecv';
        else if (tr.direction === 'inactive') tr.direction = 'sendonly';
      };

      const syncCallRole = async (stream, senderPair, preset) => {
        const newAudio = stream ? stream.getAudioTracks()[0] || null : null;
        const newVideo = stream ? stream.getVideoTracks()[0] || null : null;

        if (senderPair.audio) {
          if (senderPair.audio.track !== newAudio) {
            try {
              await senderPair.audio.replaceTrack(newAudio);
            } catch {
              // ignore
            }
          }
          if (newAudio) {
            ensureSendDirection(senderPair.audio);
            await applySenderQuality(senderPair.audio, 'audio', preset);
          }
        } else if (newAudio) {
          try {
            senderPair.audio = pc.addTrack(newAudio, stream);
            await applySenderQuality(senderPair.audio, 'audio', preset);
            entry.needsRenegotiation = true;
          } catch (err) {
            console.warn('addTrack audio warning:', err);
          }
        }

        if (senderPair.video) {
          if (senderPair.video.track !== newVideo) {
            try {
              await senderPair.video.replaceTrack(newVideo);
            } catch {
              // ignore
            }
          }
          if (newVideo) {
            ensureSendDirection(senderPair.video);
            await applySenderQuality(senderPair.video, 'video', preset);
          }
        } else if (newVideo) {
          try {
            senderPair.video = pc.addTrack(newVideo, stream);
            await applySenderQuality(senderPair.video, 'video', preset);
            entry.needsRenegotiation = true;
          } catch (err) {
            console.warn('addTrack video warning:', err);
          }
        }
      };

      const syncStageRole = async (stream, senderPair, preset, contentHint = null) => {
        const nextStreamId = stream ? stream.id : null;
        const newAudio = stream ? stream.getAudioTracks()[0] || null : null;
        const newVideo = stream ? stream.getVideoTracks()[0] || null : null;

        if (senderPair.streamId && senderPair.streamId !== nextStreamId) {
          if (senderPair.audio) {
            try { pc.removeTrack(senderPair.audio); } catch {}
            senderPair.audio = null;
          }
          if (senderPair.video) {
            try { pc.removeTrack(senderPair.video); } catch {}
            senderPair.video = null;
          }
        }
        senderPair.streamId = nextStreamId;

        if (senderPair.audio && !newAudio) {
          try { pc.removeTrack(senderPair.audio); } catch {}
          senderPair.audio = null;
        } else if (senderPair.audio && newAudio) {
          if (senderPair.audio.track !== newAudio) {
            try { await senderPair.audio.replaceTrack(newAudio); } catch {}
          }
          await applySenderQuality(senderPair.audio, 'audio', preset);
        } else if (!senderPair.audio && newAudio) {
          try {
            senderPair.audio = pc.addTrack(newAudio, stream);
            await applySenderQuality(senderPair.audio, 'audio', preset);
          } catch (err) {
            console.warn('addTrack stage audio warning:', err);
          }
        }

        if (senderPair.video && !newVideo) {
          try { pc.removeTrack(senderPair.video); } catch {}
          senderPair.video = null;
        } else if (senderPair.video && newVideo) {
          if (senderPair.video.track !== newVideo) {
            try { await senderPair.video.replaceTrack(newVideo); } catch {}
          }
          await applySenderQuality(senderPair.video, 'video', preset, contentHint);
        } else if (!senderPair.video && newVideo) {
          try {
            senderPair.video = pc.addTrack(newVideo, stream);
            await applySenderQuality(senderPair.video, 'video', preset, contentHint);
          } catch (err) {
            console.warn('addTrack stage video warning:', err);
          }
        }
      };

      await syncCallRole(this.localCallStream, callSenders, this.getCallQualityPreset());
      await syncStageRole(this.localStageStream, stageSenders, this.getStreamQualityPreset(), this.streamContentHint);
    }

    async setLocalCallStream(stream) {
      this.localCallStream = stream || null;
      for (const [remotePeerId, entry] of this.rtcPeers.entries()) {
        await this.syncLocalTracksToPeer(entry);
        this.sendStreamMeta(remotePeerId);
        if (entry.needsRenegotiation && entry.pc.signalingState === 'stable') {
          await this.runNegotiation(entry);
        }
      }
    }

    async setLocalStageStream(stream) {
      this.localStageStream = stream || null;
      for (const [remotePeerId, entry] of this.rtcPeers.entries()) {
        await this.syncLocalTracksToPeer(entry);
        this.sendStreamMeta(remotePeerId);
        if (entry.needsRenegotiation && entry.pc.signalingState === 'stable') {
          await this.runNegotiation(entry);
        }
      }
    }

    async getConnectionStatsSummary() {
      const telemetry = await this.getNetworkTelemetry();
      return telemetry.peers;
    }

    async getNetworkTelemetry() {
      const now = Date.now();
      const peers = [];
      let totalOutKbps = 0;
      let totalInKbps = 0;
      let rttSum = 0;
      let rttCount = 0;
      let maxLossPct = 0;
      let minAvailOutKbps = null;

      for (const [peerId, entry] of this.rtcPeers.entries()) {
        const peer = this.peers.get(peerId);
        try {
          const stats = await entry.pc.getStats();
          let rttMs = null;
          let availOutBps = null;
          let outBytes = 0;
          let inBytes = 0;
          let packetsRecv = 0;
          let packetsLost = 0;
          let outRes = '';
          let outFps = 0;
          let inRes = '';

          stats.forEach((report) => {
            if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
              if (typeof report.currentRoundTripTime === 'number') {
                rttMs = Math.round(report.currentRoundTripTime * 1000);
              }
              if (typeof report.availableOutgoingBitrate === 'number' && Number.isFinite(report.availableOutgoingBitrate)) {
                availOutBps = report.availableOutgoingBitrate;
              }
            }
            if (report.type === 'outbound-rtp') {
              outBytes += Number(report.bytesSent) || 0;
              if (report.kind === 'video' && report.frameWidth) {
                outRes = `${report.frameWidth}x${report.frameHeight}`;
                outFps = Math.round(report.framesPerSecond || 0);
              }
            }
            if (report.type === 'inbound-rtp') {
              inBytes += Number(report.bytesReceived) || 0;
              packetsRecv += Number(report.packetsReceived) || 0;
              packetsLost += Math.max(0, Number(report.packetsLost) || 0);
              if (report.kind === 'video' && report.frameWidth) {
                inRes = `${report.frameWidth}x${report.frameHeight}`;
              }
            }
          });

          let outKbps = 0;
          let inKbps = 0;
          let lossPct = 0;
          if (entry._lastNetSample) {
            const elapsedSec = Math.max(0.25, (now - entry._lastNetSample.ts) / 1000);
            const dOut = Math.max(0, outBytes - entry._lastNetSample.outBytes);
            const dIn = Math.max(0, inBytes - entry._lastNetSample.inBytes);
            outKbps = Math.round((dOut * 8) / elapsedSec / 1000);
            inKbps = Math.round((dIn * 8) / elapsedSec / 1000);

            const dRecv = Math.max(0, packetsRecv - entry._lastNetSample.packetsRecv);
            const dLost = Math.max(0, packetsLost - entry._lastNetSample.packetsLost);
            if (dRecv + dLost > 0) {
              lossPct = Number(((dLost / (dRecv + dLost)) * 100).toFixed(1));
            }
          }
          entry._lastNetSample = { ts: now, outBytes, inBytes, packetsRecv, packetsLost };

          totalOutKbps += outKbps;
          totalInKbps += inKbps;
          if (rttMs !== null) {
            rttSum += rttMs;
            rttCount += 1;
          }
          if (lossPct > maxLossPct) maxLossPct = lossPct;
          if (availOutBps !== null) {
            const availKbps = Math.round(availOutBps / 1000);
            minAvailOutKbps = minAvailOutKbps === null ? availKbps : Math.min(minAvailOutKbps, availKbps);
          }

          peers.push({
            peerId,
            name: peer?.name || peerId,
            connectionState: entry.pc.connectionState,
            rttMs,
            outRes,
            outFps,
            outKbps,
            inRes,
            inKbps,
            lossPct,
            outVideoKbps: outKbps,
            inVideoKbps: inKbps,
          });
        } catch {
          // ignore
        }
      }

      return {
        peerCount: peers.length,
        totalOutKbps,
        totalInKbps,
        avgRttMs: rttCount > 0 ? Math.round(rttSum / rttCount) : this.wsPingMs,
        maxLossPct,
        availableOutKbps: minAvailOutKbps,
        wsPingMs: this.wsPingMs,
        peers,
      };
    }

    closePeerConnection(peerId) {
      const entry = this.rtcPeers.get(peerId);
      if (!entry) return;
      try {
        entry.pc.close();
      } catch {
        // ignore
      }
      this.rtcPeers.delete(peerId);
      this.emit('remote-call-stream', { peerId, stream: null });
      this.emit('remote-stage-stream', { peerId, stream: null });
    }

    // ---- Direct Serverless P2P Methods (No Server Required) ----
    async createDirectOffer({ name = 'Host', color = '#0a84ff', avatar = '', roomName = 'Direct Watch Room', iceServers = null }) {
      this.disconnect();
      if (Array.isArray(iceServers) && iceServers.length > 0) this.iceServers = iceServers;

      this.mode = 'direct-p2p';
      this.peerId = 'host';
      this.isHost = true;
      this.selfProfile = { name, color, avatar, clientType: 'desktop' };
      this.room = { roomId: 'DIRECT', roomName, hostName: name, requiresPasscode: false };
      this.syncState = {
        mode: 'idle',
        playing: false,
        currentTime: 0,
        playbackRate: 1,
        hostLock: false,
        updatedAt: Date.now(),
        seq: 0,
      };

      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      const dc = pc.createDataChannel('watchtogether-direct', { ordered: true });
      this.setupDirectChannel(dc);
      const entry = this.registerDirectPeerConnection(pc, true);
      await this.syncLocalTracksToPeer(entry);

      const offer = await pc.createOffer();
      offer.sdp = enhanceMusicOpusSdp(offer.sdp, this.getOpusSdpOptions());
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc, 2500);

      const directOffer = pc.localDescription.toJSON();
      directOffer.sdp = enhanceMusicOpusSdp(directOffer.sdp, this.getOpusSdpOptions());

      return encodeDirectToken({
        v: 1,
        kind: 'offer',
        name,
        color,
        avatar,
        roomName,
        callStreamId: this.localCallStream ? this.localCallStream.id : null,
        callTrackIds: this.localCallStream ? this.localCallStream.getTracks().map((t) => t.id) : [],
        sdp: directOffer,
      });
    }

    async acceptDirectOffer({ token, name = 'Friend', color = '#5e5ce6', avatar = '', iceServers = null }) {
      const data = decodeDirectToken(token);
      if (data.kind !== 'offer' || !data.sdp) {
        throw new Error('This code is not an invitation Offer code.');
      }

      this.disconnect();
      if (Array.isArray(iceServers) && iceServers.length > 0) this.iceServers = iceServers;

      this.mode = 'direct-p2p';
      this.peerId = 'guest';
      this.isHost = false;
      this.selfProfile = { name, color, avatar, clientType: 'desktop' };
      this.room = { roomId: 'DIRECT', roomName: data.roomName || 'Direct Watch Room', hostName: data.name || 'Host', requiresPasscode: false };
      this.syncState = { mode: 'idle', playing: false, currentTime: 0, playbackRate: 1, hostLock: false, updatedAt: Date.now(), seq: 0 };

      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      const entry = this.registerDirectPeerConnection(pc, false);
      entry.streamMeta = {
        callStreamId: data.callStreamId || null,
        stageStreamId: null,
        callTrackIds: data.callTrackIds || [],
        stageTrackIds: [],
      };

      pc.ondatachannel = (ev) => {
        this.setupDirectChannel(ev.channel);
      };

      await this.syncLocalTracksToPeer(entry);

      this.peers.set(this.peerId, {
        id: this.peerId,
        name,
        color,
        avatar,
        clientType: 'desktop',
        isHost: false,
        state: { ...this.selfState },
      });
      this.peers.set(this.directPeerId, {
        id: this.directPeerId,
        name: data.name || 'Host',
        color: data.color || '#0a84ff',
        avatar: data.avatar || '',
        clientType: 'desktop',
        isHost: true,
        state: { camOn: false, micOn: false, speaking: false, screenSharing: false },
      });

      const opusOpts = this.getOpusSdpOptions();
      await pc.setRemoteDescription({ ...data.sdp, sdp: enhanceMusicOpusSdp(data.sdp.sdp, opusOpts) });
      const answer = await pc.createAnswer();
      answer.sdp = enhanceMusicOpusSdp(answer.sdp, opusOpts);
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc, 2500);

      const directAnswer = pc.localDescription.toJSON();
      directAnswer.sdp = enhanceMusicOpusSdp(directAnswer.sdp, opusOpts);

      return encodeDirectToken({
        v: 1,
        kind: 'answer',
        name,
        color,
        avatar,
        callStreamId: this.localCallStream ? this.localCallStream.id : null,
        callTrackIds: this.localCallStream ? this.localCallStream.getTracks().map((t) => t.id) : [],
        sdp: directAnswer,
      });
    }

    async acceptDirectAnswer(token) {
      const data = decodeDirectToken(token);
      if (data.kind !== 'answer' || !data.sdp) {
        throw new Error('This code is not an Answer code.');
      }
      const entry = this.rtcPeers.get(this.directPeerId);
      if (!entry) {
        throw new Error('No pending direct invitation found.');
      }
      entry.streamMeta.callStreamId = data.callStreamId || null;
      entry.streamMeta.callTrackIds = data.callTrackIds || [];

      this.peers.set(this.peerId, {
        id: this.peerId,
        name: this.selfProfile.name,
        color: this.selfProfile.color,
        avatar: this.selfProfile.avatar || '',
        clientType: 'desktop',
        isHost: true,
        state: { ...this.selfState },
      });
      this.peers.set(this.directPeerId, {
        id: this.directPeerId,
        name: data.name || 'Friend',
        color: data.color || '#5e5ce6',
        avatar: data.avatar || '',
        clientType: 'desktop',
        isHost: false,
        state: { camOn: false, micOn: false, speaking: false, screenSharing: false },
      });

      const opusOpts = this.getOpusSdpOptions();
      await entry.pc.setRemoteDescription({ ...data.sdp, sdp: enhanceMusicOpusSdp(data.sdp.sdp, opusOpts) });
      return true;
    }

    registerDirectPeerConnection(pc, polite) {
      const entry = {
        remotePeerId: this.directPeerId,
        pc,
        polite,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        needsRenegotiation: false,
        pendingIceCandidates: [],
        callSenders: { audio: null, video: null },
        stageSenders: { streamId: null, audio: null, video: null },
        streamMeta: {
          callStreamId: null,
          stageStreamId: null,
          callTrackIds: [],
          stageTrackIds: [],
          callMids: [],
          stageMids: [],
        },
        remoteStreamsById: new Map(),
        _callStream: null,
        _stageStream: null,
        activeCallSig: '',
        activeStageSig: '',
        activeCallStreamId: null,
        activeStageStreamId: null,
        _lastNetSample: null,
      };
      this.rtcPeers.set(this.directPeerId, entry);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && this.directChannel && this.directChannel.readyState === 'open') {
          this.sendSignal(this.directPeerId, 'ice', ev.candidate.toJSON());
        }
      };
      pc.onnegotiationneeded = () => {
        if (!this.directChannel || this.directChannel.readyState !== 'open') return;
        this.runNegotiation(entry);
      };
      pc.ontrack = (event) => {
        const stream = (event.streams && event.streams[0]) || new MediaStream([event.track]);
        entry.remoteStreamsById.set(stream.id, stream);
        event.track.addEventListener('ended', () => this.reclassifyRemoteStreams(entry));
        event.track.addEventListener('mute', () => this.reclassifyRemoteStreams(entry));
        event.track.addEventListener('unmute', () => this.reclassifyRemoteStreams(entry));
        this.reclassifyRemoteStreams(entry);
      };
      return entry;
    }

    setupDirectChannel(dc) {
      this.directChannel = dc;
      dc.onopen = () => {
        this.sendTransport({
          type: 'direct-hello',
          peer: {
            id: this.peerId,
            name: this.selfProfile.name,
            color: this.selfProfile.color,
            isHost: this.isHost,
            state: this.selfState,
          },
        });
        this.sendStreamMeta(this.directPeerId);
        this.emit('joined', {
          peerId: this.peerId,
          isHost: this.isHost,
          room: this.room,
          peers: Array.from(this.peers.values()),
          syncState: this.syncState,
          chatHistory: [],
        });
      };

      dc.onclose = () => {
        if (this.mode === 'direct-p2p') {
          this.cleanupConnections();
          this.emit('disconnected', { reason: 'Direct P2P peer disconnected' });
        }
      };

      dc.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === 'direct-hello' && msg.peer) {
          this.peers.set(this.directPeerId, { ...msg.peer, id: this.directPeerId });
          this.emit('peers-changed', Array.from(this.peers.values()));
          return;
        }
        if (msg.type === 'rtc-signal') {
          this.handleRtcSignal(this.directPeerId, msg.signalType, msg.payload);
          return;
        }
        if (msg.type === 'sync-update') {
          this.syncState = { ...(this.syncState || {}), ...(msg.patch || {}), updatedAt: Date.now() };
          this.emit('sync-state', {
            action: msg.action || 'update',
            senderId: this.directPeerId,
            senderName: this.peers.get(this.directPeerId)?.name || 'Peer',
            syncState: { ...this.syncState, liveTime: this.syncState.currentTime || 0 },
          });
          return;
        }
        if (msg.type === 'peer-state') {
          const peer = this.peers.get(this.directPeerId);
          if (peer) {
            peer.state = { ...peer.state, ...(msg.state || {}) };
            this.emit('peer-state', { peerId: this.directPeerId, peer });
            this.emit('peers-changed', Array.from(this.peers.values()));
          }
          return;
        }
        if (msg.type === 'chat-message') {
          this.emit('chat-message', msg.message);
          return;
        }
        if (msg.type === 'chat-reaction') {
          this.emit('chat-reaction', msg);
          return;
        }
        if (msg.type === 'chat-typing') {
          this.emit('chat-typing', { ...msg, senderId: this.directPeerId });
        }
      };
    }

    // ---- Room Actions ----
    sendPeerState(partialState, nameOverride) {
      this.selfState = { ...this.selfState, ...partialState };
      if (nameOverride) this.selfProfile.name = nameOverride;
      const selfPeer = this.peers.get(this.peerId);
      if (selfPeer) {
        selfPeer.state = { ...this.selfState };
        if (nameOverride) selfPeer.name = nameOverride;
      }
      this.sendTransport({
        type: 'peer-state',
        state: this.selfState,
        name: nameOverride,
      });
    }

    sendSyncUpdate(action, patch) {
      if (this.mode === 'direct-p2p') {
        this.syncState = { ...(this.syncState || {}), ...patch, updatedAt: Date.now() };
      }
      this.sendTransport({
        type: 'sync-update',
        action,
        patch,
      });
    }

    sendChatMessage({ text = '', spoiler = false, movieTimestamp = null, replyTo = null, attachment = null, sharedFile = null }) {
      if (this.mode === 'direct-p2p') {
        const message = {
          id: Math.random().toString(36).slice(2, 10),
          senderId: this.peerId,
          senderName: this.selfProfile.name,
          senderColor: this.selfProfile.color,
          text,
          spoiler,
          movieTimestamp,
          replyTo,
          attachment,
          sharedFile,
          createdAt: Date.now(),
        };
        this.sendTransport({ type: 'chat-message', message });
        this.emit('chat-message', message);
        return;
      }

      this.sendTransport({
        type: 'chat-message',
        text,
        spoiler,
        movieTimestamp,
        replyTo,
        attachment,
        sharedFile,
      });
    }

    sendReaction(emoji) {
      if (this.mode === 'direct-p2p') {
        const payload = {
          type: 'chat-reaction',
          emoji,
          senderId: this.peerId,
          senderName: this.selfProfile.name,
          createdAt: Date.now(),
        };
        this.sendTransport(payload);
        this.emit('chat-reaction', payload);
        return;
      }
      this.sendTransport({ type: 'chat-reaction', emoji });
    }

    sendTyping(isTyping) {
      this.sendTransport({
        type: 'chat-typing',
        senderName: this.selfProfile.name,
        isTyping: Boolean(isTyping),
      });
    }

    sendHostAction(targetPeerId, action, extra = {}) {
      this.sendTransport({ type: 'host-action', targetPeerId, action, ...extra });
    }

    async uploadAttachment(file) {
      if (!file) return null;
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Failed to read image file'));
        reader.readAsDataURL(file);
      });

      if (this.mode === 'direct-p2p' || !this.httpBase) {
        return {
          id: 'inline',
          name: file.name || 'image.png',
          mimeType: file.type || 'image/png',
          inlineDataUrl: dataUrl,
        };
      }

      const res = await fetch(
        `${this.httpBase}/api/attachments?room=${encodeURIComponent(this.room?.roomId || '')}&token=${encodeURIComponent(this.token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name || 'image.png',
            mimeType: file.type || 'image/png',
            dataBase64: dataUrl,
          }),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Upload failed');
      }
      return res.json();
    }

    async uploadSharedFile(file, onProgress = null) {
      if (!file) return null;
      if (this.mode === 'direct-p2p' || !this.httpBase) {
        if (file.size > 4 * 1024 * 1024) {
          throw new Error('Direct P2P file sharing supports up to 4 MB. Host a room for up to 250 MB files.');
        }
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Failed to read file'));
          reader.readAsDataURL(file);
        });
        return {
          id: 'inline',
          name: file.name || 'shared-file',
          mimeType: file.type || 'application/octet-stream',
          size: file.size || 0,
          inlineDataUrl: dataUrl,
        };
      }

      const uploadUrl = this.getSharedFileUploadUrl(file.name || 'shared-file');
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', uploadUrl, true);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'shared-file'));
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && typeof onProgress === 'function') {
            onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
          }
        };
        xhr.onload = () => {
          let data = {};
          try {
            data = JSON.parse(xhr.responseText || '{}');
          } catch {
            // ignore parse error
          }
          if (xhr.status >= 200 && xhr.status < 300 && data.id) {
            resolve(data);
          } else {
            reject(new Error(data.error || `File upload failed (HTTP ${xhr.status})`));
          }
        };
        xhr.onerror = () => reject(new Error('Network error while uploading file'));
        xhr.send(file);
      });
    }

    cleanupConnections() {
      for (const peerId of Array.from(this.rtcPeers.keys())) {
        this.closePeerConnection(peerId);
      }
      if (this.directChannel) {
        try {
          this.directChannel.close();
        } catch {
          // ignore
        }
        this.directChannel = null;
      }
      if (this._wsPingTimer) {
        clearInterval(this._wsPingTimer);
        this._wsPingTimer = null;
      }
      this.wsPingMs = null;
      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
        this.ws = null;
      }
      this.peers.clear();
      this.mode = 'disconnected';
      this.peerId = null;
      this.token = null;
      this.isHost = false;
      this.room = null;
    }

    disconnect() {
      this.cleanupConnections();
    }
  }

  return {
    WatchTogetherClient,
    Helpers: {
      DEFAULT_ICE_SERVERS,
      CALL_QUALITY_PRESETS,
      STREAM_QUALITY_PRESETS,
      AUDIO_MODE_PROFILES,
      buildMicAudioConstraints,
      buildDisplayAudioConstraints,
      createSpeechActivityDetector,
      isAudioOnlyStream,
      formatBitrate,
      chooseAdaptiveQualityTier,
      enhanceMusicOpusSdp,
      formatTimecode,
      parseInviteString,
      encodeDirectToken,
      decodeDirectToken,
    },
  };
});
