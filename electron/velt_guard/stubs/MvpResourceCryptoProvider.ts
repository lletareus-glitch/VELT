import crypto from 'node:crypto';
import { IResourceCryptoProvider } from '../interfaces';
import { ResourceDecryptRequest } from '../types';

export interface MvpResourceCryptoOptions {
  /**
   * Optional 32-byte AES-256 key (64 hex chars) for local MVP testing of encrypted packs.
   * In production, content keys reside strictly inside `velt_guard.node` (C++ + VMProtect).
   */
  devKeyHex?: string;
}

/**
 * Architectural hook for AES-256-GCM decryption of optional protected assets
 * (e.g. licensed brush presets or exhibition stencil packs), called only at load time.
 */
export class MvpResourceCryptoProvider implements IResourceCryptoProvider {
  private readonly keyBuf: Buffer | null;

  constructor(options: MvpResourceCryptoOptions = {}) {
    if (options.devKeyHex && /^[0-9a-fA-F]{64}$/.test(options.devKeyHex)) {
      this.keyBuf = Buffer.from(options.devKeyHex, 'hex');
    } else {
      this.keyBuf = null;
    }
  }

  public decryptResource(request: ResourceDecryptRequest): Uint8Array | null {
    if (!this.keyBuf) return null;
    if (request.nonce.byteLength !== 12 || request.authTag.byteLength !== 16) {
      return null;
    }

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.keyBuf, request.nonce);
      decipher.setAAD(Buffer.from(request.resourceId, 'utf8'));
      decipher.setAuthTag(request.authTag);
      const plain = Buffer.concat([
        decipher.update(request.ciphertext),
        decipher.final(),
      ]);
      return new Uint8Array(plain);
    } catch {
      return null;
    }
  }
}
