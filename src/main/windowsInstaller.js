const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function escapePsSingleQuoted(str) {
  return String(str || '').replace(/'/g, "''");
}

function runPowerShell(script, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      resolve({ stdout: '', stderr: '' });
      return;
    }
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
      }
    );
  });
}

function getDefaultInstallDir() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Programs', 'WatchTogether');
}

function getAppDataUserDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'WatchTogether');
}

async function resolveWindowsSpecialFolders() {
  if (process.platform !== 'win32') {
    return {
      desktop: path.join(os.homedir(), 'Desktop'),
      programs: os.homedir(),
      taskbarPinned: '',
    };
  }
  const script = `
    $desktop = [Environment]::GetFolderPath('Desktop')
    $programs = [Environment]::GetFolderPath('Programs')
    $taskbar = Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'
    @{ desktop = $desktop; programs = $programs; taskbarPinned = $taskbar } | ConvertTo-Json -Compress
  `;
  try {
    const { stdout } = await runPowerShell(script, 8000);
    return JSON.parse(stdout);
  } catch {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return {
      desktop: path.join(os.homedir(), 'Desktop'),
      programs: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      taskbarPinned: path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'),
    };
  }
}

async function getSystemIntegrationStatus(currentExePath = process.execPath) {
  const defaultInstallDir = getDefaultInstallDir();
  const installedExePath = path.join(defaultInstallDir, 'WatchTogether.exe');
  const folders = await resolveWindowsSpecialFolders();

  const desktopShortcut = path.join(folders.desktop, 'WatchTogether.lnk');
  const startMenuShortcut = path.join(folders.programs, 'WatchTogether.lnk');
  const startMenuFolderShortcut = path.join(folders.programs, 'WatchTogether', 'WatchTogether.lnk');

  let hasTaskbarPin = false;
  if (folders.taskbarPinned && fs.existsSync(folders.taskbarPinned)) {
    try {
      const items = fs.readdirSync(folders.taskbarPinned);
      hasTaskbarPin = items.some((name) => /watchtogether/i.test(name) && /\.lnk$/i.test(name));
    } catch {
      hasTaskbarPin = false;
    }
  }

  const normalizedExec = path.resolve(currentExePath || '');
  const normalizedInstalled = path.resolve(installedExePath);

  return {
    platform: process.platform,
    defaultInstallDir,
    installedExePath,
    runningFromInstalledLocation: normalizedExec.toLowerCase() === normalizedInstalled.toLowerCase(),
    isInstalledOnPc: fs.existsSync(installedExePath),
    hasDesktopShortcut: fs.existsSync(desktopShortcut),
    hasStartMenuShortcut: fs.existsSync(startMenuShortcut) || fs.existsSync(startMenuFolderShortcut),
    hasTaskbarPin,
    desktopShortcutPath: desktopShortcut,
    startMenuShortcutPath: startMenuShortcut,
  };
}

async function createWindowsShortcuts({
  targetExePath,
  workingDir,
  iconPath,
  createDesktop = true,
  createStartMenu = true,
}) {
  if (process.platform !== 'win32') {
    return { desktopShortcut: null, startMenuShortcut: null };
  }

  const folders = await resolveWindowsSpecialFolders();
  const safeTarget = escapePsSingleQuoted(targetExePath);
  const safeWorkDir = escapePsSingleQuoted(workingDir || path.dirname(targetExePath));
  const safeIcon = escapePsSingleQuoted(iconPath || targetExePath);

  const shortcutsToMake = [];
  if (createDesktop) {
    shortcutsToMake.push(path.join(folders.desktop, 'WatchTogether.lnk'));
  }
  if (createStartMenu) {
    shortcutsToMake.push(path.join(folders.programs, 'WatchTogether.lnk'));
  }

  const lines = shortcutsToMake.map((lnkPath) => {
    const safeLnk = escapePsSingleQuoted(lnkPath);
    return `
      $dir = Split-Path -Parent '${safeLnk}'
      if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      $sc = $wsh.CreateShortcut('${safeLnk}')
      $sc.TargetPath = '${safeTarget}'
      $sc.WorkingDirectory = '${safeWorkDir}'
      $sc.IconLocation = '${safeIcon},0'
      $sc.Description = 'WatchTogether — Shared Cinema, Video Calls & File Sharing'
      $sc.Save()
    `;
  });

  if (lines.length > 0) {
    await runPowerShell(`
      $wsh = New-Object -ComObject WScript.Shell
      ${lines.join('\n')}
    `);
  }

  return {
    desktopShortcut: createDesktop ? path.join(folders.desktop, 'WatchTogether.lnk') : null,
    startMenuShortcut: createStartMenu ? path.join(folders.programs, 'WatchTogether.lnk') : null,
  };
}

async function registerWindowsUninstaller({ installDir, exePath, iconPath, version = '1.0.0' }) {
  if (process.platform !== 'win32') return;
  const folders = await resolveWindowsSpecialFolders();
  const uninstallBat = path.join(installDir, 'Uninstall-WatchTogether.cmd');
  const desktopLnk = path.join(folders.desktop, 'WatchTogether.lnk');
  const startLnk = path.join(folders.programs, 'WatchTogether.lnk');

  const cmdContent = [
    '@echo off',
    'title Uninstall WatchTogether',
    'taskkill /IM "WatchTogether.exe" /F >nul 2>&1',
    'timeout /t 1 /nobreak >nul',
    `del /f /q "${desktopLnk}" >nul 2>&1`,
    `del /f /q "${startLnk}" >nul 2>&1`,
    'reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WatchTogether" /f >nul 2>&1',
    'cd /d "%TEMP%"',
    `start "" /b cmd /c timeout /t 2 /nobreak ^>nul ^& rmdir /s /q "${installDir}"`,
  ].join('\r\n');

  fs.writeFileSync(uninstallBat, cmdContent, 'utf8');

  const safeExe = escapePsSingleQuoted(exePath);
  const safeIcon = escapePsSingleQuoted(iconPath || exePath);
  const safeUninstall = escapePsSingleQuoted(`cmd.exe /c "${uninstallBat}"`);
  const safeInstallDir = escapePsSingleQuoted(installDir);
  const safeVer = escapePsSingleQuoted(version);

  await runPowerShell(`
    $key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WatchTogether'
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    Set-ItemProperty -Path $key -Name 'DisplayName' -Value 'WatchTogether'
    Set-ItemProperty -Path $key -Name 'DisplayIcon' -Value '${safeIcon}'
    Set-ItemProperty -Path $key -Name 'DisplayVersion' -Value '${safeVer}'
    Set-ItemProperty -Path $key -Name 'Publisher' -Value 'Pranjal Mishra'
    Set-ItemProperty -Path $key -Name 'InstallLocation' -Value '${safeInstallDir}'
    Set-ItemProperty -Path $key -Name 'UninstallString' -Value '${safeUninstall}'
    Set-ItemProperty -Path $key -Name 'NoModify' -Value 1 -Type DWord
    Set-ItemProperty -Path $key -Name 'NoRepair' -Value 1 -Type DWord
  `);
}

function collectFilesRecursively(dirPath, rootDir = dirPath, acc = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(full, rootDir, acc);
    } else if (entry.isFile()) {
      acc.push({
        fullPath: full,
        relPath: path.relative(rootDir, full),
        size: fs.statSync(full).size,
      });
    }
  }
  return acc;
}

async function stopExistingTargetExe(targetExePath) {
  if (process.platform !== 'win32' || !targetExePath || !fs.existsSync(targetExePath)) return;
  if (path.resolve(targetExePath).toLowerCase() === path.resolve(process.execPath).toLowerCase()) return;
  const safePath = escapePsSingleQuoted(path.resolve(targetExePath));
  try {
    await runPowerShell(`
      $target = '${safePath}'
      Get-CimInstance Win32_Process -Filter "Name='WatchTogether.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $target) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    `, 8000);
    await new Promise((r) => setTimeout(r, 350));
  } catch {
    // ignore permission or absent process
  }
}

async function installAppBundle({
  sourceDir,
  targetDir = getDefaultInstallDir(),
  createDesktop = true,
  createStartMenu = true,
  version = '1.0.0',
  onProgress = null,
}) {
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw new Error('Source application directory not found.');
  }

  const report = (percent, message) => {
    if (typeof onProgress === 'function') onProgress({ percent, message });
  };

  report(4, 'Checking running WatchTogether instances...');
  await stopExistingTargetExe(path.join(targetDir, 'WatchTogether.exe'));

  report(6, 'Scanning WatchTogether application files...');
  const files = collectFilesRecursively(sourceDir);
  const totalBytes = Math.max(1, files.reduce((sum, f) => sum + f.size, 0));

  fs.mkdirSync(targetDir, { recursive: true });
  let copiedBytes = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (/Uninstall-WatchTogether\.cmd$/i.test(f.relPath)) continue;
    const dest = path.join(targetDir, f.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.fullPath, dest);
    copiedBytes += f.size;

    if (i % 10 === 0 || i === files.length - 1) {
      const pct = Math.min(82, 8 + Math.round((copiedBytes / totalBytes) * 74));
      report(pct, `Installing files (${i + 1}/${files.length})...`);
      await new Promise((r) => setImmediate(r));
    }
  }

  const exeName = fs.existsSync(path.join(targetDir, 'WatchTogether.exe'))
    ? 'WatchTogether.exe'
    : 'electron.exe';
  const targetExePath = path.join(targetDir, exeName);
  const bundledIcon = path.join(targetDir, 'resources', 'app', 'assets', 'icon.ico');
  const iconPath = fs.existsSync(bundledIcon) ? bundledIcon : targetExePath;

  report(88, 'Creating Start Menu and Desktop shortcuts...');
  const shortcuts = await createWindowsShortcuts({
    targetExePath,
    workingDir: targetDir,
    iconPath,
    createDesktop,
    createStartMenu,
  });

  report(95, 'Registering Windows Installed Apps entry...');
  await registerWindowsUninstaller({
    installDir: targetDir,
    exePath: targetExePath,
    iconPath,
    version,
  });

  report(100, 'WatchTogether installed successfully!');
  return {
    ok: true,
    installDir: targetDir,
    exePath: targetExePath,
    desktopShortcut: shortcuts.desktopShortcut,
    startMenuShortcut: shortcuts.startMenuShortcut,
  };
}

async function tryTriggerWindowsTaskbarPin(shortcutPath) {
  if (process.platform !== 'win32' || !shortcutPath || !fs.existsSync(shortcutPath)) {
    return { pinnedAutomatically: false };
  }
  const safeLnk = escapePsSingleQuoted(shortcutPath);
  try {
    const { stdout } = await runPowerShell(`
      $shell = New-Object -ComObject Shell.Application
      $folder = $shell.Namespace((Split-Path -Parent '${safeLnk}'))
      $item = $folder.ParseName((Split-Path -Leaf '${safeLnk}'))
      $verb = $item.Verbs() | Where-Object { $_.Name.Replace('&','') -match 'Pin to taskbar' } | Select-Object -First 1
      if ($verb) {
        $verb.DoIt()
        Write-Output 'PIN_INVOKED'
      } else {
        Write-Output 'NO_VERB'
      }
    `, 8000);
    return { pinnedAutomatically: stdout.includes('PIN_INVOKED') };
  } catch {
    return { pinnedAutomatically: false };
  }
}

async function removeWindowsShortcuts() {
  if (process.platform !== 'win32') return { ok: false };
  const folders = await resolveWindowsSpecialFolders();
  const candidates = [
    path.join(folders.desktop, 'WatchTogether.lnk'),
    path.join(folders.programs, 'WatchTogether.lnk'),
    path.join(folders.programs, 'WatchTogether', 'WatchTogether.lnk'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore
    }
  }
  return { ok: true };
}

module.exports = {
  getDefaultInstallDir,
  getAppDataUserDir,
  getSystemIntegrationStatus,
  createWindowsShortcuts,
  removeWindowsShortcuts,
  registerWindowsUninstaller,
  installAppBundle,
  tryTriggerWindowsTaskbarPin,
};
