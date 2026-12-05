const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { build: buildPackagedApp } = require('./build-win');

const MAGIC_FOOTER = Buffer.from('WTSETUP1', 'ascii');

function runProcess(exe, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(exe)} exited with code ${code}`));
    });
  });
}

function getBootstrapperSource() {
  return `
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace WatchTogetherSetup {
  internal sealed class OffsetSubStream : Stream {
    private readonly Stream _inner;
    private readonly long _offset;
    private readonly long _length;
    private long _position;

    public OffsetSubStream(Stream inner, long offset, long length) {
      _inner = inner;
      _offset = offset;
      _length = length;
      _position = 0;
    }

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return _length; } }

    public override long Position {
      get { return _position; }
      set { Seek(value, SeekOrigin.Begin); }
    }

    public override int Read(byte[] buffer, int offset, int count) {
      if (_position >= _length) return 0;
      long remaining = _length - _position;
      if (count > remaining) count = (int)remaining;
      _inner.Position = _offset + _position;
      int read = _inner.Read(buffer, offset, count);
      _position += read;
      return read;
    }

    public override long Seek(long offset, SeekOrigin origin) {
      long target = _position;
      if (origin == SeekOrigin.Begin) target = offset;
      else if (origin == SeekOrigin.Current) target = _position + offset;
      else if (origin == SeekOrigin.End) target = _length + offset;
      if (target < 0) target = 0;
      if (target > _length) target = _length;
      _position = target;
      return _position;
    }

    public override void Flush() { }
    public override void SetLength(long value) { throw new NotSupportedException(); }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
  }

  internal sealed class SplashForm : Form {
    private readonly Label _titleLabel;
    private readonly Label _statusLabel;
    private int _percent = 0;
    private readonly string _tempRoot;

    public SplashForm() {
      FormBorderStyle = FormBorderStyle.None;
      StartPosition = FormStartPosition.CenterScreen;
      Width = 420;
      Height = 190;
      BackColor = Color.FromArgb(13, 16, 24);
      ForeColor = Color.FromArgb(245, 245, 247);
      DoubleBuffered = true;
      Text = "WatchTogether Setup";

      try {
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
      } catch { }

      _tempRoot = Path.Combine(
        Path.GetTempPath(),
        "WatchTogether-Setup-" + Guid.NewGuid().ToString("N").Substring(0, 8)
      );

      _titleLabel = new Label();
      _titleLabel.Text = "WatchTogether Setup";
      _titleLabel.Font = new Font("Segoe UI", 13.5f, FontStyle.Bold);
      _titleLabel.ForeColor = Color.FromArgb(245, 245, 247);
      _titleLabel.AutoSize = false;
      _titleLabel.Bounds = new Rectangle(24, 24, 372, 30);

      _statusLabel = new Label();
      _statusLabel.Text = "Preparing WatchTogether installer...";
      _statusLabel.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
      _statusLabel.ForeColor = Color.FromArgb(164, 174, 194);
      _statusLabel.AutoSize = false;
      _statusLabel.Bounds = new Rectangle(24, 60, 372, 24);

      Controls.Add(_titleLabel);
      Controls.Add(_statusLabel);
    }

    protected override void OnShown(EventArgs e) {
      base.OnShown(e);
      Thread worker = new Thread(RunExtractionAndLaunch);
      worker.IsBackground = true;
      worker.Start();
    }

    protected override void OnPaint(PaintEventArgs e) {
      base.OnPaint(e);
      Graphics g = e.Graphics;
      g.SmoothingMode = SmoothingMode.AntiAlias;

      using (Pen borderPen = new Pen(Color.FromArgb(52, 62, 86), 1.5f)) {
        g.DrawRectangle(borderPen, 1, 1, Width - 3, Height - 3);
      }

      Rectangle trackRect = new Rectangle(24, 108, Width - 48, 8);
      using (SolidBrush trackBrush = new SolidBrush(Color.FromArgb(32, 37, 50))) {
        g.FillRectangle(trackBrush, trackRect);
      }

      int fillW = (int)Math.Max(6, Math.Round((Width - 48) * (Math.Min(100, Math.Max(0, _percent)) / 100.0)));
      Rectangle fillRect = new Rectangle(24, 108, fillW, 8);
      using (LinearGradientBrush barBrush = new LinearGradientBrush(
        trackRect,
        Color.FromArgb(10, 132, 255),
        Color.FromArgb(94, 92, 230),
        LinearGradientMode.Horizontal
      )) {
        g.FillRectangle(barBrush, fillRect);
      }

      using (SolidBrush pctBrush = new SolidBrush(Color.FromArgb(148, 158, 178)))
      using (Font pctFont = new Font("Segoe UI", 8.5f, FontStyle.Regular)) {
        g.DrawString(string.Format("{0}%", _percent), pctFont, pctBrush, 24, 126);
        g.DrawString("Made with love by Pranjal Mishra", pctFont, pctBrush, 200, 126);
      }
    }

    private void UpdateProgress(int pct, string msg) {
      if (IsDisposed) return;
      try {
        BeginInvoke((MethodInvoker)delegate {
          _percent = pct;
          _statusLabel.Text = msg;
          Invalidate();
        });
      } catch { }
    }

    private void RunExtractionAndLaunch() {
      try {
        string exePath = Application.ExecutablePath;
        Directory.CreateDirectory(_tempRoot);
        string fullRoot = Path.GetFullPath(_tempRoot);
        if (!fullRoot.EndsWith(Path.DirectorySeparatorChar.ToString())) {
          fullRoot += Path.DirectorySeparatorChar;
        }

        using (FileStream fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read)) {
          if (fs.Length < 16) {
            throw new InvalidDataException("Installer payload is missing or corrupted.");
          }
          fs.Seek(-16, SeekOrigin.End);
          byte[] footer = new byte[16];
          int readFooter = fs.Read(footer, 0, 16);
          if (readFooter != 16 || Encoding.ASCII.GetString(footer, 8, 8) != "WTSETUP1") {
            throw new InvalidDataException("WatchTogether installer signature not found.");
          }
          long payloadOffset = BitConverter.ToInt64(footer, 0);
          long zipLength = (fs.Length - 16) - payloadOffset;
          if (payloadOffset <= 0 || zipLength <= 0) {
            throw new InvalidDataException("Installer archive bounds are invalid.");
          }

          using (OffsetSubStream sub = new OffsetSubStream(fs, payloadOffset, zipLength))
          using (ZipArchive archive = new ZipArchive(sub, ZipArchiveMode.Read)) {
            int total = Math.Max(1, archive.Entries.Count);
            int done = 0;
            foreach (ZipArchiveEntry entry in archive.Entries) {
              string normalizedRel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
              string destPath = Path.GetFullPath(Path.Combine(fullRoot, normalizedRel));
              if (!destPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase)) {
                throw new InvalidDataException("Unsafe entry path in installer archive.");
              }
              if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\\\")) {
                Directory.CreateDirectory(destPath);
              } else {
                Directory.CreateDirectory(Path.GetDirectoryName(destPath));
                using (Stream entryStream = entry.Open())
                using (FileStream outStream = File.Create(destPath)) {
                  entryStream.CopyTo(outStream);
                }
              }
              done++;
              if (done % 25 == 0 || done == total) {
                int pct = Math.Min(98, (int)Math.Round((done * 98.0) / total));
                UpdateProgress(pct, string.Format("Extracting setup runtime ({0}/{1})...", done, total));
              }
            }
          }
        }

        UpdateProgress(100, "Launching WatchTogether Setup...");
        string appExe = Path.Combine(_tempRoot, "WatchTogether.exe");
        if (!File.Exists(appExe)) {
          throw new FileNotFoundException("WatchTogether runtime executable was not found in extracted package.");
        }

        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = appExe;
        psi.Arguments = string.Format("--installer --source=\\"{0}\\"", _tempRoot);
        psi.WorkingDirectory = _tempRoot;
        psi.UseShellExecute = false;

        Process proc = Process.Start(psi);
        BeginInvoke((MethodInvoker)delegate { Hide(); });
        if (proc != null) {
          proc.WaitForExit();
        }
      } catch (Exception ex) {
        try {
          Invoke((MethodInvoker)delegate {
            MessageBox.Show(
              "WatchTogether installer could not start:\\n\\n" + ex.Message,
              "WatchTogether Setup Error",
              MessageBoxButtons.OK,
              MessageBoxIcon.Error
            );
          });
        } catch { }
      } finally {
        try {
          if (Directory.Exists(_tempRoot)) {
            Directory.Delete(_tempRoot, true);
          }
        } catch { }
        try {
          BeginInvoke((MethodInvoker)delegate { Application.Exit(); });
        } catch { }
      }
    }
  }

  internal static class Program {
    [STAThread]
    private static void Main() {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      Application.Run(new SplashForm());
    }
  }
}
`;
}

async function appendZipPayloadToStub(stubExePath, zipPath, finalExePath) {
  const stubBytes = fs.readFileSync(stubExePath);
  const payloadOffset = stubBytes.length;

  const outStream = fs.createWriteStream(finalExePath);
  await new Promise((resolve, reject) => {
    outStream.on('error', reject);
    outStream.write(stubBytes, (err) => {
      if (err) return reject(err);
      const readZip = fs.createReadStream(zipPath);
      readZip.on('error', reject);
      readZip.on('end', () => {
        const footer = Buffer.alloc(16);
        footer.writeBigInt64LE(BigInt(payloadOffset), 0);
        MAGIC_FOOTER.copy(footer, 8);
        outStream.end(footer, resolve);
      });
      readZip.pipe(outStream, { end: false });
    });
  });
}

async function buildInstaller({ skipPackage = false } = {}) {
  const rootDir = path.resolve(__dirname, '..');
  const distDir = path.join(rootDir, 'dist');
  const stageDir = path.join(distDir, '.installer-stage');
  const stagePackagedDir = path.join(stageDir, 'WatchTogether-win32-x64');
  const defaultPackagedDir = path.join(distDir, 'WatchTogether-win32-x64');
  const iconPath = path.join(rootDir, 'assets', 'icon.ico');
  const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

  if (process.platform !== 'win32') {
    throw new Error('Windows Setup.exe builder requires Windows.');
  }
  if (!fs.existsSync(cscPath)) {
    throw new Error(`.NET C# compiler not found at ${cscPath}`);
  }

  fs.mkdirSync(distDir, { recursive: true });

  let sourcePackagedDir = defaultPackagedDir;
  if (!skipPackage || !fs.existsSync(path.join(defaultPackagedDir, 'WatchTogether.exe'))) {
    await buildPackagedApp({ outDir: stageDir });
    sourcePackagedDir = stagePackagedDir;
  }

  const csPath = path.join(distDir, 'installer-sfx.cs');
  const stubExePath = path.join(distDir, 'WatchTogether-Setup-stub.exe');
  const payloadZipPath = path.join(distDir, 'WatchTogether-payload.zip');
  const finalSetupPath = path.join(distDir, 'WatchTogether-Setup.exe');

  try {
    console.log('Compressing WatchTogether runtime payload...');
    const safeSrc = sourcePackagedDir.replace(/'/g, "''");
    const safeZip = payloadZipPath.replace(/'/g, "''");
    await runProcess(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; if (Test-Path '${safeZip}') { Remove-Item '${safeZip}' -Force }; [System.IO.Compression.ZipFile]::CreateFromDirectory('${safeSrc}', '${safeZip}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
      ],
      rootDir
    );

    console.log('Compiling WatchTogether-Setup.exe SFX bootstrapper...');
    fs.writeFileSync(csPath, getBootstrapperSource(), 'utf8');
    const cscArgs = [
      '/nologo',
      '/target:winexe',
      '/platform:x64',
      '/optimize+',
      '/r:System.dll',
      '/r:System.Drawing.dll',
      '/r:System.Windows.Forms.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      `/out:${stubExePath}`,
    ];
    if (fs.existsSync(iconPath)) {
      cscArgs.push(`/win32icon:${iconPath}`);
    }
    cscArgs.push(csPath);
    await runProcess(cscPath, cscArgs, rootDir);

    if (fs.existsSync(finalSetupPath)) {
      fs.unlinkSync(finalSetupPath);
    }
    console.log('Embedding installer payload into WatchTogether-Setup.exe...');
    await appendZipPayloadToStub(stubExePath, payloadZipPath, finalSetupPath);

    const stat = fs.statSync(finalSetupPath);
    const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
    console.log(`Built standalone installer: ${finalSetupPath} (${sizeMb} MB)`);

    // Best-effort keep portable dist\WatchTogether-win32-x64 in sync when unlocked
    if (sourcePackagedDir === stagePackagedDir) {
      try {
        if (fs.existsSync(defaultPackagedDir)) {
          fs.rmSync(defaultPackagedDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
        }
        fs.cpSync(stagePackagedDir, defaultPackagedDir, { recursive: true });
        console.log(`Synced portable build: ${defaultPackagedDir}`);
      } catch {
        console.log('Skipped overwriting dist\\WatchTogether-win32-x64 (in use). Standalone Setup.exe is up-to-date.');
      }
    }
    return finalSetupPath;
  } finally {
    for (const tmp of [csPath, stubExePath, payloadZipPath]) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
    }
    try {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
      }
    } catch {
      // ignore stage cleanup failure
    }
  }
}

if (require.main === module) {
  const skipPackage = process.argv.includes('--skip-package');
  buildInstaller({ skipPackage }).catch((err) => {
    console.error('Installer build failed:', err);
    process.exit(1);
  });
}

module.exports = {
  buildInstaller,
  appendZipPayloadToStub,
  getBootstrapperSource,
};
