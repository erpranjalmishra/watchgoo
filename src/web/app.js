(function () {
  const { WatchTogetherClient, WatchTogetherHelpers: Helpers, WatchTogetherIcons: Icons } = window;
  const { formatTimecode } = Helpers;
  const client = new WatchTogetherClient();

  const $ = (id) => document.getElementById(id);

  const state = {
    camOn: false,
    micOn: false,
    facingMode: 'user',
    localCallStream: null,
    localStageStream: null,
    remoteCallStreams: new Map(),
    remoteStageStreams: new Map(),
    speakingPeers: new Set(),
    peerAudioAnalysers: new Map(),
    audioCtx: null,
    spoiler: false,
    micMode: 'music-safe',
    mediaVolume: 1,
    autoDuck: false,
    duckLevel: 0.35,
    ducked: false,
    duckTimer: null,
    suppressVideoUntil: 0,
    suppressWebPlayOnce: false,
    suppressWebPauseOnce: false,
    programmaticSeekPending: false,
    autoplayBlockedPaused: false,
    httpsReady: false,
    lastMediaVersion: -1,
    pendingSync: null,
    savedMovie: null,
    hostLock: false,
    entryLocked: false,
    autoOptimizeQuality: true,
    lastAutoAdaptAt: 0,
    netTimer: null,
    manualLeave: false,
    lastJoinConfig: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    lastAndroidMediaReportAt: 0,
  };
  let callRebuildChain = Promise.resolve();

  function showToast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function getRoomIdFromQuery() {
    const u = new URL(location.href);
    return (u.searchParams.get('room') || '').toUpperCase();
  }

  function buildHttpsUpgradeUrl({ autoMic = false, autoCam = false } = {}) {
    const u = new URL(location.href);
    u.protocol = 'https:';
    const typedName = $('webNameInput')?.value?.trim();
    if (typedName) u.searchParams.set('name', typedName);
    if (autoMic) u.searchParams.set('wtMic', '1');
    else u.searchParams.delete('wtMic');
    if (autoCam) u.searchParams.set('wtCam', '1');
    else u.searchParams.delete('wtCam');
    return u.toString();
  }

  function updateHttpUpgradeBanner() {
    const card = $('webHttpCameraCard');
    if (!card) return;
    const insecure = !window.isSecureContext && (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function');
    if (!insecure) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    if (state.httpsReady) {
      $('webHttpCameraText').textContent = 'Wi-Fi HTTP links need a quick HTTPS upgrade in browsers to unlock Camera & Mic.';
      $('webHttpUpgradeBtn')?.classList.remove('hidden');
    } else {
      $('webHttpCameraText').textContent = 'Camera & Mic on plain HTTP LAN links require the WatchTogether Android/Desktop app or an HTTPS link.';
      $('webHttpUpgradeBtn')?.classList.add('hidden');
    }
  }

  async function loadRoomInfo() {
    const roomId = getRoomIdFromQuery();
    try {
      const res = await fetch(`/api/room${roomId ? `?room=${encodeURIComponent(roomId)}` : ''}`);
      if (res.ok) {
        const info = await res.json();
        $('webRoomTitle').textContent = info.roomName || 'WatchTogether Room';
        $('webRoomMeta').textContent = `Host: ${info.hostName} • Room ${info.roomId} • ${info.participantCount} in room`;
        if (info.requiresPasscode) {
          $('webPasscodeRow').classList.remove('hidden');
        }
        state.httpsReady = Boolean(info.httpsReady);
      }
    } catch {
      // ignore
    }
    if (!state.httpsReady) {
      try {
        const hRes = await fetch('/api/health');
        if (hRes.ok) {
          const h = await hRes.json();
          state.httpsReady = Boolean(h.httpsReady);
        }
      } catch {
        // ignore
      }
    }
    updateHttpUpgradeBanner();
  }

  function ensureWebAudioContext() {
    if (!state.audioCtx && (window.AudioContext || window.webkitAudioContext)) {
      const AC = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new AC();
    }
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function attachWebSpeakingAnalyser(peerId, stream, onReport) {
    detachWebSpeakingAnalyser(peerId);
    if (!stream || stream.getAudioTracks().length === 0) return;
    const ctx = ensureWebAudioContext();
    if (!ctx) return;

    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const vad = Helpers.createSpeechActivityDetector();
      const timer = setInterval(() => {
        analyser.getByteFrequencyData(data);
        const res = vad.evaluate(data, {
          sampleRate: ctx.sampleRate || 48000,
          fftSize: analyser.fftSize,
          now: Date.now(),
        });
        onReport(res);
      }, 110);
      state.peerAudioAnalysers.set(peerId, { source, analyser, timer, vad });
    } catch {
      // ignore
    }
  }

  function detachWebSpeakingAnalyser(peerId) {
    const existing = state.peerAudioAnalysers.get(peerId);
    if (!existing) return;
    clearInterval(existing.timer);
    try { existing.source.disconnect(); } catch {}
    state.peerAudioAnalysers.delete(peerId);
  }

  function applyWebMediaVolumes() {
    const factor = state.ducked ? (Number(state.duckLevel) || 0.35) : 1;
    const eff = Math.max(0, Math.min(1, (Number(state.mediaVolume) || 1) * factor));
    const localVid = $('webLocalPlayer');
    const streamVid = $('webStreamPlayer');
    if (localVid) localVid.volume = eff;
    if (streamVid) streamVid.volume = eff;
  }

  function updateWebAutoDucking() {
    const anyRemoteSpeaking = Array.from(state.speakingPeers).some((id) => id !== client.peerId);
    if (state.autoDuck && anyRemoteSpeaking) {
      if (!state.ducked) {
        state.ducked = true;
        applyWebMediaVolumes();
      }
      if (state.duckTimer) clearTimeout(state.duckTimer);
      state.duckTimer = setTimeout(() => {
        const stillSpeaking = Array.from(state.speakingPeers).some((id) => id !== client.peerId);
        if (!stillSpeaking || !state.autoDuck) {
          state.ducked = false;
          applyWebMediaVolumes();
        } else {
          updateWebAutoDucking();
        }
      }, 600);
    } else if ((!state.autoDuck || !anyRemoteSpeaking) && state.ducked) {
      if (state.duckTimer) clearTimeout(state.duckTimer);
      state.duckTimer = setTimeout(() => {
        state.ducked = false;
        applyWebMediaVolumes();
      }, 450);
    }
  }

  function syncWebRemoteCallAudioBin() {
    const bin = $('webRemoteAudioBin');
    if (!bin) return;
    const validIds = new Set();
    let blocked = false;
    for (const [peerId, stream] of state.remoteCallStreams.entries()) {
      const audioTracks = stream ? stream.getAudioTracks().filter((t) => t.readyState === 'live') : [];
      if (audioTracks.length === 0) continue;
      const elId = `webCallAudio_${peerId}`;
      validIds.add(elId);
      let audioEl = document.getElementById(elId);
      if (!audioEl) {
        audioEl = document.createElement('audio');
        audioEl.id = elId;
        audioEl.autoplay = true;
        audioEl.playsInline = true;
        bin.appendChild(audioEl);
      }
      const curIds = audioEl.srcObject ? audioEl.srcObject.getAudioTracks().map((t) => t.id).join(',') : '';
      const nextIds = audioTracks.map((t) => t.id).join(',');
      if (curIds !== nextIds) {
        audioEl.srcObject = new MediaStream(audioTracks);
      }
      audioEl.muted = false;
      audioEl.volume = 1;
      if (audioEl.paused) {
        audioEl.play().catch((err) => {
          if (err && err.name === 'NotAllowedError') {
            blocked = true;
            $('webEnableAudioBtn')?.classList.remove('hidden');
          }
        });
      }
    }
    if (!blocked && validIds.size > 0) {
      const anyPaused = Array.from(bin.querySelectorAll('audio')).some((a) => a.paused);
      if (!anyPaused) $('webEnableAudioBtn')?.classList.add('hidden');
    }
    Array.from(bin.children).forEach((child) => {
      if (!validIds.has(child.id)) {
        try { child.srcObject = null; } catch {}
        child.remove();
      }
    });
  }

  function rebuildCallStream() {
    callRebuildChain = callRebuildChain.then(performRebuildCallStream, performRebuildCallStream);
    return callRebuildChain;
  }

  async function tryGetMediaWithFallback(kind, candidates) {
    let lastErr = null;
    for (const constraint of candidates) {
      try {
        const req = kind === 'audio' ? { audio: constraint, video: false } : { video: constraint, audio: false };
        return await navigator.mediaDevices.getUserMedia(req);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error(`${kind} unavailable`);
  }

  async function performRebuildCallStream() {
    detachWebSpeakingAnalyser('self-local');
    if (state.localCallStream) {
      state.localCallStream.getTracks().forEach((t) => t.stop());
      state.localCallStream = null;
    }
    if (!state.camOn && !state.micOn) {
      await client.setLocalCallStream(null);
      updateMediaButtons();
      renderCallTiles();
      if (client.peerId) client.sendPeerState({ camOn: false, micOn: false });
      return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const wantMic = state.micOn;
      const wantCam = state.camOn;
      state.camOn = false;
      state.micOn = false;
      await client.setLocalCallStream(null);
      if (client.peerId) client.sendPeerState({ camOn: false, micOn: false });
      updateMediaButtons();
      renderCallTiles();
      if (!window.isSecureContext && state.httpsReady) {
        updateHttpUpgradeBanner();
        showToast('Switching to Local HTTPS so your browser unlocks Camera & Mic (tap Advanced -> Proceed once)...');
        setTimeout(() => {
          location.href = buildHttpsUpgradeUrl({ autoMic: wantMic, autoCam: wantCam });
        }, 450);
        return;
      }
      const msg = window.isSecureContext
        ? 'Camera & Microphone are blocked by this browser view.'
        : 'Camera & Microphone require the WatchTogether Android APK or an HTTPS link.';
      showToast(msg);
      return;
    }

    const preset = client.getCallQualityPreset();
    const isMobileEnv = Boolean(window.WtAndroidBridge) || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    const primaryAudio = isMobileEnv
      ? {
          echoCancellation: state.micMode !== 'studio',
          noiseSuppression: state.micMode === 'voice',
          autoGainControl: state.micMode !== 'studio',
          channelCount: { ideal: 1 },
          sampleRate: { ideal: 48000 },
        }
      : Helpers.buildMicAudioConstraints(state.micMode);
    const audioCandidates = [
      primaryAudio,
      { echoCancellation: true, noiseSuppression: state.micMode === 'voice', autoGainControl: true, channelCount: { ideal: 1 } },
      true,
    ];
    const videoCandidates = [
      {
        facingMode: { ideal: state.facingMode },
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.frameRate },
      },
      { facingMode: state.facingMode },
      true,
    ];

    try {
      let stream = null;
      if (state.camOn && state.micOn) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: videoCandidates[0],
            audio: audioCandidates[0],
          });
        } catch {
          const tracks = [];
          try {
            const a = await tryGetMediaWithFallback('audio', audioCandidates);
            a.getAudioTracks().forEach((t) => tracks.push(t));
          } catch {}
          try {
            const v = await tryGetMediaWithFallback('video', videoCandidates);
            v.getVideoTracks().forEach((t) => tracks.push(t));
          } catch {}
          if (tracks.length === 0) {
            throw new Error('Camera & Microphone permission denied or unavailable.');
          }
          stream = new MediaStream(tracks);
        }
      } else if (state.micOn) {
        stream = await tryGetMediaWithFallback('audio', audioCandidates);
      } else {
        stream = await tryGetMediaWithFallback('video', videoCandidates);
      }

      if (state.camOn && stream.getVideoTracks().length === 0) {
        state.camOn = false;
        showToast('Camera unavailable — microphone stayed on.');
      }
      if (state.micOn && stream.getAudioTracks().length === 0) {
        state.micOn = false;
        showToast('Microphone unavailable — camera stayed on.');
      }

      state.localCallStream = stream;
      if (state.micOn && stream.getAudioTracks().length > 0) {
        attachWebSpeakingAnalyser('self-local', stream, ({ speaking }) => {
          const selfTile = document.getElementById(`webTile_${client.peerId}`);
          if (selfTile) selfTile.classList.toggle('speaking', speaking);
        });
      }
      await client.setLocalCallStream(stream);
      if (client.peerId) client.sendPeerState({ camOn: state.camOn, micOn: state.micOn });
      updateMediaButtons();
      renderCallTiles();
    } catch (err) {
      showToast(`Media error: ${err?.message || 'Permission denied or device busy'}`);
      state.camOn = false;
      state.micOn = false;
      await client.setLocalCallStream(null);
      if (client.peerId) client.sendPeerState({ camOn: false, micOn: false });
      updateMediaButtons();
      renderCallTiles();
    }
  }

  function updateMediaButtons() {
    $('webJoinMicBtn').innerHTML = Icons.label(state.micOn ? 'mic' : 'mic-off', state.micOn ? 'Mic On' : 'Mic Off', { size: 15 });
    $('webJoinCamBtn').innerHTML = Icons.label(state.camOn ? 'video' : 'video-off', state.camOn ? 'Camera On' : 'Camera Off', { size: 15 });
    $('webMicBtn').innerHTML = Icons.label(state.micOn ? 'mic' : 'mic-off', state.micOn ? 'Mic On' : 'Mic Off', { size: 14 });
    $('webCamBtn').innerHTML = Icons.label(state.camOn ? 'video' : 'video-off', state.camOn ? 'Cam On' : 'Cam Off', { size: 14 });
    $('webFlipCamBtn')?.classList.toggle('hidden', !state.camOn);
    if ($('webDuckBtn')) {
      const pct = Math.round((Number(state.duckLevel) || 0.35) * 100);
      $('webDuckBtn').innerHTML = Icons.label('volume', state.autoDuck ? `Duck ${pct}%` : 'Duck Off', { size: 14 });
      $('webDuckBtn').className = `btn ${state.autoDuck ? 'btn-accent' : 'btn-secondary'} btn-sm`;
    }
    if ($('webMusicModeBtn')) {
      if (state.micMode === 'studio') {
        $('webMusicModeBtn').innerHTML = Icons.label('sliders', 'Studio Raw', { size: 14 });
        $('webMusicModeBtn').className = 'btn btn-accent btn-sm';
      } else if (state.micMode === 'voice') {
        $('webMusicModeBtn').innerHTML = Icons.label('waveform', 'Voice Filter', { size: 14 });
        $('webMusicModeBtn').className = 'btn btn-secondary btn-sm';
      } else {
        $('webMusicModeBtn').innerHTML = Icons.label('music', 'Music Safe', { size: 14 });
        $('webMusicModeBtn').className = 'btn btn-accent btn-sm';
      }
    }
  }

  $('webJoinMicBtn').addEventListener('click', () => {
    state.micOn = !state.micOn;
    rebuildCallStream();
  });
  $('webJoinCamBtn').addEventListener('click', () => {
    state.camOn = !state.camOn;
    rebuildCallStream();
  });
  $('webHttpUpgradeBtn')?.addEventListener('click', () => {
    location.href = buildHttpsUpgradeUrl({ autoMic: true, autoCam: state.camOn });
  });
  $('webMicBtn').addEventListener('click', () => {
    ensureWebAudioContext();
    state.micOn = !state.micOn;
    rebuildCallStream();
  });
  $('webDuckBtn')?.addEventListener('click', () => {
    ensureWebAudioContext();
    const steps = [false, 0.35, 0.5, 0.2];
    let idx = 0;
    if (state.autoDuck) {
      idx = steps.findIndex((s) => s === state.duckLevel);
      if (idx === -1) idx = 1;
    }
    const next = steps[(idx + 1) % steps.length];
    if (next === false) {
      state.autoDuck = false;
      state.ducked = false;
      applyWebMediaVolumes();
      showToast('Auto-Duck OFF — media stays at full volume.');
    } else {
      state.autoDuck = true;
      state.duckLevel = next;
      showToast(`Auto-Duck ON — lowers media to ${Math.round(next * 100)}% when anyone speaks (ignores background noise).`);
    }
    updateMediaButtons();
    updateWebAutoDucking();
  });
  $('webEnableAudioBtn')?.addEventListener('click', () => {
    ensureWebAudioContext();
    document.querySelectorAll('#webRemoteAudioBin audio').forEach((a) => {
      a.muted = false;
      a.play().catch(() => {});
    });
    $('webEnableAudioBtn')?.classList.add('hidden');
  });
  document.addEventListener('pointerdown', () => {
    ensureWebAudioContext();
    syncWebRemoteCallAudioBin();
  });
  $('webMusicModeBtn').addEventListener('click', async () => {
    const order = ['music-safe', 'studio', 'voice'];
    const idx = order.indexOf(state.micMode);
    state.micMode = order[(idx + 1) % order.length];
    await client.setAudioMusicMode(state.micMode !== 'voice');
    updateMediaButtons();
    if (state.micOn) await rebuildCallStream();
    const label = state.micMode === 'studio'
      ? 'Studio Raw (Zero DSP)'
      : state.micMode === 'voice'
        ? 'Voice Filter (Noise Suppression On)'
        : 'Music Safe (Zero Noise Suppression / AGC)';
    showToast(`Audio mode: ${label}`);
  });
  $('webCamBtn').addEventListener('click', () => {
    state.camOn = !state.camOn;
    rebuildCallStream();
  });
  $('webFlipCamBtn')?.addEventListener('click', () => {
    state.facingMode = state.facingMode === 'user' ? 'environment' : 'user';
    showToast(state.facingMode === 'environment' ? 'Switched to Back Camera' : 'Switched to Front Camera');
    if (state.camOn) rebuildCallStream();
  });
  $('webCallQualitySelect').addEventListener('change', async (e) => {
    const val = e.target.value;
    if (val === 'auto') {
      state.autoOptimizeQuality = true;
      state.lastAutoAdaptAt = 0;
      $('webNetPill')?.classList.add('auto-active');
      await runWebAdaptiveQuality().catch(() => {});
      showToast('Auto-Optimize enabled: adapting call quality to network speed.');
      return;
    }
    state.autoOptimizeQuality = false;
    $('webNetPill')?.classList.remove('auto-active');
    await applyWebCallQuality(val);
    showToast(`Call quality: ${client.getCallQualityPreset().label}`);
  });

  async function applyWebCallQuality(presetKey) {
    if (!presetKey || client.callQualityKey === presetKey) return;
    await client.setCallQuality(presetKey);
    if (state.camOn && state.localCallStream) {
      const vTrack = state.localCallStream.getVideoTracks()[0];
      const p = client.getCallQualityPreset();
      if (vTrack) {
        vTrack.applyConstraints({ width: { ideal: p.width }, height: { ideal: p.height }, frameRate: { ideal: p.frameRate } }).catch(() => {});
      }
    }
  }

  function updateWebNetPill(net) {
    const text = $('webNetText');
    const dot = $('webNetDot');
    const pill = $('webNetPill');
    if (!text || !net) return;
    pill?.classList.toggle('auto-active', Boolean(state.autoOptimizeQuality));
    const up = Helpers.formatBitrate(net.totalOutKbps || 0);
    const down = Helpers.formatBitrate(net.totalInKbps || 0);
    const rtt = net.avgRttMs !== null && net.avgRttMs !== undefined ? `${net.avgRttMs} ms` : '-- ms';
    text.textContent = `${state.autoOptimizeQuality ? 'Auto · ' : ''}\u2191 ${up} · \u2193 ${down} · ${rtt}`;
    if (dot) {
      dot.classList.remove('warn', 'poor');
      if (net.maxLossPct >= 5 || (net.avgRttMs !== null && net.avgRttMs >= 190)) dot.classList.add('poor');
      else if (net.maxLossPct >= 2 || (net.avgRttMs !== null && net.avgRttMs >= 95)) dot.classList.add('warn');
    }
  }

  async function runWebAdaptiveQuality(prefetchedNet = null) {
    const net = prefetchedNet || (await client.getNetworkTelemetry());
    updateWebNetPill(net);
    if (!state.autoOptimizeQuality) return;
    const now = Date.now();
    if (now - state.lastAutoAdaptAt < 4500) return;
    const rec = Helpers.chooseAdaptiveQualityTier({
      avgRttMs: net.avgRttMs,
      packetLossPct: net.maxLossPct,
      availableOutKbps: net.availableOutKbps,
      navigatorDownlinkMbps: navigator.connection?.downlink || null,
    });
    if (rec.callQuality !== client.callQualityKey) {
      await applyWebCallQuality(rec.callQuality);
      state.lastAutoAdaptAt = now;
    }
  }

  function startWebNetTelemetry() {
    if (state.netTimer) clearInterval(state.netTimer);
    const tick = async () => {
      if ($('webTheaterView').classList.contains('hidden')) return;
      try {
        const net = await client.getNetworkTelemetry();
        await runWebAdaptiveQuality(net);
      } catch {
        // ignore transient telemetry failure
      }
      reportAndroidPlayback(false);
    };
    tick();
    state.netTimer = setInterval(tick, 1800);
  }

  function reportAndroidPlayback(force = false) {
    if (!window.WtAndroidBridge || typeof window.WtAndroidBridge.updateMediaSession !== 'function') return;
    if ($('webTheaterView')?.classList.contains('hidden')) return;
    const now = Date.now();
    if (!force && now - state.lastAndroidMediaReportAt < 1200) return;
    state.lastAndroidMediaReportAt = now;

    const localVid = $('webLocalPlayer');
    const streamVid = $('webStreamPlayer');
    const localActive = !$('webLocalVideoWrap')?.classList.contains('hidden') && Boolean(localVid?.getAttribute('src'));
    const streamActive = !$('webStreamWrap')?.classList.contains('hidden') && Boolean(streamVid?.srcObject);

    let title = $('theaterRoomTitle')?.textContent || 'WatchTogether';
    let subtitle = `Room ${$('theaterRoomCode')?.textContent || ''}`;
    let playing = false;
    let positionSec = 0;
    let durationSec = 0;
    let mode = 'room';

    if (localActive && localVid) {
      mode = 'local-file';
      title = state.savedMovie?.fileName || $('webLocalCaption')?.textContent || title;
      subtitle = 'WatchTogether Cinema';
      playing = !localVid.paused && !localVid.ended;
      positionSec = Number(localVid.currentTime) || 0;
      durationSec = Number.isFinite(localVid.duration) ? localVid.duration : 0;
    } else if (streamActive && streamVid) {
      mode = !$('webMusicVisual')?.classList.contains('hidden') ? 'audio-share' : 'stream';
      title = $('webStreamCaption')?.textContent || $('webMusicTitle')?.textContent || title;
      subtitle = mode === 'audio-share' ? 'Hi-Fi Audio Stream' : 'Live Stream';
      playing = !streamVid.paused && !streamVid.muted;
    }

    try {
      window.WtAndroidBridge.updateMediaSession(
        String(title),
        String(subtitle),
        Boolean(playing),
        Number(positionSec),
        Number(durationSec),
        String(mode)
      );
    } catch {
      // ignore
    }
  }

  window.__wtAndroidMediaControl = function (action, valueMs) {
    const localVid = $('webLocalPlayer');
    const streamVid = $('webStreamPlayer');
    const localActive = !$('webLocalVideoWrap')?.classList.contains('hidden') && Boolean(localVid?.getAttribute('src'));
    const streamActive = !$('webStreamWrap')?.classList.contains('hidden') && Boolean(streamVid?.srcObject);

    if (action === 'leave') {
      $('webLeaveBtn')?.click();
      return;
    }

    if (localActive && localVid) {
      // Local-only device control from Android notification / widget / lockscreen
      state.suppressVideoUntil = Date.now() + 950;
      if (action === 'play') {
        state.suppressWebPlayOnce = true;
        localVid.play().catch(() => { state.suppressWebPlayOnce = false; });
      } else if (action === 'pause') {
        if (!localVid.paused) state.suppressWebPauseOnce = true;
        localVid.pause();
      } else if (action === 'toggle') {
        if (localVid.paused || localVid.ended) {
          state.suppressWebPlayOnce = true;
          localVid.play().catch(() => { state.suppressWebPlayOnce = false; });
        } else {
          state.suppressWebPauseOnce = true;
          localVid.pause();
        }
      } else if (action === 'rewind') {
        localVid.currentTime = Math.max(0, (localVid.currentTime || 0) - 10);
      } else if (action === 'forward') {
        const cap = Number.isFinite(localVid.duration) ? localVid.duration : 1e9;
        localVid.currentTime = Math.min(cap, (localVid.currentTime || 0) + 10);
      } else if (action === 'seek' && typeof valueMs === 'number') {
        localVid.currentTime = Math.max(0, valueMs / 1000);
      }
      syncTransportUi();
      setTimeout(() => reportAndroidPlayback(true), 40);
      return;
    }

    if (streamActive && streamVid) {
      if (action === 'play') {
        streamVid.muted = false;
        streamVid.play().catch(() => {});
        $('webMusicUnmuteBtn')?.classList.add('hidden');
      } else if (action === 'pause') {
        streamVid.muted = true;
        streamVid.pause();
      } else if (action === 'toggle') {
        if (streamVid.paused || streamVid.muted) {
          streamVid.muted = false;
          streamVid.play().catch(() => {});
          $('webMusicUnmuteBtn')?.classList.add('hidden');
        } else {
          streamVid.muted = true;
          streamVid.pause();
        }
      }
      syncTransportUi();
      setTimeout(() => reportAndroidPlayback(true), 40);
    }
  };

  async function performRoomConnect(joinCfg, isReconnect = false) {
    const welcome = await client.connectRoom(joinCfg);
    state.reconnectAttempts = 0;
    state.hostLock = Boolean(welcome.syncState?.hostLock);
    state.entryLocked = Boolean(welcome.syncState?.entryLocked);
    $('welcomeSplashOverlay')?.classList.add('hidden');
    $('webJoinView').classList.add('hidden');
    $('webTheaterView').classList.remove('hidden');
    $('theaterRoomTitle').textContent = welcome.room?.roomName || 'Watch Party';
    $('theaterRoomCode').textContent = welcome.room?.roomId || '';
    if (!isReconnect && window.matchMedia && window.matchMedia('(max-height: 540px) and (orientation: landscape)').matches) {
      $('webTheaterView')?.classList.add('chat-hidden');
    }
    if (!isReconnect) {
      $('webChatList').innerHTML = '';
      if (welcome.chatHistory) welcome.chatHistory.forEach(renderChatMessage);
    }
    updateWebAdminUi();
    renderCallTiles();
    applySyncState(welcome.syncState, null);
    startWebNetTelemetry();
    if (state.localCallStream) {
      await client.setLocalCallStream(state.localCallStream);
    }
    reportAndroidPlayback(true);
    return welcome;
  }

  $('webJoinSubmitBtn').addEventListener('click', async () => {
    const name = $('webNameInput').value.trim() || 'Friend';
    const passcode = $('webPasscodeInput').value;
    const roomId = getRoomIdFromQuery();
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${location.host}/ws${roomId ? `?room=${encodeURIComponent(roomId)}` : ''}`;

    $('webJoinSubmitBtn').disabled = true;
    state.manualLeave = false;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    try {
      const urlParams = new URLSearchParams(location.search);
      const isLocalHost =
        urlParams.get('host') === '1' &&
        (location.hostname === '127.0.0.1' || location.hostname === 'localhost');
      const joinCfg = {
        wsUrl,
        httpBase: location.origin,
        roomId,
        name,
        color: '#30d158',
        passcode,
        isLocalHost,
        clientType: 'web',
      };
      state.lastJoinConfig = joinCfg;
      await performRoomConnect(joinCfg, false);
    } catch (err) {
      showToast(err.message || 'Could not join room');
    } finally {
      $('webJoinSubmitBtn').disabled = false;
    }
  });

  client.on('disconnected', () => {
    if (state.manualLeave || !state.lastJoinConfig || $('webTheaterView').classList.contains('hidden')) {
      return;
    }
    if (state.reconnectTimer || state.reconnectAttempts >= 8) return;
    const delayMs = Math.min(10000, 1400 * Math.pow(1.45, state.reconnectAttempts));
    state.reconnectAttempts += 1;
    state.reconnectTimer = setTimeout(async () => {
      state.reconnectTimer = null;
      if (state.manualLeave || !state.lastJoinConfig || $('webTheaterView').classList.contains('hidden')) return;
      try {
        await performRoomConnect(state.lastJoinConfig, true);
      } catch {
        // retry on next cycle if disconnected fires again
      }
    }, delayMs);
  });

  $('webLeaveBtn').addEventListener('click', () => {
    state.manualLeave = true;
    state.lastJoinConfig = null;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.localCallStream) {
      state.localCallStream.getTracks().forEach((t) => t.stop());
      state.localCallStream = null;
    }
    if (state.localStageStream) {
      state.localStageStream.getTracks().forEach((t) => t.stop());
      state.localStageStream = null;
    }
    state.camOn = false;
    state.micOn = false;
    state.ducked = false;
    for (const id of Array.from(state.peerAudioAnalysers.keys())) {
      detachWebSpeakingAnalyser(id);
    }
    state.speakingPeers.clear();
    state.remoteCallStreams.clear();
    state.remoteStageStreams.clear();
    syncWebRemoteCallAudioBin();
    state.lastMediaVersion = -1;
    state.pendingSync = null;
    state.savedMovie = null;
    $('webResumeMovieBtn')?.classList.add('hidden');
    if (state.netTimer) {
      clearInterval(state.netTimer);
      state.netTimer = null;
    }
    const localVid = $('webLocalPlayer');
    localVid.pause();
    localVid.removeAttribute('src');
    localVid.load();
    $('webStreamPlayer').srcObject = null;
    $('webChatList').innerHTML = '';
    $('webShareScreenBtn').innerHTML = Icons.label('display', 'Share Screen', { size: 13 });
    client.disconnect();
    updateMediaButtons();
    closeWebAdminModal();
    $('webTheaterView').classList.add('hidden');
    $('webJoinView').classList.remove('hidden');
  });

  $('webCopyLinkBtn').addEventListener('click', async () => {
    const shareUrl =
      window.WtAndroidBridge && typeof window.WtAndroidBridge.getShareUrl === 'function'
        ? window.WtAndroidBridge.getShareUrl() || location.href
        : location.href;
    if (window.WtAndroidBridge && typeof window.WtAndroidBridge.shareRoomLink === 'function') {
      window.WtAndroidBridge.shareRoomLink(shareUrl);
      return;
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast('Room link copied! Send it to your friends.');
    } catch {
      showToast(shareUrl);
    }
  });

  $('webShareVideoBtn').addEventListener('click', () => {
    const isLocalHost =
      location.hostname === '127.0.0.1' || location.hostname === 'localhost';
    if (
      isLocalHost &&
      window.WtAndroidBridge &&
      typeof window.WtAndroidBridge.pickHostVideoMedia === 'function' &&
      window.WtAndroidBridge.pickHostVideoMedia()
    ) {
      return;
    }
    $('webVideoFileInput').click();
  });

  $('webVideoFileInput').addEventListener('change', () => {
    const file = $('webVideoFileInput').files && $('webVideoFileInput').files[0];
    $('webVideoFileInput').value = '';
    if (!file) return;
    const uploadUrl = client.getMediaUploadUrl(file.name);
    if (!uploadUrl) {
      showToast('Join a room first before sharing a video.');
      return;
    }

    showStagePane('local');
    $('webLocalCaption').innerHTML = Icons.label('upload', `Uploading ${file.name}... 0%`, { size: 13 });
    const xhr = new XMLHttpRequest();
    xhr.open('POST', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
        $('webLocalCaption').innerHTML = Icons.label('upload', `Uploading ${file.name}... ${pct}%`, { size: 13 });
      }
    };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
          const finalName = data.fileName || file.name;
          $('webLocalCaption').innerHTML = Icons.label('film', finalName, { size: 13 });
          const nextPatch = {
            mode: 'local-file',
            fileName: finalName,
            fileSize: data.fileSize || file.size,
            hasSubtitle: false,
            localStreamMethod: 'http',
            mediaVersion: data.mediaVersion,
            playing: false,
            currentTime: 0,
            playbackRate: 1,
          };
          applySyncState({ ...nextPatch, liveTime: 0 }, client.peerId);
          client.sendSyncUpdate('load-movie', nextPatch);
          showToast(`Uploaded "${finalName}" — ready to play in full quality!`);
        } else {
          showToast(data.error || `Upload failed (${xhr.status})`);
          $('webLocalCaption').textContent = 'Upload failed';
        }
      } catch {
        showToast(`Upload failed (${xhr.status})`);
      }
    };
    xhr.onerror = () => {
      showToast('Network error while uploading video.');
      $('webLocalCaption').textContent = 'Upload failed';
    };
    xhr.send(file);
  });

  $('webLocalSubBtn')?.addEventListener('click', () => {
    $('webSubFileInput')?.click();
  });

  $('webSubFileInput')?.addEventListener('change', () => {
    const file = $('webSubFileInput').files && $('webSubFileInput').files[0];
    $('webSubFileInput').value = '';
    if (!file) return;
    const subUpUrl = client.getSubtitleUploadUrl(file.name);
    if (!subUpUrl) return;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', subUpUrl, true);
    xhr.setRequestHeader('Content-Type', 'text/plain; charset=utf-8');
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
          client.sendSyncUpdate('load-subtitle', {
            hasSubtitle: true,
            mediaVersion: data.mediaVersion,
          });
          showToast(`Loaded subtitles: ${data.subtitleName || file.name}`);
        } else {
          showToast(data.error || 'Subtitle upload failed');
        }
      } catch {
        showToast('Subtitle upload failed');
      }
    };
    xhr.send(file);
  });

  $('webShareScreenBtn').addEventListener('click', async () => {
    if (state.localStageStream) {
      state.localStageStream.getTracks().forEach((t) => t.stop());
      state.localStageStream = null;
      client.setLocalStageStream(null);
      client.sendPeerState({ screenSharing: false });
      client.sendSyncUpdate('stop-share', { mode: 'idle', title: '' });
      $('webShareScreenBtn').innerHTML = Icons.label('display', 'Share Screen', { size: 13 });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: Helpers.buildDisplayAudioConstraints(true),
      });
      state.localStageStream = stream;
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        state.localStageStream = null;
        client.setLocalStageStream(null);
        client.sendPeerState({ screenSharing: false });
        $('webShareScreenBtn').innerHTML = Icons.label('display', 'Share Screen', { size: 13 });
      });
      client.setLocalStageStream(stream);
      client.sendPeerState({ screenSharing: true });
      client.sendSyncUpdate('screen-share', { mode: 'screen-share', title: `${client.selfProfile.name}'s Screen` });
      $('webShareScreenBtn').innerHTML = Icons.label('stop', 'Stop Sharing', { size: 13 });
    } catch (err) {
      showToast(`Screen share canceled: ${err.message}`);
    }
  });

  client.on('peers-changed', () => {
    $('webPeopleCount').textContent = String(client.peers.size || 1);
    updateWebAdminUi();
    renderCallTiles();
  });

  client.on('host-changed', ({ isHost }) => {
    updateWebAdminUi();
    showToast(isHost ? 'You are now the Room Host.' : 'Room Host changed.');
  });

  client.on('host-command', async ({ command, by }) => {
    if (command === 'mute-mic') {
      if (state.micOn) {
        state.micOn = false;
        await rebuildCallStream();
      }
      showToast(`${by || 'Host'} muted your microphone.`);
    } else if (command === 'cam-off') {
      if (state.camOn) {
        state.camOn = false;
        await rebuildCallStream();
      }
      showToast(`${by || 'Host'} turned off your camera.`);
    } else if (command === 'stop-share') {
      if (state.localStageStream) {
        state.localStageStream.getTracks().forEach((t) => t.stop());
        state.localStageStream = null;
        client.setLocalStageStream(null);
        client.sendPeerState({ screenSharing: false });
        $('webShareScreenBtn').innerHTML = Icons.label('display', 'Share Screen', { size: 13 });
      }
      showToast(`${by || 'Host'} cleared the stage.`);
    } else if (command === 'kicked') {
      showToast(`Removed from room by ${by || 'Host'}.`);
      $('webLeaveBtn')?.click();
    }
  });

  client.on('remote-call-stream', ({ peerId, stream }) => {
    if (stream) {
      state.remoteCallStreams.set(peerId, stream);
      attachWebSpeakingAnalyser(peerId, stream, ({ speaking }) => {
        if (speaking) state.speakingPeers.add(peerId);
        else state.speakingPeers.delete(peerId);
        const tile = document.getElementById(`webTile_${peerId}`);
        if (tile) tile.classList.toggle('speaking', speaking);
        updateWebAutoDucking();
      });
    } else {
      state.remoteCallStreams.delete(peerId);
      state.speakingPeers.delete(peerId);
      detachWebSpeakingAnalyser(peerId);
      updateWebAutoDucking();
    }
    syncWebRemoteCallAudioBin();
    renderCallTiles();
  });

  client.on('remote-stage-stream', ({ peerId, stream }) => {
    if (stream) {
      state.remoteStageStreams.set(peerId, stream);
      showStagePane('stream');
      const player = $('webStreamPlayer');
      player.srcObject = stream;
      const isAudioOnly =
        Helpers.isAudioOnlyStream(stream) || client.syncState?.mode === 'audio-share' || Boolean(client.syncState?.audioOnly);
      $('webMusicVisual')?.classList.toggle('hidden', !isAudioOnly);
      if (isAudioOnly) {
        const hostPeer = client.peers.get(peerId);
        $('webMusicTitle').textContent = hostPeer
          ? `Listening to ${hostPeer.name}'s PC Audio`
          : client.syncState?.title || 'Listening Together · PC Audio';
      }
      player.play().catch(() => {
        if (isAudioOnly) {
          $('webMusicUnmuteBtn')?.classList.remove('hidden');
        }
      });
    } else {
      state.remoteStageStreams.delete(peerId);
      if (state.remoteStageStreams.size === 0 && client.syncState?.mode !== 'audio-share') {
        $('webStreamPlayer').srcObject = null;
        $('webMusicVisual')?.classList.add('hidden');
      }
    }
  });

  $('webMusicUnmuteBtn')?.addEventListener('click', () => {
    const player = $('webStreamPlayer');
    player.muted = false;
    player.play().then(() => {
      $('webMusicUnmuteBtn')?.classList.add('hidden');
    }).catch(() => {});
  });

  client.on('sync-state', ({ action, syncState, senderId }) => applySyncState(syncState, senderId, action));
  client.on('sync-rejected', ({ reason }) => showToast(reason || 'Host has locked playback controls.'));
  client.on('chat-message', renderChatMessage);
  client.on('chat-reaction', ({ emoji, senderName }) => spawnReaction(emoji, senderName));
  client.on('chat-typing', ({ senderName, isTyping }) => {
    $('webTypingText').textContent = `${senderName} is typing...`;
    $('webTypingText').classList.toggle('hidden', !isTyping);
  });

  $('webStreamVolRange')?.addEventListener('input', (e) => {
    state.mediaVolume = Number(e.target.value);
    applyWebMediaVolumes();
  });
  function toggleStageFullscreen() {
    const el = $('webStageArea');
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    if (el && el.requestFullscreen) {
      el.requestFullscreen().catch(() => {
        toggleTheaterExpanded();
      });
    } else {
      toggleTheaterExpanded();
    }
  }
  function toggleTheaterExpanded(forceState) {
    const view = $('webTheaterView');
    if (!view) return;
    const next = typeof forceState === 'boolean' ? forceState : !view.classList.contains('stage-expanded');
    view.classList.toggle('stage-expanded', next);
    $('webExitExpandBtn')?.classList.toggle('hidden', !next);
    if (window.WtAndroidBridge && typeof window.WtAndroidBridge.setImmersiveFullscreen === 'function') {
      window.WtAndroidBridge.setImmersiveFullscreen(next);
    }
  }
  $('webStageFsBtn')?.addEventListener('click', toggleStageFullscreen);
  $('webLocalFsBtn')?.addEventListener('click', toggleStageFullscreen);
  $('webStageExpandBtn')?.addEventListener('click', toggleStageFullscreen);
  $('webExitExpandBtn')?.addEventListener('click', () => toggleTheaterExpanded(false));
  $('webToggleChatBtn')?.addEventListener('click', () => {
    $('webTheaterView')?.classList.toggle('chat-hidden');
  });
  document.addEventListener('fullscreenchange', () => {
    if (window.WtAndroidBridge && typeof window.WtAndroidBridge.setImmersiveFullscreen === 'function') {
      window.WtAndroidBridge.setImmersiveFullscreen(Boolean(document.fullscreenElement));
    }
  });

  $('webResumeMovieBtn')?.addEventListener('click', () => {
    if (!state.savedMovie && !$('webLocalPlayer')?.getAttribute('src')) return;
    if (state.localStageStream) {
      state.localStageStream.getTracks().forEach((t) => t.stop());
      state.localStageStream = null;
      client.setLocalStageStream(null);
      client.sendPeerState({ screenSharing: false });
      $('webShareScreenBtn').innerHTML = Icons.label('display', 'Share Screen', { size: 13 });
    }
    const vid = $('webLocalPlayer');
    const cur = state.savedMovie?.currentTime || Number(vid.currentTime) || 0;
    const fileName = state.savedMovie?.fileName || 'Shared Movie';
    const mediaVersion = state.savedMovie?.mediaVersion ?? (state.lastMediaVersion >= 0 ? state.lastMediaVersion : 0);
    showStagePane('local');
    $('webLocalCaption').innerHTML = Icons.label('film', fileName, { size: 13 });
    client.sendSyncUpdate('resume-movie', {
      mode: 'local-file',
      fileName,
      fileSize: state.savedMovie?.fileSize || 0,
      hasSubtitle: Boolean(state.savedMovie?.hasSubtitle),
      localStreamMethod: 'http',
      mediaVersion,
      playing: false,
      currentTime: cur,
      playbackRate: state.savedMovie?.playbackRate || 1,
    });
  });

  function showStagePane(which) {
    const localVid = $('webLocalPlayer');
    const wasLocalVisible = !$('webLocalVideoWrap').classList.contains('hidden');
    if (wasLocalVisible && which !== 'local' && localVid && localVid.getAttribute('src')) {
      state.savedMovie = {
        ...(state.savedMovie || {}),
        currentTime: Number(localVid.currentTime) || 0,
        playbackRate: Number(localVid.playbackRate) || 1,
        mediaVersion: state.lastMediaVersion,
      };
    }
    $('webIdleState').classList.toggle('hidden', which !== 'idle');
    $('webLocalVideoWrap').classList.toggle('hidden', which !== 'local');
    $('webStreamWrap').classList.toggle('hidden', which !== 'stream');
    $('webCobrowseWrap').classList.toggle('hidden', which !== 'cobrowse');
    if (which !== 'local') {
      if (localVid && !localVid.paused) {
        state.suppressWebPauseOnce = true;
        state.suppressVideoUntil = Date.now() + 600;
        localVid.pause();
      }
    }
    $('webResumeMovieBtn')?.classList.toggle(
      'hidden',
      which === 'local' || !localVid || !localVid.getAttribute('src')
    );
  }

  function toEmbedUrl(url) {
    try {
      const u = new URL(url);
      if (u.hostname.includes('youtube.com')) {
        const vId = u.searchParams.get('v');
        if (vId) return { key: `yt:${vId}`, url: `https://www.youtube.com/embed/${vId}?autoplay=1&playsinline=1&rel=0` };
        const pathMatch = u.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
        if (pathMatch) {
          return { key: `yt:${pathMatch[1]}`, url: `https://www.youtube.com/embed/${pathMatch[1]}?autoplay=1&playsinline=1&rel=0` };
        }
      }
      if (u.hostname === 'youtu.be' && u.pathname.length > 1) {
        const id = u.pathname.slice(1).split('/')[0];
        return { key: `yt:${id}`, url: `https://www.youtube.com/embed/${id}?autoplay=1&playsinline=1&rel=0` };
      }
      if (u.hostname.includes('vimeo.com') && /^\/\d+/.test(u.pathname)) {
        return { key: `vimeo:${u.pathname}`, url: `https://player.vimeo.com/video${u.pathname}?autoplay=1` };
      }
    } catch {
      // ignore
    }
    return null;
  }

  function applySyncState(syncState, senderId, action = 'update') {
    if (!syncState) return;
    if (typeof syncState.hostLock === 'boolean' || typeof syncState.entryLocked === 'boolean') {
      if (typeof syncState.hostLock === 'boolean') state.hostLock = syncState.hostLock;
      if (typeof syncState.entryLocked === 'boolean') state.entryLocked = syncState.entryLocked;
      updateWebAdminUi();
    }
    const fromSelf = senderId && senderId === client.peerId;

    if (syncState.mode === 'idle') {
      showStagePane('idle');
      return;
    }

    if (
      syncState.mode === 'screen-share' ||
      syncState.mode === 'audio-share' ||
      syncState.cobrowseMethod === 'stream' ||
      syncState.localStreamMethod === 'webrtc'
    ) {
      showStagePane('stream');
      const isAudioOnly = syncState.mode === 'audio-share' || Boolean(syncState.audioOnly);
      $('webStreamCaption').textContent = syncState.title || syncState.fileName || 'Live WebRTC Stream';
      $('webMusicVisual')?.classList.toggle('hidden', !isAudioOnly);
      if (isAudioOnly) {
        $('webMusicTitle').textContent = syncState.title || 'Listening Together · PC Audio';
      }
      return;
    }

    if (syncState.mode === 'cobrowse') {
      showStagePane('cobrowse');
      $('webCobrowseUrlText').textContent = syncState.url || '';
      $('webCobrowseOpenLink').href = syncState.url || '#';
      const embed = syncState.url ? toEmbedUrl(syncState.url) : null;
      const frame = $('webCobrowseFrame');
      const fallbackCard = $('webCobrowseFallback');
      if (embed) {
        fallbackCard.classList.add('hidden');
        frame.classList.remove('hidden');
        if (frame.dataset.wtEmbedKey !== embed.key) {
          frame.dataset.wtEmbedKey = embed.key;
          frame.src = embed.url;
        }
      } else {
        frame.classList.add('hidden');
        delete frame.dataset.wtEmbedKey;
        frame.src = 'about:blank';
        fallbackCard.classList.remove('hidden');
      }
      return;
    }

    if (syncState.mode === 'local-file') {
      showStagePane('local');
      $('webLocalCaption').innerHTML = Icons.label('film', syncState.fileName || 'Movie', { size: 13 });
      const video = $('webLocalPlayer');
      const v = syncState.mediaVersion || 0;
      if (v !== state.lastMediaVersion || !video.getAttribute('src')) {
        state.lastMediaVersion = v;
        state.suppressVideoUntil = Date.now() + 1800;
        const url = client.getMediaUrl(v);
        if (url) {
          if (/^https?:\/\//i.test(url)) video.crossOrigin = 'anonymous';
          else video.removeAttribute('crossorigin');
          video.src = url;
        }
        if (syncState.hasSubtitle) {
          $('webSubTrack').src = client.getSubtitleUrl(v);
        } else {
          $('webSubTrack').removeAttribute('src');
        }
        video.load();
      }
      state.savedMovie = {
        fileName: syncState.fileName || state.savedMovie?.fileName || 'Shared Movie',
        fileSize: syncState.fileSize || state.savedMovie?.fileSize || 0,
        hasSubtitle: Boolean(syncState.hasSubtitle),
        mediaVersion: v,
        currentTime: typeof syncState.liveTime === 'number' ? syncState.liveTime : syncState.currentTime || 0,
        playbackRate: typeof syncState.playbackRate === 'number' ? syncState.playbackRate : 1,
      };
      if (fromSelf) {
        state.pendingSync = null;
        return;
      }

      const target = typeof syncState.liveTime === 'number' ? syncState.liveTime : syncState.currentTime || 0;
      state.pendingSync = {
        action: action || 'update',
        playing: Boolean(syncState.playing),
        currentTime: target,
        playbackRate: typeof syncState.playbackRate === 'number' ? syncState.playbackRate : 1,
      };
      flushWebPendingSync();
    }
  }

  function flushWebPendingSync() {
    const sync = state.pendingSync;
    const video = $('webLocalPlayer');
    if (!sync || !video || !video.getAttribute('src') || video.readyState < 1) return;

    state.suppressVideoUntil = Date.now() + 1800;
    if (Math.abs((video.currentTime || 0) - sync.currentTime) > 0.7) {
      try {
        state.programmaticSeekPending = true;
        video.currentTime = sync.currentTime;
      } catch {
        state.programmaticSeekPending = false;
      }
    }
    const canExplicitlyPause =
      sync.action === 'pause' || sync.action === 'load-movie' || sync.action === 'resume-movie';
    if (sync.playing && video.paused) {
      state.suppressWebPlayOnce = true;
      video.play()
        .then(() => {
          state.autoplayBlockedPaused = false;
        })
        .catch((err) => {
          state.suppressWebPlayOnce = false;
          state.suppressVideoUntil = Date.now() + 2000;
          if (err && err.name === 'NotAllowedError') {
            state.autoplayBlockedPaused = true;
            showToast('Tap ▶ Play on the video to start synced playback.');
          }
        });
    } else if (!sync.playing && canExplicitlyPause && !video.paused) {
      state.suppressWebPauseOnce = true;
      video.pause();
    }
    state.pendingSync = null;
  }

  $('webLocalPlayer').addEventListener('loadedmetadata', flushWebPendingSync);
  $('webLocalPlayer').addEventListener('canplay', flushWebPendingSync);
  $('webLocalPlayer').addEventListener('error', () => {
    const err = $('webLocalPlayer').error;
    if (!err || !$('webLocalPlayer').getAttribute('src')) return;
    if (err.code === 4) {
      showToast('Browser cannot play this video codec directly (e.g. MKV/HEVC). Use MP4/WebM or ask Host to stream.');
    } else {
      showToast(`Video playback error (code ${err.code}).`);
    }
  });

  function syncTransportUi() {
    const vid = $('webLocalPlayer');
    const playBtn = $('webLocalPlayBtn');
    const muteBtn = $('webLocalMuteBtn');
    const seek = $('webLocalSeekRange');
    const timeText = $('webLocalTimeText');
    if (vid && playBtn) {
      const paused = vid.paused || vid.ended;
      const key = paused ? 'play' : 'pause';
      if (playBtn.dataset.iconState !== key) {
        playBtn.dataset.iconState = key;
        playBtn.innerHTML = Icons.icon(key, { size: 14 });
      }
    }
    if (vid && muteBtn) {
      const key = vid.muted || vid.volume === 0 ? 'mute' : 'volume';
      if (muteBtn.dataset.iconState !== key) {
        muteBtn.dataset.iconState = key;
        muteBtn.innerHTML = Icons.icon(key, { size: 13 });
      }
    }
    if (vid && timeText) {
      const cur = Number(vid.currentTime) || 0;
      const dur = Number.isFinite(vid.duration) ? vid.duration : 0;
      timeText.textContent = `${formatTimecode(cur)} / ${formatTimecode(dur)}`;
      if (seek && !state._seekingLocal) {
        seek.value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0';
      }
    }
    const sp = $('webStreamPlayer');
    const spBtn = $('webStreamPlayBtn');
    if (sp && spBtn) {
      const key = sp.paused || sp.muted ? 'play' : 'pause';
      if (spBtn.dataset.iconState !== key) {
        spBtn.dataset.iconState = key;
        spBtn.innerHTML = Icons.icon(key, { size: 12 });
      }
    }
  }

  $('webLocalPlayBtn')?.addEventListener('click', () => {
    const vid = $('webLocalPlayer');
    if (!vid || !vid.getAttribute('src')) return;
    if (vid.paused || vid.ended) {
      vid.play().catch(() => {});
    } else {
      vid.pause();
    }
  });
  $('webLocalPlayer')?.addEventListener('click', () => {
    const vid = $('webLocalPlayer');
    if (!vid || !vid.getAttribute('src')) return;
    if (vid.paused || vid.ended) vid.play().catch(() => {});
    else vid.pause();
  });
  $('webLocalRewBtn')?.addEventListener('click', () => {
    const vid = $('webLocalPlayer');
    if (!vid) return;
    vid.currentTime = Math.max(0, (vid.currentTime || 0) - 10);
  });
  $('webLocalFwdBtn')?.addEventListener('click', () => {
    const vid = $('webLocalPlayer');
    if (!vid) return;
    const cap = Number.isFinite(vid.duration) ? vid.duration : 1e9;
    vid.currentTime = Math.min(cap, (vid.currentTime || 0) + 10);
  });
  $('webLocalMuteBtn')?.addEventListener('click', () => {
    const vid = $('webLocalPlayer');
    if (!vid) return;
    vid.muted = !vid.muted;
    syncTransportUi();
  });
  $('webLocalSeekRange')?.addEventListener('input', () => {
    state._seekingLocal = true;
    const vid = $('webLocalPlayer');
    const dur = vid && Number.isFinite(vid.duration) ? vid.duration : 0;
    if (dur > 0 && $('webLocalTimeText')) {
      const preview = (Number($('webLocalSeekRange').value) / 1000) * dur;
      $('webLocalTimeText').textContent = `${formatTimecode(preview)} / ${formatTimecode(dur)}`;
    }
  });
  $('webLocalSeekRange')?.addEventListener('change', () => {
    state._seekingLocal = false;
    const vid = $('webLocalPlayer');
    const dur = vid && Number.isFinite(vid.duration) ? vid.duration : 0;
    if (vid && dur > 0) {
      vid.currentTime = (Number($('webLocalSeekRange').value) / 1000) * dur;
    }
  });
  $('webStreamPlayBtn')?.addEventListener('click', () => {
    window.__wtAndroidMediaControl?.('toggle');
    syncTransportUi();
  });

  ['play', 'pause', 'seeked'].forEach((ev) => {
    $('webLocalPlayer').addEventListener(ev, () => {
      syncTransportUi();
      reportAndroidPlayback(true);
      if (ev === 'play') {
        state.autoplayBlockedPaused = false;
        state.pendingSync = null;
        if (state.suppressWebPlayOnce) {
          state.suppressWebPlayOnce = false;
          return;
        }
      } else if (ev === 'pause') {
        if (state.suppressWebPauseOnce) {
          state.suppressWebPauseOnce = false;
          return;
        }
        if (Date.now() < state.suppressVideoUntil) return;
      } else if (ev === 'seeked') {
        if (state.programmaticSeekPending) {
          state.programmaticSeekPending = false;
          state.suppressVideoUntil = Math.max(state.suppressVideoUntil, Date.now() + 650);
          return;
        }
        if (Date.now() < state.suppressVideoUntil) return;
      } else if (Date.now() < state.suppressVideoUntil) {
        return;
      }
      state.pendingSync = null;
      const v = $('webLocalPlayer');
      if (!v.src) return;
      if (ev === 'pause' && (v.ended || state.autoplayBlockedPaused || v.readyState < 2)) return;
      const patch =
        ev === 'seeked'
          ? { mode: 'local-file', currentTime: v.currentTime || 0 }
          : { mode: 'local-file', playing: !v.paused && !v.ended, currentTime: v.currentTime || 0 };
      client.sendSyncUpdate(ev === 'seeked' ? 'seek' : ev, patch);
    });
  });

  ['timeupdate', 'loadedmetadata', 'volumechange', 'ended'].forEach((ev) => {
    $('webLocalPlayer')?.addEventListener(ev, () => syncTransportUi());
  });

  ['play', 'pause', 'volumechange'].forEach((ev) => {
    $('webStreamPlayer')?.addEventListener(ev, () => {
      syncTransportUi();
      reportAndroidPlayback(true);
    });
  });

  $('webLocalPlayer')?.addEventListener('loadedmetadata', () => reportAndroidPlayback(true));

  function renderCallTiles() {
    const box = $('webCallTiles');
    if (!box) return;
    $('webPeopleCount').textContent = String(client.peers.size || 1);

    const peersArr = Array.from(client.peers.values());
    const anyCamOn = peersArr.some((p) => {
      const isSelf = p.id === client.peerId;
      const st = isSelf ? state.localCallStream : state.remoteCallStreams.get(p.id);
      return Boolean(st && st.getVideoTracks().some((t) => t.readyState === 'live') && (isSelf ? state.camOn : p.state?.camOn !== false));
    });
    box.closest('.call-bar')?.classList.toggle('compact-no-video', !anyCamOn);
    const validIds = new Set(peersArr.map((p) => `webTile_${p.id}`));
    Array.from(box.children).forEach((child) => {
      if (!validIds.has(child.id)) child.remove();
    });

    for (const peer of peersArr) {
      const isSelf = peer.id === client.peerId;
      const stream = isSelf ? state.localCallStream : state.remoteCallStreams.get(peer.id);
      const hasVid = Boolean(
        stream &&
          stream.getVideoTracks().some((t) => t.readyState === 'live') &&
          (isSelf ? state.camOn : peer.state?.camOn !== false)
      );

      let tile = document.getElementById(`webTile_${peer.id}`);
      let vid;
      let av;
      let lbl;
      if (!tile) {
        tile = document.createElement('div');
        tile.id = `webTile_${peer.id}`;
        vid = document.createElement('video');
        vid.autoplay = true;
        vid.playsInline = true;
        av = document.createElement('div');
        av.className = 'tile-avatar';
        lbl = document.createElement('div');
        lbl.className = 'tile-label';
        tile.appendChild(vid);
        tile.appendChild(av);
        tile.appendChild(lbl);
        box.appendChild(tile);
      } else {
        vid = tile.querySelector('video');
        av = tile.querySelector('.tile-avatar');
        lbl = tile.querySelector('.tile-label');
      }

      tile.className = `call-tile${isSelf ? ' self' : ''}${isSelf && state.facingMode === 'environment' ? ' rear-cam' : ''}${state.speakingPeers.has(peer.id) ? ' speaking' : ''}`;
      // Voice output plays reliably on #webRemoteAudioBin <audio> elements even if tiles collapse in landscape
      vid.muted = true;
      if (vid.srcObject !== (stream || null)) {
        vid.srcObject = stream || null;
        if (stream) vid.play().catch(() => {});
      } else if (stream && vid.paused) {
        vid.play().catch(() => {});
      }
      vid.classList.toggle('video-off', !hasVid);
      av.classList.toggle('hidden', hasVid);
      const avPhoto = typeof peer.avatar === 'string' && peer.avatar.startsWith('data:image/') ? peer.avatar : '';
      const avKey = `${peer.color || '#0a84ff'}|${avPhoto ? avPhoto.length : (peer.name || 'G')[0].toUpperCase()}`;
      if (av.dataset.avatarKey !== avKey) {
        av.dataset.avatarKey = avKey;
        av.style.background = peer.color || '#0a84ff';
        av.textContent = '';
        if (avPhoto) {
          const img = document.createElement('img');
          img.className = 'avatar-img';
          img.alt = '';
          img.src = avPhoto;
          av.appendChild(img);
        } else {
          av.textContent = (peer.name || 'G')[0].toUpperCase();
        }
      }
      const lblKey = `${peer.state?.micOn ? 1 : 0}|${peer.name}|${peer.isHost ? 1 : 0}|${isSelf ? 1 : 0}`;
      if (lbl.dataset.lblKey !== lblKey) {
        lbl.dataset.lblKey = lblKey;
        lbl.innerHTML = `${Icons.icon(peer.state?.micOn ? 'mic' : 'mic-off', { size: 10 })}<span>${escapeHtml(peer.name)}${peer.isHost ? ' [Host]' : ''}${isSelf ? ' (You)' : ''}</span>`;
      }
    }
  }

  function renderChatMessage(msg) {
    const list = $('webChatList');
    const isMine = msg.senderId === client.peerId;
    const row = document.createElement('div');
    row.className = `chat-msg${isMine ? ' mine' : ''}`;
    const ts = typeof msg.movieTimestamp === 'number' ? `[${formatTimecode(msg.movieTimestamp)}] ` : '';
    row.innerHTML = `<strong style="color:${isMine ? '#fff' : escapeHtml(msg.senderColor || '#0a84ff')}">${escapeHtml(msg.senderName)}</strong>`;
    const txt = document.createElement('div');
    txt.className = `text ${msg.spoiler ? 'spoiler' : ''}`;
    if (ts) txt.appendChild(document.createTextNode(ts));
    Icons.appendFormattedChatText(txt, msg.text || '');
    if (msg.spoiler) txt.addEventListener('click', () => txt.classList.toggle('revealed'));
    row.appendChild(txt);

    if (msg.attachment) {
      const img = document.createElement('img');
      img.src = client.getAttachmentUrl(msg.attachment.id);
      row.appendChild(img);
    }

    if (msg.sharedFile) {
      const fileUrl = msg.sharedFile.inlineDataUrl || client.getSharedFileUrl(msg.sharedFile.id);
      if (fileUrl) {
        const bytes = Number(msg.sharedFile.size) || 0;
        const sizeStr =
          bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
        const card = document.createElement('div');
        card.className = 'chat-file-card';
        card.innerHTML = `
          <div class="chat-file-left">
            ${Icons.icon('file-doc', { size: 15 })}
            <div>
              <strong class="chat-file-name">${escapeHtml(msg.sharedFile.name)}</strong>
              <span class="chat-file-size">${sizeStr}</span>
            </div>
          </div>
          <a class="chat-file-download" href="${escapeHtml(fileUrl)}" download="${escapeHtml(msg.sharedFile.name || 'shared-file')}">
            ${Icons.icon('download', { size: 12 })}
            <span>Save</span>
          </a>
        `;
        row.appendChild(card);
      }
    }

    list.appendChild(row);
    list.scrollTop = list.scrollHeight;
  }

  function spawnReaction(emoji, who) {
    const layer = $('webReactionLayer');
    const el = document.createElement('div');
    el.className = 'floating-reaction';
    el.style.left = `${15 + Math.random() * 70}%`;
    el.innerHTML = `<span class="emoji">${Icons.reaction(emoji, { size: 22 })}</span><span class="who">${escapeHtml(who || '')}</span>`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  document.querySelectorAll('.react-btn').forEach((btn) => {
    btn.addEventListener('click', () => client.sendReaction(btn.dataset.reaction || btn.dataset.emoji));
  });

  $('webSpoilerBtn').addEventListener('click', () => {
    state.spoiler = !state.spoiler;
    $('webSpoilerBtn').style.background = state.spoiler ? '#0a84ff' : '';
  });

  function sendWebChat() {
    const text = $('webChatInput').value.trim();
    if (!text) return;
    client.sendChatMessage({ text, spoiler: state.spoiler });
    $('webChatInput').value = '';
    state.spoiler = false;
    $('webSpoilerBtn').style.background = '';
  }

  $('webAttachFileBtn').addEventListener('click', () => {
    $('webAnyFileInput').click();
  });

  $('webAnyFileInput').addEventListener('change', async () => {
    const file = $('webAnyFileInput').files && $('webAnyFileInput').files[0];
    $('webAnyFileInput').value = '';
    if (!file) return;
    try {
      showToast(`Uploading "${file.name}"...`);
      const shared = await client.uploadSharedFile(file);
      if (shared) {
        client.sendChatMessage({ text: '', sharedFile: shared });
        showToast(`Shared "${shared.name}" with room!`);
      }
    } catch (err) {
      showToast(err.message || 'File upload failed');
    }
  });

  $('webSendChatBtn').addEventListener('click', sendWebChat);
  $('webChatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendWebChat();
  });

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    $('webShareScreenBtn').classList.add('hidden');
  }

  function dismissWebWelcome() {
    const splash = $('welcomeSplashOverlay');
    if (!splash || splash.classList.contains('hidden')) return;
    splash.classList.add('leaving');
    setTimeout(() => splash.classList.add('hidden'), 520);
  }
  const hasNativeBridge = Boolean(window.WtAndroidBridge);
  if (hasNativeBridge) {
    $('welcomeSplashOverlay')?.classList.add('hidden');
  }
  const webSplashTimer = hasNativeBridge ? null : setTimeout(dismissWebWelcome, 2500);
  $('welcomeContinueBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (webSplashTimer) clearTimeout(webSplashTimer);
    dismissWebWelcome();
  });
  $('welcomeSplashOverlay')?.addEventListener('click', () => {
    if (webSplashTimer) clearTimeout(webSplashTimer);
    dismissWebWelcome();
  });

  function updateWebAdminUi() {
    const count = client.peers.size || 1;
    if ($('webAdminBtn')) {
      $('webAdminBtn').innerHTML = client.isHost
        ? Icons.label('crown', `Admin (${count})`, { size: 13 })
        : Icons.label('people', `People (${count})`, { size: 13 });
      $('webAdminBtn').classList.toggle('btn-accent', client.isHost);
      $('webAdminBtn').classList.toggle('btn-secondary', !client.isHost);
    }
    $('webHostControlsBar')?.classList.toggle('hidden', !client.isHost);
    if ($('webAdminModalTitle')) {
      $('webAdminModalTitle').textContent = client.isHost ? `Host Admin & People (${count})` : `People in Room (${count})`;
    }
    if ($('webAdminHintText')) {
      $('webAdminHintText').textContent = client.isHost
        ? 'Mute mics, toggle cameras, lock playback/entry, or transfer Host'
        : 'Live participants in this WatchTogether room';
    }
    if ($('webAdminHostLockBtn')) {
      $('webAdminHostLockBtn').innerHTML = Icons.label(
        state.hostLock ? 'lock' : 'unlock',
        state.hostLock ? 'Playback Locked' : 'Playback Open',
        { size: 12 }
      );
      $('webAdminHostLockBtn').classList.toggle('active-lock', state.hostLock);
    }
    if ($('webAdminEntryLockBtn')) {
      $('webAdminEntryLockBtn').innerHTML = Icons.label(
        state.entryLocked ? 'lock' : 'unlock',
        state.entryLocked ? 'Entry Locked' : 'Room Open',
        { size: 12 }
      );
      $('webAdminEntryLockBtn').classList.toggle('active-lock', state.entryLocked);
    }
    if (!$('webAdminModal')?.classList.contains('hidden')) {
      renderWebPeopleList();
    }
  }

  function renderWebPeopleList() {
    const list = $('webPeopleList');
    if (!list) return;
    const peers = Array.from(client.peers.values());
    list.innerHTML = '';
    peers.forEach((p) => {
      const isSelf = p.id === client.peerId;
      const row = document.createElement('div');
      row.className = 'web-person-row';
      row.innerHTML = `
        <div class="web-person-info">
          <div class="web-person-name">
            <span>${escapeHtml(p.name)}${isSelf ? ' (You)' : ''}</span>
            ${p.isHost ? '<span class="web-host-pill">Host</span>' : ''}
          </div>
          <div class="web-person-sub">
            ${Icons.icon(p.clientType === 'web' ? 'globe' : 'laptop', { size: 11 })}
            <span>${p.clientType === 'web' ? 'Phone / Web' : 'PC Desktop'}</span>
            ${Icons.icon(p.state?.micOn ? 'mic' : 'mic-off', { size: 11 })}
            ${p.state?.camOn ? Icons.icon('video', { size: 11 }) : ''}
          </div>
        </div>
        <div class="web-person-btns"></div>
      `;
      if (client.isHost && !isSelf) {
        const btns = row.querySelector('.web-person-btns');
        const makeBtn = (label, cls, action) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = cls;
          b.textContent = label;
          b.addEventListener('click', () => client.sendHostAction(p.id, action));
          return b;
        };
        btns.appendChild(makeBtn('Mute', 'btn btn-secondary btn-xs', 'force-mute'));
        btns.appendChild(makeBtn('Cam Off', 'btn btn-secondary btn-xs', 'force-cam-off'));
        btns.appendChild(makeBtn('Make Host', 'btn btn-accent btn-xs', 'make-host'));
        btns.appendChild(makeBtn('Kick', 'btn btn-danger btn-xs', 'kick'));
      }
      list.appendChild(row);
    });
  }

  function openWebAdminModal() {
    $('webAdminModal')?.classList.remove('hidden');
    updateWebAdminUi();
    renderWebPeopleList();
  }
  function closeWebAdminModal() {
    $('webAdminModal')?.classList.add('hidden');
  }
  $('webAdminBtn')?.addEventListener('click', openWebAdminModal);
  $('webCloseAdminBtn')?.addEventListener('click', closeWebAdminModal);
  $('webAdminDoneBtn')?.addEventListener('click', closeWebAdminModal);
  $('webAdminModal')?.addEventListener('click', (e) => {
    if (e.target === $('webAdminModal')) closeWebAdminModal();
  });
  $('webAdminMuteAllBtn')?.addEventListener('click', () => {
    client.sendHostAction('*', 'mute-all');
    showToast('Muted all guests.');
  });
  $('webAdminHostLockBtn')?.addEventListener('click', () => {
    const next = !state.hostLock;
    client.sendSyncUpdate(next ? 'host-lock' : 'host-unlock', { hostLock: next });
    showToast(next ? 'Playback controls locked to Host.' : 'Everyone can control playback now.');
  });
  $('webAdminEntryLockBtn')?.addEventListener('click', () => {
    const next = !state.entryLocked;
    client.sendHostAction('*', 'toggle-entry-lock', { value: next });
    showToast(next ? 'Room entry locked — no new guests can join.' : 'Room entry unlocked.');
  });
  $('webAdminClearStageBtn')?.addEventListener('click', () => {
    client.sendHostAction('*', 'clear-stage');
    showToast('Stage cleared for everyone.');
  });

  function openWebGuide() {
    $('webGuideModal')?.classList.remove('hidden');
  }
  function closeWebGuide() {
    $('webGuideModal')?.classList.add('hidden');
  }
  $('webJoinGuideBtn')?.addEventListener('click', openWebGuide);
  $('webTheaterGuideBtn')?.addEventListener('click', openWebGuide);
  $('webCloseGuideBtn')?.addEventListener('click', closeWebGuide);
  $('webGuideOkBtn')?.addEventListener('click', closeWebGuide);
  $('webGuideModal')?.addEventListener('click', (e) => {
    if (e.target === $('webGuideModal')) closeWebGuide();
  });
  document.addEventListener('click', (e) => {
    const ext = e.target.closest('[data-external-url]');
    if (ext && window.WtAndroidBridge && typeof window.WtAndroidBridge.openExternalUrl === 'function') {
      e.preventDefault();
      window.WtAndroidBridge.openExternalUrl(ext.dataset.externalUrl);
    }
  });

  window.__wtWebDebug = { client, state, renderCallTiles };
  Icons.hydrate(document);
  updateMediaButtons();
  loadRoomInfo().then(() => {
    const params = new URLSearchParams(location.search);
    const paramName = (params.get('name') || '').trim();
    if (paramName && $('webNameInput')) {
      $('webNameInput').value = paramName.slice(0, 28);
      $('webNameInput').dataset.wtPrefilled = '1';
    }
    const wantMic = params.get('wtMic') === '1';
    const wantCam = params.get('wtCam') === '1';
    if ((wantMic || wantCam) && window.isSecureContext) {
      params.delete('wtMic');
      params.delete('wtCam');
      const cleanedSearch = params.toString();
      const cleanedUrl = `${location.pathname}${cleanedSearch ? `?${cleanedSearch}` : ''}${location.hash}`;
      history.replaceState(null, '', cleanedUrl);
      state.micOn = wantMic;
      state.camOn = wantCam;
      rebuildCallStream();
    }
    if (params.get('autojoin') === '1' && $('webPasscodeRow')?.classList.contains('hidden')) {
      $('webJoinSubmitBtn')?.click();
    }
  });
})();
