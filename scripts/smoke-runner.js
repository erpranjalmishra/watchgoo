const assert = require('node:assert/strict');
const { BrowserWindow } = require('electron');

async function runSmokeTest(mainWindow, app) {
  const errors = [];
  const attachErrorWatchers = (win, label) => {
    win.webContents.on('console-message', (details) => {
      if (details && details.level === 'error') {
        errors.push(`${label} console-error: ${details.message}`);
      }
    });
    win.webContents.on('did-fail-load', (_e, code, desc) => {
      errors.push(`${label} did-fail-load: ${code} ${desc}`);
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      errors.push(`${label} render-process-gone: ${details.reason}`);
    });
  };

  attachErrorWatchers(mainWindow, 'desktop');

  mainWindow.webContents.once('did-finish-load', async () => {
    let guestWin = null;
    try {
      const hostRes = await mainWindow.webContents.executeJavaScript(`
        (async () => {
          if (!window.watchAPI || !window.WatchTogetherClient) {
            throw new Error('Missing preload watchAPI or WatchTogetherClient');
          }

          document.getElementById('displayNameInput').value = 'SmokeHost';
          document.getElementById('hostRoomNameInput').value = 'Smoke Theater';
          document.getElementById('hostPortInput').value = '48933';
          document.getElementById('startHostRoomBtn').click();

          for (let i = 0; i < 40; i++) {
            if (!document.getElementById('theaterView').classList.contains('hidden')) break;
            await new Promise(r => setTimeout(r, 100));
          }
          if (document.getElementById('theaterView').classList.contains('hidden')) {
            throw new Error('Theater view did not open');
          }

          const roomCode = document.getElementById('roomCodeBadge').textContent;
          const inviteUrl = document.getElementById('inviteUrlInput').value;
          const internetBtnVisible = !document.getElementById('topInternetLinkBtn').classList.contains('hidden');

          // Create synthetic camera + mic stream on Host
          const canvas = document.createElement('canvas');
          canvas.width = 320;
          canvas.height = 180;
          const ctx2d = canvas.getContext('2d');
          ctx2d.fillStyle = '#6366f1';
          ctx2d.fillRect(0, 0, 320, 180);
          const vStream = canvas.captureStream(15);
          const aCtx = new AudioContext();
          const osc = aCtx.createOscillator();
          const dest = aCtx.createMediaStreamDestination();
          osc.connect(dest);
          osc.start();
          const callStream = new MediaStream([vStream.getVideoTracks()[0], dest.stream.getAudioTracks()[0]]);

          window.__wtDebug.state.camOn = true;
          window.__wtDebug.state.micOn = true;
          window.__wtDebug.state.localCallStream = callStream;
          await window.__wtDebug.client.setLocalCallStream(callStream);
          window.__wtDebug.client.sendPeerState({ camOn: true, micOn: true });
          window.__wtDebug.renderCallTiles();

          // Switch quality preset on Host
          document.getElementById('callQualitySelect').value = 'hd';
          document.getElementById('callQualitySelect').dispatchEvent(new Event('change'));
          document.getElementById('streamQualitySelect').value = 'fhd60';
          document.getElementById('streamQualitySelect').dispatchEvent(new Event('change'));

          // Open Co-Browser
          document.querySelector('[data-mode="cobrowse"]').click();
          await new Promise(r => setTimeout(r, 300));
          const webview = document.getElementById('coBrowserWebview');
          const hasPreload = Boolean(webview.getAttribute('preload'));

          const sources = await window.watchAPI.getDesktopSources();

          document.getElementById('chatInput').value = 'Hello from Desktop!';
          document.getElementById('sendChatBtn').click();
          await new Promise(r => setTimeout(r, 200));

          return {
            roomCode,
            inviteUrl,
            internetBtnVisible,
            hasPreload,
            sourcesCount: sources.length,
          };
        })()
      `);

      guestWin = new BrowserWindow({
        width: 1024,
        height: 768,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      attachErrorWatchers(guestWin, 'web-guest');
      await guestWin.loadURL(`http://127.0.0.1:48933/?room=${hostRes.roomCode}`);

      const guestRes = await guestWin.webContents.executeJavaScript(`
        (async () => {
          document.getElementById('webNameInput').value = 'WebFriend';
          document.getElementById('webJoinSubmitBtn').click();

          for (let i = 0; i < 40; i++) {
            if (!document.getElementById('webTheaterView').classList.contains('hidden')) break;
            await new Promise(r => setTimeout(r, 100));
          }
          if (document.getElementById('webTheaterView').classList.contains('hidden')) {
            throw new Error('Web guest theater view did not open');
          }

          // Attach mic-only synthetic stream on WebFriend
          const aCtx = new AudioContext();
          const osc = aCtx.createOscillator();
          const dest = aCtx.createMediaStreamDestination();
          osc.connect(dest);
          osc.start();
          const micOnlyStream = new MediaStream([dest.stream.getAudioTracks()[0]]);
          window.__wtWebDebug.state.micOn = true;
          window.__wtWebDebug.state.camOn = false;
          window.__wtWebDebug.state.localCallStream = micOnlyStream;
          await window.__wtWebDebug.client.setLocalCallStream(micOnlyStream);
          window.__wtWebDebug.client.sendPeerState({ camOn: false, micOn: true });
          window.__wtWebDebug.renderCallTiles();

          // Wait for WebRTC P2P connection and remote stream arrival
          let rtcConnected = false;
          let gotHostCallStream = false;
          for (let i = 0; i < 50; i++) {
            const peers = Array.from(window.__wtWebDebug.client.rtcPeers.values());
            if (peers[0] && peers[0].pc.connectionState === 'connected') rtcConnected = true;
            if (window.__wtWebDebug.state.remoteCallStreams.size > 0) gotHostCallStream = true;
            if (rtcConnected && gotHostCallStream) break;
            await new Promise(r => setTimeout(r, 100));
          }

          const chatHistorySeen = document.getElementById('webChatList').textContent.includes('Hello from Desktop!');
          const peopleCount = document.getElementById('webPeopleCount').textContent;

          document.getElementById('webChatInput').value = 'Hi from Web Companion!';
          document.getElementById('webSendChatBtn').click();
          document.querySelector('.react-btn[data-reaction="popcorn"]').click();

          await new Promise(r => setTimeout(r, 300));
          return { chatHistorySeen, peopleCount, rtcConnected, gotHostCallStream };
        })()
      `);

      // Test live Co-Browser Tab Stream (non-black pixel check on Guest!)
      const redUrl = 'data:text/html,' + encodeURIComponent('<body style="margin:0;background:rgb(235,45,45)"><h1 style="color:#fff;font-size:60px">SMOKE STREAM</h1></body>');
      const hostStream = await mainWindow.webContents.executeJavaScript(`
        (async () => {
          document.getElementById('browserUrlInput').value = ${JSON.stringify(redUrl)};
          window.__wtDebug.state.lastCobrowseUrl = ${JSON.stringify(redUrl)};
          document.getElementById('browserStreamTabBtn').click();
          for (let i = 0; i < 100; i++) {
            if (window.__wtDebug.state.localStageStream) break;
            await new Promise(r => setTimeout(r, 150));
          }
          const st = window.__wtDebug.state.localStageStream;
          const toasts = Array.from(document.getElementById('toastContainer').children).map(c => c.textContent);
          return {
            hasLocalStage: Boolean(st),
            tracks: st ? st.getTracks().map(t => t.kind + ':' + t.readyState) : [],
            toasts,
          };
        })()
      `);

      const guestStagePixels = await guestWin.webContents.executeJavaScript(`
        (async () => {
          for (let i = 0; i < 50; i++) {
            const v = document.getElementById('webStreamPlayer');
            if (v && v.srcObject && v.videoWidth > 0 && !document.getElementById('webStreamWrap').classList.contains('hidden')) {
              await new Promise(r => setTimeout(r, 500));
              const c = document.createElement('canvas');
              c.width = 64; c.height = 64;
              c.getContext('2d').drawImage(v, 0, 0, 64, 64);
              const px = Array.from(c.getContext('2d').getImageData(12, 12, 1, 1).data);
              return { ok: true, width: v.videoWidth, height: v.videoHeight, rgba: px };
            }
            await new Promise(r => setTimeout(r, 150));
          }
          return { ok: false };
        })()
      `);

      const hostAudioShare = await mainWindow.webContents.executeJavaScript(`
        (async () => {
          document.getElementById('stopStageShareBtn').click();
          await new Promise(r => setTimeout(r, 200));

          document.getElementById('callShareAudioBtn').click();
          for (let i = 0; i < 60; i++) {
            if (window.__wtDebug.state.stageAudioOnly && window.__wtDebug.state.localStageStream) break;
            await new Promise(r => setTimeout(r, 100));
          }
          const st = window.__wtDebug.state.localStageStream;
          const visualVisible = !document.getElementById('musicStageVisual').classList.contains('hidden');
          const toasts = Array.from(document.getElementById('toastContainer').children).map(c => c.textContent);
          return {
            stageAudioOnly: Boolean(window.__wtDebug.state.stageAudioOnly),
            tracks: st ? st.getTracks().map(t => t.kind + ':' + t.readyState) : [],
            visualVisible,
            toasts,
          };
        })()
      `);

      const guestAudioVerify = await guestWin.webContents.executeJavaScript(`
        (async () => {
          for (let i = 0; i < 40; i++) {
            const visualOk = !document.getElementById('webMusicVisual').classList.contains('hidden');
            const v = document.getElementById('webStreamPlayer');
            const stageAudioTracks = v && v.srcObject ? v.srcObject.getAudioTracks().map(t => t.readyState) : [];
            if (visualOk && stageAudioTracks.length > 0) {
              return { visualOk, stageAudioTracks };
            }
            await new Promise(r => setTimeout(r, 100));
          }
          const v = document.getElementById('webStreamPlayer');
          return {
            visualOk: !document.getElementById('webMusicVisual').classList.contains('hidden'),
            stageAudioTracks: v && v.srcObject ? v.srcObject.getAudioTracks().map(t => t.readyState) : [],
          };
        })()
      `);

      const hostVerify = await mainWindow.webContents.executeJavaScript(`
        (async () => {
          // Stop PC Audio share cleanly
          document.getElementById('stopStageShareBtn').click();
          await new Promise(r => setTimeout(r, 200));

          let gotGuestMicStream = false;
          let guestTileAudioReady = false;
          for (let i = 0; i < 40; i++) {
            if (window.__wtDebug.state.remoteCallStreams.size > 0) {
              gotGuestMicStream = true;
              const tileVid = document.querySelector('.call-tile:not(.self) video');
              if (tileVid && tileVid.srcObject && tileVid.classList.contains('video-off') && !tileVid.classList.contains('hidden')) {
                guestTileAudioReady = true;
                break;
              }
            }
            await new Promise(r => setTimeout(r, 100));
          }

          const stats = await window.__wtDebug.client.getConnectionStatsSummary();
          const chatText = document.getElementById('chatMessages').textContent;
          const peopleText = document.getElementById('peopleCountText').textContent;
          const hasReaction = document.getElementById('reactionLayer').children.length > 0;
          const netText = document.getElementById('networkUsageText')?.textContent || '';
          const hasHorizon = Boolean(document.querySelector('.welcome-horizon'));

          // Verify main Call Bar Optimize button & server HTTP traffic stats
          document.getElementById('callAutoQualityBtn').click();
          await new Promise(r => setTimeout(r, 150));
          const autoSpeedActive =
            (document.getElementById('networkUsageBadge')?.classList.contains('auto-active') || false) &&
            (document.getElementById('callAutoQualityBtn')?.classList.contains('on') || false);
          const srvTraffic = await window.watchAPI.getServerTraffic();

          // Verify resumable local movie source switch preserves video src without re-upload
          const lv = document.getElementById('localVideoPlayer');
          const fakeMovieUrl = window.__wtDebug.client.getMediaUrl(1);
          lv.src = fakeMovieUrl;
          window.__wtDebug.state.lastSyncedMediaVersion = 1;
          window.__wtDebug.state.savedLocalMovieSession = {
            fileName: 'SmokeMovie.mp4',
            fileSize: 1048576,
            hasSubtitle: false,
            mediaVersion: 1,
            localStreamMethod: 'http',
            currentTime: 24,
            playbackRate: 1,
            wasPlaying: false,
            srcUrl: fakeMovieUrl,
            subUrl: '',
          };
          document.querySelector('.mode-pill[data-mode="local-file"]').click();
          await new Promise(r => setTimeout(r, 150));
          const resumedStage = window.__wtDebug.state.activeStageMode;
          const keptSrc = lv.getAttribute('src') === fakeMovieUrl;

          document.getElementById('leaveRoomBtn').click();
          let backInLobby = false;
          for (let i = 0; i < 40; i++) {
            await new Promise(r => setTimeout(r, 50));
            if (!document.getElementById('lobbyView').classList.contains('hidden')) {
              backInLobby = true;
              break;
            }
          }

          document.getElementById('lobbyResetAppBtn')?.click();
          const resetModalVisible = !document.getElementById('resetAppModal')?.classList.contains('hidden');
          document.querySelector('#resetAppModal [data-close="resetAppModal"]')?.click();

          return {
            receivedGuestChat: chatText.includes('Hi from Web Companion!'),
            peopleText,
            hasReaction,
            gotGuestMicStream,
            guestTileAudioReady,
            statsCount: stats.length,
            srvOutBytes: srvTraffic?.totalBytesOut || 0,
            netText,
            hasHorizon,
            autoSpeedActive,
            resumedStage,
            keptSrc,
            resetModalVisible,
            backInLobby,
          };
        })()
      `);

      guestWin.close();

      assert.equal(hostRes.hasPreload, true);
      assert.equal(hostRes.internetBtnVisible, true);
      assert.ok(hostRes.sourcesCount >= 1);
      assert.equal(guestRes.chatHistorySeen, true);
      assert.equal(guestRes.peopleCount, '2');
      assert.equal(guestRes.rtcConnected, true, 'WebRTC P2P failed to connect');
      assert.equal(guestRes.gotHostCallStream, true, 'Guest did not receive Host video+audio call stream');
      assert.equal(hostStream.hasLocalStage, true, `Co-Browser Tab live stream failed to start: ${JSON.stringify(hostStream.toasts)}`);
      assert.equal(guestStagePixels.ok, true, 'Guest never decoded Co-Browser live stream frames');
      assert.ok(guestStagePixels.rgba[0] > 170 && guestStagePixels.rgba[1] < 90, `Expected red stream pixels, got ${JSON.stringify(guestStagePixels.rgba)}`);
      assert.equal(hostVerify.gotGuestMicStream, true, 'Host did not receive Guest mic-only audio stream');
      assert.equal(hostVerify.guestTileAudioReady, true, 'Guest mic-only video element hidden with display:none instead of video-off');
      assert.ok(hostVerify.statsCount >= 1, 'Live P2P stats missing');
      assert.equal(hostVerify.receivedGuestChat, true);
      assert.equal(hostAudioShare.stageAudioOnly, true, `PC Audio Only share did not start: ${JSON.stringify(hostAudioShare)}`);
      assert.ok(hostAudioShare.tracks.includes('audio:live'), `Expected live audio track, got ${JSON.stringify(hostAudioShare.tracks)}`);
      assert.equal(hostAudioShare.tracks.some(t => t.startsWith('video:')), false, 'PC Audio Only stream should not include video track');
      assert.equal(hostAudioShare.visualVisible, true, 'PC Music visualizer was hidden on broadcaster');
      assert.equal(guestAudioVerify.visualOk, true, 'Web companion music visualizer did not activate');
      assert.ok(guestAudioVerify.stageAudioTracks.length > 0, 'Web companion did not receive stage audio track');
      assert.equal(hostVerify.hasHorizon, false, 'Old middle welcome-horizon line should be removed');
      assert.ok(hostVerify.netText.includes('ms'), `Expected live network usage text, got: ${hostVerify.netText}`);
      assert.equal(hostVerify.autoSpeedActive, true, 'Auto Speed quality toggle did not activate');
      assert.equal(hostVerify.resumedStage, 'local-file', 'Resuming loaded movie stage failed');
      assert.equal(hostVerify.keptSrc, true, 'Video src should persist seamlessly across stage switches');
      assert.ok(hostVerify.srvOutBytes > 0, 'Expected non-zero HTTP server traffic bytes');
      assert.equal(hostVerify.resetModalVisible, true, 'Reset App modal did not open from Lobby');
      assert.equal(hostVerify.peopleText, '2');
      assert.equal(hostVerify.backInLobby, true);
      assert.equal(errors.length, 0, `Errors: ${errors.join('; ')}`);

      console.log(
        'ELECTRON_SMOKE_TEST_PASSED:',
        JSON.stringify({ ...hostRes, ...guestRes, guestStagePixels, hostAudioShare, guestAudioVerify, ...hostVerify })
      );
      app.exit(0);
    } catch (err) {
      if (guestWin && !guestWin.isDestroyed()) guestWin.close();
      console.error('ELECTRON_SMOKE_TEST_FAILED:', err);
      console.error('Recorded errors:', errors);
      app.exit(1);
    }
  });
}

function runInstallerSmokeTest(installerWin, app) {
  const errors = [];
  installerWin.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) errors.push(`console(${level}): ${message}`);
  });
  installerWin.webContents.on('did-fail-load', (_e, code, desc) => {
    errors.push(`did-fail-load(${code}): ${desc}`);
  });

  installerWin.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 350));
      const res = await installerWin.webContents.executeJavaScript(`
        (async () => {
          const hasPreload = Boolean(window.watchAPI && window.watchAPI.runInstallerCopy);
          const svgCount = document.querySelectorAll('svg').length;
          const dirText = document.getElementById('installDirText')?.textContent || '';
          document.getElementById('goProfileStepBtn').click();
          await new Promise((r) => setTimeout(r, 120));
          const stepProfileActive = document.getElementById('stepProfile').classList.contains('active');
          const nameInput = document.getElementById('instNameInput');
          nameInput.value = 'Pranjal';
          nameInput.dispatchEvent(new Event('input', { bubbles: true }));
          const secondSwatch = document.querySelectorAll('#instColorSwatches .swatch')[1];
          if (secondSwatch) secondSwatch.click();
          const avatarText = document.getElementById('instAvatarPreview')?.textContent?.trim() || '';
          return { hasPreload, svgCount, dirText, stepProfileActive, avatarText };
        })()
      `);

      assert.equal(res.hasPreload, true, 'Missing watchAPI preload in installer');
      assert.ok(res.svgCount >= 5, 'Expected SVG icons in installer');
      assert.ok(res.dirText.includes('WatchTogether'), 'Missing install dir text');
      assert.equal(res.stepProfileActive, true, 'Installer profile step did not activate');
      assert.equal(res.avatarText, 'P', 'Installer avatar initial did not update live');
      assert.equal(errors.length, 0, `Installer errors: ${errors.join('; ')}`);

      console.log('INSTALLER_SMOKE_TEST_PASSED:', JSON.stringify(res));
      app.exit(0);
    } catch (err) {
      console.error('INSTALLER_SMOKE_TEST_FAILED:', err);
      app.exit(1);
    }
  });
}

module.exports = { runSmokeTest, runInstallerSmokeTest };
