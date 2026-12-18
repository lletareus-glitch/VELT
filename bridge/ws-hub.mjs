import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  AUTH_MSG,
  buildAuthErrorFrame,
  buildAuthOkFrame,
  buildChallengeFrame,
  tryParseAuthFrame,
} from './auth-protocol.mjs';

const currentFile =
  typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);
const req = typeof require === 'function' ? require : createRequire(currentFile);

// Default to 127.0.0.1 for safety; set HOST=0.0.0.0 explicitly for Wi-Fi ESP32 controllers on LAN
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8765);
const REQUIRE_DEVICE_AUTH = process.env.VELT_REQUIRE_DEVICE_AUTH === '1';
const MAX_AUTH_FAILURES = 3;
const MAX_HELLOS_PER_SOCKET = 6;
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_CLIENT_BUFFER_BYTES = 256 * 1024;

function loadDeviceAuthenticator() {
  const candidates = [
    process.env.VELT_GUARD_PATH,
    path.join(currentDir, 'velt_guard.cjs'),
    path.resolve(currentDir, '..', 'dist-electron', 'velt_guard.cjs'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const { createVeltGuard } = req(candidate);
      const guard = createVeltGuard({
        mode: REQUIRE_DEVICE_AUTH ? 'strict' : 'mvp',
        allowUnregisteredDevicesInMvp: !REQUIRE_DEVICE_AUTH,
      });

      // Optional dev provisioning map: VELT_DEV_DEVICES='{"VLT-C3-DEV-001":"<64-hex>"}'
      if (process.env.VELT_DEV_DEVICES && guard.devices.registerDevSecret) {
        try {
          const map = JSON.parse(process.env.VELT_DEV_DEVICES);
          for (const [serial, secretHex] of Object.entries(map)) {
            if (typeof secretHex === 'string') {
              guard.devices.registerDevSecret(serial, secretHex);
            }
          }
        } catch (err) {
          console.warn('[VELT WS Hub] Invalid VELT_DEV_DEVICES JSON:', err.message);
        }
      }

      return guard.devices;
    } catch (err) {
      console.warn(`[VELT WS Hub] Could not load velt_guard from ${candidate}:`, err.message);
    }
  }
  return null;
}

function safeSend(ws, payload, isBinary = false) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_CLIENT_BUFFER_BYTES) return;
  try {
    ws.send(payload, { binary: isBinary }, (err) => {
      if (err) {
        console.warn('[VELT WS Hub] Send error:', err.message);
      }
    });
  } catch (err) {
    console.warn('[VELT WS Hub] Send exception:', err.message);
  }
}

const authenticator = loadDeviceAuthenticator();

if (REQUIRE_DEVICE_AUTH && !authenticator) {
  console.error(
    '[VELT WS Hub] VELT_REQUIRE_DEVICE_AUTH=1 but velt_guard.cjs is missing. Run `npm run build:guard`.'
  );
  process.exit(1);
}

const wss = new WebSocketServer({
  host: HOST,
  port: PORT,
  maxPayload: MAX_PAYLOAD_BYTES,
});

wss.on('error', (err) => {
  console.error(`[VELT WS Hub] Server error on ws://${HOST}:${PORT}:`, err.message);
  process.exitCode = 1;
});

wss.on('listening', () => {
  console.log(`[VELT WS Hub] Listening on ws://${HOST}:${PORT}`);
  console.log(
    `[VELT WS Hub] Device handshake: ${
      REQUIRE_DEVICE_AUTH ? 'STRICT (required before streaming)' : 'MVP (optional, auto-handles auth_hello)'
    }`
  );
  console.log('[VELT WS Hub] Waiting for VELT app and ESP32 / controller senders...');
});

const clientStates = new WeakMap();
let packetCount = 0;

function relayRaw(sender, data, isBinary) {
  packetCount++;
  for (const client of wss.clients) {
    if (client !== sender && client.readyState === WebSocket.OPEN) {
      safeSend(client, data, isBinary);
    }
  }
}

function recordAuthFailure(ws, state, code, message) {
  state.authFailures++;
  safeSend(ws, buildAuthErrorFrame(code, message));
  console.warn(`[Auth] Rejected controller frame: ${code} (${message})`);
  if (state.authFailures >= MAX_AUTH_FAILURES) {
    try {
      ws.close(4003, 'Authentication failed');
    } catch {
      ws.terminate();
    }
  }
}

function handleAuthMessage(ws, state, frame) {
  if (!authenticator) {
    safeSend(ws, buildAuthErrorFrame('guard_unavailable', 'Authenticator not loaded'));
    return;
  }

  if (frame.type === AUTH_MSG.HELLO) {
    state.helloCount++;
    if (state.helloCount > MAX_HELLOS_PER_SOCKET) {
      recordAuthFailure(ws, state, 'rate_limited', 'Too many auth_hello requests');
      return;
    }
    const serial = typeof frame.device_serial === 'string' ? frame.device_serial.trim() : '';
    if (!serial) {
      recordAuthFailure(ws, state, 'protocol_error', 'Missing device_serial in auth_hello');
      return;
    }
    const challenge = authenticator.createChallenge(serial);
    safeSend(ws, buildChallengeFrame(challenge));
    return;
  }

  if (frame.type === AUTH_MSG.RESPONSE) {
    const result = authenticator.verifyResponse({
      challengeId: typeof frame.challenge_id === 'string' ? frame.challenge_id : '',
      deviceSerial: typeof frame.device_serial === 'string' ? frame.device_serial : '',
      firmwareVersion: typeof frame.fw === 'string' ? frame.fw : '0.0.0',
      hmacHex: typeof frame.hmac === 'string' ? frame.hmac : '',
    });

    if (result.ok) {
      state.authenticated = true;
      state.streamingFastPath = true;
      state.deviceSerial = result.session?.deviceSerial || null;
      safeSend(ws, buildAuthOkFrame(result));
      console.log(`[Auth] Authenticated controller ${state.deviceSerial} (${result.status})`);
      return;
    }

    recordAuthFailure(ws, state, result.status, result.reason || 'Authentication failed');
    return;
  }

  recordAuthFailure(ws, state, 'protocol_error', `Unexpected auth message type: ${frame.type}`);
}

wss.on('connection', (ws, reqInfo) => {
  const remote = reqInfo.socket.remoteAddress || 'unknown';
  const state = {
    authenticated: false,
    streamingFastPath: false,
    authFailures: 0,
    helloCount: 0,
    isAlive: true,
    deviceSerial: null,
  };
  clientStates.set(ws, state);

  ws.on('pong', () => {
    state.isAlive = true;
  });

  console.log(`[+] Client connected (${remote}). Total clients: ${wss.clients.size}`);

  ws.on('message', (data, isBinary) => {
    // Hot path: authenticated controller streams raw telemetry with zero JSON parsing or crypto
    if (state.streamingFastPath) {
      relayRaw(ws, data, isBinary);
      return;
    }

    if (isBinary) {
      if (REQUIRE_DEVICE_AUTH) {
        recordAuthFailure(ws, state, 'auth_required', 'Send JSON auth_hello before binary telemetry');
        return;
      }
      state.streamingFastPath = true;
      relayRaw(ws, data, true);
      return;
    }

    const text = data.toString('utf8');
    const authFrame = text ? tryParseAuthFrame(text) : null;

    if (authFrame) {
      handleAuthMessage(ws, state, authFrame);
      return;
    }

    if (REQUIRE_DEVICE_AUTH) {
      recordAuthFailure(ws, state, 'auth_required', 'Send auth_hello before streaming telemetry');
      return;
    }

    // MVP default: promote legacy/unauthenticated sender directly to fast path
    state.streamingFastPath = true;
    relayRaw(ws, data, false);
  });

  ws.on('close', () => {
    const label = state.deviceSerial ? `${remote} / ${state.deviceSerial}` : remote;
    console.log(`[-] Client disconnected (${label}). Total clients: ${wss.clients.size}`);
  });

  ws.on('error', (err) => {
    console.warn(`[!] Socket error (${remote}):`, err.message);
  });
});

// Periodic prune, stats, and dead TCP socket heartbeat sweep
setInterval(() => {
  authenticator?.pruneExpiredChallenges();
  for (const client of wss.clients) {
    const st = clientStates.get(client);
    if (!st) continue;
    if (!st.isAlive) {
      client.terminate();
      continue;
    }
    st.isAlive = false;
    try {
      client.ping();
    } catch {
      client.terminate();
    }
  }
  if (packetCount > 0) {
    console.log(`[Stats] Relayed ${packetCount} packets in last 15s | Clients: ${wss.clients.size}`);
    packetCount = 0;
  }
}, 15000).unref();
