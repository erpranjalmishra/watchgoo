const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function runProcess(cmd, args, cwd, env = process.env) {
  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(cmd);
    const spawnCmd = isWinBatch ? (process.env.ComSpec || 'cmd.exe') : cmd;
    const spawnArgs = isWinBatch ? ['/d', '/c', cmd, ...args] : args;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(cmd)} exited with code ${code}`));
    });
  });
}

function findFirstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function buildAndroidArtifacts({ buildType = 'release', buildApk = true, buildBundle = false } = {}) {
  const rootDir = path.resolve(__dirname, '..');
  const androidDir = path.join(rootDir, 'android');
  const distDir = path.join(rootDir, 'dist');
  const localApp = process.env.LOCALAPPDATA || '';

  const javaHome = findFirstExisting([
    process.env.JAVA_HOME,
    path.join(localApp, 'AndroidBuild', 'jdk21'),
    path.join(localApp, 'Programs', 'Android Studio', 'jbr'),
  ]);
  if (!javaHome) {
    throw new Error('JDK 17/21 not found. Set JAVA_HOME or install Temurin 21.');
  }

  const androidSdk = findFirstExisting([
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(localApp, 'Android', 'Sdk'),
  ]);
  if (!androidSdk) {
    throw new Error('Android SDK not found. Set ANDROID_HOME or install Android SDK in %LOCALAPPDATA%\\Android\\Sdk.');
  }

  const gradleCmd = findFirstExisting([
    path.join(androidDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'),
    path.join(localApp, 'AndroidBuild', 'gradle-8.13', 'bin', process.platform === 'win32' ? 'gradle.bat' : 'gradle'),
  ]);
  if (!gradleCmd) {
    throw new Error('Gradle executable not found.');
  }

  // Write local.properties so Android Studio & CLI share exact SDK path
  const escapedSdk = androidSdk.replace(/\\/g, '\\\\');
  fs.writeFileSync(path.join(androidDir, 'local.properties'), `sdk.dir=${escapedSdk}\n`, 'utf8');

  // Sync WatchTogether web companion & shared modules into Android APK assets so Android hosting serves identical UI
  const assetsWebDir = path.join(androidDir, 'app', 'src', 'main', 'assets', 'web');
  const assetsSharedDir = path.join(androidDir, 'app', 'src', 'main', 'assets', 'shared');
  fs.rmSync(assetsWebDir, { recursive: true, force: true });
  fs.rmSync(assetsSharedDir, { recursive: true, force: true });
  fs.mkdirSync(assetsWebDir, { recursive: true });
  fs.mkdirSync(assetsSharedDir, { recursive: true });
  fs.cpSync(path.join(rootDir, 'src', 'web'), assetsWebDir, { recursive: true });
  fs.cpSync(path.join(rootDir, 'src', 'shared'), assetsSharedDir, { recursive: true });

  // Ensure release signing keystore exists if building signed release APK
  const keystorePath = path.join(androidDir, 'watchtogether-release.jks');
  if (buildType === 'release' && !fs.existsSync(keystorePath)) {
    const keytoolExe = path.join(javaHome, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool');
    console.log('Generating WatchTogether Android signing keystore...');
    await runProcess(keytoolExe, [
      '-genkeypair',
      '-v',
      '-keystore', keystorePath,
      '-storepass', process.env.WT_KEYSTORE_PASS || 'watchtogether123',
      '-alias', process.env.WT_KEY_ALIAS || 'watchtogether',
      '-keypass', process.env.WT_KEY_PASS || 'watchtogether123',
      '-keyalg', 'RSA',
      '-keysize', '2048',
      '-validity', '10000',
      '-dname', 'CN=WatchTogether, O=Pranjal Mishra, C=IN',
    ], androidDir);
  }

  const env = {
    ...process.env,
    JAVA_HOME: javaHome,
    ANDROID_HOME: androidSdk,
    ANDROID_SDK_ROOT: androidSdk,
    JAVA_TOOL_OPTIONS: '-Djavax.net.ssl.trustStoreType=Windows-ROOT',
  };

  // Ensure wrapper files exist if using installed gradle
  const gradleBin = path.join(localApp, 'AndroidBuild', 'gradle-8.13', 'bin', process.platform === 'win32' ? 'gradle.bat' : 'gradle');
  if (!fs.existsSync(path.join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.jar')) && fs.existsSync(gradleBin)) {
    console.log('Generating Gradle wrapper in android/...');
    await runProcess(gradleBin, ['wrapper', '--gradle-version', '8.13'], androidDir, env);
  }

  const gradleTasks = [];
  if (buildApk) gradleTasks.push(buildType === 'debug' ? 'assembleDebug' : 'assembleRelease');
  if (buildBundle) gradleTasks.push(buildType === 'debug' ? 'bundleDebug' : 'bundleRelease');
  if (gradleTasks.length === 0) gradleTasks.push('assembleRelease');

  console.log(`Building WatchTogether Android (${gradleTasks.join(', ')})...`);
  await runProcess(gradleCmd, [...gradleTasks, '--no-daemon'], androidDir, env);

  fs.mkdirSync(distDir, { recursive: true });
  let distApk = null;
  let distAab = null;

  if (buildApk) {
    const apkDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', buildType);
    const apkFiles = fs.existsSync(apkDir)
      ? fs.readdirSync(apkDir).filter((f) => f.toLowerCase().endsWith('.apk'))
      : [];
    if (apkFiles.length === 0) {
      throw new Error(`No APK output found in ${apkDir}`);
    }
    const builtApk = path.join(apkDir, apkFiles[0]);
    distApk = path.join(distDir, buildType === 'debug' ? 'WatchTogether-Android-debug.apk' : 'WatchTogether-Android.apk');
    fs.copyFileSync(builtApk, distApk);
    const sizeMb = (fs.statSync(distApk).size / (1024 * 1024)).toFixed(2);
    console.log(`Built Android APK: ${distApk} (${sizeMb} MB)`);
  }

  if (buildBundle) {
    const aabDir = path.join(androidDir, 'app', 'build', 'outputs', 'bundle', buildType);
    const aabFiles = fs.existsSync(aabDir)
      ? fs.readdirSync(aabDir).filter((f) => f.toLowerCase().endsWith('.aab'))
      : [];
    if (aabFiles.length === 0) {
      throw new Error(`No AAB output found in ${aabDir}`);
    }
    const builtAab = path.join(aabDir, aabFiles[0]);
    distAab = path.join(distDir, buildType === 'debug' ? 'WatchTogether-Android-debug.aab' : 'WatchTogether-Android.aab');
    fs.copyFileSync(builtAab, distAab);
    const sizeMb = (fs.statSync(distAab).size / (1024 * 1024)).toFixed(2);
    console.log(`Built Android App Bundle (Play Console): ${distAab} (${sizeMb} MB)`);
  }

  const mappingFile = path.join(androidDir, 'app', 'build', 'outputs', 'mapping', buildType, 'mapping.txt');
  if (fs.existsSync(mappingFile)) {
    const distMapping = path.join(distDir, 'WatchTogether-mapping.txt');
    fs.copyFileSync(mappingFile, distMapping);
    console.log(`Exported R8 deobfuscation mapping: ${distMapping}`);
  }

  return buildApk && !buildBundle ? distApk : { apk: distApk, aab: distAab };
}

async function buildAndroidApk({ buildType = 'release' } = {}) {
  return buildAndroidArtifacts({ buildType, buildApk: true, buildBundle: false });
}

if (require.main === module) {
  const buildType = process.argv.includes('--debug') ? 'debug' : 'release';
  const wantsBundleOnly = process.argv.includes('--aab') || process.argv.includes('--bundle');
  const wantsAll = process.argv.includes('--all');
  const buildApk = wantsAll || !wantsBundleOnly;
  const buildBundle = wantsAll || wantsBundleOnly;
  buildAndroidArtifacts({ buildType, buildApk, buildBundle }).catch((err) => {
    console.error('Android build failed:', err);
    process.exit(1);
  });
}

module.exports = { buildAndroidApk, buildAndroidArtifacts };
