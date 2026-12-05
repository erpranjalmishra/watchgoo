const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  desktopCapturer,
  session,
  clipboard,
  shell,
  webContents,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const QRCode = require('qrcode');

const { RoomServer } = require('./roomServer');
const { LanDiscovery } = require('./lanDiscovery');
const { getNetworkAdapters, getPreferredLanIp } = require('./networkInfo');
const { getFirewallStatus, ensureFirewallRule } = require('./firewallHelper');
const { TunnelHelper } = require('./tunnelHelper');
const { ProfileStore } = require('./profileStore');
const { shouldBlockAdRequest, shouldBlockPopupNavigation } = require('./adBlockFilter');
const {
  getDefaultInstallDir,
  getSystemIntegrationStatus,
  createWindowsShortcuts,
  removeWindowsShortcuts,
  installAppBundle,
  tryTriggerWindowsTaskbarPin,
} = require('./windowsInstaller');

let mainWindow = null;
let installerWindow = null;
let coStreamWindow = null;
let profileStore = null;
const roomServer = new RoomServer();
const lanDiscovery = new LanDiscovery();
const tunnelHelper = new TunnelHelper();

if (process.platform === 'win32') {
  app.setAppUserModelId('com.watchtogether.app');
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.argv.includes('--smoke-test')) {
  app.setPath('userData', path.join(os.tmpdir(), `wt-smoke-${process.pid}`));
}

// Stores user's chosen capture target right before renderer calls getDisplayMedia()
let pendingCaptureRequest = null;
let cobrowseAdBlockEnabled = true;

function isPrivateLanHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h)) return true;
  const m = h.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function getCleanChromeUserAgent() {
  const major = String(process.versions?.chrome || '136.0.0.0').split('.')[0] || '136';
  return (
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    `(KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
  );
}

function configurePermissionsAndCapture() {
  const defaultSes = session.defaultSession;
  const cobrowseSes = session.fromPartition('persist:cobrowser');

  // Use Chrome UA matching Chromium major version for co-browser so streaming sites & OAuth don't flag mismatch
  cobrowseSes.setUserAgent(getCleanChromeUserAgent());

  try {
    cobrowseSes.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      if (cobrowseAdBlockEnabled && shouldBlockAdRequest(details.url, details.resourceType)) {
        callback({ cancel: true });
        return;
      }
      callback({ cancel: false });
    });
  } catch (err) {
    console.warn('adBlock webRequest hook warning:', err.message);
  }

  try {
    cobrowseSes.registerPreloadScript({
      id: 'watchtogether-cobrowse-sync',
      type: 'frame',
      filePath: path.resolve(__dirname, 'webviewPreload.js'),
    });
  } catch (err) {
    console.warn('registerPreloadScript warning:', err.message);
  }

  for (const ses of [defaultSes, cobrowseSes]) {
    ses.setPermissionCheckHandler((_wc, permission) => {
      const allowed = [
        'media',
        'mediaKeySystem',
        'display-capture',
        'fullscreen',
        'clipboard-sanitized-write',
        'notifications',
        'speaker-selection',
      ];
      return allowed.includes(permission);
    });

    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      const allowed = [
        'media',
        'mediaKeySystem',
        'display-capture',
        'fullscreen',
        'clipboard-sanitized-write',
        'notifications',
        'speaker-selection',
      ];
      callback(allowed.includes(permission));
    });
  }

  defaultSes.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const target = pendingCaptureRequest;
        pendingCaptureRequest = null;

        if (target && (target.kind === 'cobrowse-window' || target.kind === 'cobrowse')) {
          const wc =
            target.kind === 'cobrowse-window' && coStreamWindow && !coStreamWindow.isDestroyed()
              ? coStreamWindow.webContents
              : typeof target.webContentsId === 'number'
                ? webContents.fromId(target.webContentsId)
                : null;
          if (wc && !wc.isDestroyed()) {
            callback({
              video: wc.mainFrame,
              audio: target.shareAudio !== false ? wc.mainFrame : undefined,
              enableLocalEcho: true,
            });
            return;
          }
        }

        if (target && target.kind === 'system-audio') {
          const screenSources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1, height: 1 },
          });
          const primaryScreen = screenSources.find((s) => s.id.startsWith('screen:')) || screenSources[0];
          if (!primaryScreen) {
            callback(null);
            return;
          }
          callback({
            video: primaryScreen,
            audio: process.platform === 'win32' ? 'loopback' : undefined,
          });
          return;
        }

        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 1, height: 1 },
        });

        let chosen = null;
        if (target && target.sourceId) {
          chosen = sources.find((s) => s.id === target.sourceId);
        }
        if (!chosen) {
          chosen = sources.find((s) => s.id.startsWith('screen:')) || sources[0];
        }

        if (!chosen) {
          callback(null);
          return;
        }

        const shareAudio = target ? target.shareAudio !== false : true;
        callback({
          video: chosen,
          audio: shareAudio && process.platform === 'win32' ? 'loopback' : undefined,
        });
      } catch (err) {
        console.error('Display media handler error:', err);
        callback(null);
      }
    },
    { useSystemPicker: false }
  );
}

function createMainWindow() {
  const iconPath = path.resolve(__dirname, '../../assets/icon.png');
  const isSmoke = process.argv.includes('--smoke-test');
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: !isSmoke,
    backgroundColor: '#090b10',
    title: 'WatchTogether — Movie Night, Video Call & Co-Browser',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,
    },
  });

  mainWindow.webContents.on('will-attach-webview', (_attachEvent, webPreferences) => {
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.nodeIntegrationInSubFrames = true;
  });

  mainWindow.loadFile(path.resolve(__dirname, '../renderer/index.html'));

  mainWindow.on('closed', () => {
    if (coStreamWindow && !coStreamWindow.isDestroyed()) {
      coStreamWindow.close();
    }
    coStreamWindow = null;
    mainWindow = null;
  });
}

function createInstallerWindow() {
  if (installerWindow && !installerWindow.isDestroyed()) {
    installerWindow.focus();
    return installerWindow;
  }
  const iconPath = path.resolve(__dirname, '../../assets/icon.png');
  const isSmoke = process.argv.includes('--smoke-test');
  installerWindow = new BrowserWindow({
    width: 760,
    height: 600,
    resizable: false,
    frame: false,
    show: !isSmoke,
    backgroundColor: '#090b10',
    title: 'WatchTogether Installer',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  installerWindow.loadFile(path.resolve(__dirname, '../installer/index.html'));
  installerWindow.on('closed', () => {
    installerWindow = null;
  });
  return installerWindow;
}

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'webview') {
    contents.setWindowOpenHandler(({ url }) => {
      // Allow OAuth/login popups in a small window using the same cobrowser session,
      // block streaming popunders, and keep legitimate same-site links inside the webview.
      const isAuthPopup = /accounts\.google\.com|accounts\.youtube\.com|appleid\.apple\.com|login|oauth|auth/i.test(url);
      if (isAuthPopup) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: mainWindow || undefined,
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              partition: 'persist:cobrowser',
              contextIsolation: true,
              nodeIntegration: false,
            },
          },
        };
      }
      if (shouldBlockPopupNavigation(contents.getURL(), url, cobrowseAdBlockEnabled)) {
        return { action: 'deny' };
      }
      if (url && /^https?:\/\//i.test(url)) {
        contents.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    contents.on('will-navigate', (navEvent, url) => {
      if (cobrowseAdBlockEnabled && shouldBlockAdRequest(url, 'subFrame')) {
        navEvent.preventDefault();
      }
    });
  } else {
    contents.setWindowOpenHandler(({ url }) => {
      if (url && /^https?:\/\//i.test(url)) {
        shell.openExternal(url);
      }
      return { action: 'deny' };
    });
    contents.on('will-navigate', (navEvent, url) => {
      if (url && /^https?:\/\//i.test(url)) {
        navEvent.preventDefault();
        shell.openExternal(url);
      }
    });
  }
});

function resolveInstallerSourceDir() {
  const sourceArg = process.argv.find((a) => a.startsWith('--source='));
  if (sourceArg) {
    const raw = sourceArg.slice('--source='.length).replace(/^"|"$/g, '');
    if (raw && fs.existsSync(raw)) return raw;
  }
  const execDir = path.dirname(process.execPath);
  if (fs.existsSync(path.join(execDir, 'WatchTogether.exe'))) {
    return execDir;
  }
  const distCandidate = path.resolve(__dirname, '../../dist/WatchTogether-win32-x64');
  if (fs.existsSync(path.join(distCandidate, 'WatchTogether.exe'))) {
    return distCandidate;
  }
  return execDir;
}

function registerIpcHandlers() {
  ipcMain.handle('get-app-info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    preferredIp: getPreferredLanIp(),
    isSmoke: process.argv.includes('--smoke-test'),
    isInstaller: process.argv.includes('--installer'),
    defaultInstallDir: getDefaultInstallDir(),
    execPath: process.execPath,
  }));

  ipcMain.handle('load-user-profile', () => profileStore.load());
  ipcMain.handle('save-user-profile', (_e, patch) => profileStore.save(patch));
  ipcMain.handle('get-system-integration-status', () => getSystemIntegrationStatus(process.execPath));

  ipcMain.handle('setup-windows-shortcuts', async (_e, opts = {}) => {
    const status = await getSystemIntegrationStatus(process.execPath);
    const targetExe = opts.targetExePath || (status.isInstalledOnPc ? status.installedExePath : process.execPath);
    const bundledIcon = path.resolve(__dirname, '../../assets/icon.ico');
    return createWindowsShortcuts({
      targetExePath: targetExe,
      workingDir: path.dirname(targetExe),
      iconPath: fs.existsSync(bundledIcon) ? bundledIcon : targetExe,
      createDesktop: opts.createDesktop !== false,
      createStartMenu: opts.createStartMenu !== false,
    });
  });

  ipcMain.handle('prompt-taskbar-pin', async () => {
    const status = await getSystemIntegrationStatus(process.execPath);
    if (status.hasTaskbarPin) {
      return { ok: true, alreadyPinned: true, pinnedAutomatically: true };
    }
    const targetExe = status.isInstalledOnPc ? status.installedExePath : process.execPath;
    const bundledIcon = path.resolve(__dirname, '../../assets/icon.ico');
    let shortcutPath = status.startMenuShortcutPath;
    if (!fs.existsSync(shortcutPath)) {
      const created = await createWindowsShortcuts({
        targetExePath: targetExe,
        workingDir: path.dirname(targetExe),
        iconPath: fs.existsSync(bundledIcon) ? bundledIcon : targetExe,
        createDesktop: false,
        createStartMenu: true,
      });
      shortcutPath = created.startMenuShortcut || shortcutPath;
    }

    const res = await tryTriggerWindowsTaskbarPin(shortcutPath);
    if (!res.pinnedAutomatically && shortcutPath && fs.existsSync(shortcutPath)) {
      shell.showItemInFolder(shortcutPath);
      const targetWin = installerWindow && !installerWindow.isDestroyed() ? installerWindow : mainWindow;
      if (targetWin && !targetWin.isDestroyed()) {
        targetWin.flashFrame(true);
        setTimeout(() => {
          if (targetWin && !targetWin.isDestroyed()) targetWin.flashFrame(false);
        }, 2500);
      }
    }
    return {
      ok: true,
      alreadyPinned: false,
      pinnedAutomatically: Boolean(res.pinnedAutomatically),
      shortcutPath,
    };
  });

  ipcMain.handle('run-installer-copy', async (_e, opts = {}) => {
    const sourceDir = resolveInstallerSourceDir();
    if (opts.profile) {
      const pName = opts.profile.name || opts.profile.displayName || '';
      profileStore.save({
        ...opts.profile,
        onboarded: Boolean(String(pName).trim()),
      });
    }
    return installAppBundle({
      sourceDir,
      targetDir: opts.targetDir || getDefaultInstallDir(),
      createDesktop: opts.createDesktop !== false,
      createStartMenu: opts.createStartMenu !== false,
      version: app.getVersion(),
      onProgress: (prog) => {
        const targetWin = installerWindow && !installerWindow.isDestroyed() ? installerWindow : mainWindow;
        if (targetWin && !targetWin.isDestroyed()) {
          targetWin.webContents.send('installer-progress', prog);
        }
      },
    });
  });

  ipcMain.handle('pick-install-dir', async (event, currentDir) => {
    const parentWin = BrowserWindow.fromWebContents(event.sender) || installerWindow || mainWindow || undefined;
    const defaultPath = currentDir && fs.existsSync(currentDir) ? currentDir : path.dirname(getDefaultInstallDir());
    const res = await dialog.showOpenDialog(parentWin, {
      title: 'Choose WatchTogether Install Folder',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const picked = res.filePaths[0];
    return path.basename(picked).toLowerCase() === 'watchtogether'
      ? picked
      : path.join(picked, 'WatchTogether');
  });

  ipcMain.handle('open-installer-window', () => {
    createInstallerWindow();
    return { ok: true };
  });

  ipcMain.handle('launch-installed-app', (_e, exePath) => {
    const target = exePath && fs.existsSync(exePath)
      ? exePath
      : path.join(getDefaultInstallDir(), 'WatchTogether.exe');
    if (fs.existsSync(target)) {
      const child = spawn(target, [], {
        detached: true,
        stdio: 'ignore',
        cwd: path.dirname(target),
      });
      child.unref();
      setTimeout(() => app.quit(), 250);
      return { ok: true };
    }
    return { ok: false, error: 'Installed executable not found.' };
  });

  ipcMain.handle('installer-window-action', (event, action) => {
    const win = BrowserWindow.fromWebContents(event.sender) || installerWindow || mainWindow;
    if (!win || win.isDestroyed()) return;
    if (action === 'minimize') win.minimize();
    else if (action === 'close') win.close();
  });

  ipcMain.handle('get-server-traffic', () => roomServer.getTrafficStats());

  ipcMain.handle('reset-app-data', async (_e, opts = {}) => {
    const {
      resetProfile = true,
      clearCaches = true,
      removeShortcuts = false,
      relaunch = true,
    } = opts || {};

    try {
      await tunnelHelper.stop();
    } catch {
      // ignore
    }
    try {
      await roomServer.stop();
    } catch {
      // ignore
    }

    if (resetProfile && profileStore) {
      profileStore.reset();
    }

    if (clearCaches) {
      const targets = [session.defaultSession, session.fromPartition('persist:cobrowser')];
      for (const ses of targets) {
        if (!ses) continue;
        await ses.clearCache().catch(() => {});
        await ses.clearStorageData().catch(() => {});
      }
    }

    if (removeShortcuts) {
      await removeWindowsShortcuts().catch(() => {});
    }

    if (relaunch) {
      setTimeout(() => {
        app.relaunch();
        app.exit(0);
      }, 280);
    }
    return { ok: true };
  });

  ipcMain.handle('get-network-adapters', () => ({
    adapters: getNetworkAdapters(),
    preferredIp: getPreferredLanIp(),
  }));

  ipcMain.handle('get-firewall-status', (_e, port) => getFirewallStatus(port || 48900));
  ipcMain.handle('fix-firewall', (_e, port) => ensureFirewallRule(port || 48900));

  ipcMain.handle('get-webview-preload-path', () => {
    const full = path.resolve(__dirname, 'webviewPreload.js');
    return `file://${full.replace(/\\/g, '/')}`;
  });

  ipcMain.handle('get-cobrowse-adblock', () => ({ enabled: Boolean(cobrowseAdBlockEnabled) }));
  ipcMain.handle('set-cobrowse-adblock', (_e, enabled) => {
    cobrowseAdBlockEnabled = Boolean(enabled);
    if (coStreamWindow && !coStreamWindow.isDestroyed()) {
      coStreamWindow.webContents.send('wt-adblock-config', { enabled: cobrowseAdBlockEnabled });
    }
    return { enabled: cobrowseAdBlockEnabled };
  });

  ipcMain.handle('host-start-room', async (_e, opts = {}) => {
    const result = await roomServer.start({
      port: Number(opts.port) || 48900,
      roomName: opts.roomName || 'Movie Night',
      hostName: opts.hostName || 'Host',
      passcode: opts.passcode || '',
      roomId: opts.roomId,
    });

    lanDiscovery.setHostedRoomProvider(() => {
      const def = roomServer.getDefaultRoom();
      return def ? roomServer.getRoomSummary(def) : null;
    });

    return {
      ...result,
      preferredIp: getPreferredLanIp(),
      adapters: getNetworkAdapters(),
    };
  });

  ipcMain.handle('host-stop-room', async () => {
    const def = roomServer.getDefaultRoom();
    const oldId = def ? def.roomId : null;
    await tunnelHelper.stop();
    lanDiscovery.clearHostedRoom(oldId);
    await roomServer.stop();
    return { ok: true };
  });

  ipcMain.handle('generate-qr', async (_e, text) => {
    if (!text) return null;
    return QRCode.toDataURL(text, {
      margin: 1,
      width: 220,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
  });

  ipcMain.handle('tunnel-available', () => tunnelHelper.isAvailable());
  ipcMain.handle('tunnel-start', (_e, port) =>
    tunnelHelper.start(port || roomServer.port || 48900, { autoInstall: true })
  );
  ipcMain.handle('tunnel-stop', async () => {
    await tunnelHelper.stop();
    return { ok: true };
  });

  ipcMain.handle('get-lan-rooms', () => lanDiscovery.getRooms());
  ipcMain.handle('probe-lan-rooms', () => {
    lanDiscovery.probe();
    return lanDiscovery.getRooms();
  });

  ipcMain.handle('pick-video-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a Movie or Video File to Watch Together',
      properties: ['openFile'],
      filters: [
        {
          name: 'Video Files',
          extensions: ['mp4', 'mkv', 'webm', 'mov', 'm4v', 'avi', 'ogv', 'ts'],
        },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const videoPath = res.filePaths[0];
    const stat = fs.statSync(videoPath);

    // Auto-detect matching .srt or .vtt subtitle next to video file
    const parsed = path.parse(videoPath);
    let subtitlePath = null;
    for (const ext of ['.vtt', '.srt']) {
      const candidate = path.join(parsed.dir, `${parsed.name}${ext}`);
      if (fs.existsSync(candidate)) {
        subtitlePath = candidate;
        break;
      }
    }

    roomServer.setLocalMedia({ videoPath, subtitlePath });
    return {
      videoPath,
      fileName: path.basename(videoPath),
      fileSize: stat.size,
      subtitlePath,
      subtitleName: subtitlePath ? path.basename(subtitlePath) : null,
      mediaVersion: roomServer.localMedia.mediaVersion,
    };
  });

  ipcMain.handle('pick-subtitle-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a Subtitle File (.srt or .vtt)',
      properties: ['openFile'],
      filters: [{ name: 'Subtitles', extensions: ['srt', 'vtt'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const subtitlePath = res.filePaths[0];
    roomServer.setLocalMedia({
      videoPath: roomServer.localMedia.videoPath,
      subtitlePath,
    });
    return {
      subtitlePath,
      subtitleName: path.basename(subtitlePath),
      mediaVersion: roomServer.localMedia.mediaVersion,
    };
  });

  ipcMain.handle('set-local-media-files', (_e, { videoPath, subtitlePath }) => {
    roomServer.setLocalMedia({
      videoPath: videoPath || roomServer.localMedia.videoPath,
      subtitlePath: subtitlePath !== undefined ? subtitlePath : roomServer.localMedia.subtitlePath,
    });
    return { mediaVersion: roomServer.localMedia.mediaVersion };
  });

  ipcMain.handle('inspect-local-media-path', (_e, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const ext = path.extname(filePath).toLowerCase();
    const videoExts = ['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.ogv', '.ts'];
    if (!videoExts.includes(ext)) return null;

    const parsed = path.parse(filePath);
    let subtitlePath = null;
    for (const subExt of ['.vtt', '.srt']) {
      const candidate = path.join(parsed.dir, `${parsed.name}${subExt}`);
      if (fs.existsSync(candidate)) {
        subtitlePath = candidate;
        break;
      }
    }
    roomServer.setLocalMedia({ videoPath: filePath, subtitlePath });
    return {
      videoPath: filePath,
      fileName: path.basename(filePath),
      fileSize: stat.size,
      subtitlePath,
      subtitleName: subtitlePath ? path.basename(subtitlePath) : null,
      mediaVersion: roomServer.localMedia.mediaVersion,
    };
  });

  ipcMain.handle('upload-local-media', async (_e, { filePath, uploadUrl, fileName }) => {
    if (!filePath || !uploadUrl || !fs.existsSync(filePath)) {
      throw new Error('Selected file or upload URL is missing.');
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error('Selected video file is empty or unreadable.');
    }

    const sendStreamRequest = (targetUrl, redirectsLeft = 3) =>
      new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const mod = parsed.protocol === 'https:' ? https : http;
        const baseName = fileName || path.basename(filePath);
        const isLocalLanHttps =
          parsed.protocol === 'https:' &&
          isPrivateLanHost(parsed.hostname) &&
          (parsed.pathname === '/api/media/upload' || parsed.pathname === '/api/subtitles/upload');
        const reqOpts = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(stat.size),
            'X-File-Name': encodeURIComponent(baseName),
          },
        };
        if (isLocalLanHttps) {
          reqOpts.rejectUnauthorized = false;
          reqOpts.checkServerIdentity = () => undefined;
        }
        const req = mod.request(
          targetUrl,
          reqOpts,
          (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
              res.resume();
              sendStreamRequest(new URL(res.headers.location, targetUrl).toString(), redirectsLeft - 1)
                .then(resolve)
                .catch(reject);
              return;
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8');
              let body = {};
              try {
                body = raw ? JSON.parse(raw) : {};
              } catch {
                // ignore non-json
              }
              if (res.statusCode >= 200 && res.statusCode < 300) {
                resolve(body);
              } else {
                reject(new Error(body.error || `Upload failed (HTTP ${res.statusCode})`));
              }
            });
          }
        );

        req.on('error', reject);

        let sent = 0;
        let lastPct = -1;
        const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
        rs.on('data', (chunk) => {
          sent += chunk.length;
          const pct = Math.min(100, Math.round((sent / stat.size) * 100));
          if (pct !== lastPct && mainWindow && !mainWindow.isDestroyed()) {
            lastPct = pct;
            mainWindow.webContents.send('media-upload-progress', {
              fileName: baseName,
              sent,
              total: stat.size,
              percent: pct,
            });
          }
        });
        rs.on('error', (err) => {
          req.destroy(err);
        });
        rs.pipe(req);
      });

    return sendStreamRequest(uploadUrl);
  });

  ipcMain.handle('get-desktop-sources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 400, height: 240 },
      fetchWindowIcons: true,
    });
    return sources.map((src) => ({
      id: src.id,
      name: src.name,
      kind: src.id.startsWith('screen:') ? 'screen' : 'window',
      thumbnailDataUrl: src.thumbnail ? src.thumbnail.toDataURL() : null,
      appIconDataUrl: src.appIcon ? src.appIcon.toDataURL() : null,
    }));
  });

  ipcMain.handle('prepare-display-capture', (_e, target) => {
    pendingCaptureRequest = target || null;
    return { ok: true };
  });

  ipcMain.handle('start-cobrowse-stream-window', async (_e, { url, showWindow = true } = {}) => {
    const targetUrl = url && url !== 'about:blank' ? url : 'https://www.youtube.com';
    const iconPath = path.resolve(__dirname, '../../assets/icon.png');

    if (coStreamWindow && !coStreamWindow.isDestroyed()) {
      await coStreamWindow.loadURL(targetUrl).catch(() => {});
      if (showWindow) coStreamWindow.show();
      return { webContentsId: coStreamWindow.webContents.id };
    }

    coStreamWindow = new BrowserWindow({
      width: 1280,
      height: 740,
      show: showWindow !== false,
      backgroundColor: '#090b10',
      title: 'WatchTogether — Live Browser Tab (Streaming to Room)',
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
      autoHideMenuBar: true,
      webPreferences: {
        partition: 'persist:cobrowser',
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    coStreamWindow.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
      const isAuthPopup = /accounts\.google\.com|accounts\.youtube\.com|appleid\.apple\.com|login|oauth|auth/i.test(popupUrl);
      if (isAuthPopup) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: coStreamWindow || undefined,
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              partition: 'persist:cobrowser',
              contextIsolation: true,
              nodeIntegration: false,
            },
          },
        };
      }
      if (shouldBlockPopupNavigation(coStreamWindow.webContents.getURL(), popupUrl, cobrowseAdBlockEnabled)) {
        return { action: 'deny' };
      }
      if (popupUrl && /^https?:\/\//i.test(popupUrl)) {
        coStreamWindow.loadURL(popupUrl).catch(() => {});
      }
      return { action: 'deny' };
    });

    coStreamWindow.on('closed', () => {
      coStreamWindow = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cobrowse-stream-window-closed');
      }
    });
    coStreamWindow.webContents.on('dom-ready', () => {
      if (coStreamWindow && !coStreamWindow.isDestroyed()) {
        coStreamWindow.webContents.send('wt-adblock-config', { enabled: cobrowseAdBlockEnabled });
      }
    });

    await Promise.race([
      coStreamWindow.loadURL(targetUrl).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);

    return { webContentsId: coStreamWindow.webContents.id };
  });

  ipcMain.handle('stop-cobrowse-stream-window', () => {
    if (coStreamWindow && !coStreamWindow.isDestroyed()) {
      coStreamWindow.close();
    }
    coStreamWindow = null;
    return { ok: true };
  });

  ipcMain.handle('copy-text', (_e, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  ipcMain.handle('open-external', (_e, url) => {
    const allowedWinSettings = ['ms-settings:privacy-webcam', 'ms-settings:privacy-microphone'];
    if (url && (/^https?:\/\//i.test(url) || allowedWinSettings.includes(url))) {
      shell.openExternal(url);
    }
  });
}

roomServer.on('peers-changed', () => {
  lanDiscovery.sendAnnouncement();
});

lanDiscovery.on('rooms-updated', (rooms) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lan-rooms-updated', rooms);
  }
});

tunnelHelper.on('progress', (progress) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tunnel-progress', progress);
  }
});

app.whenReady().then(() => {
  profileStore = new ProfileStore(app.getPath('userData'));
  tunnelHelper.setBinDir(path.join(app.getPath('userData'), 'bin'));
  configurePermissionsAndCapture();
  registerIpcHandlers();

  if (process.argv.includes('--installer')) {
    const win = createInstallerWindow();
    if (process.argv.includes('--smoke-test')) {
      const { runInstallerSmokeTest } = require('../../scripts/smoke-runner');
      runInstallerSmokeTest(win, app);
    }
    return;
  }

  lanDiscovery.start();
  createMainWindow();

  if (process.argv.includes('--smoke-test')) {
    const { runSmokeTest } = require('../../scripts/smoke-runner');
    runSmokeTest(mainWindow, app);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('certificate-error', (event, webContents, url, _error, certificate, callback) => {
  try {
    const parsed = new URL(url);
    const isMainApp = Boolean(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents);
    const isWatchTogetherLocalCert =
      String(certificate?.issuerName || '').includes('WatchTogether Local') ||
      String(certificate?.subjectName || '').includes('WatchTogether Local');
    if (isMainApp && isWatchTogetherLocalCert && isPrivateLanHost(parsed.hostname)) {
      event.preventDefault();
      callback(true);
      return;
    }
  } catch {
    // ignore malformed URL
  }
  callback(false);
});

app.on('window-all-closed', async () => {
  await tunnelHelper.stop();
  lanDiscovery.stop();
  await roomServer.stop();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
