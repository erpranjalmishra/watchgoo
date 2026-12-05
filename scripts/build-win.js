const path = require('path');
const fs = require('fs');
const { packager } = require('@electron/packager');

async function build({ outDir: customOutDir } = {}) {
  const rootDir = path.resolve(__dirname, '..');
  const outDir = customOutDir || path.join(rootDir, 'dist');
  const iconPath = path.join(rootDir, 'assets', 'icon.ico');

  fs.mkdirSync(outDir, { recursive: true });
  const targetAppDir = path.join(outDir, 'WatchTogether-win32-x64');
  if (fs.existsSync(targetAppDir)) {
    fs.rmSync(targetAppDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 400 });
  }

  console.log('Packaging WatchTogether for Windows x64...');
  const appPaths = await packager({
    dir: rootDir,
    out: outDir,
    name: 'WatchTogether',
    platform: 'win32',
    arch: 'x64',
    overwrite: true,
    asar: false,
    prune: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    appVersion: '1.0.0',
    win32metadata: {
      CompanyName: 'WatchTogether',
      FileDescription: 'WatchTogether — Co-Browser, Local Movie Cinema, Video Call & Chat',
      ProductName: 'WatchTogether',
      OriginalFilename: 'WatchTogether.exe',
    },
    ignore: [
      /^\/dist($|\/)/,
      /^\/tests($|\/)/,
      /^\/scripts($|\/)/,
      /^\/android($|\/)/,
      /^\/\.git($|\/)/,
      /^\/node_modules\/(@electron|@electron-internal|@img|sharp|png-to-ico|electron)($|\/)/,
    ],
  });

  console.log('Packaged successfully at:', appPaths.join(', '));
  return appPaths;
}

if (require.main === module) {
  build().catch((err) => {
    console.error('Build failed:', err);
    process.exit(1);
  });
}

module.exports = { build };
