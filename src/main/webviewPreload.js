let ipcRenderer = null;
try {
  ({ ipcRenderer } = require('electron'));
} catch {
  // Restricted sandboxed subframe; top-frame postMessage relay will still operate
}

(function initWatchTogetherWebviewBridge() {
  if (window.__wtBridgeInitialized) return;
  window.__wtBridgeInitialized = true;

  // Never inject DOM styles or video listeners on identity/auth pages
  if (/^(?:accounts\.google\.|accounts\.youtube\.|appleid\.apple\.com)/i.test(location.hostname || '')) {
    return;
  }

  const isTopFrame = window === window.top;
  const canUseHostIpc = Boolean(isTopFrame && ipcRenderer && typeof ipcRenderer.sendToHost === 'function');
  let suppressUntil = 0;
  let lastBroadcastTime = 0;
  let adBlockEnabled = true;
  let wasYoutubeAdShowing = false;
  let pendingPauseTimer = null;
  let pendingSyncState = null;
  let pendingSyncAt = 0;
  let lastRemoteSync = null;
  let lastRemoteSyncAt = 0;
  const hookedVideos = new WeakSet();

  function collectElementsDeep(selector, root = document, depth = 0, acc = []) {
    if (!root || depth > 5) return acc;
    try {
      const matched = root.querySelectorAll(selector);
      for (const el of matched) acc.push(el);
      const all = root.querySelectorAll('*');
      for (const node of all) {
        if (node.shadowRoot) {
          collectElementsDeep(selector, node.shadowRoot, depth + 1, acc);
        }
      }
    } catch {
      // ignore detached shadow trees
    }
    return acc;
  }

  function forwardToChildIframes(message) {
    const frames = collectElementsDeep('iframe');
    for (const frame of frames) {
      try {
        if (frame.contentWindow) {
          frame.contentWindow.postMessage(message, '*');
        }
      } catch {
        // ignore detached or sandboxed iframes
      }
    }
  }

  const AD_HIDE_CSS = `
    #masthead-ad,
    #player-ads,
    ytd-ad-slot-renderer,
    ytd-banner-promo-renderer,
    ytd-in-feed-ad-layout-renderer,
    ytd-companion-slot-renderer,
    ytd-promoted-sparkles-web-renderer,
    ytd-promoted-video-renderer,
    ytd-display-ad-renderer,
    ytd-statement-banner-renderer,
    .ytp-ad-overlay-container,
    .ytp-ad-module,
    .ytp-ad-image-overlay,
    .ytp-ad-text-overlay,
    .video-ads,
    yt-mealbar-promo-renderer,
    tp-yt-paper-dialog:has(ytd-enforcement-message-view-model),
    ytd-enforcement-message-view-model,
    [id^="google_ads_iframe"],
    ins.adsbygoogle {
      display: none !important;
      visibility: hidden !important;
    }
  `;

  function isYoutubeHost() {
    return /(^|\.)youtube\.com$/i.test(location.hostname || '');
  }

  function isYoutubeAdPlaying() {
    if (!isYoutubeHost()) return false;
    const player = document.getElementById('movie_player');
    return Boolean(player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')));
  }

  function applyAdBlockCss() {
    if (!document.documentElement) return;
    const existing = document.getElementById('wt-adblock-css');
    if (adBlockEnabled) {
      if (!existing) {
        const style = document.createElement('style');
        style.id = 'wt-adblock-css';
        style.textContent = AD_HIDE_CSS;
        (document.head || document.documentElement).appendChild(style);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  function handleYoutubeAds() {
    if (!isYoutubeHost()) return;
    const player = document.getElementById('movie_player');
    const adShowing = Boolean(player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')));
    const video = pickPrimaryVideo();

    if (adShowing) {
      wasYoutubeAdShowing = true;
      suppressUntil = Math.max(suppressUntil, Date.now() + 1500);
      if (adBlockEnabled) {
        const skipBtns = document.querySelectorAll(
          '.ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-container button'
        );
        skipBtns.forEach((btn) => {
          try {
            if (typeof btn.click === 'function') btn.click();
          } catch {
            // ignore click errors
          }
        });
        if (video) {
          try {
            if (!video.muted) {
              video.dataset.wtAdMuted = '1';
              video.muted = true;
            }
            if (Number.isFinite(video.duration) && video.duration > 1 && video.currentTime < video.duration - 0.35) {
              video.currentTime = Math.max(0, video.duration - 0.15);
            }
            video.playbackRate = 8;
          } catch {
            // ignore seek limits during preroll init
          }
        }
      }
    } else if (wasYoutubeAdShowing) {
      wasYoutubeAdShowing = false;
      suppressUntil = Math.max(suppressUntil, Date.now() + 1400);
      if (video) {
        try {
          if (video.dataset.wtAdMuted === '1') {
            delete video.dataset.wtAdMuted;
            video.muted = false;
          }
          if (video.playbackRate > 2) {
            video.playbackRate = 1;
          }
        } catch {
          // ignore
        }
      }
    }
  }

  function pickPrimaryVideo() {
    const videos = collectElementsDeep('video');
    if (videos.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      // Ignore YouTube thumbnail hover previews and off-screen decorative videos
      if (v.closest('#video-preview, ytd-video-preview')) continue;
      const rect = v.getBoundingClientRect();
      if (rect.width < 16 || rect.height < 16) continue;
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const ytMainBonus = v.classList.contains('html5-main-video') ? 5e7 : 0;
      const playingBonus = !v.paused && !v.ended ? 1e7 : 0;
      const longMediaBonus = Number.isFinite(v.duration) && v.duration > 20 ? 5e6 : 0;
      const srcBonus = v.currentSrc || v.src ? 2e6 : 0;
      const readyBonus = v.readyState >= 1 ? 1e5 : 0;
      const score = ytMainBonus + playingBonus + longMediaBonus + srcBonus + readyBonus + area;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function emitVideoEvent(action, video) {
    if (Date.now() < suppressUntil) return;
    if (!video || video !== pickPrimaryVideo()) return;
    if (isYoutubeAdPlaying()) return;

    const payload = {
      action,
      currentTime: Number(video.currentTime) || 0,
      playbackRate: Number(video.playbackRate) || 1,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      url: location.href,
      title: document.title,
    };
    if (action !== 'seek' && action !== 'rate') {
      payload.playing = !video.paused && !video.ended;
    }

    if (canUseHostIpc) {
      ipcRenderer.sendToHost('wt-video-event', payload);
    } else {
      try {
        window.top.postMessage({ __wtChildVideoEvent: true, payload }, '*');
      } catch {
        // ignore cross-origin postMessage errors
      }
    }
  }

  function attachVideoListeners(video) {
    if (!video || hookedVideos.has(video)) return;
    if (video.closest('#video-preview, ytd-video-preview')) return;
    hookedVideos.add(video);

    video.addEventListener('play', () => {
      if (pendingPauseTimer) {
        clearTimeout(pendingPauseTimer);
        pendingPauseTimer = null;
      }
      emitVideoEvent('play', video);
    });

    video.addEventListener('pause', () => {
      if (video.ended || isYoutubeAdPlaying()) return;
      if (Date.now() < suppressUntil) return;
      if (video !== pickPrimaryVideo()) return;
      if (pendingPauseTimer) clearTimeout(pendingPauseTimer);
      // Debounce transient ABR resolution switches / micro-buffering stalls
      pendingPauseTimer = setTimeout(() => {
        pendingPauseTimer = null;
        if (video.paused && !video.ended && video.readyState >= 2 && !isYoutubeAdPlaying() && Date.now() >= suppressUntil) {
          emitVideoEvent('pause', video);
        }
      }, 240);
    });

    video.addEventListener('seeked', () => emitVideoEvent('seek', video));
    video.addEventListener('ratechange', () => emitVideoEvent('rate', video));
    const flushPendingForVideo = () => {
      if (pendingSyncState && Date.now() - pendingSyncAt < 15000 && video === pickPrimaryVideo()) {
        const s = pendingSyncState;
        if (video.readyState >= 1) {
          pendingSyncState = null;
          applySyncToLocalVideos(s);
        }
      }
    };
    video.addEventListener('loadedmetadata', flushPendingForVideo);
    video.addEventListener('canplay', flushPendingForVideo);
    flushPendingForVideo();

    // If video already auto-played before MutationObserver attached listeners (common on YouTube SPA load & streaming embeds), report play state immediately
    if (!video.paused && !video.ended && video === pickPrimaryVideo() && !isYoutubeAdPlaying()) {
      setTimeout(() => {
        if (!video.paused && !video.ended && video === pickPrimaryVideo() && !isYoutubeAdPlaying()) {
          emitVideoEvent('play', video);
        }
      }, 150);
    }
  }

  function scanVideos() {
    applyAdBlockCss();
    handleYoutubeAds();
    const videos = collectElementsDeep('video');
    videos.forEach(attachVideoListeners);
    if (pendingSyncState && Date.now() - pendingSyncAt < 15000) {
      const primary = pickPrimaryVideo();
      if (primary && primary.readyState >= 1) {
        const s = pendingSyncState;
        pendingSyncState = null;
        applySyncToLocalVideos(s);
      }
    }
  }

  function applySyncToLocalVideos(sync) {
    if (isYoutubeAdPlaying()) return false;
    const video = pickPrimaryVideo();
    if (!video || video.readyState < 1) {
      pendingSyncState = sync;
      pendingSyncAt = Date.now();
      return Boolean(video);
    }
    pendingSyncState = null;

    suppressUntil = Date.now() + 1400;
    try {
      if (typeof sync.playbackRate === 'number' && Math.abs(video.playbackRate - sync.playbackRate) > 0.02) {
        video.playbackRate = sync.playbackRate;
      }

      if (typeof sync.currentTime === 'number' && Number.isFinite(sync.currentTime)) {
        const drift = Math.abs((video.currentTime || 0) - sync.currentTime);
        const threshold = sync.action === 'seek' || sync.action === 'pause' ? 0.25 : 0.85;
        if (drift > threshold || sync.forceSeek) {
          video.currentTime = sync.currentTime;
        }
      }

      if (sync.playing === true && video.paused) {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } else if (sync.playing === false && !video.paused) {
        video.pause();
      }
      return true;
    } catch {
      return false;
    }
  }

  if (isTopFrame) {
    if (ipcRenderer) {
      ipcRenderer.on('wt-adblock-config', (_event, cfg) => {
        adBlockEnabled = cfg ? Boolean(cfg.enabled) : true;
        applyAdBlockCss();
        handleYoutubeAds();
        forwardToChildIframes({ __wtChildAdBlockConfig: true, enabled: adBlockEnabled });
      });

      ipcRenderer.on('wt-apply-sync', (_event, sync) => {
        suppressUntil = Math.max(suppressUntil, Date.now() + 1400);
        lastRemoteSync = sync;
        lastRemoteSyncAt = Date.now();
        applySyncToLocalVideos(sync);
        forwardToChildIframes({ __wtApplySyncFromTop: true, sync });
      });

      ipcRenderer.on('wt-query-state', () => {
        const video = pickPrimaryVideo();
        if (video) {
          emitVideoEvent('heartbeat', video);
        } else {
          forwardToChildIframes({ __wtQueryFromTop: true });
        }
      });
    }

    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data) return;
      if (data.__wtChildVideoEvent && data.payload) {
        if (Date.now() >= suppressUntil && canUseHostIpc) {
          ipcRenderer.sendToHost('wt-video-event', data.payload);
        }
      } else if (data.__wtChildHeartbeat && data.payload) {
        if (canUseHostIpc) {
          ipcRenderer.sendToHost('wt-video-heartbeat', data.payload);
        }
      } else if (data.__wtChildReady && event.source) {
        try {
          event.source.postMessage({ __wtChildAdBlockConfig: true, enabled: adBlockEnabled }, '*');
          if (lastRemoteSync && Date.now() - lastRemoteSyncAt < 20000) {
            const elapsed = lastRemoteSync.playing
              ? Math.max(0, (Date.now() - lastRemoteSyncAt) / 1000) * (lastRemoteSync.playbackRate || 1)
              : 0;
            const synced = {
              ...lastRemoteSync,
              currentTime:
                typeof lastRemoteSync.currentTime === 'number'
                  ? lastRemoteSync.currentTime + elapsed
                  : lastRemoteSync.currentTime,
            };
            event.source.postMessage({ __wtApplySyncFromTop: true, sync: synced }, '*');
          }
        } catch {
          // ignore closed child frame
        }
      } else if (data.__wtChildAdBlockConfig) {
        adBlockEnabled = Boolean(data.enabled);
        applyAdBlockCss();
        forwardToChildIframes(data);
      }
    });
  } else {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data) return;
      if (data.__wtApplySyncFromTop && data.sync) {
        suppressUntil = Math.max(suppressUntil, Date.now() + 1400);
        applySyncToLocalVideos(data.sync);
        forwardToChildIframes({ __wtApplySyncFromTop: true, sync: data.sync });
      } else if (data.__wtQueryFromTop) {
        const video = pickPrimaryVideo();
        if (video) emitVideoEvent('heartbeat', video);
        else forwardToChildIframes({ __wtQueryFromTop: true });
      } else if (data.__wtChildAdBlockConfig) {
        adBlockEnabled = Boolean(data.enabled);
        applyAdBlockCss();
        forwardToChildIframes(data);
      }
    });
    try {
      window.top.postMessage({ __wtChildReady: true }, '*');
    } catch {
      // ignore sandboxed top messaging
    }
  }

  const startObserver = () => {
    scanVideos();
    const observer = new MutationObserver(() => scanVideos());
    if (document.documentElement) {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    setInterval(() => {
      scanVideos();
      const video = pickPrimaryVideo();
      if (video && !video.paused && !video.ended && !isYoutubeAdPlaying() && Date.now() - lastBroadcastTime > 4500) {
        lastBroadcastTime = Date.now();
        const hb = {
          playing: true,
          currentTime: Number(video.currentTime) || 0,
          playbackRate: Number(video.playbackRate) || 1,
        };
        if (canUseHostIpc) {
          ipcRenderer.sendToHost('wt-video-heartbeat', hb);
        } else {
          try {
            window.top.postMessage({ __wtChildHeartbeat: true, payload: hb }, '*');
          } catch {}
        }
      }
    }, 800);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  } else {
    startObserver();
  }
})();
