import crypto from 'node:crypto';
import { IDeviceAuthenticator } from '../interfaces';
import {
  AuthChallenge,
  DeviceAuthRequest,
  DeviceAuthResult,
  GuardMode,
  LicenseDeviceBinding,
} from '../types';

const AUTH_DOMAIN = 'VELT-AUTH-V1\n';
const CHALLENGE_TTL_MS = 5_000;
const MAX_PENDING_CHALLENGES = 128;

interface PendingChallenge {
  challenge: AuthChallenge;
  expectedSerial: string;
}

export interface MvpDeviceAuthenticatorOptions {
  mode: GuardMode;
  /**
   * When true in `mvp` mode, controllers without a registered secret pass with
   * `authenticated_mvp_bypass` so unprovisioned ESP32-C3 prototypes still work.
   */
  allowUnregisteredInMvp?: boolean;
}

/**
 * Computes the canonical HMAC-SHA256 challenge-response digest expected from ESP32-C3:
 *   HMAC-SHA256(key = secretBytes,
 *               msg = "VELT-AUTH-V1\n" + serial + "\n" + nonceHex + "\n" + fwVersion)
 */
export function computeDeviceHandshakeHmac(
  secretHex: string,
  deviceSerial: string,
  nonceHex: string,
  firmwareVersion = '0.0.0'
): string {
  const key = Buffer.from(secretHex, 'hex');
  const message = `${AUTH_DOMAIN}${deviceSerial}\n${nonceHex}\n${firmwareVersion}`;
  return crypto.createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

/**
 * MVP + reference HMAC-SHA256 challenge-response authenticator for ESP32-C3 controllers.
 *
 * Performance invariant:
 * Called strictly ONCE per controller connection during the handshake phase.
 * After returning `{ ok: true, session }`, `bridge` transitions the socket to the raw
 * streaming state and never invokes this module again for telemetry packets.
 *
 * Production migration:
 * Move `loadDeviceBindings` (AES-256-GCM unwrapping of `secretEnc`) and `verifyResponse`
 * (HMAC-SHA256 + constant-time comparison + nonce burn) into `velt_guard.node` (C++ N-API)
 * under VMProtect ULTRA so plaintext device secrets never touch the V8 JS heap.
 */
export class MvpDeviceAuthenticator implements IDeviceAuthenticator {
  private readonly mode: GuardMode;
  private readonly allowUnregisteredInMvp: boolean;
  private readonly pending = new Map<string, PendingChallenge>();
  private readonly devSecrets = new Map<string, string>();
  private readonly bindings = new Map<string, LicenseDeviceBinding>();

  constructor(options: MvpDeviceAuthenticatorOptions) {
    this.mode = options.mode;
    this.allowUnregisteredInMvp = options.allowUnregisteredInMvp ?? true;
  }

  public loadDeviceBindings(bindings: LicenseDeviceBinding[]): void {
    this.bindings.clear();
    for (const binding of bindings) {
      if (binding.serial) {
        this.bindings.set(binding.serial, binding);
      }
    }
  }

  public registerDevSecret(deviceSerial: string, secretHex: string): void {
    if (this.mode === 'strict' && !process.env.VELT_ALLOW_DEV_SECRETS) {
      return;
    }
    const cleanSerial = deviceSerial.trim();
    const cleanSecret = secretHex.trim().toLowerCase();
    if (!cleanSerial || !/^[0-9a-f]{64}$/.test(cleanSecret)) {
      throw new Error(`Invalid dev secret for ${cleanSerial || '<empty>'}: expected 64 hex chars (32 bytes)`);
    }
    this.devSecrets.set(cleanSerial, cleanSecret);
  }

  public createChallenge(deviceSerial: string): AuthChallenge {
    const nowMs = Date.now();
    this.pruneExpiredChallenges(nowMs);

    // Bound pending map against memory exhaustion from unauthenticated spam
    if (this.pending.size >= MAX_PENDING_CHALLENGES) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey) this.pending.delete(oldestKey);
    }

    const challenge: AuthChallenge = {
      challengeId: crypto.randomBytes(12).toString('base64url'),
      nonceHex: crypto.randomBytes(32).toString('hex'),
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + CHALLENGE_TTL_MS,
      alg: 'hmac-sha256-v1',
    };

    this.pending.set(challenge.challengeId, {
      challenge,
      expectedSerial: deviceSerial.trim(),
    });

    return challenge;
  }

  public verifyResponse(request: DeviceAuthRequest): DeviceAuthResult {
    const nowMs = Date.now();
    const entry = this.pending.get(request.challengeId);
    if (!entry) {
      return {
        status: 'challenge_missing',
        ok: false,
        reason: 'Challenge not found or already consumed',
      };
    }

    // Burn challenge immediately (single-use anti-replay, even on failure)
    this.pending.delete(request.challengeId);

    if (nowMs > entry.challenge.expiresAtMs) {
      return {
        status: 'challenge_expired',
        ok: false,
        reason: 'Challenge TTL expired',
      };
    }

    const serial = request.deviceSerial.trim();
    if (!serial || serial !== entry.expectedSerial) {
      return {
        status: 'protocol_error',
        ok: false,
        reason: 'Device serial does not match issued challenge',
      };
    }

    const fw = (request.firmwareVersion || '0.0.0').trim();
    const secretHex = this.resolveSecretHex(serial);

    if (!secretHex) {
      if (this.mode === 'mvp' && this.allowUnregisteredInMvp) {
        return {
          status: 'authenticated_mvp_bypass',
          ok: true,
          session: {
            sessionId: crypto.randomBytes(12).toString('base64url'),
            deviceSerial: serial,
            firmwareVersion: fw,
            authenticatedAtMs: nowMs,
          },
          reason: 'MVP bypass for unregistered dev controller',
        };
      }
      return {
        status: 'unknown_device',
        ok: false,
        reason: `Controller ${serial} is not paired with this license`,
      };
    }

    const providedHex = request.hmacHex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(providedHex)) {
      return {
        status: 'protocol_error',
        ok: false,
        reason: 'HMAC must be 64 lowercase hex characters (SHA-256)',
      };
    }

    const expectedHex = computeDeviceHandshakeHmac(
      secretHex,
      serial,
      entry.challenge.nonceHex,
      fw
    );

    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const providedBuf = Buffer.from(providedHex, 'hex');
    const valid =
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (!valid) {
      return {
        status: 'invalid_signature',
        ok: false,
        reason: 'HMAC-SHA256 verification failed',
      };
    }

    return {
      status: 'authenticated',
      ok: true,
      session: {
        sessionId: crypto.randomBytes(12).toString('base64url'),
        deviceSerial: serial,
        firmwareVersion: fw,
        authenticatedAtMs: nowMs,
      },
    };
  }

  public pruneExpiredChallenges(nowMs = Date.now()): void {
    for (const [id, entry] of this.pending) {
      if (nowMs > entry.challenge.expiresAtMs) {
        this.pending.delete(id);
      }
    }
  }

  private resolveSecretHex(serial: string): string | null {
    const devSecret = this.devSecrets.get(serial);
    if (devSecret) return devSecret;

    const binding = this.bindings.get(serial);
    if (!binding?.secretEnc) return null;

    // MVP stub: in production C++ `velt_guard.node`, `secretEnc` (AES-256-GCM envelope)
    // is unwrapped inside protected native memory without ever returning plaintext to JS.
    if (this.mode === 'mvp' && binding.secretEnc.startsWith('dev-plain:')) {
      return binding.secretEnc.slice('dev-plain:'.length);
    }

    return null;
  }
}
