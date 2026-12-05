const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { WebSocket } = require('ws');
const { RoomServer } = require('../src/main/roomServer');
const { shouldBlockAdRequest, shouldBlockPopupNavigation } = require('../src/main/adBlockFilter');
const { generateLocalHttpsCert } = require('../src/main/localCert');

function requestWithTls(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      urlStr,
      {
        method: opts.method || 'GET',
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('shouldBlockAdRequest blocks ad trackers while keeping YouTube playback streams intact', () => {
  assert.equal(shouldBlockAdRequest('https://googleads.g.doubleclick.net/pagead/id', 'xhr'), true);
  assert.equal(shouldBlockAdRequest('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', 'script'), true);
  assert.equal(shouldBlockAdRequest('https://www.youtube.com/api/stats/ads?ns=yt', 'xhr'), true);
  assert.equal(shouldBlockAdRequest('https://imasdk.googleapis.com/js/sdkloader/ima3.js', 'script'), true);

  assert.equal(shouldBlockAdRequest('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'mainFrame'), false);
  assert.equal(shouldBlockAdRequest('https://www.youtube.com/youtubei/v1/player', 'xhr'), false);
  assert.equal(shouldBlockAdRequest('https://accounts.google.com/pagead/id', 'script'), false);
  assert.equal(shouldBlockAdRequest('https://accounts.youtube.com/ServiceLogin', 'xhr'), false);
  assert.equal(shouldBlockAdRequest('https://rr3---sn-gwpa-qxaz.googlevideo.com/videoplayback?expire=123', 'xhr'), false);
  assert.equal(shouldBlockAdRequest('https://static.onclickads.net/pop.js', 'script'), true);
});

test('shouldBlockPopupNavigation blocks streaming popunders while keeping same-site links and auth popups', () => {
  assert.equal(shouldBlockPopupNavigation('https://multimovies.example/movie/1', 'https://adsterra.com/pop', true), true);
  assert.equal(shouldBlockPopupNavigation('https://multimovies.example/movie/1', 'https://random-redirect.xyz/ad', true), true);
  assert.equal(shouldBlockPopupNavigation('https://multimovies.example/movie/1', 'https://multimovies.example/movie/2', true), false);
  assert.equal(shouldBlockPopupNavigation('https://www.youtube.com/watch?v=1', 'https://accounts.google.com/ServiceLogin', true), false);
  assert.equal(shouldBlockPopupNavigation('https://multimovies.example/movie/1', 'https://other.com/tab', false), false);
});

test('generateLocalHttpsCert produces valid ECDSA PEM pair with IP SANs', () => {
  const pair = generateLocalHttpsCert({ ips: ['192.168.1.55', '127.0.0.1'] });
  assert.match(pair.key, /-----BEGIN PRIVATE KEY-----/);
  assert.match(pair.cert, /-----BEGIN CERTIFICATE-----/);
  assert.ok(pair.ips.includes('192.168.1.55'));
  assert.ok(pair.ips.includes('127.0.0.1'));
});

test('RoomServer serves both HTTP+WS and HTTPS+WSS simultaneously on the same port', async () => {
  const server = new RoomServer();
  const started = await server.start({ port: 0, host: '127.0.0.1', roomName: 'DualTLS', hostName: 'Host' });
  assert.equal(started.httpsReady, true);

  try {
    const httpHealth = await requestWithTls(`http://127.0.0.1:${started.port}/api/health`);
    assert.equal(httpHealth.status, 200);
    assert.equal(JSON.parse(httpHealth.body).httpsReady, true);

    const httpsHealth = await requestWithTls(`https://127.0.0.1:${started.port}/api/health`);
    assert.equal(httpsHealth.status, 200);
    assert.equal(JSON.parse(httpsHealth.body).httpsReady, true);

    const httpsPage = await requestWithTls(`https://127.0.0.1:${started.port}/?room=${started.room.roomId}`);
    assert.equal(httpsPage.status, 200);
    assert.match(httpsPage.body, /WatchTogether/);

    // Verify wss:// WebSocket handshake succeeds over the exact same port!
    const ws = new WebSocket(`wss://127.0.0.1:${started.port}/ws?room=${started.room.roomId}`, {
      rejectUnauthorized: false,
    });
    const welcome = await new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'join', name: 'TlsGuest', clientType: 'web' }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'welcome') resolve(msg);
      });
    });
    assert.equal(welcome.room.roomId, started.room.roomId);
    ws.close();
  } finally {
    await server.stop();
  }
});
