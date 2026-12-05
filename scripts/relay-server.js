/**
 * Standalone multi-room WatchTogether relay & signaling server.
 * Run with: node scripts/relay-server.js
 * Deployable on any Node.js host (VPS, Railway, Render, Fly.io, etc.)
 * so friends across the internet can connect by Room ID without port forwarding.
 */
const { RoomServer } = require('../src/main/roomServer');

const port = Number(process.env.PORT || 48900);
const server = new RoomServer({ relayMode: true });

server
  .start({ port, host: '0.0.0.0' })
  .then(({ port: boundPort }) => {
    console.log(`WatchTogether Relay Server listening on http://0.0.0.0:${boundPort}`);
    console.log(`WebSocket signaling endpoint: ws://0.0.0.0:${boundPort}/ws`);
  })
  .catch((err) => {
    console.error('Failed to start relay server:', err);
    process.exit(1);
  });
