/**
 * Shared JSON handshake protocol framing between `bridge` and ESP32-C3 controllers.
 *
 * State machine (executed ONCE per connection; zero per-packet crypto afterwards):
 *   1. ESP32-C3 -> Bridge: { "type": "auth_hello", "v": 1, "device_serial": "...", "fw": "0.1.0" }
 *   2. Bridge -> ESP32-C3: { "type": "auth_challenge", "v": 1, "challenge_id": "...", "nonce": "<64-hex>", "alg": "hmac-sha256-v1", "ttl_ms": 5000 }
 *   3. ESP32-C3 -> Bridge: { "type": "auth_response", "v": 1, "challenge_id": "...", "device_serial": "...", "fw": "0.1.0", "hmac": "<64-hex>" }
 *   4. Bridge -> ESP32-C3: { "type": "auth_ok", "v": 1, "session_id": "...", "status": "authenticated" }
 *                      or: { "type": "auth_error", "v": 1, "code": "...", "message": "..." }
 *   5. ESP32-C3 -> Bridge: raw telemetry stream ({"yaw":...,"pitch":...,"spray":true} or {"x":...,"y":...})
 */

export const AUTH_PROTOCOL_VERSION = 1;

export const AUTH_MSG = Object.freeze({
  HELLO: 'auth_hello',
  CHALLENGE: 'auth_challenge',
  RESPONSE: 'auth_response',
  OK: 'auth_ok',
  ERROR: 'auth_error',
});

/**
 * Cheap prefix check before invoking JSON.parse so telemetry packets in MVP mode
 * skip full parsing when they do not start with an auth message marker.
 */
export function looksLikeAuthFrame(text) {
  return typeof text === 'string' && text.includes('"auth_');
}

export function tryParseAuthFrame(text) {
  if (!looksLikeAuthFrame(text)) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      return null;
    }
    if (!parsed.type.startsWith('auth_')) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function buildChallengeFrame(challenge) {
  return JSON.stringify({
    type: AUTH_MSG.CHALLENGE,
    v: AUTH_PROTOCOL_VERSION,
    challenge_id: challenge.challengeId,
    nonce: challenge.nonceHex,
    alg: challenge.alg,
    ttl_ms: Math.max(0, challenge.expiresAtMs - challenge.issuedAtMs),
  });
}

export function buildAuthOkFrame(result) {
  return JSON.stringify({
    type: AUTH_MSG.OK,
    v: AUTH_PROTOCOL_VERSION,
    session_id: result.session?.sessionId || '',
    status: result.status,
  });
}

export function buildAuthErrorFrame(code, message) {
  return JSON.stringify({
    type: AUTH_MSG.ERROR,
    v: AUTH_PROTOCOL_VERSION,
    code,
    message,
  });
}
