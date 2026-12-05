# WatchTogether Android

Native Kotlin + WebView Android app for joining WatchTogether rooms on your local Wi-Fi or over Cloudflare Tunnel links.

## Build the Signed APK (CLI)

From the `WatchTogether` root folder:

```bash
npm run build:apk
```

This generates `android/watchtogether-release.jks` if missing, configures `android/local.properties`, builds `:app:assembleRelease` via Gradle 8.13 + JDK 21, and outputs:

- `dist/WatchTogether-Android.apk` (signed APK v2, `minSdk 24` / Android 7.0+, `targetSdk 35`)

For an unsigned/debug build:

```bash
node scripts/build-apk.js --debug
```

## Build from Android Studio

1. Open the `WatchTogether/android` folder in Android Studio.
2. Let Gradle sync (`compileSdk 35`, `minSdk 24`).
3. Run on a connected Android phone or generate an APK via **Build > Build Bundle(s) / APK(s) > Build APK(s)**.

## Install on Phone

- Copy `dist/WatchTogether-Android.apk` to your phone and open it to install (allow **Install unknown apps** if prompted), or
- Connect via USB debugging and run:

```bash
adb install -r dist/WatchTogether-Android.apk
```
