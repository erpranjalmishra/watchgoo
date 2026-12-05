const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('watchAPI', {
  getPathForFile: (file) => webUtils.getPathForFile(file),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  getNetworkAdapters: () => ipcRenderer.invoke('get-network-adapters'),
  getFirewallStatus: (port) => ipcRenderer.invoke('get-firewall-status', port),
  fixFirewall: (port) => ipcRenderer.invoke('fix-firewall', port),

  // Room hosting
  startHostRoom: (opts) => ipcRenderer.invoke('host-start-room', opts),
  stopHostRoom: () => ipcRenderer.invoke('host-stop-room'),
  getInviteQr: (url) => ipcRenderer.invoke('generate-qr', url),

  // Tunnel (Cloudflare quick tunnel with 1-click auto setup)
  checkTunnelAvailable: () => ipcRenderer.invoke('tunnel-available'),
  startTunnel: (port) => ipcRenderer.invoke('tunnel-start', port),
  stopTunnel: () => ipcRenderer.invoke('tunnel-stop'),
  onTunnelProgress: (callback) => {
    const handler = (_e, data) => callback(data);
    ipcRenderer.on('tunnel-progress', handler);
    return () => ipcRenderer.removeListener('tunnel-progress', handler);
  },

  // LAN Discovery
  getLanRooms: () => ipcRenderer.invoke('get-lan-rooms'),
  probeLanRooms: () => ipcRenderer.invoke('probe-lan-rooms'),
  onLanRoomsUpdated: (callback) => {
    const handler = (_e, rooms) => callback(rooms);
    ipcRenderer.on('lan-rooms-updated', handler);
    return () => ipcRenderer.removeListener('lan-rooms-updated', handler);
  },

  // Local movie & subtitle pickers
  pickVideoFile: () => ipcRenderer.invoke('pick-video-file'),
  pickSubtitleFile: () => ipcRenderer.invoke('pick-subtitle-file'),
  setLocalMediaFiles: (files) => ipcRenderer.invoke('set-local-media-files', files),
  inspectLocalMediaPath: (filePath) => ipcRenderer.invoke('inspect-local-media-path', filePath),
  uploadLocalMedia: (opts) => ipcRenderer.invoke('upload-local-media', opts),
  onMediaUploadProgress: (callback) => {
    const handler = (_e, data) => callback(data);
    ipcRenderer.on('media-upload-progress', handler);
    return () => ipcRenderer.removeListener('media-upload-progress', handler);
  },

  // Screen / Window / Co-Browser Tab Capture
  getDesktopSources: () => ipcRenderer.invoke('get-desktop-sources'),
  prepareDisplayCapture: (target) => ipcRenderer.invoke('prepare-display-capture', target),
  startCobrowseStreamWindow: (opts) => ipcRenderer.invoke('start-cobrowse-stream-window', opts),
  stopCobrowseStreamWindow: () => ipcRenderer.invoke('stop-cobrowse-stream-window'),
  onCobrowseStreamWindowClosed: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('cobrowse-stream-window-closed', handler);
    return () => ipcRenderer.removeListener('cobrowse-stream-window-closed', handler);
  },
  getWebviewPreloadPath: () => ipcRenderer.invoke('get-webview-preload-path'),
  getCobrowseAdBlock: () => ipcRenderer.invoke('get-cobrowse-adblock'),
  setCobrowseAdBlock: (enabled) => ipcRenderer.invoke('set-cobrowse-adblock', Boolean(enabled)),

  // Persistent profile & Windows installer / Start Menu / Taskbar integration
  loadUserProfile: () => ipcRenderer.invoke('load-user-profile'),
  saveUserProfile: (patch) => ipcRenderer.invoke('save-user-profile', patch),
  getSystemIntegrationStatus: () => ipcRenderer.invoke('get-system-integration-status'),
  setupWindowsShortcuts: (opts) => ipcRenderer.invoke('setup-windows-shortcuts', opts),
  promptTaskbarPin: () => ipcRenderer.invoke('prompt-taskbar-pin'),
  runInstallerCopy: (opts) => ipcRenderer.invoke('run-installer-copy', opts),
  onInstallerProgress: (callback) => {
    const handler = (_e, data) => callback(data);
    ipcRenderer.on('installer-progress', handler);
    return () => ipcRenderer.removeListener('installer-progress', handler);
  },
  launchInstalledApp: (exePath) => ipcRenderer.invoke('launch-installed-app', exePath),
  installerWindowAction: (action) => ipcRenderer.invoke('installer-window-action', action),
  pickInstallDir: (currentDir) => ipcRenderer.invoke('pick-install-dir', currentDir),
  openInstallerWindow: () => ipcRenderer.invoke('open-installer-window'),
  getServerTraffic: () => ipcRenderer.invoke('get-server-traffic'),
  resetAppData: (opts) => ipcRenderer.invoke('reset-app-data', opts),

  // Utilities
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
});
