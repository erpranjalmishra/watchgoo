(function () {
  const { WatchTogetherClient, WatchTogetherHelpers: Helpers, WatchTogetherIcons: Icons } = window;
  const { formatTimecode, parseInviteString } = Helpers;

  const client = new WatchTogetherClient();

  // App runtime state
  const state = {
    inTheater: false,
    isHostSession: false,
    hostedInfo: null, // { port, room, preferredIp, adapters }
    selectedColor: '#0a84ff',
    avatarDataUrl: '',
    profileOnboarded: false,
    pinPromptDismissed: false,
    profileSaveTimer: null,
    camOn: false,
    micOn: false,
    localCallStream: null,
    localStageStream: null,
    remoteCallStreams: new Map(), // peerId -> MediaStream
    remoteStageStreams: new Map(), // peerId -> MediaStream
    speakingPeers: new Set(),
    peerAudioAnalysers: new Map(),
    audioCtx: null,
    movieVolume: 1,
    voiceVolume: 1,
    autoDuck: false,
    duckLevel: 0.35,
    ducked: false,
    duckTimer: null,
    activeStageMode: 'idle', // 'idle' | 'cobrowse' | 'local-file' | 'screen-share' | 'audio-share'
    stageAudioOnly: false,
    auxStageTracksToStop: [],
    layoutMode: 'theater', // 'theater' | 'grid'
    sidebarOpen: true,
    activeSideTab: 'chat',
    unreadChat: 0,
    spoilerMode: false,
    replyTo: null,
    pendingAttachment: null,
    pendingSharedFile: null,
    typingTimer: null,
    isTyping: false,
    suppressLocalVideoUntil: 0,
    suppressLocalPlayOnce: false,
    suppressLocalPauseOnce: false,
    programmaticLocalSeekPending: false,
    localAutoplayBlockedPaused: false,
    suppressCobrowseUntil: 0,
    adBlockEnabled: localStorage.getItem('wt_cobrowse_adblock') !== '0',
    useLocalHttpsInvite: false,
    lastSyncedMediaVersion: -1,
    pendingLocalMediaSync: null,
    savedLocalMovieSession: null,
    currentLocalMovieInfo: null,
    localCaptureToken: 0,
    lastCobrowseUrl: '',
    autoOptimizeQuality: false,
    lastAutoAdaptAt: 0,
    netMonitorTimer: null,
    tunnelUrl: null,
    selfStagePreviewVisible: false,
    userSelectedCam: false,
    userSelectedMic: false,
    acquiringCallStream: false,
    selectedCamId: '',
    selectedMicId: '',
    availableCams: [],
    availableMics: [],
    callStreamBusy: false,
    callStreamPending: false,
    callQuality: 'sd',
    streamQuality: 'hd',
    streamContentHint: 'motion',
    micMode: 'music-safe',
    statsTimer: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showToast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function buildIceServers() {
    const servers = [...Helpers.DEFAULT_ICE_SERVERS];
    const turnUrl = $('turnUrlInput').value.trim();
    if (turnUrl) {
      const entry = { urls: turnUrl };
      const user = $('turnUserInput').value.trim();
      const pass = $('turnPassInput').value.trim();
      if (user) entry.username = user;
      if (pass) entry.credential = pass;
      servers.push(entry);
    }
    return servers;
  }

  // ==================== MEDIA DEVICES & CALL STREAM ====================
  function isVirtualDeviceLabel(label) {
    return /camera share|audio share|virtual|obs|droidcam|iriun|snap|manycam|epoccam|stereo mix|wave out|what u hear|vb-audio|voicemeeter|cable output|blackhole|soundflower|krisp|nvidia broadcast|steelseries sonar|razer synapse/i.test(
      label || ''
    );
  }

  function isBluetoothHandsFreeLabel(label) {
    const s = String(label || '');
    if (!s) return false;
    if (/bluetooth|hands[- ]?free|\bhfp\b|\bag audio\b/i.test(s)) return true;
    return !/\busb\b/i.test(s) && /\b(airpods|galaxy buds|freebuds|earbuds)\b/i.test(s);
  }

  function stripDevicePrefix(label) {
    return String(label || '')
      .replace(/^(default|communications)\s*-\s*/i, '')
      .trim()
      .toLowerCase();
  }

  function getAudioInputTier(dev, defaultHardwareBase = '') {
    const label = dev?.label || '';
    if (isVirtualDeviceLabel(label)) return 5;
    if (isBluetoothHandsFreeLabel(label)) {
      return dev?.deviceId === 'default' || dev?.deviceId === 'communications' ? 4 : 3;
    }
    const isAlias = dev?.deviceId === 'default' || dev?.deviceId === 'communications';
    if (isAlias) return 2;
    if (defaultHardwareBase && stripDevicePrefix(label) === defaultHardwareBase) return 0;
    return 1;
  }

  function sortHardwareFirst(list, kind = 'videoinput') {
    if (kind === 'audioinput') {
      const defaultDev = list.find((d) => d.deviceId === 'default');
      const defaultLabel = defaultDev?.label || '';
      const defaultIsRealHardware =
        defaultDev && !isVirtualDeviceLabel(defaultLabel) && !isBluetoothHandsFreeLabel(defaultLabel);
      const defaultHardwareBase = defaultIsRealHardware ? stripDevicePrefix(defaultLabel) : '';
      return [...list].sort((a, b) => getAudioInputTier(a, defaultHardwareBase) - getAudioInputTier(b, defaultHardwareBase));
    }
    return [...list].sort((a, b) => {
      const av = isVirtualDeviceLabel(a.label) ? 1 : 0;
      const bv = isVirtualDeviceLabel(b.label) ? 1 : 0;
      return av - bv;
    });
  }

  function syncDeviceSelects(kind, deviceId) {
    if (!deviceId) return;
    const ids = kind === 'video' ? ['lobbyCamSelect', 'callCamSelect'] : ['lobbyMicSelect', 'callMicSelect'];
    for (const elId of ids) {
      const el = $(elId);
      if (el && Array.from(el.options).some((o) => o.value === deviceId)) {
        el.value = deviceId;
      }
    }
  }

  let refreshDevicesPromise = null;
  let refreshDevicesQueued = false;

  async function refreshMediaDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    if (refreshDevicesPromise) {
      refreshDevicesQueued = true;
      return refreshDevicesPromise;
    }
    refreshDevicesPromise = (async () => {
      do {
        refreshDevicesQueued = false;
        await performRefreshMediaDevices();
      } while (refreshDevicesQueued);
    })().finally(() => {
      refreshDevicesPromise = null;
    });
    return refreshDevicesPromise;
  }

  async function performRefreshMediaDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = sortHardwareFirst(devices.filter((d) => d.kind === 'videoinput'), 'videoinput');
      const mics = sortHardwareFirst(devices.filter((d) => d.kind === 'audioinput'), 'audioinput');
      const speakers = devices.filter((d) => d.kind === 'audiooutput');

      state.availableCams = cams;
      state.availableMics = mics;

      const fillSelect = (selectEl, list, fallbackLabel, preferredId) => {
        if (!selectEl) return;
        const prev = preferredId || selectEl.value;
        selectEl.innerHTML = '';
        if (list.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = `No ${fallbackLabel} detected`;
          selectEl.appendChild(opt);
          return;
        }
        list.forEach((dev, idx) => {
          const opt = document.createElement('option');
          opt.value = dev.deviceId;
          opt.textContent = dev.label || `${fallbackLabel} ${idx + 1}`;
          selectEl.appendChild(opt);
        });
        if (prev && list.some((d) => d.deviceId === prev)) {
          selectEl.value = prev;
        }
      };

      const selectedCamObj = cams.find((c) => c.deviceId === state.selectedCamId);
      if ((!selectedCamObj || (!state.userSelectedCam && isVirtualDeviceLabel(selectedCamObj.label))) && cams[0]?.deviceId) {
        const hwCam = cams.find((c) => !isVirtualDeviceLabel(c.label));
        if (!selectedCamObj || hwCam) state.selectedCamId = (hwCam || cams[0]).deviceId;
      }

      const selectedMicObj = mics.find((m) => m.deviceId === state.selectedMicId);
      const preferredHwMic = mics.find((m) => getAudioInputTier(m) <= 2);
      const selectedMicSuboptimal =
        !state.userSelectedMic && selectedMicObj && getAudioInputTier(selectedMicObj) >= 3 && Boolean(preferredHwMic);
      if ((!selectedMicObj || selectedMicSuboptimal) && mics[0]?.deviceId) {
        state.selectedMicId = (preferredHwMic || mics[0]).deviceId;
      }

      fillSelect($('lobbyCamSelect'), cams, 'Camera', state.selectedCamId);
      fillSelect($('callCamSelect'), cams, 'Camera', state.selectedCamId);
      fillSelect($('lobbyMicSelect'), mics, 'Microphone', state.selectedMicId);
      fillSelect($('callMicSelect'), mics, 'Microphone', state.selectedMicId);
      fillSelect($('callSpeakerSelect'), speakers, 'Speaker', '');
    } catch {
      // Ignore permission errors before user grants access
    }
  }

  function ensureAudioContext() {
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) state.audioCtx = new Ctx();
    }
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function attachSpeakingAnalyser(peerId, stream, onReport) {
    detachSpeakingAnalyser(peerId);
    if (!stream || stream.getAudioTracks().length === 0) return;
    const ctx = ensureAudioContext();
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
      }, 105);

      state.peerAudioAnalysers.set(peerId, { source, analyser, timer, vad });
    } catch {
      // ignore
    }
  }

  function detachSpeakingAnalyser(peerId) {
    const existing = state.peerAudioAnalysers.get(peerId);
    if (!existing) return;
    clearInterval(existing.timer);
    try {
      existing.source.disconnect();
    } catch {
      // ignore
    }
    state.peerAudioAnalysers.delete(peerId);
  }

  function updateAutoDucking() {
    const anyRemoteSpeaking = Array.from(state.speakingPeers).some((id) => id !== client.peerId);
    if (state.autoDuck && anyRemoteSpeaking) {
      if (!state.ducked) {
        state.ducked = true;
        applyMovieVolumes();
      }
      if (state.duckTimer) clearTimeout(state.duckTimer);
      state.duckTimer = setTimeout(() => {
        const stillSpeaking = Array.from(state.speakingPeers).some((id) => id !== client.peerId);
        if (!stillSpeaking || !state.autoDuck) {
          state.ducked = false;
          applyMovieVolumes();
        } else {
          updateAutoDucking();
        }
      }, 600);
    } else if ((!state.autoDuck || !anyRemoteSpeaking) && state.ducked) {
      if (state.duckTimer) clearTimeout(state.duckTimer);
      state.duckTimer = setTimeout(() => {
        state.ducked = false;
        applyMovieVolumes();
      }, 450);
    }
  }

  function applyMovieVolumes() {
    const targetFactor = Number(state.duckLevel) > 0 ? Number(state.duckLevel) : 0.35;
    const factor = state.ducked ? targetFactor : 1;
    const effective = Math.max(0, Math.min(1, state.movieVolume * factor));
    const localVid = $('localVideoPlayer');
    const stageVid = $('remoteStageVideo');
    localVid.volume = effective;
    stageVid.volume = effective;
    $('stageVolumeSlider').value = String(state.movieVolume);

    const webview = $('coBrowserWebview');
    if (webview && state.activeStageMode === 'cobrowse') {
      try {
        webview.executeJavaScript(
          `document.querySelectorAll('video,audio').forEach(el => { try { el.volume = ${effective.toFixed(3)}; } catch(_) {} });`
        ).catch(() => {});
      } catch {
        // ignore
      }
    }

    const sinkId = $('callSpeakerSelect')?.value;
    if (sinkId) {
      if (typeof localVid.setSinkId === 'function') localVid.setSinkId(sinkId).catch(() => {});
      if (typeof stageVid.setSinkId === 'function') stageVid.setSinkId(sinkId).catch(() => {});
    }
  }

  function buildVideoConstraints(camId) {
    const preset = client.getCallQualityPreset();
    const base = {
      width: { ideal: preset.width },
      height: { ideal: preset.height },
      frameRate: { ideal: preset.frameRate },
    };
    if (camId) base.deviceId = { ideal: camId };
    return base;
  }

  function buildAudioConstraints(micId) {
    return Helpers.buildMicAudioConstraints(state.micMode, micId);
  }

  function getMicModeMeta(mode) {
    if (mode === 'studio') {
      return {
        icon: 'sliders',
        label: 'Studio Raw',
        toast: 'Studio Stereo Raw active — all noise suppression, AGC & echo cancellation off (best with headphones)',
        btnClass: 'ctrl-btn on',
      };
    }
    if (mode === 'voice') {
      return {
        icon: 'waveform',
        label: 'Voice Filter',
        toast: 'Voice Filter active — speech noise suppression enabled (may suppress instruments)',
        btnClass: 'ctrl-btn',
      };
    }
    return {
      icon: 'music',
      label: 'Music Safe',
      toast: 'Music & Instrument Safe active — zero noise suppression or AGC, 48kHz stereo Opus',
      btnClass: 'ctrl-btn on',
    };
  }

  function updateAudioModeUI() {
    const meta = getMicModeMeta(state.micMode);
    if ($('callMusicBtn')) {
      $('callMusicBtn').innerHTML = Icons.label(meta.icon, meta.label, { size: 14 });
      $('callMusicBtn').className = meta.btnClass;
    }
    if ($('micProcessingSelect')) {
      $('micProcessingSelect').value = state.micMode;
    }
    if ($('autoDuckCheckbox')) {
      $('autoDuckCheckbox').checked = Boolean(state.autoDuck);
    }
    if ($('duckLevelSelect')) {
      $('duckLevelSelect').value = String(state.duckLevel ?? 0.35);
    }
    if ($('callDuckBtn')) {
      const pct = Math.round((Number(state.duckLevel) || 0.35) * 100);
      $('callDuckBtn').className = `ctrl-btn ${state.autoDuck ? 'on' : ''}`;
      $('callDuckBtn').innerHTML = Icons.label('volume', state.autoDuck ? `Duck ${pct}%` : 'Duck Off', { size: 14 });
    }
  }

  async function applyMicAudioMode(mode, { announce = true } = {}) {
    state.micMode = mode === 'studio' || mode === 'voice' ? mode : 'music-safe';
    updateAudioModeUI();
    await client.setAudioMusicMode(state.micMode !== 'voice');
    if (state.micOn) {
      await rebuildLocalCallStream();
    }
    if (announce) {
      showToast(getMicModeMeta(state.micMode).toast, 'success');
    }
  }

  function showDevicePrivacyAlert(kindLabel, rawErr) {
    const isSystemDenied = /permission denied by system|notallowederror/i.test(rawErr?.name + ' ' + rawErr?.message);
    const msg = isSystemDenied
      ? `Windows Privacy Settings blocked ${kindLabel} access (${rawErr.message}). Allow desktop apps to access your ${kindLabel} in Windows Privacy Settings, or check your laptop's camera shutter key.`
      : `${kindLabel} error: ${rawErr?.message || 'Device unavailable'}`;

    $('lobbyDeviceAlertText').textContent = msg;
    $('lobbyDeviceAlert').classList.remove('hidden');
    $('callDeviceAlertText').textContent = msg;
    $('callDeviceAlert').classList.remove('hidden');
    showToast(msg, 'error');
  }

  function clearDevicePrivacyAlert() {
    $('lobbyDeviceAlert').classList.add('hidden');
    $('callDeviceAlert').classList.add('hidden');
  }

  $('lobbyOpenCamPrivacyBtn').addEventListener('click', () => {
    window.watchAPI.openExternal('ms-settings:privacy-webcam');
  });
  $('settingsOpenCamPrivacyBtn').addEventListener('click', () => {
    window.watchAPI.openExternal('ms-settings:privacy-webcam');
  });
  $('settingsOpenMicPrivacyBtn').addEventListener('click', () => {
    window.watchAPI.openExternal('ms-settings:privacy-microphone');
  });

  async function probeAudioStreamSignal(stream, timeoutMs = 420) {
    const track = stream?.getAudioTracks?.()[0];
    if (!track || track.readyState !== 'live') {
      return { measured: true, active: false, maxPeak: 0 };
    }
    const ctx = ensureAudioContext();
    if (!ctx) return { measured: false, active: true, maxPeak: 0 };
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    if (ctx.state !== 'running') {
      return { measured: false, active: true, maxPeak: 0 };
    }

    let source = null;
    let analyser = null;
    try {
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const deadline = Date.now() + timeoutMs;
      let maxPeak = 0;

      while (Date.now() < deadline && track.readyState === 'live') {
        analyser.getFloatTimeDomainData(buf);
        for (let i = 0; i < buf.length; i += 1) {
          const abs = Math.abs(buf[i]);
          if (abs > maxPeak) maxPeak = abs;
        }
        if (maxPeak > 1e-5) {
          return { measured: true, active: true, maxPeak };
        }
        await new Promise((r) => setTimeout(r, 35));
      }
      return { measured: true, active: maxPeak > 1e-5, maxPeak };
    } catch {
      return { measured: false, active: true, maxPeak: 0 };
    } finally {
      try {
        source?.disconnect();
        analyser?.disconnect();
      } catch {
        // ignore cleanup errors
      }
    }
  }

  async function tryEachDevice(kind, preferredId, buildFn, { allowSignalFailover = true } = {}) {
    const list = kind === 'video' ? state.availableCams : state.availableMics;
    const candidates = [];
    if (preferredId) candidates.push(preferredId);
    if (kind !== 'audio' || !state.userSelectedMic || !preferredId) {
      for (const dev of list) {
        if (dev.deviceId && dev.deviceId !== preferredId) candidates.push(dev.deviceId);
      }
      candidates.push(null); // generic default fallback
    }

    let lastErr = null;
    let silentFallback = null;
    let bypassedSilentLabel = '';

    try {
      for (let cIdx = 0; cIdx < candidates.length; cIdx += 1) {
        const devId = candidates[cIdx];
        const hasMoreRealCandidates = cIdx < candidates.length - 1;
        const attemptList = [];
        attemptList.push(devId ? { ...buildFn(devId), deviceId: { exact: devId } } : buildFn(null));
        if (kind === 'audio') {
          attemptList.push(
            devId
              ? {
                  echoCancellation: true,
                  noiseSuppression: state.micMode === 'voice',
                  autoGainControl: true,
                  channelCount: { ideal: 1 },
                  deviceId: { exact: devId },
                }
              : { echoCancellation: true, noiseSuppression: state.micMode === 'voice', autoGainControl: true }
          );
          attemptList.push(devId ? { deviceId: { exact: devId } } : true);
        } else if (devId) {
          attemptList.push({ deviceId: { exact: devId } });
        }

        for (const constraint of attemptList) {
          let s = null;
          try {
            s = await navigator.mediaDevices.getUserMedia(
              kind === 'video' ? { video: constraint, audio: false } : { audio: constraint, video: false }
            );
            const tracks = kind === 'video' ? s.getVideoTracks() : s.getAudioTracks();
            if (tracks.length === 0) {
              s.getTracks().forEach((t) => t.stop());
              continue;
            }

            const track = tracks[0];
            const actualId = track.getSettings?.().deviceId || devId;

            if (kind === 'audio' && allowSignalFailover && hasMoreRealCandidates && !state.userSelectedMic) {
              const probe = await probeAudioStreamSignal(s, 420);
              if (probe.measured && !probe.active) {
                if (!silentFallback) {
                  silentFallback = { stream: s, usedId: actualId, label: track.label || 'Previous microphone' };
                } else {
                  s.getTracks().forEach((t) => t.stop());
                }
                if (!bypassedSilentLabel) {
                  bypassedSilentLabel = track.label || 'Previous microphone';
                }
                break; // Try next audio candidate instead of retrying constraints on dead hardware
              }
            }

            if (silentFallback) {
              silentFallback.stream.getTracks().forEach((t) => t.stop());
              silentFallback = null;
            }

            let silentWarning = '';
            if (kind === 'audio' && state.userSelectedMic) {
              const probe = await probeAudioStreamSignal(s, 320);
              if (probe.measured && !probe.active) {
                silentWarning = `Selected mic (${track.label || 'Microphone'}) is receiving 0 audio frames. Check mic mute or choose another mic in Settings.`;
              }
            }

            if (actualId) {
              if (kind === 'video') state.selectedCamId = actualId;
              else state.selectedMicId = actualId;
              syncDeviceSelects(kind, actualId);
            }

            if (bypassedSilentLabel && track.label && track.label !== bypassedSilentLabel) {
              showToast(`Switched mic to ${track.label} (${bypassedSilentLabel} had no signal).`, 'info');
            }

            const result = { stream: s, usedId: actualId, silentWarning };
            s = null;
            return result;
          } catch (err) {
            if (s) s.getTracks().forEach((t) => t.stop());
            lastErr = err;
          }
        }
      }

      if (silentFallback) {
        const fb = silentFallback;
        silentFallback = null;
        if (fb.usedId) {
          state.selectedMicId = fb.usedId;
          syncDeviceSelects('audio', fb.usedId);
        }
        return {
          stream: fb.stream,
          usedId: fb.usedId,
          silentWarning: `Microphone active (${fb.label}), but receiving 0 audio frames. Check your physical mic mute key or pick another mic in Settings.`,
        };
      }

      throw lastErr || new Error(`No working ${kind} device found`);
    } finally {
      if (silentFallback) {
        silentFallback.stream.getTracks().forEach((t) => t.stop());
      }
    }
  }

  async function acquireMediaStreamSafe(wantVideo, wantAudio, camId, micId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Media devices API unavailable');
    }
    const needEnum = (wantAudio && state.availableMics.length === 0) || (wantVideo && state.availableCams.length === 0);
    if (needEnum) {
      await refreshMediaDevices();
    }

    const targetCamId = camId || state.selectedCamId;
    const targetMicId = micId || state.selectedMicId;

    const tracks = [];
    let gotVideo = false;
    let gotAudio = false;
    let videoErr = null;
    let audioErr = null;
    let audioSilentWarning = '';

    if (wantAudio) {
      try {
        const { stream, silentWarning } = await tryEachDevice('audio', targetMicId, buildAudioConstraints);
        stream.getAudioTracks().forEach((t) => tracks.push(t));
        gotAudio = tracks.some((t) => t.kind === 'audio');
        audioSilentWarning = silentWarning || '';
      } catch (err) {
        audioErr = err;
      }
    }

    if (wantVideo) {
      try {
        const { stream } = await tryEachDevice('video', targetCamId, buildVideoConstraints);
        stream.getVideoTracks().forEach((t) => tracks.push(t));
        gotVideo = tracks.some((t) => t.kind === 'video');
      } catch (err) {
        videoErr = err;
      }
    }

    if (tracks.length === 0) {
      throw videoErr || audioErr || new Error('Could not open camera or microphone');
    }

    return {
      stream: new MediaStream(tracks),
      gotVideo,
      gotAudio,
      videoErr,
      audioErr,
      audioSilentWarning,
    };
  }

  async function rebuildLocalCallStream() {
    if (state.callStreamBusy) {
      state.callStreamPending = true;
      return;
    }
    state.callStreamBusy = true;
    try {
      do {
        state.callStreamPending = false;
        await performRebuildLocalCallStream();
      } while (state.callStreamPending);
    } finally {
      state.callStreamBusy = false;
    }
  }

  async function performRebuildLocalCallStream() {
    if (state.localCallStream) {
      state.localCallStream.getTracks().forEach((t) => t.stop());
      state.localCallStream = null;
    }
    detachSpeakingAnalyser('self-local');

    if (!state.camOn && !state.micOn) {
      state.acquiringCallStream = false;
      $('lobbyMicLevel').style.width = '0%';
      $('theaterMicMeter').style.width = '0%';
      updateCallMediaUI();
      await client.setLocalCallStream(null);
      if (state.inTheater) client.sendPeerState({ camOn: false, micOn: false, speaking: false });
      return;
    }

    state.acquiringCallStream = true;
    updateCallMediaUI();

    const camId = state.selectedCamId || (state.inTheater ? $('callCamSelect').value : $('lobbyCamSelect').value);
    const micId = state.selectedMicId || (state.inTheater ? $('callMicSelect').value : $('lobbyMicSelect').value);

    try {
      const { stream, gotVideo, gotAudio, videoErr, audioErr, audioSilentWarning } = await acquireMediaStreamSafe(
        state.camOn,
        state.micOn,
        camId,
        micId
      );

      state.acquiringCallStream = false;

      if (state.camOn && !gotVideo) {
        state.camOn = false;
        showDevicePrivacyAlert('Camera', videoErr);
      } else if (state.micOn && !gotAudio) {
        state.micOn = false;
        showDevicePrivacyAlert('Microphone', audioErr);
      } else if (audioSilentWarning) {
        $('lobbyDeviceAlertText').textContent = audioSilentWarning;
        $('lobbyDeviceAlert').classList.remove('hidden');
        $('callDeviceAlertText').textContent = audioSilentWarning;
        $('callDeviceAlert').classList.remove('hidden');
        showToast(audioSilentWarning, 'info');
      } else {
        clearDevicePrivacyAlert();
      }

      state.localCallStream = stream;
      refreshMediaDevices().catch(() => {});

      if (state.micOn && gotAudio) {
        attachSpeakingAnalyser('self-local', stream, ({ speechLevel, speaking }) => {
          const pct = Math.min(100, Math.round((speechLevel / 45) * 100));
          $('lobbyMicLevel').style.width = `${pct}%`;
          $('theaterMicMeter').style.width = `${pct}%`;
          const tile = document.getElementById(`callTile_${client.peerId}`);
          if (tile) tile.classList.toggle('speaking', speaking);
        });
      } else {
        $('lobbyMicLevel').style.width = '0%';
        $('theaterMicMeter').style.width = '0%';
      }

      await client.setLocalCallStream(stream);
      if (state.inTheater) {
        client.sendPeerState({ camOn: state.camOn, micOn: state.micOn });
      }
      updateCallMediaUI();
    } catch (err) {
      state.acquiringCallStream = false;
      const kindLabel = state.camOn && !state.micOn ? 'Camera' : state.micOn && !state.camOn ? 'Microphone' : 'Camera / Microphone';
      showDevicePrivacyAlert(kindLabel, err);
      state.camOn = false;
      state.micOn = false;
      $('lobbyMicLevel').style.width = '0%';
      $('theaterMicMeter').style.width = '0%';
      await client.setLocalCallStream(null);
      if (state.inTheater) client.sendPeerState({ camOn: false, micOn: false });
      updateCallMediaUI();
    }
  }

  function updateCallMediaUI() {
    // Lobby preview
    const previewVid = $('lobbyPreviewVideo');
    const previewPh = $('lobbyPreviewPlaceholder');
    if (state.camOn && state.localCallStream && state.localCallStream.getVideoTracks().length > 0) {
      previewVid.srcObject = state.localCallStream;
      previewPh.classList.add('hidden');
    } else {
      previewVid.srcObject = null;
      previewPh.classList.remove('hidden');
      $('lobbyPreviewStatus').textContent = state.micOn ? 'Mic Ready (Camera Off)' : 'Camera & Mic Off';
    }

    $('lobbyToggleCamBtn').innerHTML = Icons.label(state.camOn ? 'video' : 'video-off', state.camOn ? 'Camera On' : 'Camera Off', { size: 15 });
    $('lobbyToggleCamBtn').className = `btn ${state.camOn ? 'btn-primary' : 'btn-secondary'}`;
    $('lobbyToggleMicBtn').innerHTML = Icons.label(state.micOn ? 'mic' : 'mic-off', state.micOn ? 'Mic On' : 'Mic Off', { size: 15 });
    $('lobbyToggleMicBtn').className = `btn ${state.micOn ? 'btn-primary' : 'btn-secondary'}`;

    // Theater controls
    $('callCamBtn').innerHTML = Icons.label(state.camOn ? 'video' : 'video-off', state.camOn ? 'Cam On' : 'Cam Off', { size: 14 });
    $('callCamBtn').className = `ctrl-btn ${state.camOn ? 'on' : 'off'}`;
    const micStarting = Boolean(state.acquiringCallStream && state.micOn && !(state.localCallStream?.getAudioTracks?.().length));
    const activeMicLabel = state.localCallStream?.getAudioTracks?.()[0]?.label || '';
    $('callMicBtn').innerHTML = Icons.label(
      state.micOn ? 'mic' : 'mic-off',
      micStarting ? 'Starting Mic...' : state.micOn ? 'Mic On' : 'Mic Off',
      { size: 14 }
    );
    $('callMicBtn').className = `ctrl-btn ${state.micOn ? 'on' : 'off'}`;
    $('callMicBtn').title = state.micOn && activeMicLabel
      ? `Microphone active: ${activeMicLabel} — Click to mute (M)`
      : 'Toggle Microphone (M)';

    renderCallTiles();
  }

  // ==================== LOBBY EVENTS & PROFILE PERSISTENCE ====================
  function renderAvatarCircle(el, { name, color, avatar } = {}) {
    if (!el) return;
    const safeColor = color || '#0a84ff';
    const initial = (String(name || 'H').trim() || 'H')[0].toUpperCase();
    const safeAvatar = typeof avatar === 'string' && avatar.startsWith('data:image/') ? avatar : '';
    const avatarKey = `${safeColor}|${safeAvatar ? safeAvatar.length + ':' + safeAvatar.slice(0, 32) + safeAvatar.slice(-16) : initial}`;
    if (el.dataset.avatarKey === avatarKey) return;
    el.dataset.avatarKey = avatarKey;
    el.style.background = safeColor;
    el.textContent = '';
    if (safeAvatar) {
      const img = document.createElement('img');
      img.className = 'avatar-img';
      img.alt = '';
      img.src = safeAvatar;
      el.appendChild(img);
    } else {
      el.textContent = initial;
    }
  }

  async function resizeAvatarFileToDataUrl(file, size = 192) {
    if (!file || !String(file.type || '').startsWith('image/')) {
      throw new Error('Please choose a valid image file (PNG, JPG, or WebP).');
    }
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not decode selected image.'));
        el.src = objectUrl;
      });
      const side = Math.min(img.naturalWidth || img.width || size, img.naturalHeight || img.height || size);
      const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
      const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#111114';
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      let dataUrl = canvas.toDataURL('image/jpeg', 0.86);
      if (dataUrl.length > 150000) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.7);
      }
      return dataUrl;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  function applyColorSwatchSelection(color) {
    state.selectedColor = color || '#0a84ff';
    document.querySelectorAll('#colorSwatches .swatch').forEach((s) => {
      s.classList.toggle('active', s.dataset.color === state.selectedColor);
    });
    document.querySelectorAll('#setupColorSwatches .swatch').forEach((s) => {
      s.classList.toggle('active', s.dataset.color === state.selectedColor);
    });
  }

  function persistCurrentProfile(extra = {}) {
    const name = $('displayNameInput')?.value.trim() || 'Host';
    return window.watchAPI.saveUserProfile({
      name,
      color: state.selectedColor,
      avatarDataUrl: state.avatarDataUrl || '',
      onboarded: true,
      ...extra,
    }).catch(() => {});
  }

  function scheduleProfilePersist(extra = {}) {
    clearTimeout(state.profileSaveTimer);
    state.profileSaveTimer = setTimeout(() => {
      persistCurrentProfile(extra);
    }, 260);
  }

  function updateLobbyAvatar() {
    const name = $('displayNameInput').value.trim() || 'H';
    const info = {
      name,
      color: state.selectedColor,
      avatar: state.avatarDataUrl,
    };
    renderAvatarCircle($('lobbyPreviewAvatar'), info);
    renderAvatarCircle($('lobbyMiniAvatar'), info);
    $('lobbyRemovePhotoBtn')?.classList.toggle('hidden', !state.avatarDataUrl);
    if ($('setupAvatarPreview')) {
      renderAvatarCircle($('setupAvatarPreview'), {
        name: $('setupNameInput')?.value.trim() || name,
        color: state.selectedColor,
        avatar: state.avatarDataUrl,
      });
      $('setupRemovePhotoBtn')?.classList.toggle('hidden', !state.avatarDataUrl);
    }
  }

  $('displayNameInput').addEventListener('input', () => {
    updateLobbyAvatar();
    scheduleProfilePersist();
  });
  $('colorSwatches').addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch');
    if (!btn) return;
    applyColorSwatchSelection(btn.dataset.color);
    updateLobbyAvatar();
    scheduleProfilePersist({ color: state.selectedColor });
  });

  async function handleLobbyAvatarSelection(file) {
    if (!file) return;
    try {
      const dataUrl = await resizeAvatarFileToDataUrl(file);
      state.avatarDataUrl = dataUrl;
      updateLobbyAvatar();
      await persistCurrentProfile({ avatarDataUrl: dataUrl });
      showToast('Profile photo saved for future launches.', 'success');
    } catch (err) {
      showToast(err.message || 'Could not load image.', 'error');
    }
  }

  $('lobbyAvatarEditBtn')?.addEventListener('click', () => $('lobbyAvatarFileInput').click());
  $('lobbyChoosePhotoBtn')?.addEventListener('click', () => $('lobbyAvatarFileInput').click());
  $('lobbyAvatarFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    $('lobbyAvatarFileInput').value = '';
    if (file) await handleLobbyAvatarSelection(file);
  });
  $('lobbyRemovePhotoBtn')?.addEventListener('click', async () => {
    state.avatarDataUrl = '';
    updateLobbyAvatar();
    await persistCurrentProfile({ avatarDataUrl: '' });
    showToast('Profile photo removed.', 'info');
  });

  $('lobbyToggleCamBtn').addEventListener('click', async () => {
    ensureAudioContext();
    state.camOn = !state.camOn;
    await rebuildLocalCallStream();
  });
  $('lobbyToggleMicBtn').addEventListener('click', async () => {
    ensureAudioContext();
    state.micOn = !state.micOn;
    await rebuildLocalCallStream();
  });
  $('lobbyCamSelect').addEventListener('change', (e) => {
    state.userSelectedCam = true;
    state.selectedCamId = e.target.value;
    $('callCamSelect').value = e.target.value;
    if (state.camOn) rebuildLocalCallStream();
  });
  $('lobbyMicSelect').addEventListener('change', (e) => {
    state.userSelectedMic = true;
    state.selectedMicId = e.target.value;
    $('callMicSelect').value = e.target.value;
    if (state.micOn) rebuildLocalCallStream();
  });

  document.querySelectorAll('[data-lobby-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.lobbyTab;
      document.querySelectorAll('[data-lobby-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('lobbyTabHost').classList.toggle('active', target === 'host');
      $('lobbyTabJoin').classList.toggle('active', target === 'join');
      $('lobbyTabDirect').classList.toggle('active', target === 'direct');
    });
  });

  function renderLanRooms(rooms) {
    const listEl = $('lanRoomsList');
    if (!rooms || rooms.length === 0) {
      listEl.innerHTML = '<div class="empty-lan">No active WatchTogether rooms found on local Wi-Fi yet.</div>';
      return;
    }
    listEl.innerHTML = '';
    rooms.forEach((room) => {
      const row = document.createElement('div');
      row.className = 'lan-room-item';
      row.innerHTML = `
        <div>
          <strong>${escapeHtml(room.roomName)} (${escapeHtml(room.roomId)})</strong>
          <span>Host: ${escapeHtml(room.hostName)} • ${escapeHtml(room.address || room.hostIp || 'LAN')}:${room.port} • ${room.participantCount} in room ${room.requiresPasscode ? Icons.icon('lock', { size: 11 }) : ''}</span>
        </div>
        <button type="button" class="btn btn-primary btn-xs">Join</button>
      `;
      row.querySelector('button').addEventListener('click', () => {
        $('joinInviteInput').value = `${room.httpUrl}?room=${room.roomId}`;
        if (room.requiresPasscode) {
          $('joinPasscodeInput').focus();
          showToast('Enter the room passcode and click Join Watch Party.', 'info');
        } else {
          joinFromInputs();
        }
      });
      listEl.appendChild(row);
    });
  }

  $('refreshLanBtn').addEventListener('click', async () => {
    const rooms = await window.watchAPI.probeLanRooms();
    renderLanRooms(rooms);
  });

  window.watchAPI.onLanRoomsUpdated(renderLanRooms);

  // Host Room
  $('startHostRoomBtn').addEventListener('click', async () => {
    const name = $('displayNameInput').value.trim() || 'Host';
    const roomName = $('hostRoomNameInput').value.trim() || 'Movie Night';
    const passcode = $('hostPasscodeInput').value;
    const port = Number($('hostPortInput').value) || 48900;

    $('startHostRoomBtn').disabled = true;
    try {
      const hosted = await window.watchAPI.startHostRoom({
        port,
        roomName,
        hostName: name,
        passcode,
      });
      state.isHostSession = true;
      state.hostedInfo = hosted;

      await client.connectRoom({
        wsUrl: `ws://127.0.0.1:${hosted.port}/ws?room=${hosted.room.roomId}`,
        httpBase: `http://127.0.0.1:${hosted.port}`,
        roomId: hosted.room.roomId,
        roomName,
        name,
        color: state.selectedColor,
        avatar: state.avatarDataUrl || '',
        passcode,
        clientType: 'desktop',
        isLocalHost: true,
        iceServers: buildIceServers(),
      });

      enterTheater();
      await populateHostInviteModal();
      showToast(`Hosting "${roomName}" on port ${hosted.port}`, 'success');

      if ($('hostAutoInternetCheckbox').checked) {
        $('inviteModal').classList.remove('hidden');
        await startInternetTunnelLink();
      }
    } catch (err) {
      showToast(err.message || 'Failed to start watch room', 'error');
    } finally {
      $('startHostRoomBtn').disabled = false;
    }
  });

  async function joinFromInputs() {
    const rawInvite = $('joinInviteInput').value.trim();
    const parsed = parseInviteString(rawInvite);
    if (!parsed) {
      showToast('Enter a valid invite link, IP:port, or room URL.', 'error');
      return;
    }

    const name = $('displayNameInput').value.trim() || 'Guest';
    const passcode = $('joinPasscodeInput').value;

    $('joinRoomBtn').disabled = true;
    try {
      state.isHostSession = false;
      state.hostedInfo = null;
      state.joinedShareUrl = `${parsed.httpBase}/?room=${parsed.roomId}`;
      await client.connectRoom({
        wsUrl: parsed.wsUrl,
        httpBase: parsed.httpBase,
        roomId: parsed.roomId,
        name,
        color: state.selectedColor,
        avatar: state.avatarDataUrl || '',
        passcode,
        clientType: 'desktop',
        isLocalHost: false,
        iceServers: buildIceServers(),
      });
      enterTheater();
      showToast('Connected to watch party!', 'success');
    } catch (err) {
      showToast(err.message || 'Could not join room', 'error');
    } finally {
      $('joinRoomBtn').disabled = false;
    }
  }

  $('joinRoomBtn').addEventListener('click', joinFromInputs);

  // Direct P2P (No Server)
  $('directCreateOfferBtn').addEventListener('click', async () => {
    $('directCreateOfferBtn').disabled = true;
    try {
      const code = await client.createDirectOffer({
        name: $('displayNameInput').value.trim() || 'Host',
        color: state.selectedColor,
        avatar: state.avatarDataUrl || '',
        roomName: $('hostRoomNameInput').value.trim() || 'Direct Movie Night',
        iceServers: buildIceServers(),
      });
      $('directOfferOut').value = code;
      $('directCopyOfferBtn').disabled = false;
      $('directConnectAnswerBtn').disabled = false;
      showToast('Offer code generated! Send it to your friend.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      $('directCreateOfferBtn').disabled = false;
    }
  });

  $('directCopyOfferBtn').addEventListener('click', () => {
    window.watchAPI.copyText($('directOfferOut').value);
    showToast('Offer code copied to clipboard!', 'success');
  });

  $('directAcceptOfferBtn').addEventListener('click', async () => {
    const offer = $('directOfferIn').value.trim();
    if (!offer) return showToast('Paste your friend’s Offer code first.', 'error');
    try {
      const answer = await client.acceptDirectOffer({
        token: offer,
        name: $('displayNameInput').value.trim() || 'Friend',
        color: state.selectedColor,
        avatar: state.avatarDataUrl || '',
        iceServers: buildIceServers(),
      });
      $('directAnswerOut').value = answer;
      $('directCopyAnswerBtn').disabled = false;
      showToast('Answer code generated! Send it back to connect.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('directCopyAnswerBtn').addEventListener('click', () => {
    window.watchAPI.copyText($('directAnswerOut').value);
    showToast('Answer code copied! Waiting for host to paste...', 'success');
  });

  $('directConnectAnswerBtn').addEventListener('click', async () => {
    const ans = $('directAnswerIn').value.trim();
    if (!ans) return showToast('Paste your friend’s Answer code.', 'error');
    try {
      await client.acceptDirectAnswer(ans);
      showToast('Connecting P2P...', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // ==================== THEATER LIFECYCLE ====================
  function dismissWelcomeSplash(immediate = false) {
    const splash = $('welcomeSplashOverlay');
    if (!splash || splash.classList.contains('hidden')) return;
    if (immediate) {
      splash.classList.add('hidden');
      return;
    }
    splash.classList.add('leaving');
    setTimeout(() => {
      splash.classList.add('hidden');
    }, 520);
  }

  function initWelcomeSplash() {
    const splash = $('welcomeSplashOverlay');
    if (!splash) return;
    const autoTimer = setTimeout(() => dismissWelcomeSplash(false), 2650);
    const onSkip = () => {
      clearTimeout(autoTimer);
      dismissWelcomeSplash(false);
    };
    $('welcomeContinueBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      onSkip();
    });
    splash.addEventListener('click', onSkip, { once: true });
  }

  function enterTheater() {
    dismissWelcomeSplash(true);
    $('profileSetupModal')?.classList.add('hidden');
    state.inTheater = true;
    $('lobbyView').classList.add('hidden');
    $('theaterView').classList.remove('hidden');

    const room = client.room || {};
    $('roomTitleText').textContent = room.roomName || 'WatchTogether Room';
    $('roomCodeBadge').textContent = room.roomId || 'DIRECT';
    $('connectionStatusText').textContent =
      client.mode === 'direct-p2p'
        ? 'Direct P2P Connection'
        : state.isHostSession
          ? `Hosting on ${state.hostedInfo.preferredIp}:${state.hostedInfo.port}`
          : `Connected to ${client.httpBase || 'Relay Room'}`;

    $('hostLockBtn').classList.toggle('hidden', !client.isHost);
    updateHostAdminControls();
    $('topInternetLinkBtn').classList.toggle('hidden', !state.isHostSession);
    updateTopInternetButton();
    $('chatMessages').innerHTML = '';
    appendSystemMessage(`Joined "${room.roomName || 'Watch Party'}" as ${client.selfProfile.name}.`);

    // Render any existing chat history
    if (client.room && client._initialHistory) {
      client._initialHistory.forEach((m) => renderChatMessage(m));
      client._initialHistory = null;
    }

    renderCallTiles();
    renderPeopleList();
    updateIdleMovieCard();
    startNetworkTelemetryLoop();
    if (client.syncState) {
      applyIncomingSyncState({ syncState: client.syncState, senderId: null, action: 'init' });
    }
  }

  async function leaveTheater() {
    if (state.netMonitorTimer) {
      clearInterval(state.netMonitorTimer);
      state.netMonitorTimer = null;
    }
    stopLocalStageStream(false);
    client.disconnect();
    if (state.isHostSession) {
      await window.watchAPI.stopHostRoom();
      state.isHostSession = false;
      state.hostedInfo = null;
    }
    state.tunnelUrl = null;
    state.joinedShareUrl = null;
    state.lastSyncedMediaVersion = -1;
    state.pendingLocalMediaSync = null;
    state.pendingSharedFile = null;
    state.savedLocalMovieSession = null;
    state.currentLocalMovieInfo = null;
    updateIdleMovieCard();
    updateNetworkUsageBadge({ peerCount: 0, totalOutKbps: 0, totalInKbps: 0, avgRttMs: null, maxLossPct: 0 });
    state.localCaptureToken += 1;
    state.lastCobrowseUrl = '';
    state.unreadChat = 0;
    state.ducked = false;
    $('chatUnreadBadge').classList.add('hidden');
    $('topInternetLinkBtn').classList.add('hidden');
    $('tunnelLinkRow').classList.add('hidden');
    $('tunnelProgressWrap').classList.add('hidden');
    updateTopInternetButton();

    for (const id of Array.from(state.peerAudioAnalysers.keys())) {
      detachSpeakingAnalyser(id);
    }
    state.remoteCallStreams.clear();
    state.remoteStageStreams.clear();
    state.speakingPeers.clear();
    syncRemoteCallAudioBin();
    state.inTheater = false;

    const webview = $('coBrowserWebview');
    if (webview) {
      webview.remove();
    }
    webviewInitialized = false;
    webviewReadyPromise = null;
    $('cobrowseEmptyBanner').classList.remove('hidden');
    const localVid = $('localVideoPlayer');
    localVid.pause();
    localVid.removeAttribute('src');
    localVid.load();
    const remoteStage = $('remoteStageVideo');
    remoteStage.srcObject = null;

    ['sourcePickerModal', 'inviteModal', 'audioSettingsModal', 'imageLightbox', 'emojiPopover', 'guideModal'].forEach((id) => {
      $(id)?.classList.add('hidden');
    });

    $('theaterView').classList.add('hidden');
    $('lobbyView').classList.remove('hidden');
  }

  $('leaveRoomBtn').addEventListener('click', leaveTheater);

  // ==================== CLIENT EVENT SUBSCRIPTIONS ====================
  client.on('joined', (welcome) => {
    if (welcome.chatHistory && welcome.chatHistory.length > 0) {
      if (state.inTheater) {
        welcome.chatHistory.forEach((m) => renderChatMessage(m));
      } else {
        client._initialHistory = welcome.chatHistory;
      }
    }
    if (!state.inTheater && client.mode === 'direct-p2p') {
      enterTheater();
      showToast('Direct P2P watch room connected!', 'success');
    }
  });

  client.on('disconnected', ({ reason }) => {
    if (state.inTheater) {
      showToast(`Disconnected: ${reason}`, 'error');
      leaveTheater();
    }
  });

  client.on('peer-joined', (peer) => {
    appendSystemMessage(`${peer.name} joined the watch party.`);
    renderCallTiles();
    renderPeopleList();
  });

  client.on('peer-left', ({ name }) => {
    appendSystemMessage(`${name} left the watch party.`);
    renderCallTiles();
    renderPeopleList();
  });

  client.on('peers-changed', () => {
    renderCallTiles();
    renderPeopleList();
    $('hostLockBtn').classList.toggle('hidden', !client.isHost);
    updateHostAdminControls();
  });

  client.on('host-changed', ({ isHost }) => {
    $('hostLockBtn').classList.toggle('hidden', !isHost);
    updateHostAdminControls();
    showToast(isHost ? 'You are now the room Host.' : 'Host changed.', 'info');
    renderPeopleList();
  });

  client.on('remote-call-stream', ({ peerId, stream }) => {
    if (stream) {
      state.remoteCallStreams.set(peerId, stream);
      attachSpeakingAnalyser(peerId, stream, ({ speaking }) => {
        if (speaking) state.speakingPeers.add(peerId);
        else state.speakingPeers.delete(peerId);
        const tile = document.getElementById(`callTile_${peerId}`);
        if (tile) tile.classList.toggle('speaking', speaking);
        updateAutoDucking();
      });
    } else {
      state.remoteCallStreams.delete(peerId);
      state.speakingPeers.delete(peerId);
      detachSpeakingAnalyser(peerId);
      updateAutoDucking();
    }
    syncRemoteCallAudioBin();
    renderCallTiles();
  });

  client.on('remote-stage-stream', ({ peerId, stream }) => {
    if (stream) {
      state.remoteStageStreams.set(peerId, stream);
      attachRemoteStageVideo(stream, peerId);
    } else {
      state.remoteStageStreams.delete(peerId);
      if (state.remoteStageStreams.size === 0 && !state.localStageStream) {
        $('remoteStageVideo').srcObject = null;
        $('musicStageVisual')?.classList.add('hidden');
        $('streamEmptyOverlay').classList.remove('hidden');
      }
    }
  });

  client.on('rtc-connection-state', () => {
    renderPeopleList();
  });

  client.on('sync-rejected', ({ reason }) => {
    showToast(reason || 'Host has locked playback controls.', 'error');
  });

  client.on('sync-state', (msg) => {
    applyIncomingSyncState(msg);
  });

  client.on('chat-message', (message) => {
    renderChatMessage(message);
  });

  client.on('chat-reaction', (ev) => {
    spawnFloatingReaction(ev.emoji, ev.senderName);
  });

  client.on('chat-typing', (ev) => {
    if (ev.isTyping) {
      $('typingIndicator').textContent = `${ev.senderName} is typing...`;
      $('typingIndicator').classList.remove('hidden');
    } else {
      $('typingIndicator').classList.add('hidden');
    }
  });

  client.on('host-command', async ({ command, by }) => {
    if (command === 'mute-mic') {
      if (state.micOn) {
        state.micOn = false;
        await rebuildLocalCallStream();
      }
      showToast(`${by || 'Host'} muted your microphone.`, 'info');
    } else if (command === 'cam-off') {
      if (state.camOn) {
        state.camOn = false;
        await rebuildLocalCallStream();
      }
      showToast(`${by || 'Host'} turned off your camera.`, 'info');
    } else if (command === 'stop-share') {
      if (state.localStageStream) {
        stopLocalStageStream(false);
      }
      showToast(`${by || 'Host'} cleared the stage.`, 'info');
    } else if (command === 'kicked') {
      showToast(`Removed from room by ${by || 'Host'}.`, 'error');
      await leaveTheater();
    }
  });

  function updateMusicStageVisual(opts = {}) {
    const visual = $('musicStageVisual');
    const audioBtn = $('callShareAudioBtn');
    if (audioBtn) {
      audioBtn.classList.toggle('on', Boolean(state.stageAudioOnly));
      audioBtn.innerHTML = Icons.label('headphones', state.stageAudioOnly ? 'Stop Audio' : 'PC Audio', { size: 14 });
    }
    if (!visual) return;

    const remoteStream = Array.from(state.remoteStageStreams.values())[0] || null;
    const isAudioOnly =
      typeof opts.active === 'boolean'
        ? opts.active
        : state.stageAudioOnly ||
          state.activeStageMode === 'audio-share' ||
          (!state.localStageStream && remoteStream && Helpers.isAudioOnlyStream(remoteStream));

    visual.classList.toggle('hidden', !isAudioOnly);
    $('toggleSelfStagePreviewBtn')?.classList.toggle('hidden', state.stageAudioOnly);
    if (!isAudioOnly) return;

    $('streamEmptyOverlay')?.classList.add('hidden');

    let broadcasterPeer = opts.broadcasterPeer || null;
    if (!broadcasterPeer) {
      if (state.localStageStream && state.stageAudioOnly) {
        broadcasterPeer = {
          name: client.selfProfile?.name || $('displayNameInput')?.value.trim() || 'You',
          color: state.selectedColor,
          avatar: state.avatarDataUrl || '',
        };
      } else if (client.syncState?.broadcasterId && client.peers.has(client.syncState.broadcasterId)) {
        broadcasterPeer = client.peers.get(client.syncState.broadcasterId);
      } else {
        const firstPeerId = Array.from(state.remoteStageStreams.keys())[0];
        broadcasterPeer = firstPeerId ? client.peers.get(firstPeerId) : null;
      }
    }

    const hostName = broadcasterPeer?.name || 'Host';
    $('musicStageTitle').textContent =
      opts.title ||
      (state.stageAudioOnly ? 'Sharing Your PC Audio Only' : `Listening to ${hostName}'s PC Audio`);
    $('musicStageSubtitle').textContent =
      opts.subtitle ||
      (state.stageAudioOnly
        ? 'Friends are hearing 48kHz stereo system audio with zero video. Your local preview is muted to prevent echo.'
        : 'Streaming unsuppressed 48kHz stereo PC audio with zero video overhead. Adjust volume below without lowering voice chat.');

    renderAvatarCircle($('musicHostAvatar'), {
      name: hostName,
      color: broadcasterPeer?.color || '#0a84ff',
      avatar: broadcasterPeer?.avatar || '',
    });
  }

  function captureLocalMovieSnapshot() {
    const localVid = $('localVideoPlayer');
    if (!localVid || !localVid.getAttribute('src')) return;
    state.savedLocalMovieSession = {
      fileName:
        state.currentLocalMovieInfo?.fileName ||
        $('localFileNameText')?.textContent ||
        client.syncState?.fileName ||
        'Shared Movie',
      fileSize: state.currentLocalMovieInfo?.fileSize || client.syncState?.fileSize || 0,
      hasSubtitle: Boolean(
        state.currentLocalMovieInfo?.subtitlePath ||
        $('localSubtitleTrack')?.getAttribute('src') ||
        client.syncState?.hasSubtitle
      ),
      mediaVersion:
        state.lastSyncedMediaVersion >= 0 ? state.lastSyncedMediaVersion : client.syncState?.mediaVersion || 0,
      localStreamMethod: $('localStreamMethodSelect')?.value || client.syncState?.localStreamMethod || 'http',
      currentTime: Number(localVid.currentTime) || 0,
      playbackRate: Number(localVid.playbackRate) || 1,
      wasPlaying: !localVid.paused && !localVid.ended,
      srcUrl: localVid.getAttribute('src'),
      subUrl: $('localSubtitleTrack')?.getAttribute('src') || '',
    };
    updateIdleMovieCard();
  }

  function hasResumableLocalMovie() {
    const localVid = $('localVideoPlayer');
    return Boolean(
      (localVid && localVid.getAttribute('src')) ||
      (state.savedLocalMovieSession && state.savedLocalMovieSession.srcUrl)
    );
  }

  function updateIdleMovieCard() {
    const titleEl = $('idlePickMovieTitle');
    const descEl = $('idlePickMovieDesc');
    if (!titleEl || !descEl) return;
    if (hasResumableLocalMovie()) {
      const saved = state.savedLocalMovieSession;
      const name = saved?.fileName || state.currentLocalMovieInfo?.fileName || $('localFileNameText')?.textContent || 'Movie';
      const ts = formatTimecode(saved?.currentTime || $('localVideoPlayer')?.currentTime || 0);
      titleEl.textContent = `Resume: ${name}`;
      descEl.textContent = `Loaded and buffered at ${ts} — click to jump straight back without re-uploading.`;
    } else {
      titleEl.textContent = 'Play Local Movie';
      descEl.textContent = 'Stream original-quality MP4, WebM, MOV + SRT/VTT subtitles directly or via WebRTC.';
    }
  }

  // ==================== STAGE SWITCHING & SYNC ====================
  function setStageModeUI(mode) {
    if (state.activeStageMode === 'local-file' && mode !== 'local-file') {
      captureLocalMovieSnapshot();
    }
    state.activeStageMode = mode;
    document.querySelectorAll('.mode-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
    const isStreamPane = mode === 'screen-share' || mode === 'audio-share';
    $('stageIdle').classList.toggle('active', mode === 'idle');
    $('stageCobrowse').classList.toggle('active', mode === 'cobrowse');
    $('stageLocalFile').classList.toggle('active', mode === 'local-file');
    $('stageStream').classList.toggle('active', isStreamPane);

    if (mode !== 'local-file') {
      const localVid = $('localVideoPlayer');
      if (localVid && !localVid.paused) {
        state.suppressLocalPauseOnce = true;
        state.suppressLocalVideoUntil = Date.now() + 600;
        localVid.pause();
      }
    }

    if (isStreamPane && !state.localStageStream) {
      const firstRemote = Array.from(state.remoteStageStreams.values())[0];
      const vid = $('remoteStageVideo');
      if (firstRemote) {
        vid.muted = false;
        if (vid.srcObject !== firstRemote) vid.srcObject = firstRemote;
        $('streamEmptyOverlay').classList.add('hidden');
        applyMovieVolumes();
        vid.play().catch(() => {});
      } else if (mode !== 'audio-share') {
        $('streamEmptyOverlay').classList.remove('hidden');
        $('streamEmptyOverlay').innerHTML = '<p>Connecting live video stream...</p>';
      }
    }
    updateMusicStageVisual();
  }

  async function applyIncomingSyncState({ action = 'update', syncState, senderId }) {
    if (!syncState) return;

    // Host lock & room entry lock UI
    $('hostLockBadge').classList.toggle('hidden', !syncState.hostLock);
    $('hostLockBtn').innerHTML = Icons.label(
      syncState.hostLock ? 'lock' : 'unlock',
      syncState.hostLock ? 'Host Controls' : 'Everyone',
      { size: 14 }
    );
    updateHostAdminControls();

    const fromSelf = senderId && senderId === client.peerId;

    // Mode routing
    if (syncState.mode === 'idle') {
      if (!state.localStageStream) {
        setStageModeUI('idle');
      }
      return;
    }

    if (syncState.mode === 'screen-share' || syncState.mode === 'audio-share') {
      setStageModeUI(syncState.mode);
      $('streamInfoBadge').textContent = syncState.mode === 'audio-share'
        ? syncState.title || 'Listen Together · PC Audio'
        : syncState.title
          ? `Live Stream: ${syncState.title}`
          : 'Live WebRTC Stream';
      updateMusicStageVisual({
        active: syncState.mode === 'audio-share',
        broadcasterPeer: syncState.broadcasterId ? client.peers.get(syncState.broadcasterId) : null,
      });
      return;
    }

    if (syncState.mode === 'cobrowse') {
      // If Host is streaming the Co-Browser tab via WebRTC and we are NOT the broadcaster, view stream stage!
      if (syncState.cobrowseMethod === 'stream' && !state.localStageStream) {
        setStageModeUI('screen-share');
        $('streamInfoBadge').textContent = `Live Website Stream: ${syncState.title || syncState.url || 'Co-Browser'}`;
        return;
      }

      setStageModeUI('cobrowse');
      if (fromSelf) return;

      const webview = await initCoBrowserWebview();
      const targetUrl = syncState.url || '';
      const urlChanged = Boolean(targetUrl && !urlsReferToSamePage(targetUrl, state.lastCobrowseUrl));
      if (urlChanged) {
        state.suppressCobrowseUntil = Date.now() + 1800;
        state.lastCobrowseUrl = targetUrl;
        $('browserUrlInput').value = targetUrl;
        $('cobrowseEmptyBanner').classList.add('hidden');
        webview.loadURL(targetUrl).catch(() => {});
      }

      const playbackActions = ['play', 'pause', 'seek', 'rate', 'ratechange', 'heartbeat', 'update', 'init'];
      if (!urlChanged && playbackActions.includes(action)) {
        const targetTime = typeof syncState.liveTime === 'number' ? syncState.liveTime : syncState.currentTime;
        const sendPayload = {
          action,
          currentTime: targetTime,
          playbackRate: syncState.playbackRate || 1,
        };
        if (action !== 'seek' && action !== 'rate' && action !== 'ratechange' && typeof syncState.playing === 'boolean') {
          sendPayload.playing = syncState.playing;
        }
        try {
          webview.send('wt-apply-sync', sendPayload);
        } catch {
          // webview may still be loading
        }
      }
      return;
    }

    if (syncState.mode === 'local-file') {
      // If host is broadcasting local file over WebRTC and we are a remote peer
      if (syncState.localStreamMethod === 'webrtc' && !state.isHostSession && !fromSelf) {
        setStageModeUI('screen-share');
        $('streamInfoBadge').textContent = `WebRTC Movie Stream: ${syncState.fileName || 'Local Movie'}`;
        return;
      }

      setStageModeUI('local-file');
      $('localFileNameText').textContent = syncState.fileName || 'Shared Movie';
      const sizeMb = syncState.fileSize ? `${(syncState.fileSize / (1024 * 1024)).toFixed(1)} MB` : '';
      $('localFileMetaText').textContent = sizeMb ? `Size: ${sizeMb} • Direct HTTP Stream` : 'Synced Cinema Player';
      if (syncState.localStreamMethod) {
        $('localStreamMethodSelect').value = syncState.localStreamMethod;
      }

      const video = $('localVideoPlayer');
      const mediaVersion = syncState.mediaVersion || 0;

      // Remote peer (or uploader viewing HTTP stream) loads video over HTTP Range stream
      const isOurLocalUpload =
        state.currentLocalMovieInfo &&
        state.currentLocalMovieInfo.uploadedVersion === mediaVersion &&
        fromSelf;
      if (client.httpBase && !isOurLocalUpload && (mediaVersion !== state.lastSyncedMediaVersion || !video.getAttribute('src'))) {
        state.lastSyncedMediaVersion = mediaVersion;
        const srcUrl = client.getMediaUrl(mediaVersion);
        if (srcUrl && (!state.isHostSession || !state.currentLocalMovieInfo || state.currentLocalMovieInfo.mediaVersion !== mediaVersion)) {
          state.suppressLocalVideoUntil = Date.now() + 1800;
          setVideoSourceWithCors(video, srcUrl);
          const track = $('localSubtitleTrack');
          if (syncState.hasSubtitle) {
            track.src = client.getSubtitleUrl(mediaVersion);
          } else {
            track.removeAttribute('src');
          }
          video.load();
        }
      }

      if (video.getAttribute('src')) {
        state.savedLocalMovieSession = {
          fileName: syncState.fileName || 'Shared Movie',
          fileSize: syncState.fileSize || 0,
          hasSubtitle: Boolean(syncState.hasSubtitle),
          mediaVersion,
          localStreamMethod: syncState.localStreamMethod || 'http',
          currentTime: typeof syncState.liveTime === 'number' ? syncState.liveTime : syncState.currentTime || video.currentTime || 0,
          playbackRate: typeof syncState.playbackRate === 'number' ? syncState.playbackRate : 1,
          wasPlaying: Boolean(syncState.playing),
          srcUrl: video.getAttribute('src'),
          subUrl: $('localSubtitleTrack')?.getAttribute('src') || '',
        };
        updateIdleMovieCard();
      }

      if (fromSelf) {
        state.pendingLocalMediaSync = null;
        return;
      }

      const targetTime = typeof syncState.liveTime === 'number' ? syncState.liveTime : syncState.currentTime || 0;
      state.pendingLocalMediaSync = {
        action: action || 'update',
        playing: Boolean(syncState.playing),
        currentTime: targetTime,
        playbackRate: typeof syncState.playbackRate === 'number' ? syncState.playbackRate : 1,
      };
      applyPendingLocalMediaSync();
    }
  }

  function setVideoSourceWithCors(videoEl, url) {
    if (!url) {
      videoEl.removeAttribute('crossorigin');
      videoEl.removeAttribute('src');
      return;
    }
    if (/^https?:\/\//i.test(url)) {
      videoEl.crossOrigin = 'anonymous';
    } else {
      videoEl.removeAttribute('crossorigin');
    }
    videoEl.src = url;
  }

  function applyPendingLocalMediaSync() {
    const sync = state.pendingLocalMediaSync;
    const video = $('localVideoPlayer');
    if (!sync || !video || !video.getAttribute('src')) return;
    if (video.readyState < 1) return;

    state.suppressLocalVideoUntil = Date.now() + 1800;
    if (typeof sync.playbackRate === 'number' && Math.abs(video.playbackRate - sync.playbackRate) > 0.02) {
      video.playbackRate = sync.playbackRate;
    }
    if (Math.abs((video.currentTime || 0) - sync.currentTime) > 0.65) {
      try {
        state.programmaticLocalSeekPending = true;
        video.currentTime = sync.currentTime;
      } catch {
        state.programmaticLocalSeekPending = false;
      }
    }
    const canExplicitlyPause =
      sync.action === 'pause' || sync.action === 'load-movie' || sync.action === 'resume-movie';
    if (sync.playing && video.paused) {
      state.suppressLocalPlayOnce = true;
      video.play()
        .then(() => {
          state.localAutoplayBlockedPaused = false;
        })
        .catch((err) => {
          state.suppressLocalPlayOnce = false;
          state.suppressLocalVideoUntil = Date.now() + 2000;
          if (err && err.name === 'NotAllowedError') {
            state.localAutoplayBlockedPaused = true;
            showToast('Click ▶ Play on the video player to start synced playback.', 'info');
          }
        });
    } else if (!sync.playing && canExplicitlyPause && !video.paused) {
      state.suppressLocalPauseOnce = true;
      video.pause();
    }
    state.pendingLocalMediaSync = null;
  }

  function attachRemoteStageVideo(stream, peerId) {
    const video = $('remoteStageVideo');
    video.srcObject = stream;
    $('streamEmptyOverlay').classList.add('hidden');
    applyMovieVolumes();
    video.play().catch(() => {});

    const peer = client.peers.get(peerId);
    const isAudioOnly =
      Helpers.isAudioOnlyStream(stream) || client.syncState?.mode === 'audio-share' || Boolean(client.syncState?.audioOnly);
    if (peer) {
      $('streamInfoBadge').textContent = isAudioOnly
        ? `Listening to ${peer.name}'s PC Audio`
        : `Watching ${peer.name}'s Live Stream`;
    }
    if (
      client.syncState?.mode === 'screen-share' ||
      client.syncState?.mode === 'audio-share' ||
      client.syncState?.cobrowseMethod === 'stream' ||
      client.syncState?.localStreamMethod === 'webrtc' ||
      isAudioOnly
    ) {
      setStageModeUI(isAudioOnly ? 'audio-share' : 'screen-share');
    }
    updateMusicStageVisual({
      active: isAudioOnly,
      broadcasterPeer: peer || null,
    });
  }

  // Top mode pills
  document.querySelectorAll('.mode-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mode;
      if (m === 'cobrowse') openCoBrowserMode();
      else if (m === 'local-file') resumeOrPickLocalMovie();
      else if (m === 'screen-share') openSourcePickerModal();
      else if (m === 'audio-share') startPcAudioOnlyShare();
    });
  });

  $('idleOpenBrowserBtn').addEventListener('click', openCoBrowserMode);
  $('idlePickMovieBtn').addEventListener('click', resumeOrPickLocalMovie);
  $('idleShareScreenBtn').addEventListener('click', openSourcePickerModal);
  $('idleShareAudioBtn')?.addEventListener('click', startPcAudioOnlyShare);

  $('hostLockBtn').addEventListener('click', () => {
    if (!client.isHost) return;
    const next = !(client.syncState && client.syncState.hostLock);
    client.sendSyncUpdate('host-lock', { hostLock: next });
  });

  $('layoutToggleBtn').addEventListener('click', () => {
    state.layoutMode = state.layoutMode === 'theater' ? 'grid' : 'theater';
    $('theaterMain').classList.toggle('grid-mode', state.layoutMode === 'grid');
    $('layoutToggleBtn').innerHTML = `${Icons.icon(state.layoutMode === 'grid' ? 'stage' : 'grid', { size: 14 })}<span class="topbar-btn-label">${state.layoutMode === 'grid' ? 'Stage' : 'Grid'}</span>`;
  });

  // ==================== CO-BROWSER (<webview>) ====================
  let webviewInitialized = false;
  let webviewReadyPromise = null;
  let lastNonAuthCobrowseUrl = 'https://www.youtube.com';

  function isGoogleSignInUrl(rawUrl) {
    try {
      const h = new URL(rawUrl).hostname.toLowerCase();
      return h === 'accounts.google.com' || h.endsWith('.accounts.google.com') || h === 'accounts.youtube.com';
    } catch {
      return false;
    }
  }

  function updateCoBrowseAuthBanner(rawUrl) {
    const banner = $('cobrowseAuthHelpBanner');
    if (!banner) return;
    if (isGoogleSignInUrl(rawUrl)) {
      banner.classList.remove('hidden');
    } else {
      if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
        lastNonAuthCobrowseUrl = rawUrl;
      }
      banner.classList.add('hidden');
    }
  }

  function canonicalizeCoBrowseUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (/(^|\.)youtube\.com$/i.test(u.hostname)) {
        const vId = u.searchParams.get('v');
        if (u.pathname === '/watch' && vId) return `yt:watch:${vId}`;
        const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
        if (m) return `yt:video:${m[1]}`;
      }
      if (u.hostname === 'youtu.be' && u.pathname.length > 1) {
        return `yt:video:${u.pathname.slice(1).split('/')[0]}`;
      }
      u.hash = '';
      return u.toString().replace(/\/$/, '');
    } catch {
      return String(rawUrl || '').trim();
    }
  }

  function urlsReferToSamePage(a, b) {
    if (!a || !b) return false;
    return canonicalizeCoBrowseUrl(a) === canonicalizeCoBrowseUrl(b);
  }

  function updateAdBlockButtonUI() {
    const btn = $('browserAdBlockBtn');
    if (!btn) return;
    btn.innerHTML = Icons.label(
      state.adBlockEnabled ? 'shield' : 'shield-off',
      state.adBlockEnabled ? 'AdBlock On' : 'AdBlock Off',
      { size: 13 }
    );
    btn.className = `btn ${state.adBlockEnabled ? 'btn-accent' : 'btn-secondary'} btn-xs`;
  }

  async function applyCoBrowserAdBlockState(enabled, { notify = false } = {}) {
    state.adBlockEnabled = Boolean(enabled);
    try {
      localStorage.setItem('wt_cobrowse_adblock', state.adBlockEnabled ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    updateAdBlockButtonUI();
    try {
      await window.watchAPI.setCobrowseAdBlock(state.adBlockEnabled);
    } catch {
      // ignore IPC errors in smoke tests
    }
    const wv = $('coBrowserWebview');
    if (wv) {
      try {
        wv.send('wt-adblock-config', { enabled: state.adBlockEnabled });
      } catch {
        // webview may still be initializing
      }
    }
    if (notify) {
      showToast(
        state.adBlockEnabled
          ? 'In-App Ad Blocker ON — ads & YouTube overlays blocked/auto-skipped.'
          : 'In-App Ad Blocker OFF — sites load unfiltered.',
        state.adBlockEnabled ? 'success' : 'info'
      );
    }
  }

  async function initCoBrowserWebview() {
    if (webviewInitialized && $('coBrowserWebview')) {
      return webviewReadyPromise;
    }
    webviewInitialized = true;
    const preloadPath = await window.watchAPI.getWebviewPreloadPath();

    const webview = document.createElement('webview');
    webview.id = 'coBrowserWebview';
    webview.setAttribute('partition', 'persist:cobrowser');
    webview.setAttribute('allowpopups', '');
    webview.setAttribute('webpreferences', 'backgroundThrottling=no');
    webview.setAttribute('preload', preloadPath);
    webview.setAttribute('src', 'about:blank');

    webviewReadyPromise = new Promise((resolve) => {
      webview.addEventListener('dom-ready', () => {
        try {
          webview.send('wt-adblock-config', { enabled: state.adBlockEnabled });
        } catch {}
        resolve(webview);
      }, { once: true });
    });

    $('webviewHostContainer').appendChild(webview);

    webview.addEventListener('did-finish-load', () => {
      try {
        webview.send('wt-adblock-config', { enabled: state.adBlockEnabled });
      } catch {}
    });

    webview.addEventListener('did-navigate', (e) => {
      $('browserUrlInput').value = e.url === 'about:blank' ? '' : e.url;
      $('cobrowseEmptyBanner').classList.toggle('hidden', e.url !== 'about:blank');
      updateCoBrowseAuthBanner(e.url);
      if (Date.now() < state.suppressCobrowseUntil) return;
      if (e.url === 'about:blank') return;
      const sameVideoOrPage = urlsReferToSamePage(e.url, state.lastCobrowseUrl);
      state.lastCobrowseUrl = e.url;
      if (sameVideoOrPage) return;
      client.sendSyncUpdate('navigate', {
        mode: 'cobrowse',
        cobrowseMethod: state.localStageStream ? 'stream' : 'sync',
        url: e.url,
        title: webview.getTitle ? webview.getTitle() : e.url,
        playing: false,
        currentTime: 0,
      });
    });

    webview.addEventListener('did-navigate-in-page', (e) => {
      if (!e.isMainFrame) return;
      $('browserUrlInput').value = e.url;
      updateCoBrowseAuthBanner(e.url);
      if (Date.now() < state.suppressCobrowseUntil) return;
      const sameVideoOrPage = urlsReferToSamePage(e.url, state.lastCobrowseUrl);
      state.lastCobrowseUrl = e.url;
      if (sameVideoOrPage) return;
      client.sendSyncUpdate('navigate', {
        mode: 'cobrowse',
        cobrowseMethod: state.localStageStream ? 'stream' : 'sync',
        url: e.url,
        title: webview.getTitle ? webview.getTitle() : e.url,
      });
    });

    webview.addEventListener('did-fail-load', (e) => {
      if (e.errorCode === -3 || e.validatedURL === 'about:blank') return;
      $('cobrowseSyncBadge').textContent = `Load error: ${e.errorDescription || e.errorCode}`;
      showToast(`Website failed to load (${e.errorDescription || e.errorCode}).`, 'error');
    });

    webview.addEventListener('ipc-message', (event) => {
      if (event.channel === 'wt-video-event') {
        const data = event.args && event.args[0];
        if (!data) return;
        const nextPlaying = typeof data.playing === 'boolean' ? data.playing : Boolean(client.syncState?.playing);
        $('cobrowseSyncBadge').textContent = `${nextPlaying ? '▶ Playing' : '⏸ Paused'} ${formatTimecode(data.currentTime)}`;
        const patch = {
          mode: 'cobrowse',
          cobrowseMethod: state.localStageStream ? 'stream' : 'sync',
          url: state.lastCobrowseUrl || data.url || $('browserUrlInput').value,
          title: data.title || '',
          currentTime: data.currentTime,
          playbackRate: data.playbackRate || 1,
        };
        if (typeof data.playing === 'boolean') {
          patch.playing = data.playing;
        }
        client.sendSyncUpdate(data.action || 'update', patch);
      } else if (event.channel === 'wt-video-heartbeat') {
        const data = event.args && event.args[0];
        if (data) {
          $('cobrowseSyncBadge').textContent = `▶ Playing ${formatTimecode(data.currentTime)}`;
        }
      }
    });

    return webviewReadyPromise;
  }

  function normalizeUserUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return 'https://www.youtube.com';
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (trimmed.includes('.') && !trimmed.includes(' ')) {
      return `https://${trimmed}`;
    }
    return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
  }

  async function navigateCoBrowser(url) {
    const webview = await initCoBrowserWebview();
    const target = normalizeUserUrl(url);
    state.lastCobrowseUrl = target;
    $('browserUrlInput').value = target;
    $('cobrowseEmptyBanner').classList.add('hidden');
    webview.loadURL(target).catch(() => {});
    client.sendSyncUpdate('navigate', {
      mode: 'cobrowse',
      cobrowseMethod: state.localStageStream ? 'stream' : 'sync',
      url: target,
      title: target,
      playing: false,
      currentTime: 0,
    });
  }

  async function openCoBrowserMode() {
    await initCoBrowserWebview();
    stopLocalStageStream(false);
    setStageModeUI('cobrowse');
    if (state.lastCobrowseUrl) {
      client.sendSyncUpdate('cobrowse-resume', {
        mode: 'cobrowse',
        cobrowseMethod: 'sync',
        url: state.lastCobrowseUrl,
        title: $('browserUrlInput')?.value || state.lastCobrowseUrl,
      });
    }
    $('browserUrlInput').focus();
  }

  $('browserUrlForm').addEventListener('submit', (e) => {
    e.preventDefault();
    navigateCoBrowser($('browserUrlInput').value);
  });

  document.querySelectorAll('.site-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      navigateCoBrowser(chip.dataset.url);
    });
  });

  $('browserBackBtn').addEventListener('click', () => {
    const wv = $('coBrowserWebview');
    if (wv && wv.canGoBack()) wv.goBack();
  });
  $('browserFwdBtn').addEventListener('click', () => {
    const wv = $('coBrowserWebview');
    if (wv && wv.canGoForward()) wv.goForward();
  });
  $('browserReloadBtn').addEventListener('click', () => {
    const wv = $('coBrowserWebview');
    if (wv) wv.reload();
  });
  $('browserSyncNowBtn').addEventListener('click', () => {
    const wv = $('coBrowserWebview');
    if (wv) {
      try {
        wv.send('wt-query-state');
      } catch {
        // ignore
      }
    }
    client.sendSyncUpdate('navigate', {
      mode: 'cobrowse',
      url: $('browserUrlInput').value,
      cobrowseMethod: 'sync',
    });
    showToast('Synced browser URL & video position to room!', 'success');
  });

  $('browserStreamTabBtn').addEventListener('click', async () => {
    await startCoBrowserLiveStream(true);
  });

  function openCoBrowseInExternalBrowser() {
    const typed = $('browserUrlInput')?.value?.trim() || '';
    const candidate = isGoogleSignInUrl(typed) ? lastNonAuthCobrowseUrl : typed || lastNonAuthCobrowseUrl || 'https://www.youtube.com';
    const target = normalizeUserUrl(candidate);
    window.watchAPI.openExternal(target);
    showToast('Opened in your PC browser! Sign in there, then click Share Screen / Window to stream to your room.', 'info');
  }

  $('browserOpenExternalBtn')?.addEventListener('click', openCoBrowseInExternalBrowser);
  $('authOpenBrowserBtn')?.addEventListener('click', () => {
    openCoBrowseInExternalBrowser();
    const wv = $('coBrowserWebview');
    if (wv && wv.canGoBack()) wv.goBack();
  });
  $('authStreamWindowBtn')?.addEventListener('click', async () => {
    $('cobrowseAuthHelpBanner')?.classList.add('hidden');
    await openSourcePickerModal();
  });
  $('authDismissBtn')?.addEventListener('click', () => {
    $('cobrowseAuthHelpBanner')?.classList.add('hidden');
  });

  $('browserAdBlockBtn')?.addEventListener('click', () => {
    applyCoBrowserAdBlockState(!state.adBlockEnabled, { notify: true });
  });

  async function applyStreamTrackQuality(stream) {
    if (!stream) return;
    const preset = client.getStreamQualityPreset();
    const vTrack = stream.getVideoTracks()[0];
    if (vTrack) {
      try {
        if ('contentHint' in vTrack) {
          vTrack.contentHint = state.streamContentHint;
        }
        await vTrack.applyConstraints({
          width: { max: preset.width },
          height: { max: preset.height },
          frameRate: { ideal: preset.frameRate, max: preset.frameRate },
        });
      } catch {
        // Ignore if source track resists dynamic resize
      }
    }
  }

  async function startCoBrowserLiveStream(shareAudio = true) {
    const currentUrl = $('browserUrlInput').value.trim() || state.lastCobrowseUrl || 'https://www.youtube.com';
    try {
      stopLocalStageStream(false);
      const preset = client.getStreamQualityPreset();
      await window.watchAPI.startCobrowseStreamWindow({ url: currentUrl, showWindow: true });
      await window.watchAPI.prepareDisplayCapture({
        kind: 'cobrowse-window',
        shareAudio,
      });
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: Helpers.buildDisplayAudioConstraints(shareAudio),
      });
      await applyStreamTrackQuality(stream);
      await activateLocalStageStream(stream, `Browser Tab: ${currentUrl}`, {
        isScreenCapture: true,
        showSelfPreview: true,
      });
      state.cobrowseStreamActive = true;
      client.sendSyncUpdate('cobrowse-stream', {
        mode: 'cobrowse',
        cobrowseMethod: 'stream',
        url: currentUrl,
        title: currentUrl,
      });
      showToast(`Streaming Co-Browser tab live (${preset.label})! Use the Browser Tab window to control playback.`, 'success');
    } catch (err) {
      state.cobrowseStreamActive = false;
      window.watchAPI.stopCobrowseStreamWindow().catch(() => {});
      showToast(`Could not stream browser tab: ${err.message}`, 'error');
    }
  }

  window.watchAPI.onCobrowseStreamWindowClosed(() => {
    if (state.cobrowseStreamActive && state.localStageStream) {
      state.cobrowseStreamActive = false;
      stopLocalStageStream(true);
    }
  });

  // ==================== LOCAL MOVIE FILE CINEMA ====================
  let unsubscribeUploadProgress = null;

  async function uploadGuestMovieToHostHttp(info) {
    const uploadUrl = client.getMediaUploadUrl(info.fileName);
    if (!uploadUrl) {
      throw new Error('Room HTTP upload endpoint unavailable.');
    }
    if (unsubscribeUploadProgress) {
      unsubscribeUploadProgress();
      unsubscribeUploadProgress = null;
    }
    unsubscribeUploadProgress = window.watchAPI.onMediaUploadProgress((p) => {
      if (p && p.fileName === info.fileName) {
        $('localFileMetaText').textContent = `Uploading for Direct HTTP Stream: ${p.percent}% (${(info.fileSize / (1024 * 1024)).toFixed(1)} MB)`;
      }
    });

    try {
      const uploaded = await window.watchAPI.uploadLocalMedia({
        filePath: info.videoPath,
        uploadUrl,
        fileName: info.fileName,
      });

      let finalVersion = uploaded.mediaVersion;
      if (info.subtitlePath) {
        try {
          const subUrl = client.getSubtitleUploadUrl(info.subtitleName || 'subtitles.srt');
          const subRes = await window.watchAPI.uploadLocalMedia({
            filePath: info.subtitlePath,
            uploadUrl: subUrl,
            fileName: info.subtitleName || 'subtitles.srt',
          });
          if (subRes && typeof subRes.mediaVersion === 'number') {
            finalVersion = subRes.mediaVersion;
          }
        } catch (subErr) {
          showToast(`Video uploaded, but subtitle upload failed: ${subErr.message}`, 'info');
        }
      }

      return {
        mediaVersion: finalVersion,
        hasSubtitle: Boolean(info.subtitlePath),
      };
    } finally {
      if (unsubscribeUploadProgress) {
        unsubscribeUploadProgress();
        unsubscribeUploadProgress = null;
      }
    }
  }

  async function loadPickedMovieInfo(info) {
    if (!info) return;
    state.localCaptureToken += 1;
    state.pendingLocalMediaSync = null;
    stopLocalStageStream(false);
    setStageModeUI('local-file');

    const sizeLabel = `${(info.fileSize / (1024 * 1024)).toFixed(1)} MB${info.subtitleName ? ` • Subtitles: ${info.subtitleName}` : ''}`;
    $('localFileNameText').textContent = info.fileName;
    $('localFileMetaText').textContent = sizeLabel;

    let method = client.mode === 'direct-p2p' ? 'webrtc' : $('localStreamMethodSelect').value || 'http';
    if (client.mode === 'direct-p2p') {
      $('localStreamMethodSelect').value = 'webrtc';
    }

    state.currentLocalMovieInfo = {
      ...info,
      uploadedVersion: null,
    };

    const video = $('localVideoPlayer');
    let activeMediaVersion = info.mediaVersion;
    let srcUrl = '';
    let subUrl = '';

    if (state.isHostSession && client.httpBase) {
      srcUrl = client.getMediaUrl(activeMediaVersion);
      if (info.subtitlePath) subUrl = client.getSubtitleUrl(activeMediaVersion);
    } else if (method === 'http' && client.mode === 'server' && client.httpBase && client.token) {
      // Guest uploading local video directly to room HTTP server for full original quality playback
      try {
        showToast(`Uploading "${info.fileName}" for Full-Quality Direct HTTP Stream...`, 'info');
        const up = await uploadGuestMovieToHostHttp(info);
        activeMediaVersion = up.mediaVersion;
        state.currentLocalMovieInfo.uploadedVersion = activeMediaVersion;
        state.currentLocalMovieInfo.mediaVersion = activeMediaVersion;
        srcUrl = client.getMediaUrl(activeMediaVersion);
        if (up.hasSubtitle) subUrl = client.getSubtitleUrl(activeMediaVersion);
        $('localFileMetaText').textContent = `${sizeLabel} • Direct HTTP Stream Ready`;
        showToast(`"${info.fileName}" ready for everyone in full original quality!`, 'success');
      } catch (err) {
        showToast(`HTTP upload failed (${err.message}) — switching to WebRTC Live Stream.`, 'info');
        method = 'webrtc';
        $('localStreamMethodSelect').value = 'webrtc';
      }
    }

    if (!srcUrl) {
      const normalized = info.videoPath.replace(/\\/g, '/').replace(/^\/+/, '');
      srcUrl = encodeURI(`file:///${normalized}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
    }

    state.lastSyncedMediaVersion = activeMediaVersion;
    state.suppressLocalVideoUntil = Date.now() + 1000;
    setVideoSourceWithCors(video, srcUrl);

    const track = $('localSubtitleTrack');
    if (subUrl) {
      track.src = subUrl;
    } else {
      track.removeAttribute('src');
    }
    video.load();
    applyMovieVolumes();

    state.savedLocalMovieSession = {
      fileName: info.fileName,
      fileSize: info.fileSize,
      hasSubtitle: Boolean(info.subtitlePath),
      mediaVersion: activeMediaVersion,
      localStreamMethod: method,
      currentTime: 0,
      playbackRate: 1,
      wasPlaying: false,
      srcUrl,
      subUrl: subUrl || '',
    };
    updateIdleMovieCard();

    client.sendSyncUpdate('load-movie', {
      mode: 'local-file',
      fileName: info.fileName,
      fileSize: info.fileSize,
      hasSubtitle: Boolean(info.subtitlePath),
      localStreamMethod: method,
      mediaVersion: activeMediaVersion,
      playing: false,
      currentTime: 0,
      playbackRate: 1,
    });

    if (method === 'webrtc') {
      await startLocalFileWebRtcCapture();
    }
  }

  async function resumeLocalMovieStage() {
    const saved = state.savedLocalMovieSession;
    const video = $('localVideoPlayer');
    if (!hasResumableLocalMovie()) {
      return openLocalMoviePicker();
    }

    state.localCaptureToken += 1;
    stopLocalStageStream(false);
    setStageModeUI('local-file');

    if (!video.getAttribute('src') && saved?.srcUrl) {
      setVideoSourceWithCors(video, saved.srcUrl);
      if (saved.subUrl) $('localSubtitleTrack').src = saved.subUrl;
      video.load();
    }

    const resumeTime = saved ? Number(saved.currentTime) || 0 : Number(video.currentTime) || 0;
    const resumeRate = saved ? Number(saved.playbackRate) || 1 : Number(video.playbackRate) || 1;
    const method = saved?.localStreamMethod || $('localStreamMethodSelect').value || 'http';
    const mediaVer = saved
      ? saved.mediaVersion
      : state.lastSyncedMediaVersion >= 0
        ? state.lastSyncedMediaVersion
        : 0;
    const fileName = saved?.fileName || state.currentLocalMovieInfo?.fileName || $('localFileNameText').textContent || 'Shared Movie';
    const fileSize = saved?.fileSize || state.currentLocalMovieInfo?.fileSize || 0;

    $('localStreamMethodSelect').value = method;
    $('localFileNameText').textContent = fileName;

    if (video.readyState >= 1) {
      state.suppressLocalVideoUntil = Date.now() + 900;
      try {
        if (Math.abs((video.currentTime || 0) - resumeTime) > 0.4) {
          video.currentTime = resumeTime;
        }
      } catch {
        // ignore seek before ready
      }
    } else {
      state.pendingLocalMediaSync = {
        playing: false,
        currentTime: resumeTime,
        playbackRate: resumeRate,
      };
    }

    client.sendSyncUpdate('resume-movie', {
      mode: 'local-file',
      fileName,
      fileSize,
      hasSubtitle: Boolean(saved?.hasSubtitle || state.currentLocalMovieInfo?.subtitlePath),
      localStreamMethod: method,
      mediaVersion: mediaVer,
      playing: false,
      currentTime: resumeTime,
      playbackRate: resumeRate,
    });

    if (method === 'webrtc') {
      await startLocalFileWebRtcCapture();
    }
    showToast(`Resumed "${fileName}" at ${formatTimecode(resumeTime)} (no re-upload needed)`, 'success');
  }

  async function resumeOrPickLocalMovie() {
    if (hasResumableLocalMovie()) {
      await resumeLocalMovieStage();
    } else {
      await openLocalMoviePicker();
    }
  }

  async function openLocalMoviePicker() {
    const info = await window.watchAPI.pickVideoFile();
    if (info) {
      await loadPickedMovieInfo(info);
    } else if (state.activeStageMode === 'idle') {
      if (hasResumableLocalMovie()) {
        await resumeLocalMovieStage();
      } else {
        setStageModeUI('local-file');
      }
    }
  }

  $('changeMovieBtn').addEventListener('click', openLocalMoviePicker);

  $('pickSubtitleBtn').addEventListener('click', async () => {
    const sub = await window.watchAPI.pickSubtitleFile();
    if (!sub) return;
    let finalVersion = sub.mediaVersion;
    if (!state.isHostSession && client.mode === 'server' && client.httpBase && client.token) {
      try {
        const up = await window.watchAPI.uploadLocalMedia({
          filePath: sub.subtitlePath,
          uploadUrl: client.getSubtitleUploadUrl(sub.subtitleName || 'subtitles.srt'),
          fileName: sub.subtitleName || 'subtitles.srt',
        });
        if (up && typeof up.mediaVersion === 'number') {
          finalVersion = up.mediaVersion;
        }
      } catch (err) {
        showToast(`Subtitle upload failed: ${err.message}`, 'error');
        return;
      }
    }
    const track = $('localSubtitleTrack');
    if (client.httpBase) {
      track.src = client.getSubtitleUrl(finalVersion);
    }
    if (state.currentLocalMovieInfo) {
      state.currentLocalMovieInfo.subtitlePath = sub.subtitlePath;
      state.currentLocalMovieInfo.subtitleName = sub.subtitleName;
      state.currentLocalMovieInfo.mediaVersion = finalVersion;
    }
    client.sendSyncUpdate('subtitle-added', {
      hasSubtitle: true,
      mediaVersion: finalVersion,
    });
    showToast(`Loaded subtitles: ${sub.subtitleName}`, 'success');
  });

  async function startLocalFileWebRtcCapture() {
    const video = $('localVideoPlayer');
    const captureFn = video.captureStream || video.mozCaptureStream;
    if (!captureFn) {
      showToast('WebRTC captureStream is unavailable for this video.', 'error');
      return;
    }
    if (!video.getAttribute('src')) {
      showToast('Pick a video file first before starting WebRTC stream.', 'error');
      return;
    }

    const token = ++state.localCaptureToken;

    // Wait for decoded metadata/frame so captureStream() contains real video + audio tracks!
    if (video.readyState < 2) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          video.removeEventListener('loadeddata', done);
          video.removeEventListener('canplay', done);
          video.removeEventListener('error', done);
          resolve();
        };
        const timer = setTimeout(done, 8000);
        video.addEventListener('loadeddata', done, { once: true });
        video.addEventListener('canplay', done, { once: true });
        video.addEventListener('error', done, { once: true });
      });
    }
    if (token !== state.localCaptureToken) return;
    if (video.error) {
      showToast('Cannot stream over WebRTC because this video failed to decode in Chromium.', 'error');
      return;
    }

    try {
      const preset = client.getStreamQualityPreset();
      const fps = preset.frameRate || 30;
      const stream = captureFn.call(video, fps);
      state.localStageStream = stream;

      const pushTracks = async () => {
        if (token !== state.localCaptureToken || state.localStageStream !== stream) return;
        await applyStreamTrackQuality(stream);
        await client.setLocalStageStream(stream);
      };

      stream.addEventListener('addtrack', pushTracks);
      video.addEventListener(
        'playing',
        () => {
          pushTracks();
        },
        { once: true }
      );

      await pushTracks();
      const tracksCount = stream.getTracks().length;
      if (tracksCount > 0) {
        showToast(`Streaming local movie over WebRTC (${preset.label})! Press ▶ Play if paused.`, 'success');
      } else {
        showToast('Press ▶ Play on the movie to start sending WebRTC frames to friends.', 'info');
      }
    } catch (err) {
      showToast(`WebRTC movie capture error: ${err.message}`, 'error');
    }
  }

  $('localStreamMethodSelect').addEventListener('change', async () => {
    const method = $('localStreamMethodSelect').value;
    if (method === 'webrtc') {
      await startLocalFileWebRtcCapture();
      client.sendSyncUpdate('stream-method', {
        mode: 'local-file',
        localStreamMethod: 'webrtc',
        fileName: state.currentLocalMovieInfo?.fileName || $('localFileNameText').textContent || 'Shared Movie',
        fileSize: state.currentLocalMovieInfo?.fileSize || 0,
        mediaVersion: state.lastSyncedMediaVersion >= 0 ? state.lastSyncedMediaVersion : 0,
      });
      return;
    }

    state.localCaptureToken += 1;
    stopLocalStageStream(false);

    // If a Guest has a picked file that isn't on Host HTTP yet, upload it now for Direct HTTP Stream!
    if (
      !state.isHostSession &&
      state.currentLocalMovieInfo &&
      !state.currentLocalMovieInfo.uploadedVersion &&
      client.mode === 'server' &&
      client.httpBase &&
      client.token
    ) {
      try {
        showToast(`Uploading "${state.currentLocalMovieInfo.fileName}" for Direct HTTP Stream...`, 'info');
        const up = await uploadGuestMovieToHostHttp(state.currentLocalMovieInfo);
        state.currentLocalMovieInfo.uploadedVersion = up.mediaVersion;
        state.currentLocalMovieInfo.mediaVersion = up.mediaVersion;
        state.lastSyncedMediaVersion = up.mediaVersion;
        const video = $('localVideoPlayer');
        const wasPlaying = !video.paused;
        const pos = Number(video.currentTime) || 0;
        setVideoSourceWithCors(video, client.getMediaUrl(up.mediaVersion));
        if (up.hasSubtitle) {
          $('localSubtitleTrack').src = client.getSubtitleUrl(up.mediaVersion);
        }
        video.load();
        state.pendingLocalMediaSync = { playing: wasPlaying, currentTime: pos, playbackRate: video.playbackRate || 1 };
      } catch (err) {
        showToast(`Direct HTTP upload failed (${err.message}) — staying on WebRTC.`, 'error');
        $('localStreamMethodSelect').value = 'webrtc';
        await startLocalFileWebRtcCapture();
        return;
      }
    }

    client.sendSyncUpdate('stream-method', {
      mode: 'local-file',
      localStreamMethod: 'http',
      fileName: state.currentLocalMovieInfo?.fileName || $('localFileNameText').textContent || 'Shared Movie',
      fileSize: state.currentLocalMovieInfo?.fileSize || 0,
      hasSubtitle: Boolean(state.currentLocalMovieInfo?.subtitlePath),
      mediaVersion: state.lastSyncedMediaVersion >= 0 ? state.lastSyncedMediaVersion : 0,
    });
  });

  // Sync local video player events & metadata hooks
  const localVideo = $('localVideoPlayer');
  localVideo.addEventListener('loadedmetadata', applyPendingLocalMediaSync);
  localVideo.addEventListener('canplay', applyPendingLocalMediaSync);
  localVideo.addEventListener('error', () => {
    const err = localVideo.error;
    if (!err || !localVideo.getAttribute('src')) return;
    if (err.code === 4) {
      showToast(
        'Cannot decode this video/audio format in built-in player (common with MKV/HEVC/AC3). Use MP4/WebM, or play in VLC and use Share Screen.',
        'error'
      );
    } else if (err.code === 2) {
      showToast('Network error while streaming movie over HTTP. Check room connection or try WebRTC Live Stream.', 'error');
    } else {
      showToast(`Video playback error (code ${err.code}). Try MP4/WebM or VLC + Share Screen.`, 'error');
    }
  });
  ['play', 'pause', 'seeked', 'ratechange'].forEach((evName) => {
    localVideo.addEventListener(evName, () => {
      captureLocalMovieSnapshot();
      if (evName === 'play') {
        state.localAutoplayBlockedPaused = false;
        state.pendingLocalMediaSync = null;
        if (state.suppressLocalPlayOnce) {
          state.suppressLocalPlayOnce = false;
          return;
        }
      } else if (evName === 'pause') {
        if (state.suppressLocalPauseOnce) {
          state.suppressLocalPauseOnce = false;
          return;
        }
        if (Date.now() < state.suppressLocalVideoUntil) return;
      } else if (evName === 'seeked') {
        if (state.programmaticLocalSeekPending) {
          state.programmaticLocalSeekPending = false;
          state.suppressLocalVideoUntil = Math.max(state.suppressLocalVideoUntil, Date.now() + 650);
          return;
        }
        if (Date.now() < state.suppressLocalVideoUntil) return;
      } else if (Date.now() < state.suppressLocalVideoUntil) {
        return;
      }
      state.pendingLocalMediaSync = null;
      if (!localVideo.src) return;
      if (evName === 'pause' && (localVideo.ended || state.localAutoplayBlockedPaused || localVideo.readyState < 2)) return;
      const patch =
        evName === 'seeked' || evName === 'ratechange'
          ? {
              mode: 'local-file',
              currentTime: Number(localVideo.currentTime) || 0,
              playbackRate: Number(localVideo.playbackRate) || 1,
            }
          : {
              mode: 'local-file',
              playing: !localVideo.paused && !localVideo.ended,
              currentTime: Number(localVideo.currentTime) || 0,
              playbackRate: Number(localVideo.playbackRate) || 1,
            };
      client.sendSyncUpdate(evName === 'seeked' ? 'seek' : evName, patch);
    });
  });

  // Drag & Drop local movie onto stage
  const stageArea = $('stageArea');
  stageArea.addEventListener('dragover', (e) => {
    e.preventDefault();
    $('dropOverlay').classList.remove('hidden');
  });
  stageArea.addEventListener('dragleave', (e) => {
    if (!stageArea.contains(e.relatedTarget)) {
      $('dropOverlay').classList.add('hidden');
    }
  });
  stageArea.addEventListener('drop', async (e) => {
    e.preventDefault();
    $('dropOverlay').classList.add('hidden');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    const fullPath = window.watchAPI.getPathForFile(file);
    if (!fullPath) return;
    const info = await window.watchAPI.inspectLocalMediaPath(fullPath);
    if (info) {
      await loadPickedMovieInfo(info);
    } else {
      showToast('Drop a supported video file (.mp4, .mkv, .webm, .mov, .avi).', 'error');
    }
  });

  // ==================== DESKTOP / WINDOW SCREEN SHARE ====================
  async function openSourcePickerModal() {
    $('sourcePickerModal').classList.remove('hidden');
    await populateDesktopSources();
  }

  async function populateDesktopSources() {
    const grid = $('sourcePickerGrid');
    grid.innerHTML = '<div class="empty-lan">Loading screens &amp; open windows...</div>';
    const sources = await window.watchAPI.getDesktopSources();
    grid.innerHTML = '';

    // Add Listen Together (PC System Audio Only) option first
    const audioCard = document.createElement('button');
    audioCard.type = 'button';
    audioCard.className = 'source-card music-card';
    audioCard.innerHTML = `
      <div class="source-thumb music-thumb">${Icons.icon('headphones', { size: 34 })}</div>
      <div class="source-card-footer">
        ${Icons.icon('waveform', { size: 14 })}
        <span>PC Audio / Music Only (Listen Together · 48kHz)</span>
      </div>
    `;
    audioCard.addEventListener('click', async () => {
      $('sourcePickerModal').classList.add('hidden');
      await startPcAudioOnlyShare();
    });
    grid.appendChild(audioCard);

    // Add WatchTogether Co-Browser Tab option
    const tabCard = document.createElement('button');
    tabCard.type = 'button';
    tabCard.className = 'source-card';
    tabCard.innerHTML = `
      <div class="source-thumb">${Icons.icon('globe', { size: 32 })}</div>
      <div class="source-card-footer">
        <span>WatchTogether Co-Browser Tab (Isolated + Audio)</span>
      </div>
    `;
    tabCard.addEventListener('click', async () => {
      $('sourcePickerModal').classList.add('hidden');
      const shareAudio = $('shareAudioCheckbox').checked;
      await startCoBrowserLiveStream(shareAudio);
    });
    grid.appendChild(tabCard);

    sources.forEach((src) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'source-card';
      card.innerHTML = `
        <div class="source-thumb">
          ${src.thumbnailDataUrl ? `<img src="${src.thumbnailDataUrl}" alt="" />` : Icons.icon('display', { size: 32 })}
        </div>
        <div class="source-card-footer">
          ${src.appIconDataUrl ? `<img src="${src.appIconDataUrl}" alt="" />` : ''}
          <span>${escapeHtml(src.name)}</span>
        </div>
      `;
      card.addEventListener('click', async () => {
        $('sourcePickerModal').classList.add('hidden');
        await startDesktopSourceCapture(src);
      });
      grid.appendChild(card);
    });
  }

  $('refreshSourcesBtn').addEventListener('click', populateDesktopSources);
  $('callShareBtn').addEventListener('click', openSourcePickerModal);
  $('callShareAudioBtn')?.addEventListener('click', startPcAudioOnlyShare);
  $('switchShareSourceBtn').addEventListener('click', openSourcePickerModal);

  async function startPcAudioOnlyShare() {
    if (state.stageAudioOnly && state.localStageStream) {
      stopLocalStageStream(true);
      return;
    }
    try {
      await window.watchAPI.prepareDisplayCapture({
        kind: 'system-audio',
        shareAudio: true,
      });
      const rawStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: Helpers.buildDisplayAudioConstraints(true),
      });
      const audioTracks = rawStream.getAudioTracks();
      const videoTracks = rawStream.getVideoTracks();
      if (!audioTracks || audioTracks.length === 0) {
        rawStream.getTracks().forEach((t) => t.stop());
        showToast('No system audio track returned by Windows loopback. Ensure audio playback is active.', 'error');
        return;
      }

      const audioOnlyStream = new MediaStream(audioTracks);
      videoTracks.forEach((vt) => {
        rawStream.removeTrack(vt);
        vt.stop();
      });
      await new Promise((r) => setTimeout(r, 40));

      let activeStream = audioOnlyStream;
      let extraToKeep = [];
      if (audioTracks[0].readyState === 'ended') {
        await window.watchAPI.prepareDisplayCapture({ kind: 'system-audio', shareAudio: true });
        const fbRaw = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: Helpers.buildDisplayAudioConstraints(true),
        });
        const fbAudio = fbRaw.getAudioTracks();
        const fbVideo = fbRaw.getVideoTracks();
        if (!fbAudio || fbAudio.length === 0) {
          fbRaw.getTracks().forEach((t) => t.stop());
          throw new Error('Windows loopback audio stream stopped.');
        }
        activeStream = new MediaStream(fbAudio);
        extraToKeep = fbVideo;
      }

      await activateLocalStageStream(activeStream, `${client.selfProfile.name}'s PC Music`, {
        isScreenCapture: true,
        isAudioOnly: true,
        showSelfPreview: false,
      });
      state.auxStageTracksToStop = extraToKeep;
      client.sendSyncUpdate('audio-share', {
        mode: 'audio-share',
        audioOnly: true,
        title: `${client.selfProfile.name}'s PC Music`,
        broadcasterId: client.peerId,
      });
      showToast('Sharing PC Audio Only (48kHz Stereo · 320 kbps Opus)! Play Spotify, YouTube Music, or any audio.', 'success');
    } catch (err) {
      showToast(`PC Audio share canceled or failed: ${err.message}`, 'error');
    }
  }

  async function startDesktopSourceCapture(source) {
    const shareAudio = $('shareAudioCheckbox').checked;
    try {
      const preset = client.getStreamQualityPreset();
      await window.watchAPI.prepareDisplayCapture({
        kind: source.kind,
        sourceId: source.id,
        shareAudio,
      });
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: Helpers.buildDisplayAudioConstraints(shareAudio),
      });
      await applyStreamTrackQuality(stream);
      await activateLocalStageStream(stream, source.name, {
        isScreenCapture: true,
        showSelfPreview: source.kind === 'window',
      });
      client.sendSyncUpdate('screen-share', {
        mode: 'screen-share',
        title: source.name,
      });
      showToast(`Sharing "${source.name}" (${preset.label})${shareAudio ? ' + audio' : ''}`, 'success');
    } catch (err) {
      showToast(`Screen share canceled or failed: ${err.message}`, 'error');
    }
  }

  async function activateLocalStageStream(stream, title, opts = {}) {
    const isScreenCapture = typeof opts === 'boolean' ? opts : Boolean(opts.isScreenCapture);
    const isAudioOnly = typeof opts === 'object' && Boolean(opts.isAudioOnly);
    const showSelfPreview = typeof opts === 'object' && typeof opts.showSelfPreview === 'boolean'
      ? opts.showSelfPreview
      : !isScreenCapture;

    stopLocalStageStream(false, { skipClientClear: true });
    state.localStageStream = stream;
    state.stageAudioOnly = isAudioOnly;
    state.selfStagePreviewVisible = isAudioOnly ? false : showSelfPreview;

    if (isScreenCapture) {
      setStageModeUI(isAudioOnly ? 'audio-share' : 'screen-share');
      $('localSharingBanner').classList.remove('hidden');
      $('sharingSourceTitle').textContent = isAudioOnly
        ? 'Sharing PC Audio Only (Listen Together)'
        : `Broadcasting Live: ${title}`;
      updateSelfStagePreview();
      updateMusicStageVisual({ active: isAudioOnly });
    }

    const videoTrack = stream.getVideoTracks()[0];
    const primaryAudioTrack = stream.getAudioTracks()[0];
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        stopLocalStageStream(true);
      });
    } else if (primaryAudioTrack) {
      primaryAudioTrack.addEventListener('ended', () => {
        stopLocalStageStream(true);
      });
    }

    await client.setLocalStageStream(stream);
    client.sendPeerState({ screenSharing: true });
  }

  function updateSelfStagePreview() {
    const vid = $('remoteStageVideo');
    if (state.stageAudioOnly) {
      vid.srcObject = null;
      vid.muted = true;
      $('streamEmptyOverlay').classList.add('hidden');
      updateMusicStageVisual({ active: true });
      return;
    }
    if (state.localStageStream && state.selfStagePreviewVisible) {
      vid.srcObject = state.localStageStream;
      vid.muted = true; // Never echo our own screen audio locally
      $('streamEmptyOverlay').classList.add('hidden');
      $('toggleSelfStagePreviewBtn').innerHTML = Icons.label('eye-off', 'Hide Preview', { size: 13 });
    } else if (state.localStageStream) {
      vid.srcObject = null;
      $('streamEmptyOverlay').classList.remove('hidden');
      $('streamEmptyOverlay').innerHTML = '<p>Broadcasting live to your friends. Preview hidden to prevent mirror loop.</p>';
      $('toggleSelfStagePreviewBtn').innerHTML = Icons.label('eye', 'Show Preview', { size: 13 });
    }
  }

  $('toggleSelfStagePreviewBtn').addEventListener('click', () => {
    state.selfStagePreviewVisible = !state.selfStagePreviewVisible;
    updateSelfStagePreview();
  });

  function stopLocalStageStream(notifyRoom = true, opts = {}) {
    if (state.auxStageTracksToStop && state.auxStageTracksToStop.length > 0) {
      state.auxStageTracksToStop.forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      state.auxStageTracksToStop = [];
    }
    if (state.localStageStream) {
      state.localStageStream.getTracks().forEach((t) => t.stop());
      state.localStageStream = null;
    }
    state.stageAudioOnly = false;
    if (state.cobrowseStreamActive) {
      state.cobrowseStreamActive = false;
      window.watchAPI.stopCobrowseStreamWindow().catch(() => {});
    }
    if (!opts.skipClientClear) {
      client.setLocalStageStream(null);
    }
    $('localSharingBanner').classList.add('hidden');
    $('remoteStageVideo').muted = false;
    updateMusicStageVisual({ active: false });
    if (state.inTheater) {
      client.sendPeerState({ screenSharing: false });
      if (notifyRoom) {
        client.sendSyncUpdate('stop-share', { mode: 'idle', title: '' });
      }
    }
  }

  $('stopStageShareBtn').addEventListener('click', () => stopLocalStageStream(true));

  function syncRemoteCallAudioBin() {
    const bin = $('remoteAudioBin');
    if (!bin) return;
    const validIds = new Set();
    const sinkId = $('callSpeakerSelect')?.value;
    for (const [peerId, stream] of state.remoteCallStreams.entries()) {
      const audioTracks = stream ? stream.getAudioTracks().filter((t) => t.readyState === 'live') : [];
      if (audioTracks.length === 0) continue;
      const elId = `callAudio_${peerId}`;
      validIds.add(elId);
      let audioEl = document.getElementById(elId);
      if (!audioEl) {
        audioEl = document.createElement('audio');
        audioEl.id = elId;
        audioEl.autoplay = true;
        audioEl.playsInline = true;
        bin.appendChild(audioEl);
      }
      const curTracks = audioEl.srcObject ? audioEl.srcObject.getAudioTracks().map((t) => t.id).join(',') : '';
      const nextTracks = audioTracks.map((t) => t.id).join(',');
      if (curTracks !== nextTracks) {
        audioEl.srcObject = new MediaStream(audioTracks);
      }
      audioEl.volume = state.voiceVolume;
      if (sinkId && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(sinkId).catch(() => {});
      }
      if (audioEl.paused) {
        audioEl.play().catch(() => {});
      }
    }
    Array.from(bin.children).forEach((child) => {
      if (!validIds.has(child.id)) {
        try { child.srcObject = null; } catch {}
        child.remove();
      }
    });
  }

  // ==================== CALL TILES & AUDIO/VIDEO CONTROLS ====================
  function renderCallTiles() {
    const strip = $('callTilesStrip');
    if (!strip || !state.inTheater) return;
    syncRemoteCallAudioBin();

    const peersList = Array.from(client.peers.values());
    if (peersList.length === 0 && client.peerId) {
      peersList.push({
        id: client.peerId,
        name: client.selfProfile.name,
        color: client.selfProfile.color,
        isHost: client.isHost,
        state: { camOn: state.camOn, micOn: state.micOn },
      });
    }

    const activeIds = new Set(peersList.map((p) => `callTile_${p.id}`));
    Array.from(strip.children).forEach((child) => {
      if (!activeIds.has(child.id)) child.remove();
    });

    peersList.forEach((peer) => {
      const isSelf = peer.id === client.peerId;
      const stream = isSelf ? state.localCallStream : state.remoteCallStreams.get(peer.id);
      const hasVideo = Boolean(
        stream &&
          stream.getVideoTracks().some((t) => t.enabled && t.readyState === 'live') &&
          (isSelf ? state.camOn : peer.state?.camOn !== false)
      );

      let tile = document.getElementById(`callTile_${peer.id}`);
      let vid;
      let fallback;
      let footer;

      if (!tile) {
        tile = document.createElement('div');
        tile.id = `callTile_${peer.id}`;

        vid = document.createElement('video');
        vid.autoplay = true;
        vid.playsInline = true;

        fallback = document.createElement('div');
        fallback.className = 'tile-avatar-fallback';
        fallback.innerHTML = `<div class="tile-avatar-circle"></div>`;

        footer = document.createElement('div');
        footer.className = 'tile-footer';
        footer.innerHTML = `<span class="tile-name"></span><span class="tile-badges"></span>`;

        tile.appendChild(vid);
        tile.appendChild(fallback);
        tile.appendChild(footer);
        strip.appendChild(tile);
      } else {
        vid = tile.querySelector('video');
        fallback = tile.querySelector('.tile-avatar-fallback');
        footer = tile.querySelector('.tile-footer');
      }

      tile.className = `call-tile ${isSelf ? 'self' : ''} ${state.speakingPeers.has(peer.id) ? 'speaking' : ''}`;
      // Remote audio plays on dedicated <audio> elements in #remoteAudioBin so video layout/mute never stalls voice
      vid.muted = true;

      if (vid.srcObject !== (stream || null)) {
        vid.srcObject = stream || null;
        if (stream) {
          vid.play().catch(() => {});
        }
      } else if (stream && vid.paused) {
        vid.play().catch(() => {});
      }

      // IMPORTANT: Never use display:none on <video> when cam is off, otherwise Chromium suspends mic audio playback!
      vid.classList.toggle('video-off', !hasVideo);
      fallback.classList.toggle('hidden', hasVideo);

      const circle = fallback.querySelector('.tile-avatar-circle');
      renderAvatarCircle(circle, {
        name: peer.name,
        color: peer.color || '#0a84ff',
        avatar: (isSelf ? state.avatarDataUrl : '') || peer.avatar || '',
      });

      const micActive = isSelf ? state.micOn : peer.state?.micOn;
      const footerKey = `${peer.isHost ? 1 : 0}|${peer.name}|${isSelf ? 1 : 0}|${micActive ? 1 : 0}|${hasVideo ? 1 : 0}`;
      if (footer.dataset.footerKey !== footerKey) {
        footer.dataset.footerKey = footerKey;
        const micBadge = Icons.icon(micActive ? 'mic' : 'mic-off', { size: 11 });
        const camBadge = hasVideo ? Icons.icon('video', { size: 11 }) : '';
        const nameEl = footer.querySelector('.tile-name');
        nameEl.innerHTML = `${peer.isHost ? Icons.icon('crown', { size: 11 }) : ''}<span>${escapeHtml(peer.name)}${isSelf ? ' (You)' : ''}</span>`;
        footer.querySelector('.tile-badges').innerHTML = `${micBadge}${camBadge}`;
      }
    });
  }

  $('callMicBtn').addEventListener('click', async () => {
    ensureAudioContext();
    state.micOn = !state.micOn;
    await rebuildLocalCallStream();
  });

  $('callMusicBtn').addEventListener('click', async () => {
    const order = ['music-safe', 'studio', 'voice'];
    const idx = order.indexOf(state.micMode);
    const next = order[(idx + 1) % order.length];
    await applyMicAudioMode(next, { announce: true });
  });

  $('callCamBtn').addEventListener('click', async () => {
    ensureAudioContext();
    state.camOn = !state.camOn;
    await rebuildLocalCallStream();
  });

  function updateNetworkUsageBadge(net) {
    const textEl = $('networkUsageText');
    const dotEl = $('networkSignalDot');
    const badgeEl = $('networkUsageBadge');
    if (!textEl || !net) return;

    badgeEl?.classList.toggle('auto-active', Boolean(state.autoOptimizeQuality));
    const up = Helpers.formatBitrate(net.totalOutKbps || 0);
    const down = Helpers.formatBitrate(net.totalInKbps || 0);
    const rttPart = net.avgRttMs !== null && net.avgRttMs !== undefined ? `${net.avgRttMs} ms` : '-- ms';
    const modePrefix = state.autoOptimizeQuality ? 'Auto · ' : '';
    textEl.textContent = `${modePrefix}\u2191 ${up} · \u2193 ${down} · ${rttPart}`;

    if (dotEl) {
      dotEl.classList.remove('warn', 'poor');
      if (net.maxLossPct >= 5 || (net.avgRttMs !== null && net.avgRttMs >= 190)) {
        dotEl.classList.add('poor');
      } else if (net.maxLossPct >= 2 || (net.avgRttMs !== null && net.avgRttMs >= 95)) {
        dotEl.classList.add('warn');
      }
    }
  }

  async function applyCallQualityValue(presetKey, { silent = false } = {}) {
    if (!presetKey || state.callQuality === presetKey) return;
    state.callQuality = presetKey;
    if ($('callQualitySelect')) $('callQualitySelect').value = presetKey;
    await client.setCallQuality(state.callQuality);
    if (state.camOn && state.localCallStream) {
      const vTrack = state.localCallStream.getVideoTracks()[0];
      if (vTrack) {
        const preset = client.getCallQualityPreset();
        vTrack
          .applyConstraints({
            width: { ideal: preset.width },
            height: { ideal: preset.height },
            frameRate: { ideal: preset.frameRate },
          })
          .catch(() => {});
      }
    }
    if (!silent) {
      showToast(`Video call quality set to ${client.getCallQualityPreset().label}`, 'success');
    }
  }

  function syncAutoQualityUI(rec = null) {
    if ($('autoOptimizeQualityCheckbox')) {
      $('autoOptimizeQualityCheckbox').checked = Boolean(state.autoOptimizeQuality);
    }
    const callBtn = $('callAutoQualityBtn');
    if (callBtn) {
      callBtn.classList.toggle('on', Boolean(state.autoOptimizeQuality));
      callBtn.innerHTML = Icons.label('gauge', state.autoOptimizeQuality ? 'Auto: On' : 'Auto', { size: 14 });
    }
    const barBtn = $('streamAutoQualityBtn');
    if (barBtn) {
      barBtn.classList.toggle('on', Boolean(state.autoOptimizeQuality));
      barBtn.innerHTML = Icons.label('gauge', state.autoOptimizeQuality ? 'Auto Speed: On' : 'Auto Speed', { size: 12 });
    }
    $('networkUsageBadge')?.classList.toggle('auto-active', Boolean(state.autoOptimizeQuality));
    const desc = $('autoQualityLiveDesc');
    if (desc) {
      if (state.autoOptimizeQuality) {
        const callLbl = Helpers.CALL_QUALITY_PRESETS[state.callQuality]?.label || state.callQuality;
        const streamLbl = Helpers.STREAM_QUALITY_PRESETS[state.streamQuality]?.label || state.streamQuality;
        desc.textContent = rec
          ? `Active (${rec.label}): Call ${callLbl} · Stream ${streamLbl}`
          : `Auto mode active: Call ${callLbl} · Stream ${streamLbl}`;
      } else {
        desc.textContent = 'Automatically balances 240p–1080p quality based on live ping, throughput, and packet loss.';
      }
    }
  }

  async function runAdaptiveQualityCheck(net) {
    const downlinkMbps = typeof navigator !== 'undefined' && navigator.connection?.downlink
      ? Number(navigator.connection.downlink)
      : null;
    const rec = Helpers.chooseAdaptiveQualityTier({
      avgRttMs: net?.avgRttMs ?? null,
      packetLossPct: net?.maxLossPct ?? 0,
      availableOutKbps: net?.availableOutKbps ?? null,
      navigatorDownlinkMbps: downlinkMbps,
    });
    syncAutoQualityUI(rec);
    if (!state.autoOptimizeQuality) return;
    const now = Date.now();
    if (now - state.lastAutoAdaptAt < 4500) return;

    let changed = false;
    if (rec.callQuality !== state.callQuality) {
      await applyCallQualityValue(rec.callQuality, { silent: true });
      changed = true;
    }
    if (rec.streamQuality !== state.streamQuality) {
      await syncStreamQualityChoice(rec.streamQuality, null);
      changed = true;
    }
    if (changed) {
      state.lastAutoAdaptAt = now;
      syncAutoQualityUI(rec);
    }
  }

  async function collectCombinedTelemetry() {
    const [rtc, srv] = await Promise.all([
      client.getNetworkTelemetry(),
      state.isHostSession ? window.watchAPI.getServerTraffic().catch(() => null) : Promise.resolve(null),
    ]);
    const httpOut = srv ? Number(srv.httpOutKbps) || 0 : 0;
    const httpIn = srv ? Number(srv.httpInKbps) || 0 : 0;
    return {
      ...rtc,
      httpOutKbps: httpOut,
      httpInKbps: httpIn,
      totalOutKbps: (rtc.totalOutKbps || 0) + httpOut,
      totalInKbps: (rtc.totalInKbps || 0) + httpIn,
    };
  }

  function startNetworkTelemetryLoop() {
    if (state.netMonitorTimer) clearInterval(state.netMonitorTimer);
    const sample = async () => {
      if (!state.inTheater) return;
      try {
        const net = await collectCombinedTelemetry();
        updateNetworkUsageBadge(net);
        await runAdaptiveQualityCheck(net);
      } catch {
        // ignore transient telemetry failure
      }
    };
    sample();
    state.netMonitorTimer = setInterval(sample, 1200);
  }

  async function refreshLiveStatsBox() {
    const el = $('rtcLiveStatsText');
    if (!el) return;
    const net = await collectCombinedTelemetry();
    updateNetworkUsageBadge(net);
    const lines = [];
    if (state.isHostSession) {
      lines.push(
        `<strong>HTTP Movie &amp; File Server</strong>: \u2191 ${Helpers.formatBitrate(net.httpOutKbps || 0)} / \u2193 ${Helpers.formatBitrate(net.httpInKbps || 0)}`
      );
    }
    if (net.peers.length === 0) {
      const pingTxt = net.avgRttMs !== null && net.avgRttMs !== undefined ? `${net.avgRttMs}ms WS ping` : 'Waiting for friends';
      lines.push(`<strong>Room Link</strong>: ${pingTxt} (no P2P peers connected yet)`);
    } else {
      net.peers.forEach((s) => {
        const parts = [`<strong>${escapeHtml(s.name)}</strong>: ${escapeHtml(s.connectionState)}`];
        if (s.rttMs !== null) parts.push(`${s.rttMs}ms ping`);
        parts.push(`\u2191 ${Helpers.formatBitrate(s.outKbps)} / \u2193 ${Helpers.formatBitrate(s.inKbps)}`);
        if (s.outRes) parts.push(`Sending ${s.outRes}@${s.outFps}fps`);
        if (s.inRes) parts.push(`Receiving ${s.inRes}`);
        if (s.lossPct > 0) parts.push(`${s.lossPct}% loss`);
        lines.push(parts.join(' • '));
      });
    }
    el.innerHTML = lines.join('<br/>');
  }

  $('networkUsageBadge')?.addEventListener('click', () => {
    $('callSettingsBtn')?.click();
  });

  async function setAutoOptimizeQuality(enabled) {
    state.autoOptimizeQuality = Boolean(enabled);
    state.lastAutoAdaptAt = 0;
    syncAutoQualityUI();
    if (state.autoOptimizeQuality) {
      try {
        const net = await collectCombinedTelemetry();
        updateNetworkUsageBadge(net);
        await runAdaptiveQualityCheck(net);
        showToast('Optimize active: automatically matching video & stream quality to network speed.', 'success');
      } catch {
        // ignore
      }
    } else {
      const net = await collectCombinedTelemetry().catch(() => null);
      if (net) updateNetworkUsageBadge(net);
      showToast('Manual quality mode active.', 'info');
    }
  }

  $('autoOptimizeQualityCheckbox')?.addEventListener('change', (e) => {
    setAutoOptimizeQuality(e.target.checked);
  });
  $('callAutoQualityBtn')?.addEventListener('click', () => {
    setAutoOptimizeQuality(!state.autoOptimizeQuality);
  });
  $('streamAutoQualityBtn')?.addEventListener('click', () => {
    setAutoOptimizeQuality(!state.autoOptimizeQuality);
  });

  $('callSettingsBtn').addEventListener('click', async () => {
    await refreshMediaDevices();
    syncAutoQualityUI();
    $('audioSettingsModal').classList.remove('hidden');
    await refreshLiveStatsBox();
    if (state.statsTimer) clearInterval(state.statsTimer);
    state.statsTimer = setInterval(() => {
      if ($('audioSettingsModal').classList.contains('hidden')) {
        clearInterval(state.statsTimer);
        state.statsTimer = null;
        return;
      }
      refreshLiveStatsBox();
    }, 1500);
  });

  $('callCamSelect').addEventListener('change', (e) => {
    state.userSelectedCam = true;
    state.selectedCamId = e.target.value;
    $('lobbyCamSelect').value = e.target.value;
    if (state.camOn) rebuildLocalCallStream();
  });
  $('callMicSelect').addEventListener('change', (e) => {
    state.userSelectedMic = true;
    state.selectedMicId = e.target.value;
    $('lobbyMicSelect').value = e.target.value;
    if (state.micOn) rebuildLocalCallStream();
  });
  $('callSpeakerSelect').addEventListener('change', () => {
    renderCallTiles();
    applyMovieVolumes();
  });

  $('callQualitySelect').addEventListener('change', async (e) => {
    if (state.autoOptimizeQuality) {
      state.autoOptimizeQuality = false;
      syncAutoQualityUI();
    }
    await applyCallQualityValue(e.target.value, { silent: false });
  });

  async function syncStreamQualityChoice(presetKey, contentHint) {
    if (presetKey) state.streamQuality = presetKey;
    if (contentHint) state.streamContentHint = contentHint;
    $('streamQualitySelect').value = state.streamQuality;
    $('pickerStreamQualitySelect').value = state.streamQuality;
    $('streamBarQualitySelect').value = state.streamQuality;
    $('streamContentHintSelect').value = state.streamContentHint;
    $('pickerContentHintSelect').value = state.streamContentHint;

    await client.setStreamQuality(state.streamQuality, state.streamContentHint);
    if (state.localStageStream) {
      await applyStreamTrackQuality(state.localStageStream);
    }
  }

  $('streamQualitySelect').addEventListener('change', async (e) => {
    state.autoOptimizeQuality = false;
    syncAutoQualityUI();
    await syncStreamQualityChoice(e.target.value, null);
    showToast(`Streaming quality set to ${client.getStreamQualityPreset().label}`, 'success');
  });
  $('pickerStreamQualitySelect').addEventListener('change', async (e) => {
    state.autoOptimizeQuality = false;
    syncAutoQualityUI();
    await syncStreamQualityChoice(e.target.value, null);
  });
  $('streamBarQualitySelect').addEventListener('change', async (e) => {
    state.autoOptimizeQuality = false;
    syncAutoQualityUI();
    await syncStreamQualityChoice(e.target.value, null);
    showToast(`Streaming quality updated to ${client.getStreamQualityPreset().label}`, 'success');
  });
  $('streamContentHintSelect').addEventListener('change', async (e) => {
    await syncStreamQualityChoice(null, e.target.value);
    showToast(`Stream priority set to ${e.target.value}`, 'success');
  });
  $('pickerContentHintSelect').addEventListener('change', async (e) => {
    await syncStreamQualityChoice(null, e.target.value);
  });
  $('micProcessingSelect').addEventListener('change', async (e) => {
    await applyMicAudioMode(e.target.value, { announce: true });
  });

  $('movieVolumeRange').addEventListener('input', (e) => {
    state.movieVolume = Number(e.target.value);
    $('movieVolumeVal').textContent = `${Math.round(state.movieVolume * 100)}%`;
    applyMovieVolumes();
  });
  $('stageVolumeSlider').addEventListener('input', (e) => {
    state.movieVolume = Number(e.target.value);
    $('movieVolumeRange').value = String(state.movieVolume);
    $('movieVolumeVal').textContent = `${Math.round(state.movieVolume * 100)}%`;
    applyMovieVolumes();
  });
  $('voiceVolumeRange').addEventListener('input', (e) => {
    state.voiceVolume = Number(e.target.value);
    $('voiceVolumeVal').textContent = `${Math.round(state.voiceVolume * 100)}%`;
    document.querySelectorAll('#remoteAudioBin audio, .call-tile:not(.self) video').forEach((v) => {
      v.volume = state.voiceVolume;
    });
  });
  $('autoDuckCheckbox').addEventListener('change', (e) => {
    state.autoDuck = e.target.checked;
    updateAudioModeUI();
    updateAutoDucking();
  });
  $('duckLevelSelect')?.addEventListener('change', (e) => {
    state.duckLevel = Number(e.target.value) || 0.35;
    updateAudioModeUI();
    applyMovieVolumes();
  });
  $('callDuckBtn')?.addEventListener('click', () => {
    ensureAudioContext();
    state.autoDuck = !state.autoDuck;
    updateAudioModeUI();
    updateAutoDucking();
    showToast(
      state.autoDuck
        ? `Auto-Duck ON — lowers media to ${Math.round((Number(state.duckLevel) || 0.35) * 100)}% when someone speaks (ignores background noise).`
        : 'Auto-Duck OFF — media stays at full volume.',
      'info'
    );
  });
  document.addEventListener('pointerdown', () => {
    ensureAudioContext();
    syncRemoteCallAudioBin();
  });

  // Fullscreen Theater
  function toggleStageFullscreen() {
    const el = $('stageArea');
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen().catch(() => {});
    }
  }
  $('stageFullscreenBtn').addEventListener('click', toggleStageFullscreen);
  $('stageFsQuickBtn').addEventListener('click', toggleStageFullscreen);

  // ==================== CHAT, REACTIONS, SPOILERS & PEOPLE ====================
  function renderEmojiPopover() {
    const pop = $('emojiPopover');
    pop.innerHTML = '';
    Icons.STICKER_KEYS.forEach((key) => {
      const def = Icons.REACTION_DEFS[key];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'emoji-choice';
      b.title = def.label;
      b.innerHTML = Icons.reaction(key, { size: 20 });
      b.addEventListener('click', () => {
        const input = $('chatInput');
        const needsSpace = input.value.length > 0 && !/\s$/.test(input.value);
        input.value += `${needsSpace ? ' ' : ''}:${key}: `;
        pop.classList.add('hidden');
        input.focus();
      });
      pop.appendChild(b);
    });
  }
  renderEmojiPopover();

  $('emojiPickerBtn').addEventListener('click', () => {
    $('emojiPopover').classList.toggle('hidden');
  });

  document.querySelectorAll('.react-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      client.sendReaction(btn.dataset.reaction || btn.dataset.emoji);
    });
  });

  function spawnFloatingReaction(emoji, senderName) {
    const layer = $('reactionLayer');
    const item = document.createElement('div');
    item.className = 'floating-reaction';
    item.style.left = `${12 + Math.random() * 76}%`;
    item.innerHTML = `<span class="emoji">${Icons.reaction(emoji, { size: 22 })}</span><span class="who">${escapeHtml(senderName || '')}</span>`;
    layer.appendChild(item);
    setTimeout(() => item.remove(), 2700);
  }

  function appendSystemMessage(text) {
    const box = $('chatMessages');
    const el = document.createElement('div');
    el.className = 'chat-system-msg';
    el.textContent = text;
    box.appendChild(el);
    box.scrollTop = box.scrollHeight;
  }

  function renderChatMessage(msg) {
    const box = $('chatMessages');
    const isMine = msg.senderId === client.peerId;
    const card = document.createElement('div');
    card.className = `chat-msg ${isMine ? 'mine' : ''}`;

    const timeStr = new Date(msg.createdAt || Date.now()).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });

    const head = document.createElement('div');
    head.className = 'chat-msg-head';
    head.innerHTML = `
      <span class="chat-sender">
        <span class="chat-dot" style="background:${escapeHtml(msg.senderColor || '#6366f1')}"></span>
        ${escapeHtml(msg.senderName || 'Guest')}
      </span>
      <span class="chat-meta">
        <span>${timeStr}</span>
        <button type="button" class="chat-reply-btn" title="Reply">${Icons.icon('reply', { size: 12 })}</button>
      </span>
    `;
      head.querySelector('.chat-reply-btn').addEventListener('click', () => {
      state.replyTo = {
        id: msg.id,
        senderName: msg.senderName,
        text: msg.text || (msg.sharedFile ? `[File: ${msg.sharedFile.name}]` : '[Image]'),
      };
      $('replyPreviewText').textContent = `Replying to ${msg.senderName}: ${state.replyTo.text.slice(0, 45)}`;
      $('replyPreview').classList.remove('hidden');
      $('chatInput').focus();
    });
    card.appendChild(head);

    if (msg.replyTo && msg.replyTo.senderName) {
      const quote = document.createElement('div');
      quote.className = 'chat-quote';
      quote.textContent = `${msg.replyTo.senderName}: ${msg.replyTo.text}`;
      card.appendChild(quote);
    }

    const body = document.createElement('div');
    body.className = `chat-body ${msg.spoiler ? 'spoiler' : ''}`;
    if (msg.spoiler) {
      body.title = 'Click to reveal spoiler';
      body.addEventListener('click', () => body.classList.toggle('revealed'));
    }

    if (typeof msg.movieTimestamp === 'number') {
      const chip = document.createElement('span');
      chip.className = 'time-chip';
      chip.textContent = `[${formatTimecode(msg.movieTimestamp)}]`;
      chip.title = 'Jump to this movie timestamp';
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.activeStageMode === 'local-file') {
          $('localVideoPlayer').currentTime = msg.movieTimestamp;
        }
      });
      body.appendChild(chip);
    }

    if (msg.text) {
      Icons.appendFormattedChatText(body, msg.text);
    }
    card.appendChild(body);

    if (msg.attachment) {
      const src = msg.attachment.inlineDataUrl || client.getAttachmentUrl(msg.attachment.id);
      if (src) {
        const img = document.createElement('img');
        img.className = 'chat-img';
        img.src = src;
        img.alt = msg.attachment.name || 'Image';
        img.addEventListener('click', () => {
          $('lightboxImg').src = src;
          $('imageLightbox').classList.remove('hidden');
        });
        card.appendChild(img);
      }
    }

    if (msg.sharedFile) {
      const fileUrl = msg.sharedFile.inlineDataUrl || client.getSharedFileUrl(msg.sharedFile.id);
      if (fileUrl) {
        const fileCard = document.createElement('div');
        fileCard.className = 'chat-file-card';
        fileCard.innerHTML = `
          <div class="chat-file-left">
            <span class="chat-file-icon">${Icons.icon('file-doc', { size: 16 })}</span>
            <div class="chat-file-meta">
              <strong class="chat-file-name" title="${escapeHtml(msg.sharedFile.name)}">${escapeHtml(msg.sharedFile.name)}</strong>
              <span class="chat-file-size">${formatByteSize(msg.sharedFile.size)}</span>
            </div>
          </div>
          <a class="chat-file-download" href="${escapeHtml(fileUrl)}" download="${escapeHtml(msg.sharedFile.name || 'shared-file')}">
            ${Icons.icon('download', { size: 13 })}
            <span>Save</span>
          </a>
        `;
        card.appendChild(fileCard);
      }
    }

    box.appendChild(card);
    box.scrollTop = box.scrollHeight;

    // Unread count if sidebar collapsed or People tab active
    if (!state.sidebarOpen || state.activeSideTab !== 'chat') {
      state.unreadChat += 1;
      $('chatUnreadBadge').textContent = String(state.unreadChat);
      $('chatUnreadBadge').classList.remove('hidden');
    }

    // Pop toast in fullscreen cinema mode
    if (document.fullscreenElement && !isMine) {
      const toast = document.createElement('div');
      toast.className = 'fs-chat-toast';
      toast.innerHTML = `<strong style="color:${escapeHtml(msg.senderColor || '#0a84ff')}">${escapeHtml(msg.senderName)}:</strong> ${msg.spoiler ? '<i>[Spoiler hidden]</i>' : escapeHtml(msg.text || '[Image]')}`;
      $('fullscreenChatToasts').appendChild(toast);
      setTimeout(() => toast.remove(), 4500);
    }
  }

  $('spoilerToggleBtn').addEventListener('click', () => {
    state.spoilerMode = !state.spoilerMode;
    $('spoilerToggleBtn').classList.toggle('active', state.spoilerMode);
  });

  $('stampTimeBtn').addEventListener('click', () => {
    const vid = $('localVideoPlayer');
    const sec = state.activeStageMode === 'local-file' ? vid.currentTime : client.syncState?.currentTime || 0;
    state.stampedTime = Math.floor(sec || 0);
    $('stampTimeBtn').innerHTML = Icons.label('clock', formatTimecode(state.stampedTime), { size: 13 });
    $('stampTimeBtn').classList.add('active');
  });

  $('cancelReplyBtn').addEventListener('click', () => {
    state.replyTo = null;
    $('replyPreview').classList.add('hidden');
  });

  $('cancelAttachmentBtn').addEventListener('click', () => {
    state.pendingAttachment = null;
    state.pendingSharedFile = null;
    $('attachmentPreview').classList.add('hidden');
  });

  $('attachImageBtn').addEventListener('click', () => $('chatFileInput').click());
  $('chatFileInput').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) await stageChatImage(file);
    $('chatFileInput').value = '';
  });

  let shareFileAutoSend = false;
  $('shareFileBtn').addEventListener('click', () => {
    shareFileAutoSend = false;
    $('chatSharedFileInput').click();
  });
  $('callShareFileBtn').addEventListener('click', () => {
    shareFileAutoSend = true;
    $('chatSharedFileInput').click();
  });
  $('chatSharedFileInput').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    $('chatSharedFileInput').value = '';
    if (file) {
      await handleSharedFileSelection(file, { autoSend: shareFileAutoSend });
    }
  });

  $('chatInput').addEventListener('paste', async (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          await stageChatImage(file);
          break;
        }
      }
    }
  });

  const sidebarEl = $('sidebarPanel');
  if (sidebarEl) {
    sidebarEl.addEventListener('dragover', (e) => {
      if (e.dataTransfer && e.dataTransfer.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
        e.stopPropagation();
        sidebarEl.classList.add('drag-file-over');
      }
    });
    sidebarEl.addEventListener('dragleave', (e) => {
      if (!sidebarEl.contains(e.relatedTarget)) {
        sidebarEl.classList.remove('drag-file-over');
      }
    });
    sidebarEl.addEventListener('drop', async (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      sidebarEl.classList.remove('drag-file-over');
      if (!file) return;
      e.preventDefault();
      e.stopPropagation();
      await handleSharedFileSelection(file, { autoSend: false });
    });
  }

  function formatByteSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function stageChatImage(file) {
    try {
      showToast('Attaching image...', 'info');
      const uploaded = await client.uploadAttachment(file);
      state.pendingAttachment = uploaded;
      state.pendingSharedFile = null;
      $('attachmentPreviewText').innerHTML = Icons.label('paperclip', uploaded.name, { size: 12 });
      $('attachmentPreview').classList.remove('hidden');
    } catch (err) {
      showToast(err.message || 'Image upload failed', 'error');
    }
  }

  async function handleSharedFileSelection(file, { autoSend = false } = {}) {
    try {
      $('attachmentPreviewText').innerHTML = Icons.label('upload', `Uploading ${file.name}... 0%`, { size: 12 });
      $('attachmentPreview').classList.remove('hidden');
      const uploaded = await client.uploadSharedFile(file, (pct) => {
        $('attachmentPreviewText').innerHTML = Icons.label('upload', `Uploading ${file.name}... ${pct}%`, { size: 12 });
      });
      if (!uploaded) return;

      if (autoSend) {
        $('attachmentPreview').classList.add('hidden');
        client.sendChatMessage({
          text: '',
          movieTimestamp: state.activeStageMode === 'local-file' ? Math.floor($('localVideoPlayer').currentTime || 0) : null,
          sharedFile: uploaded,
        });
        showToast(`Shared file "${uploaded.name}" (${formatByteSize(uploaded.size)}) with room!`, 'success');
      } else {
        state.pendingSharedFile = uploaded;
        state.pendingAttachment = null;
        $('attachmentPreviewText').innerHTML = Icons.label('file-doc', `${uploaded.name} (${formatByteSize(uploaded.size)})`, { size: 12 });
        $('attachmentPreview').classList.remove('hidden');
        $('chatInput').focus();
      }
    } catch (err) {
      $('attachmentPreview').classList.add('hidden');
      showToast(err.message || 'File share failed', 'error');
    }
  }

  function submitChat() {
    const raw = $('chatInput').value.trim();
    if (!raw && !state.pendingAttachment && !state.pendingSharedFile) return;

    client.sendChatMessage({
      text: raw,
      spoiler: state.spoilerMode,
      movieTimestamp: typeof state.stampedTime === 'number' ? state.stampedTime : null,
      replyTo: state.replyTo,
      attachment: state.pendingAttachment,
      sharedFile: state.pendingSharedFile,
    });

    $('chatInput').value = '';
    state.spoilerMode = false;
    state.replyTo = null;
    state.pendingAttachment = null;
    state.pendingSharedFile = null;
    state.stampedTime = null;
    $('spoilerToggleBtn').classList.remove('active');
    $('stampTimeBtn').classList.remove('active');
    $('stampTimeBtn').innerHTML = Icons.label('clock', 'Time', { size: 13 });
    $('replyPreview').classList.add('hidden');
    $('attachmentPreview').classList.add('hidden');
    if (state.isTyping) {
      state.isTyping = false;
      client.sendTyping(false);
    }
  }

  $('sendChatBtn').addEventListener('click', submitChat);
  $('chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitChat();
      return;
    }
    if (!state.isTyping) {
      state.isTyping = true;
      client.sendTyping(true);
    }
    if (state.typingTimer) clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      state.isTyping = false;
      client.sendTyping(false);
    }, 1800);
  });

  // Sidebar tabs & toggle
  $('toggleSidebarBtn').addEventListener('click', () => {
    state.sidebarOpen = !state.sidebarOpen;
    $('sidebarPanel').classList.toggle('hidden', !state.sidebarOpen);
    if (state.sidebarOpen && state.activeSideTab === 'chat') {
      state.unreadChat = 0;
      $('chatUnreadBadge').classList.add('hidden');
    }
  });

  document.querySelectorAll('[data-side-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.sideTab;
      state.activeSideTab = tab;
      document.querySelectorAll('[data-side-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('sideTabChat').classList.toggle('active', tab === 'chat');
      $('sideTabPeople').classList.toggle('active', tab === 'people');
      if (tab === 'chat') {
        state.unreadChat = 0;
        $('chatUnreadBadge').classList.add('hidden');
      }
    });
  });

  function updateHostAdminControls() {
    const bar = $('hostAdminBar');
    if (bar) bar.classList.toggle('hidden', !client.isHost);
    const s = client.syncState || {};
    const hostLockOn = Boolean(s.hostLock);
    const entryLockOn = Boolean(s.entryLocked);
    if ($('adminHostLockBtn')) {
      $('adminHostLockBtn').innerHTML = Icons.label(
        hostLockOn ? 'lock' : 'unlock',
        hostLockOn ? 'Playback Locked' : 'Playback Open',
        { size: 12 }
      );
      $('adminHostLockBtn').classList.toggle('active-lock', hostLockOn);
    }
    if ($('adminEntryLockBtn')) {
      $('adminEntryLockBtn').innerHTML = Icons.label(
        entryLockOn ? 'lock' : 'unlock',
        entryLockOn ? 'Entry Locked' : 'Room Open',
        { size: 12 }
      );
      $('adminEntryLockBtn').classList.toggle('active-lock', entryLockOn);
    }
  }

  $('adminMuteAllBtn')?.addEventListener('click', () => {
    if (!client.isHost) return;
    client.sendHostAction('*', 'mute-all');
    showToast('Muted all guests.', 'info');
  });
  $('adminHostLockBtn')?.addEventListener('click', () => {
    if (!client.isHost) return;
    const next = !(client.syncState && client.syncState.hostLock);
    client.sendSyncUpdate(next ? 'host-lock' : 'host-unlock', { hostLock: next });
  });
  $('adminEntryLockBtn')?.addEventListener('click', () => {
    if (!client.isHost) return;
    const next = !(client.syncState && client.syncState.entryLocked);
    client.sendHostAction('*', 'toggle-entry-lock', { value: next });
    showToast(next ? 'Room entry locked.' : 'Room entry unlocked.', 'info');
  });
  $('adminClearStageBtn')?.addEventListener('click', () => {
    if (!client.isHost) return;
    client.sendHostAction('*', 'clear-stage');
    showToast('Stage cleared for everyone.', 'info');
  });

  function renderPeopleList() {
    const list = $('peopleList');
    if (!list) return;
    updateHostAdminControls();
    const peers = Array.from(client.peers.values());
    $('peopleCountText').textContent = String(peers.length);
    const frag = document.createDocumentFragment();

    peers.forEach((p) => {
      const isSelf = p.id === client.peerId;
      const rtcEntry = client.rtcPeers.get(p.id);
      const rtcState = isSelf ? 'You' : rtcEntry ? rtcEntry.pc.connectionState : 'signaling';

      const row = document.createElement('div');
      row.className = 'person-row';
      row.innerHTML = `
        <div class="person-left">
          <div class="person-avatar"></div>
          <div class="person-meta">
            <strong>${escapeHtml(p.name)} ${p.isHost ? '<span class="host-tag">Host</span>' : ''} ${isSelf ? '(You)' : ''}</strong>
            <span class="person-sub">
              ${Icons.icon(p.clientType === 'web' ? 'globe' : 'laptop', { size: 12 })}
              <span>${p.clientType === 'web' ? 'Phone / Web' : 'Desktop'}</span>
              ${Icons.icon(p.state?.micOn ? 'mic' : 'mic-off', { size: 12 })}
              ${p.state?.camOn ? Icons.icon('video', { size: 12 }) : ''}
              <span>• ${escapeHtml(rtcState)}</span>
            </span>
          </div>
        </div>
        <div class="person-actions"></div>
      `;
      renderAvatarCircle(row.querySelector('.person-avatar'), {
        name: p.name,
        color: p.color || '#0a84ff',
        avatar: (isSelf ? state.avatarDataUrl : '') || p.avatar || '',
      });

      if (client.isHost && !isSelf) {
        const actions = row.querySelector('.person-actions');
        const makeBtn = (label, cls, action) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = cls;
          btn.textContent = label;
          btn.addEventListener('click', () => client.sendHostAction(p.id, action));
          return btn;
        };
        actions.appendChild(makeBtn('Mute', 'btn btn-ghost btn-xs', 'force-mute'));
        actions.appendChild(makeBtn('Cam Off', 'btn btn-ghost btn-xs', 'force-cam-off'));
        actions.appendChild(makeBtn('Make Host', 'btn btn-accent btn-xs', 'make-host'));
        actions.appendChild(makeBtn('Kick', 'btn btn-danger btn-xs', 'kick'));
      }
      frag.appendChild(row);
    });
    list.replaceChildren(frag);
  }

  // ==================== INVITE, FIREWALL & TUNNEL MODAL ====================
  function updateTopInternetButton() {
    const btn = $('topInternetLinkBtn');
    if (!btn) return;
    if (state.tunnelUrl) {
      btn.innerHTML = Icons.label('copy', 'Copy Link', { size: 14 });
      btn.classList.add('btn-live-link');
      btn.classList.remove('btn-accent');
    } else {
      btn.innerHTML = Icons.label('globe', 'Internet Link', { size: 14 });
      btn.classList.remove('btn-live-link');
      btn.classList.add('btn-accent');
    }
  }

  window.watchAPI.onTunnelProgress((prog) => {
    if (!prog) return;
    $('tunnelProgressWrap').classList.remove('hidden');
    if (typeof prog.percent === 'number') {
      $('tunnelProgressFill').style.width = `${Math.max(8, prog.percent)}%`;
    } else if (prog.stage === 'connecting') {
      $('tunnelProgressFill').style.width = '70%';
    } else if (prog.stage === 'verifying') {
      $('tunnelProgressFill').style.width = '90%';
    } else if (prog.stage === 'ready') {
      $('tunnelProgressFill').style.width = '100%';
    }
    if (prog.message) {
      $('tunnelProgressLabel').textContent = prog.message;
      $('tunnelStatusText').textContent = prog.message;
    }
  });

  async function populateHostInviteModal() {
    if (!state.isHostSession || !state.hostedInfo) {
      $('inviteHostControls').classList.add('hidden');
      $('inviteGuestInfo').classList.remove('hidden');
      $('guestRoomCodeText').textContent = client.room?.roomId || '';
      if (state.joinedShareUrl) {
        $('guestShareUrlInput').value = state.joinedShareUrl;
        $('guestCopyRow').classList.remove('hidden');
      } else {
        $('guestCopyRow').classList.add('hidden');
      }
      return;
    }

    $('inviteHostControls').classList.remove('hidden');
    $('inviteGuestInfo').classList.add('hidden');

    const { adapters, preferredIp, port, room } = state.hostedInfo;
    const select = $('adapterSelect');
    select.innerHTML = '';
    const list = adapters && adapters.length ? adapters : [{ name: 'Loopback', address: preferredIp || '127.0.0.1', kind: 'other' }];
    list.forEach((ad) => {
      const opt = document.createElement('option');
      opt.value = ad.address;
      opt.textContent = `${ad.name} (${ad.address}) [${ad.kind}]`;
      select.appendChild(opt);
    });
    if (preferredIp) select.value = preferredIp;

    await updateInviteUrlDisplay(port, room.roomId);

    const fw = await window.watchAPI.getFirewallStatus(port);
    $('firewallStatusText').textContent = fw.ruleExists
      ? `Allowed in Windows Firewall (${fw.profileCategory} network).`
      : `Not yet allowed in Windows Firewall (${fw.profileCategory} network). Click to allow incoming connections.`;

    if (state.tunnelUrl) {
      $('tunnelUrlInput').value = state.tunnelUrl;
      $('tunnelLinkRow').classList.remove('hidden');
      $('toggleTunnelBtn').textContent = 'Stop Internet Link';
      $('tunnelStatusText').textContent = 'Internet link is LIVE! Send it to your long-distance friend.';
    } else {
      $('tunnelLinkRow').classList.add('hidden');
      $('toggleTunnelBtn').textContent = 'Create Internet Link';
      const hasTunnel = await window.watchAPI.checkTunnelAvailable();
      $('tunnelStatusText').textContent = hasTunnel
        ? 'Ready! Click "Create Internet Link" to share with friends anywhere over the internet.'
        : 'Click "Create Internet Link" — WatchTogether will automatically set up Cloudflare Quick Tunnel (1-time ~38 MB setup) and give you an HTTPS link!';
    }
    updateTopInternetButton();
  }

  async function updateInviteUrlDisplay(port, roomId) {
    const ip = $('adapterSelect').value || '127.0.0.1';
    const proto = state.useLocalHttpsInvite && state.hostedInfo?.httpsReady !== false ? 'https' : 'http';
    const localUrl = `${proto}://${ip}:${port}/?room=${roomId}`;
    $('inviteUrlInput').value = localUrl;

    const qrTarget = state.tunnelUrl || localUrl;
    const qr = await window.watchAPI.getInviteQr(qrTarget);
    if (qr) $('inviteQrImg').src = qr;
  }

  async function startInternetTunnelLink() {
    const port = state.hostedInfo?.port || 48900;
    $('toggleTunnelBtn').disabled = true;
    $('topInternetLinkBtn').disabled = true;
    $('topInternetLinkBtn').innerHTML = Icons.label('globe', 'Connecting...', { size: 14 });
    $('tunnelProgressWrap').classList.remove('hidden');
    $('tunnelProgressFill').style.width = '18%';
    $('tunnelProgressLabel').textContent = 'Starting secure Cloudflare Internet Tunnel...';
    $('tunnelStatusText').textContent = 'Creating secure internet link...';

    const res = await window.watchAPI.startTunnel(port);
    $('toggleTunnelBtn').disabled = false;
    $('topInternetLinkBtn').disabled = false;
    $('tunnelProgressWrap').classList.add('hidden');

    if (res.ok && res.url) {
      const full = `${res.url}/?room=${state.hostedInfo.room.roomId}`;
      state.tunnelUrl = full;
      $('tunnelUrlInput').value = full;
      $('tunnelLinkRow').classList.remove('hidden');
      $('toggleTunnelBtn').textContent = 'Stop Internet Link';
      $('tunnelStatusText').textContent = 'Internet link is LIVE! Copied to your clipboard — send it to your friend!';
      await updateInviteUrlDisplay(port, state.hostedInfo.room.roomId);
      updateTopInternetButton();
      window.watchAPI.copyText(full);
      showToast('Internet Link is live & copied to clipboard!', 'success');
    } else {
      updateTopInternetButton();
      $('tunnelStatusText').textContent = res.error || 'Tunnel unavailable.';
      showToast(res.error || 'Could not create internet link', 'error');
    }
  }

  $('topInternetLinkBtn').addEventListener('click', async () => {
    if (!state.isHostSession) return;
    if (state.tunnelUrl) {
      window.watchAPI.copyText(state.tunnelUrl);
      showToast('Internet Link copied! Send it to your friend.', 'success');
      return;
    }
    await populateHostInviteModal();
    $('inviteModal').classList.remove('hidden');
    await startInternetTunnelLink();
  });

  $('adapterSelect').addEventListener('change', () => {
    if (state.hostedInfo) {
      updateInviteUrlDisplay(state.hostedInfo.port, state.hostedInfo.room.roomId);
    }
  });

  $('inviteHttpsToggle')?.addEventListener('change', (e) => {
    state.useLocalHttpsInvite = Boolean(e.target.checked);
    if (state.hostedInfo) {
      updateInviteUrlDisplay(state.hostedInfo.port, state.hostedInfo.room.roomId);
    }
  });

  $('inviteModalBtn').addEventListener('click', async () => {
    await populateHostInviteModal();
    $('inviteModal').classList.remove('hidden');
  });

  $('copyInviteUrlBtn').addEventListener('click', () => {
    window.watchAPI.copyText($('inviteUrlInput').value);
    showToast('Local invite URL copied to clipboard!', 'success');
  });

  $('copyGuestShareUrlBtn').addEventListener('click', () => {
    window.watchAPI.copyText($('guestShareUrlInput').value);
    showToast('Invite URL copied to clipboard!', 'success');
  });

  $('fixFirewallBtn').addEventListener('click', async () => {
    const port = state.hostedInfo?.port || 48900;
    const res = await window.watchAPI.fixFirewall(port);
    if (res.ok) {
      $('firewallStatusText').textContent = 'Windows Firewall rule added cleanly!';
      showToast('Windows Firewall rule enabled!', 'success');
    } else {
      showToast(res.error || 'Could not update Windows Firewall', 'error');
    }
  });

  $('toggleTunnelBtn').addEventListener('click', async () => {
    if (state.tunnelUrl) {
      await window.watchAPI.stopTunnel();
      state.tunnelUrl = null;
      $('toggleTunnelBtn').textContent = 'Create Internet Link';
      $('tunnelLinkRow').classList.add('hidden');
      $('tunnelStatusText').textContent = 'Internet link stopped.';
      updateTopInternetButton();
      if (state.hostedInfo) {
        await updateInviteUrlDisplay(state.hostedInfo.port, state.hostedInfo.room.roomId);
      }
      return;
    }
    await startInternetTunnelLink();
  });

  $('copyTunnelUrlBtn').addEventListener('click', () => {
    window.watchAPI.copyText($('tunnelUrlInput').value);
    showToast('Internet Link copied! Send it to your friend.', 'success');
  });

  // Modal close buttons + backdrop click + Escape shortcut
  document.querySelectorAll('.close-modal').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.dataset.close).classList.add('hidden');
    });
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Keyboard shortcuts when not typing in inputs
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ['sourcePickerModal', 'inviteModal', 'audioSettingsModal', 'imageLightbox', 'emojiPopover', 'resetAppModal', 'guideModal'].forEach((id) => {
        $(id)?.classList.add('hidden');
      });
      return;
    }
    if (!state.inTheater) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key.toLowerCase() === 'm') {
      $('callMicBtn').click();
    } else if (e.key.toLowerCase() === 'v') {
      $('callCamBtn').click();
    }
  });

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Expose clean debug/test state handle for automated smoke checks
  window.__wtDebug = {
    client,
    state,
    renderCallTiles,
  };

  // ==================== FIRST-RUN ONBOARDING & WINDOWS PINNING ====================
  async function refreshSystemPinBanner(appInfo) {
    const card = $('systemPinCard');
    if (!card || !appInfo || appInfo.platform !== 'win32' || appInfo.isSmoke) return;
    try {
      const status = await window.watchAPI.getSystemIntegrationStatus();
      const needsInstall = !status.isInstalledOnPc || !status.runningFromInstalledLocation;
      const missingShortcuts = !status.hasStartMenuShortcut || !status.hasDesktopShortcut;
      const shouldShow = needsInstall || missingShortcuts || (!status.hasTaskbarPin && !state.pinPromptDismissed);
      card.classList.toggle('hidden', !shouldShow);
      if (!shouldShow) return;

      const installBtn = $('installAppOnPcBtn');
      const addBtn = $('addShortcutsBtn');
      const pinBtn = $('pinTaskbarBtn');

      installBtn?.classList.toggle('hidden', !needsInstall);

      if (needsInstall) {
        $('systemPinTitle').textContent = 'Install WatchTogether on This PC';
        $('systemPinDesc').textContent = 'Open the Windows installer to add Start Menu, Desktop & Installed Apps integration.';
        addBtn.classList.toggle('hidden', !missingShortcuts);
      } else if (missingShortcuts) {
        $('systemPinTitle').textContent = 'Add WatchTogether to Start Menu, Desktop & Taskbar';
        $('systemPinDesc').textContent = 'Launch WatchTogether with 1 click and keep it handy on your Windows Taskbar.';
        addBtn.classList.remove('hidden');
      } else {
        $('systemPinTitle').textContent = 'Pin WatchTogether to Your Taskbar';
        $('systemPinDesc').textContent = 'Shortcuts are ready in Start Menu and Desktop. Would you like to pin it to your Taskbar?';
        addBtn.classList.add('hidden');
      }
      pinBtn.classList.toggle('hidden', Boolean(status.hasTaskbarPin));
    } catch {
      // ignore desktop status check failure
    }
  }

  function wireOnboardingAndSystemPin(appInfo) {
    let setupAvatarData = state.avatarDataUrl || '';

    const syncSetupPreview = () => {
      renderAvatarCircle($('setupAvatarPreview'), {
        name: $('setupNameInput')?.value.trim() || $('displayNameInput')?.value.trim() || 'H',
        color: state.selectedColor,
        avatar: setupAvatarData,
      });
      $('setupRemovePhotoBtn')?.classList.toggle('hidden', !setupAvatarData);
    };

    $('setupAvatarUploadBtn')?.addEventListener('click', () => $('setupAvatarFileInput').click());
    $('setupChoosePhotoBtn')?.addEventListener('click', () => $('setupAvatarFileInput').click());
    $('setupAvatarFileInput')?.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      $('setupAvatarFileInput').value = '';
      if (!file) return;
      try {
        setupAvatarData = await resizeAvatarFileToDataUrl(file);
        syncSetupPreview();
      } catch (err) {
        showToast(err.message || 'Could not load image.', 'error');
      }
    });
    $('setupRemovePhotoBtn')?.addEventListener('click', () => {
      setupAvatarData = '';
      syncSetupPreview();
    });
    $('setupNameInput')?.addEventListener('input', syncSetupPreview);
    $('setupColorSwatches')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.swatch');
      if (!btn) return;
      applyColorSwatchSelection(btn.dataset.color);
      syncSetupPreview();
    });

    $('setupContinueBtn')?.addEventListener('click', async () => {
      const chosenName = $('setupNameInput')?.value.trim() || 'Host';
      $('displayNameInput').value = chosenName;
      state.avatarDataUrl = setupAvatarData;
      state.profileOnboarded = true;
      updateLobbyAvatar();
      await persistCurrentProfile({
        name: chosenName,
        color: state.selectedColor,
        avatarDataUrl: setupAvatarData,
        onboarded: true,
      });
      if (appInfo.platform === 'win32' && $('setupShortcutsCheckbox')?.checked) {
        await window.watchAPI.setupWindowsShortcuts({ createDesktop: true, createStartMenu: true }).catch(() => {});
      }
      $('profileSetupModal')?.classList.add('hidden');
      showToast(`Welcome, ${chosenName}! Your profile is saved.`, 'success');
      refreshSystemPinBanner(appInfo);
    });

    $('setupSkipBtn')?.addEventListener('click', async () => {
      state.profileOnboarded = true;
      await window.watchAPI.saveUserProfile({ onboarded: true }).catch(() => {});
      $('profileSetupModal')?.classList.add('hidden');
      refreshSystemPinBanner(appInfo);
    });

    $('installAppOnPcBtn')?.addEventListener('click', async () => {
      try {
        await window.watchAPI.openInstallerWindow();
      } catch (err) {
        showToast(err.message || 'Could not open WatchTogether installer.', 'error');
      }
    });

    $('addShortcutsBtn')?.addEventListener('click', async () => {
      try {
        await window.watchAPI.setupWindowsShortcuts({ createDesktop: true, createStartMenu: true });
        showToast('WatchTogether added to Start Menu & Desktop.', 'success');
        refreshSystemPinBanner(appInfo);
      } catch (err) {
        showToast(err.message || 'Could not create shortcuts.', 'error');
      }
    });

    $('pinTaskbarBtn')?.addEventListener('click', async () => {
      try {
        const res = await window.watchAPI.promptTaskbarPin();
        if (res.alreadyPinned || res.pinnedAutomatically) {
          showToast('WatchTogether is pinned to your Taskbar!', 'success');
        } else {
          showToast('Start Menu folder opened — right-click WatchTogether and pick "Pin to taskbar".', 'info');
        }
        refreshSystemPinBanner(appInfo);
      } catch (err) {
        showToast(err.message || 'Could not open Taskbar pin helper.', 'error');
      }
    });

    $('dismissPinBannerBtn')?.addEventListener('click', async () => {
      state.pinPromptDismissed = true;
      $('systemPinCard')?.classList.add('hidden');
      await window.watchAPI.saveUserProfile({ pinPromptDismissed: true }).catch(() => {});
    });

    return {
      openSetupModal(defaultName) {
        setupAvatarData = state.avatarDataUrl || '';
        $('setupNameInput').value = defaultName || $('displayNameInput').value.trim() || 'Host';
        $('setupShortcutsRow')?.classList.toggle('hidden', appInfo.platform !== 'win32');
        syncSetupPreview();
        $('profileSetupModal')?.classList.remove('hidden');
      },
    };
  }

  async function initPersistentProfileAndSystemPrompts() {
    try {
      const [appInfo, profile] = await Promise.all([
        window.watchAPI.getAppInfo(),
        window.watchAPI.loadUserProfile(),
      ]);

      if ($('lobbyVersionBadge') && appInfo?.version) {
        $('lobbyVersionBadge').textContent = `v${appInfo.version}`;
      }
      $('settingsOpenInstallerBtn')?.classList.toggle('hidden', appInfo?.platform !== 'win32');
      $('resetShortcutsRow')?.classList.toggle('hidden', appInfo?.platform !== 'win32');

      const openResetModal = () => {
        $('resetAppModal')?.classList.remove('hidden');
      };
      $('lobbyResetAppBtn')?.addEventListener('click', openResetModal);
      $('settingsResetAppBtn')?.addEventListener('click', () => {
        $('audioSettingsModal')?.classList.add('hidden');
        openResetModal();
      });
      const openGuideModal = () => {
        $('guideModal')?.classList.remove('hidden');
      };
      $('lobbyGuideBtn')?.addEventListener('click', openGuideModal);
      $('theaterGuideBtn')?.addEventListener('click', openGuideModal);
      document.addEventListener('click', (e) => {
        const ext = e.target.closest('[data-external-url]');
        if (ext && window.watchAPI?.openExternal) {
          e.preventDefault();
          window.watchAPI.openExternal(ext.dataset.externalUrl);
        }
      });
      $('settingsOpenInstallerBtn')?.addEventListener('click', async () => {
        try {
          await window.watchAPI.openInstallerWindow();
        } catch (err) {
          showToast(err.message || 'Could not open WatchTogether installer.', 'error');
        }
      });
      $('confirmResetAppBtn')?.addEventListener('click', async () => {
        $('confirmResetAppBtn').disabled = true;
        try {
          await window.watchAPI.resetAppData({
            resetProfile: Boolean($('resetProfileCheck')?.checked),
            clearCaches: Boolean($('resetCacheCheck')?.checked),
            removeShortcuts: Boolean($('resetShortcutsCheck')?.checked),
            relaunch: true,
          });
        } catch (err) {
          $('confirmResetAppBtn').disabled = false;
          showToast(err.message || 'Could not reset app data.', 'error');
        }
      });

      if (profile && typeof profile === 'object') {
        if (profile.name) $('displayNameInput').value = profile.name;
        if (profile.color) applyColorSwatchSelection(profile.color);
        state.avatarDataUrl = profile.avatarDataUrl || '';
        state.profileOnboarded = Boolean(profile.onboarded);
        state.pinPromptDismissed = Boolean(profile.pinPromptDismissed);
        updateLobbyAvatar();
      }

      const setupUi = wireOnboardingAndSystemPin(appInfo);
      await refreshSystemPinBanner(appInfo);

      if (!state.profileOnboarded && !appInfo.isSmoke) {
        const winStatus = appInfo.platform === 'win32' ? await window.watchAPI.getSystemIntegrationStatus().catch(() => null) : null;
        if (winStatus && $('setupShortcutsCheckbox')) {
          $('setupShortcutsCheckbox').checked = !winStatus.hasStartMenuShortcut || !winStatus.hasDesktopShortcut;
        }
        setupUi.openSetupModal(profile?.name || $('displayNameInput').value.trim() || 'Host');
      }
    } catch {
      // Keep default lobby state if preload IPC isn't available
    }
  }

  // Initial setup
  Icons.hydrate(document);
  initWelcomeSplash();
  updateLobbyAvatar();
  updateAudioModeUI();
  refreshMediaDevices();
  initPersistentProfileAndSystemPrompts();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', refreshMediaDevices);
  }
  applyCoBrowserAdBlockState(state.adBlockEnabled);
  window.watchAPI.getLanRooms().then(renderLanRooms);
})();
