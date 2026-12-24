import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeId,
  digest as computeDigest,
  type SolanaAccountInfo,
  type SolanaReader,
  type SuiObjectInfo,
  type SuiPackageInfo,
  type SuiReader,
} from '@zkpay/core';
import { eip155Adapter } from '@zkpay/family-evm';
import { deriveSolanaAta, parseSolanaAddress, solanaAdapter } from '@zkpay/family-solana';
import { suiAdapter, type SuiObjectMetadata } from '@zkpay/family-sui';
import { describe, expect, it } from 'vitest';
import { canonicalWatchAddressForFamily, getFamilySpec } from './families/index.js';

interface DepositVectorCase {
  readonly name: string;
  readonly id: string;
  readonly digest: string;
  readonly destination: string;
  readonly anchorCheck: { readonly status: 'verified' | 'unsupported'; readonly reason?: string };
  readonly chainRead?: Readonly<Record<string, unknown>>;
  readonly deposit: string | null;
  readonly extras?: Readonly<Record<string, unknown>>;
}

interface DepositVectorFile {
  readonly fileVersion: 1;
  readonly scheme: string;
  readonly network: string;
  readonly anchor: string;
  readonly cases: readonly DepositVectorCase[];
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const DEPOSIT_DIR = path.join(APP_ROOT, 'spec-vectors', 'deposit');

function bytesToHex(bytes: Uint8Array): string {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function buildStrictSolanaReplayReader(chainRead: Readonly<Record<string, unknown>>): SolanaReader {
  const genesis = chainRead['getGenesisHash'];
  const accounts = (chainRead['getAccountInfo'] ?? {}) as Readonly<
    Record<
      string,
      {
        readonly lamports: string;
        readonly owner: string;
        readonly executable: boolean;
        readonly dataBase64: string;
      } | null
    >
  >;

  return {
    getGenesisHash(): Promise<string> {
      if (typeof genesis !== 'string') {
        return Promise.reject(new Error('Unrecorded getGenesisHash call'));
      }
      return Promise.resolve(genesis);
    },
    getAccountInfo(address: string): Promise<SolanaAccountInfo | null> {
      if (!(address in accounts)) {
        return Promise.reject(new Error(`Unrecorded Solana getAccountInfo(${address})`));
      }
      const entry = accounts[address];
      if (entry === null || entry === undefined) return Promise.resolve(null);
      return Promise.resolve({
        lamports: BigInt(entry.lamports),
        owner: entry.owner,
        executable: entry.executable,
        data: new Uint8Array(Buffer.from(entry.dataBase64, 'base64')),
      });
    },
    getBalance(): Promise<bigint> {
      return Promise.reject(new Error('Unrecorded Solana getBalance call'));
    },
    getTokenAccountBalance(): Promise<bigint> {
      return Promise.reject(new Error('Unrecorded Solana getTokenAccountBalance call'));
    },
    getSignaturesForAddress() {
      return Promise.reject(new Error('Unrecorded Solana getSignaturesForAddress call'));
    },
  };
}

function buildStrictSuiReplayReader(chainRead: Readonly<Record<string, unknown>>): SuiReader {
  const chainId = chainRead['chainIdentifier'];
  const objects = (chainRead['getObject'] ?? {}) as Readonly<
    Record<
      string,
      {
        readonly objectId: string;
        readonly type: string;
        readonly ownerType: string;
        readonly contentsBase64: string;
      } | null
    >
  >;
  const packages = (chainRead['getPackage'] ?? {}) as Readonly<
    Record<
      string,
      {
        readonly packageId: string;
        readonly immutable: boolean;
        readonly modulesBase64: Readonly<Record<string, string>>;
      } | null
    >
  >;

  return {
    chainIdentifier(): Promise<string> {
      if (typeof chainId !== 'string') {
        return Promise.reject(new Error('Unrecorded Sui chainIdentifier call'));
      }
      return Promise.resolve(chainId);
    },
    getObject(id: string): Promise<SuiObjectInfo | null> {
      if (!(id in objects)) {
        return Promise.reject(new Error(`Unrecorded Sui getObject(${id})`));
      }
      const entry = objects[id];
      if (entry === null || entry === undefined) return Promise.resolve(null);
      const content: SuiObjectMetadata = {
        ownerType: entry.ownerType,
        contents: new Uint8Array(Buffer.from(entry.contentsBase64, 'base64')),
      };
      return Promise.resolve({ objectId: entry.objectId, type: entry.type, content });
    },
    getPackage(id: string): Promise<SuiPackageInfo | null> {
      if (!(id in packages)) {
        return Promise.reject(new Error(`Unrecorded Sui getPackage(${id})`));
      }
      const entry = packages[id];
      if (entry === null || entry === undefined) return Promise.resolve(null);
      const modules: Record<string, Uint8Array> = {};
      for (const [modName, b64] of Object.entries(entry.modulesBase64)) {
        modules[modName] = new Uint8Array(Buffer.from(b64, 'base64'));
      }
      return Promise.resolve({
        packageId: entry.packageId,
        modules,
        immutable: entry.immutable,
      });
    },
    listCoins() {
      return Promise.reject(new Error('Unrecorded Sui listCoins call'));
    },
    getBalance() {
      return Promise.reject(new Error('Unrecorded Sui getBalance call'));
    },
  };
}

describe('TEST-03 vendored deposit golden vectors in @app/domain', () => {
  it('verifies SHA256SUMS and derives every Phase-1 launch testnet vector via backend family specs', async () => {
    const lines = fs
      .readFileSync(path.join(DEPOSIT_DIR, 'SHA256SUMS'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    expect(lines.length).toBe(5);

    for (const line of lines) {
      const match = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
      expect(match).not.toBeNull();
      const expectedHash = match?.[1] ?? '';
      const relPath = match?.[2] ?? '';
      const absPath = path.join(DEPOSIT_DIR, relPath);
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
      expect(actualHash, relPath).toBe(expectedHash);

      const doc = JSON.parse(fs.readFileSync(absPath, 'utf8')) as DepositVectorFile;
      expect(doc.fileVersion).toBe(1);
      const family = doc.scheme.split('/')[0] ?? '';
      const spec = getFamilySpec(family);
      expect(spec, `missing backend family spec for ${family}`).toBeDefined();

      for (const c of doc.cases) {
        const decoded = decodeId(c.id);
        expect(bytesToHex(computeDigest(decoded.payload)), `${relPath}/${c.name} digest`).toBe(
          c.digest,
        );
        expect(bytesToHex(decoded.fields.destination), `${relPath}/${c.name} dest`).toBe(
          c.destination,
        );

        if (doc.scheme === 'eip155/1') {
          const check = await eip155Adapter.checkAnchor(decoded);
          expect(check.status, `${relPath}/${c.name}`).toBe(c.anchorCheck.status);
          if (check.status === 'verified') {
            const derived = await eip155Adapter.deriveDeposit(decoded, check.anchor);
            expect(derived.address, `${relPath}/${c.name}`).toBe(c.deposit);
            expect(canonicalWatchAddressForFamily('eip155', derived.address)).toBe(
              derived.address.toLowerCase(),
            );
          } else if (check.status === 'unsupported') {
            expect(check.reason, `${relPath}/${c.name}`).toBe(c.anchorCheck.reason);
            expect(c.deposit).toBeNull();
          }
        } else if (doc.scheme === 'solana/1') {
          const noReader = await solanaAdapter.checkAnchor(decoded);
          expect(noReader, `${relPath}/${c.name} no-reader`).toEqual({
            status: 'unchecked',
            reason: 'no-reader',
          });
          if (c.chainRead === undefined) throw new Error(`Missing chainRead on ${relPath}/${c.name}`);
          const replay = await solanaAdapter.checkAnchor(decoded, {
            reader: buildStrictSolanaReplayReader(c.chainRead),
          });
          expect(replay.status, `${relPath}/${c.name}`).toBe(c.anchorCheck.status);
          if (replay.status === 'verified') {
            const derived = await solanaAdapter.deriveDeposit(decoded, replay.anchor);
            expect(derived.address, `${relPath}/${c.name}`).toBe(c.deposit);
            expect(canonicalWatchAddressForFamily('solana', derived.address)).toBe(derived.address);
            const expectedAta = c.extras?.['ata'];
            const mint = c.extras?.['mint'];
            const tokenProg = c.extras?.['tokenProgram'];
            if (
              typeof expectedAta === 'string' &&
              typeof mint === 'string' &&
              typeof tokenProg === 'string'
            ) {
              const ata = deriveSolanaAta(
                derived.raw,
                parseSolanaAddress(tokenProg),
                parseSolanaAddress(mint),
              );
              expect(ata.address, `${relPath}/${c.name} ata`).toBe(expectedAta);
            }
          } else if (replay.status === 'unsupported') {
            expect(replay.reason, `${relPath}/${c.name}`).toBe(c.anchorCheck.reason);
            expect(c.deposit).toBeNull();
          }
        } else if (doc.scheme === 'sui/1') {
          const noReader = await suiAdapter.checkAnchor(decoded);
          expect(noReader, `${relPath}/${c.name} no-reader`).toEqual({
            status: 'unchecked',
            reason: 'no-reader',
          });
          if (c.chainRead === undefined) throw new Error(`Missing chainRead on ${relPath}/${c.name}`);
          const replay = await suiAdapter.checkAnchor(decoded, {
            reader: buildStrictSuiReplayReader(c.chainRead),
          });
          expect(replay.status, `${relPath}/${c.name}`).toBe(c.anchorCheck.status);
          if (replay.status === 'verified') {
            const derived = await suiAdapter.deriveDeposit(decoded, replay.anchor);
            expect(derived.address, `${relPath}/${c.name}`).toBe(c.deposit);
            expect(canonicalWatchAddressForFamily('sui', derived.address)).toBe(
              derived.address.toLowerCase(),
            );
          } else if (replay.status === 'unsupported') {
            expect(replay.reason, `${relPath}/${c.name}`).toBe(c.anchorCheck.reason);
            expect(c.deposit).toBeNull();
          }
        }
      }
    }
  });
});
