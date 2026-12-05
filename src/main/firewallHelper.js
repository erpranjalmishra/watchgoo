const { execFile } = require('child_process');
const path = require('path');

function runPowerShell(script, timeoutMs = 12000) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, stdout: '', stderr: 'Not Windows' });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: (stdout || '').trim(),
          stderr: (stderr || '').trim(),
        });
      }
    );
  });
}

async function getFirewallStatus(port) {
  if (process.platform !== 'win32') {
    return { supported: false, ruleExists: true, profileCategory: 'Unknown' };
  }

  const script = `
    $rules = Get-NetFirewallRule -DisplayName 'WatchTogether*' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty DisplayName
    $profile = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty NetworkCategory
    [PSCustomObject]@{
      ruleExists = [bool]$rules
      profileCategory = if ($profile) { [string]$profile } else { 'Unknown' }
    } | ConvertTo-Json -Compress
  `;
  const res = await runPowerShell(script);
  if (!res.ok || !res.stdout) {
    return { supported: true, ruleExists: false, profileCategory: 'Unknown', port };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    return {
      supported: true,
      ruleExists: Boolean(parsed.ruleExists),
      profileCategory: parsed.profileCategory || 'Unknown',
      port,
    };
  } catch {
    return { supported: true, ruleExists: false, profileCategory: 'Unknown', port };
  }
}

async function ensureFirewallRule(port) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Firewall helper is only available on Windows.' };
  }

  const exePath = process.execPath;
  const safeExe = path.normalize(exePath).replace(/'/g, "''");
  const safePort = Number(port) || 48900;

  const elevatedCommands = [
    `Remove-NetFirewallRule -DisplayName 'WatchTogether TCP' -ErrorAction SilentlyContinue`,
    `Remove-NetFirewallRule -DisplayName 'WatchTogether UDP Discovery' -ErrorAction SilentlyContinue`,
    `New-NetFirewallRule -DisplayName 'WatchTogether TCP' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${safePort} -Program '${safeExe}' -Profile Any | Out-Null`,
    `New-NetFirewallRule -DisplayName 'WatchTogether UDP Discovery' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 48905 -Profile Any | Out-Null`,
  ].join('; ');

  const wrapper = `Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command',"${elevatedCommands.replace(/"/g, '\\"')}"`;
  const res = await runPowerShell(wrapper, 30000);
  if (!res.ok) {
    return { ok: false, error: res.stderr || 'Elevation canceled or failed.' };
  }
  const status = await getFirewallStatus(safePort);
  return { ok: status.ruleExists, status };
}

module.exports = {
  getFirewallStatus,
  ensureFirewallRule,
};
