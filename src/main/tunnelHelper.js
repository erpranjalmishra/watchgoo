const { spawn, execFile } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const https = require('https');
const path = require('path');

const CLOUDFLARED_DOWNLOAD_URLS = {
  win32_x64: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
  win32_ia32: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-386.exe',
  darwin_arm64: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64.tgz',
  darwin_x64: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-amd64.tgz',
  linux_x64: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
};

function findOnPath() {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    execFile(cmd, ['cloudflared'], { windowsHide: true }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null);
        return;
      }
      const firstLine = stdout.split(/\r?\n/)[0].trim();
      resolve(firstLine || null);
    });
  });
}

function downloadFileWithRedirects(url, destPath, onProgress, maxRedirects = 6) {
  return new Promise((resolve, reject) => {
    const doRequest = (currentUrl, redirectsLeft) => {
      const req = https.get(
        currentUrl,
        {
          headers: { 'User-Agent': 'WatchTogether-Desktop/1.0' },
          timeout: 30000,
        },
        (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              reject(new Error('Too many redirects while downloading cloudflared.'));
              return;
            }
            const nextUrl = new URL(res.headers.location, currentUrl).toString();
            doRequest(nextUrl, redirectsLeft - 1);
            return;
          }

          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`Download failed with HTTP ${res.statusCode}`));
            return;
          }

          const totalBytes = Number(res.headers['content-length']) || 0;
          let receivedBytes = 0;
          const tmpPath = `${destPath}.tmp`;
          const out = fs.createWriteStream(tmpPath);

          res.on('data', (chunk) => {
            receivedBytes += chunk.length;
            if (onProgress) {
              onProgress({
                stage: 'downloading',
                receivedBytes,
                totalBytes,
                percent: totalBytes ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : null,
              });
            }
          });

          out.on('finish', () => {
            out.close(() => {
              try {
                // Basic sanity check on downloaded Windows PE binary
                if (process.platform === 'win32') {
                  const fd = fs.openSync(tmpPath, 'r');
                  const header = Buffer.alloc(2);
                  fs.readSync(fd, header, 0, 2, 0);
                  fs.closeSync(fd);
                  if (header.toString('ascii') !== 'MZ') {
                    fs.unlinkSync(tmpPath);
                    reject(new Error('Downloaded file is not a valid Windows executable.'));
                    return;
                  }
                }
                fs.renameSync(tmpPath, destPath);
                if (process.platform !== 'win32') {
                  fs.chmodSync(destPath, 0o755);
                }
                resolve(destPath);
              } catch (err) {
                reject(err);
              }
            });
          });

          out.on('error', (err) => {
            try {
              fs.unlinkSync(tmpPath);
            } catch {
              // ignore
            }
            reject(err);
          });

          res.on('error', (err) => {
            out.destroy();
            reject(err);
          });

          res.pipe(out);
        }
      );

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('Download timed out.'));
      });
    };

    doRequest(url, maxRedirects);
  });
}

function probeTunnelReady(publicUrl, timeoutMs = 12000) {
  const healthUrl = `${publicUrl.replace(/\/$/, '')}/api/health`;
  const started = Date.now();

  return new Promise((resolve) => {
    const attempt = () => {
      if (Date.now() - started > timeoutMs) {
        resolve(false);
        return;
      }
      const req = https.get(healthUrl, { timeout: 3500 }, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          resolve(true);
        } else {
          setTimeout(attempt, 700);
        }
      });
      req.on('error', () => setTimeout(attempt, 700));
      req.on('timeout', () => {
        req.destroy();
        setTimeout(attempt, 700);
      });
    };
    attempt();
  });
}

function extractTryCloudflareUrl(text) {
  const match = String(text || '').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  return match ? match[0] : null;
}

class TunnelHelper extends EventEmitter {
  constructor(options = {}) {
    super();
    this.binDir = options.binDir || null;
    this.proc = null;
    this.publicUrl = null;
    this.installing = false;
  }

  setBinDir(dir) {
    this.binDir = dir;
  }

  getBundledBinaryPath() {
    if (!this.binDir) return null;
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    return path.join(this.binDir, exeName);
  }

  async resolveBinary() {
    const onPath = await findOnPath();
    if (onPath) return onPath;

    const localBin = this.getBundledBinaryPath();
    if (localBin && fs.existsSync(localBin)) {
      return localBin;
    }
    return null;
  }

  async isAvailable() {
    const bin = await this.resolveBinary();
    return Boolean(bin);
  }

  async ensureBinary() {
    const existing = await this.resolveBinary();
    if (existing) return existing;

    const key = `${process.platform}_${process.arch}`;
    const downloadUrl = CLOUDFLARED_DOWNLOAD_URLS[key];
    const dest = this.getBundledBinaryPath();
    if (!downloadUrl || !dest) {
      throw new Error(`Automatic cloudflared download is not supported for ${key}. Please install cloudflared manually.`);
    }

    if (this.installing) {
      throw new Error('Tunnel helper download already in progress.');
    }

    this.installing = true;
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      this.emit('progress', { stage: 'downloading', message: 'Downloading Cloudflare Quick Tunnel helper...', percent: 0 });
      await downloadFileWithRedirects(downloadUrl, dest, (prog) => {
        const mb = (prog.receivedBytes / (1024 * 1024)).toFixed(1);
        const totalMb = prog.totalBytes ? ` / ${(prog.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ' MB';
        this.emit('progress', {
          stage: 'downloading',
          percent: prog.percent,
          message: `Downloading secure tunnel helper (${mb}${totalMb})...`,
        });
      });
      this.emit('progress', { stage: 'downloaded', percent: 100, message: 'Tunnel helper installed!' });
      return dest;
    } finally {
      this.installing = false;
    }
  }

  async start(localPort, { autoInstall = true } = {}) {
    await this.stop();

    let bin;
    try {
      bin = autoInstall ? await this.ensureBinary() : await this.resolveBinary();
    } catch (err) {
      return { ok: false, error: err.message };
    }

    if (!bin) {
      return {
        ok: false,
        error: 'cloudflared is not installed.',
      };
    }

    this.emit('progress', { stage: 'connecting', message: 'Connecting secure Cloudflare Internet Tunnel...' });

    return new Promise((resolve) => {
      const proc = spawn(
        bin,
        ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${localPort}`],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      this.proc = proc;
      let resolved = false;
      let capturedUrl = null;
      let registered = false;

      const finishSuccess = async (url) => {
        if (resolved) return;
        this.emit('progress', { stage: 'verifying', message: 'Verifying public internet link...' });
        await probeTunnelReady(url, 10000);
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        this.publicUrl = url;
        this.emit('url', this.publicUrl);
        this.emit('progress', { stage: 'ready', message: 'Internet link live!' });
        resolve({ ok: true, url: this.publicUrl });
      };

      const timeout = setTimeout(() => {
        if (!resolved) {
          if (capturedUrl) {
            finishSuccess(capturedUrl);
            return;
          }
          resolved = true;
          resolve({ ok: false, error: 'Timed out waiting for Cloudflare Quick Tunnel URL.' });
        }
      }, 28000);

      const handleOutput = (chunk) => {
        const text = chunk.toString('utf8');
        const found = extractTryCloudflareUrl(text);
        if (found) {
          capturedUrl = found;
        }
        if (/Registered tunnel connection/i.test(text)) {
          registered = true;
        }
        if (capturedUrl && registered && !resolved) {
          finishSuccess(capturedUrl);
        }
      };

      proc.stdout.on('data', handleOutput);
      proc.stderr.on('data', handleOutput);

      proc.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          resolve({ ok: false, error: err.message });
        }
      });

      proc.on('exit', (code) => {
        this.proc = null;
        this.publicUrl = null;
        this.emit('stopped', code);
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          resolve({ ok: false, error: `Tunnel exited with code ${code}` });
        }
      });
    });
  }

  async stop() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.publicUrl = null;
  }
}

module.exports = {
  TunnelHelper,
  findOnPath,
  extractTryCloudflareUrl,
  probeTunnelReady,
};
