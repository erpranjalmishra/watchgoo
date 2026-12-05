# WatchTogether — Desktop Movie Night, Co-Browser, Video Call & Chat

WatchTogether is a Windows PC desktop application built with Electron and WebRTC that lets friends watch movies together over **any website**, **local video files from your PC**, or **any shared desktop/app window**, all alongside a **live video call** and **feature-rich chat**.

## Quick Launch

- **Standalone Windows App:** Open [`dist/WatchTogether-win32-x64/WatchTogether.exe`](dist/WatchTogether-win32-x64/WatchTogether.exe)
- **Development Mode:** Run `npm start`

## Key Features

### 1. Watch Any Website Together (Built-in Co-Browser)
- Embedded Chromium co-browser (`<webview>` with persistent login session) — opens YouTube, Twitch, Vimeo, Tubi, Pluto TV, Plex, Netflix, Crunchyroll, or any custom URL without iframe blocking.
- **Two ways to watch together:**
  - **Sync Mode:** Synchronizes URL navigation, Play, Pause, Seek timestamps, and Playback Speed across everyone's built-in browser (including `<video>` elements inside nested iframes).
  - **Stream Tab Live (WebRTC):** Click **Stream Tab Live** to broadcast only the browser tab's video and audio over WebRTC so friends can watch without needing logins or subscriptions on that site.

### 2. Share Any Movie / Video File from Desktop
- Pick or drag-and-drop **MP4, MKV, WebM, MOV, M4V, AVI, OGV, or TS** files directly onto the theater stage.
- Automatic detection and conversion of matching **`.srt`** and **`.vtt`** subtitle files.
- **Two delivery modes:**
  - **Direct HTTP Range Stream:** Full original quality with instant seeking over LAN, Tailscale/ZeroTier, or tunnel links.
  - **WebRTC Live Stream:** Captures and streams the movie directly over WebRTC peer-to-peer so remote friends can watch without router port forwarding.

### 3. Share Desktop Screen or App Window (VLC, Chrome, Edge, etc.)
- Visual **Screen & Window Picker** with thumbnails and Windows **System Audio loopback** capture so friends hear movies played in external browsers or desktop media players (VLC, PotPlayer, MPC-HC).

### 4. Live Video & Voice Call
- Multi-peer WebRTC camera & microphone call strip (`Theater`, `Call Grid`, and `Cinema Fullscreen` layouts).
- Live speaking ring indicators, device selection (camera, mic, speakers), independent Movie vs. Call Voice volume sliders, and **Auto-Ducking** (automatically lowers movie audio while friends speak).

### 5. Rich Chat & Live Reactions
- Real-time chat with **Floating Live Emoji Reactions** (`😂 😍 😱 😭 🔥 👏 🍿 ❤️`), emoji picker, **Quote-Reply**, clickable **Movie Timestamp Tags**, **Spoiler Blur** (`👁️ Spoiler`, click to reveal), typing indicators, and **Image/Screenshot Paste (`Ctrl+V`) & Upload**.

### 6. Long-Distance Internet Link Sharing & Connection Options
- **1-Click Internet Link (`🌍 Internet Link`):** Click **Create Shareable Internet Link** in the Lobby (or **🌍 Internet Link** in the Theater top bar) to generate a live `https://...trycloudflare.com/?room=...` link with zero router port forwarding. WatchTogether automatically sets up Cloudflare Quick Tunnel (`cloudflared`) on first use, copies the link to your clipboard, and updates the QR code. Your friend can open the link in **any web browser** or paste it into **Join Room** in WatchTogether Desktop.
- **Zero-Server Direct P2P (`⚡ Direct P2P`):** Swap a quick `WT1:...` invite/answer code over WhatsApp or Discord for direct 1-on-1 WebRTC connections.
- **Local Wi-Fi / Tailscale / ZeroTier:** Active LAN rooms appear automatically in **Nearby Rooms**; Tailscale/ZeroTier IPs are detected automatically for encrypted direct streaming.
- **Standalone Multi-Room Relay (`npm run relay`):** Host `scripts/relay-server.js` on any Node.js cloud server for permanent custom rooms.

## Scripts

- `npm start` — Launch WatchTogether desktop app
- `npm test` — Run automated unit & integration tests
- `npm run build:win` — Package `dist/WatchTogether-win32-x64/WatchTogether.exe`
- `npm run relay` — Run standalone multi-room signaling/relay server
