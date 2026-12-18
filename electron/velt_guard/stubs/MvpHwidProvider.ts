import crypto from 'node:crypto';
import os from 'node:os';
import { IHwidProvider } from '../interfaces';
import {
  HwidFactor,
  HwidFactorKey,
  HwidMatchResult,
  HwidSnapshot,
  LicenseHwidBinding,
} from '../types';

const DEFAULT_MIN_MATCH_SCORE = 0.65;

/**
 * Domain salt preventing plain hardware serials from being correlated across products.
 * In the native C++ addon, this salt is split/obfuscated inside a VMProtect-virtualized routine.
 */
const HWID_DOMAIN_SALT = 'VELT-HWID-V1::';

const FACTOR_WEIGHTS: Record<HwidFactorKey, number> = {
  motherboard: 0.30,
  cpu: 0.25,
  machine_guid: 0.20,
  disk: 0.15,
  mac: 0.10,
};

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hashFactor(key: HwidFactorKey, rawValue: string): string {
  const normalized = rawValue.trim().toLowerCase().replace(/\s+/g, ' ');
  return sha256Hex(`${HWID_DOMAIN_SALT}${key}:${normalized}`);
}

function formatActivationCode(compositeHash: string): string {
  const upper = compositeHash.slice(0, 12).toUpperCase();
  return `VELT-${upper.slice(0, 4)}-${upper.slice(4, 8)}-${upper.slice(8, 12)}`;
}

function pickPrimaryMac(): string | null {
  const ifaces = os.networkInterfaces();
  const names = Object.keys(ifaces).sort();
  for (const name of names) {
    const entries = ifaces[name] || [];
    for (const entry of entries) {
      if (!entry.internal && entry.mac && entry.mac !== '00:00:00:00:00:00') {
        return entry.mac;
      }
    }
  }
  return null;
}

/**
 * MVP stub HWID provider using lightweight, zero-subprocess Node `os` signals.
 *
 * Production migration:
 * In the C++ N-API addon (`velt_guard.node`), replace these heuristics with direct
 * OS API probes (SMBIOS / `GetSystemFirmwareTable` motherboard UUID, CPUID brand/stepping,
 * NVMe/Disk serial via `DeviceIoControl`, Windows `MachineGuid` registry key, and first
 * non-virtual physical MAC) executed once at startup.
 */
export class MvpHwidProvider implements IHwidProvider {
  private cached: HwidSnapshot | null = null;

  public async getSnapshot(forceRefresh = false): Promise<HwidSnapshot> {
    if (this.cached && !forceRefresh) {
      return this.cached;
    }

    const cpus = os.cpus();
    const cpuModel = cpus.length > 0 ? `${cpus[0].model}|${cpus.length}` : os.arch();
    const machineStub = `${os.platform()}|${os.arch()}|${os.hostname()}`;
    const boardStub = `${os.type()}|${os.machine ? os.machine() : os.arch()}`;
    const diskStub = `${os.homedir()}`;
    const mac = pickPrimaryMac();

    const rawFactors: Array<[HwidFactorKey, string]> = [
      ['motherboard', boardStub],
      ['cpu', cpuModel],
      ['machine_guid', machineStub],
      ['disk', diskStub],
    ];
    if (mac) {
      rawFactors.push(['mac', mac]);
    }

    const factors: HwidFactor[] = rawFactors.map(([key, value]) => ({
      key,
      weight: FACTOR_WEIGHTS[key],
      hash: hashFactor(key, value),
    }));

    const compositeInput = factors
      .map((f) => `${f.key}=${f.hash}`)
      .sort()
      .join('&');
    const compositeHash = sha256Hex(`${HWID_DOMAIN_SALT}composite:${compositeInput}`);

    this.cached = {
      version: 1,
      compositeHash,
      activationCode: formatActivationCode(compositeHash),
      factors,
    };

    return this.cached;
  }

  public match(binding: LicenseHwidBinding, current: HwidSnapshot): HwidMatchResult {
    const threshold =
      typeof binding.minMatchScore === 'number' && binding.minMatchScore > 0
        ? Math.min(1, binding.minMatchScore)
        : DEFAULT_MIN_MATCH_SCORE;

    // Fast exact match when composite hashes are identical
    if (binding.compositeHash && binding.compositeHash === current.compositeHash) {
      return {
        matched: true,
        score: 1,
        threshold,
        matchedFactors: current.factors.map((f) => f.key),
        mismatchedFactors: [],
      };
    }

    const currentMap = new Map<HwidFactorKey, string>(
      current.factors.map((f) => [f.key, f.hash])
    );

    let totalWeight = 0;
    let matchedWeight = 0;
    const matchedFactors: HwidFactorKey[] = [];
    const mismatchedFactors: HwidFactorKey[] = [];

    const keys = Object.keys(binding.factors) as HwidFactorKey[];
    for (const key of keys) {
      const expectedHash = binding.factors[key];
      if (!expectedHash) continue;
      const weight = FACTOR_WEIGHTS[key] ?? 0.1;
      totalWeight += weight;

      const actualHash = currentMap.get(key);
      if (typeof actualHash === 'string' && typeof expectedHash === 'string') {
        const actualBuf = Buffer.from(actualHash, 'utf8');
        const expectedBuf = Buffer.from(expectedHash, 'utf8');
        if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
          matchedWeight += weight;
          matchedFactors.push(key);
          continue;
        }
      }
      mismatchedFactors.push(key);
    }

    const score = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    return {
      matched: score >= threshold,
      score: Number(score.toFixed(4)),
      threshold,
      matchedFactors,
      mismatchedFactors,
    };
  }
}
