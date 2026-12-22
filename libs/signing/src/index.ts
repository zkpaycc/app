import { parseDailyGasFeeCapsJson } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Address, Hex } from 'viem';
import {
  DailyGasCapTracker,
  SigningPolicyError,
  computeValidatedWebhookDigest,
  validateEvacuateRequest,
  type WebhookSignFields,
} from './allowlist.js';
import {
  eip155SigningDriver,
  getSigningFamily,
  listSigningFamilies,
  signEip155PlainTransfer,
  solanaSigningDriver,
  suiSigningDriver,
  type Eip155EvacuateTxRequest,
  type SignedEip155Tx,
  type SolanaSweepSignRequest,
  type SuiSweepSignRequest,
  type UnsignedEip155SweepTxRequest,
} from './families/index.js';
import {
  CloudKmsKeyBackend,
  LocalDevKeyBackend,
  decodeDerSecp256k1,
  extractRawPublicKeyFromPem,
  formatEvmSignatureHex,
  uncompressedSecp256k1ToEvmAddress,
  type Ed25519SignatureResult,
  type KeyBackend,
  type LocalDevKeyConfig,
  type Secp256k1SignatureResult,
} from './kms.js';

export {
  CloudKmsKeyBackend,
  LocalDevKeyBackend,
  decodeDerSecp256k1,
  extractRawPublicKeyFromPem,
  formatEvmSignatureHex,
  uncompressedSecp256k1ToEvmAddress,
  type Ed25519SignatureResult,
  type KeyBackend,
  type LocalDevKeyConfig,
  type Secp256k1SignatureResult,
};

export * from './allowlist.js';
export * from './families/index.js';

export interface SignedWebhookEntry {
  readonly signer: Address;
  readonly signature: Hex;
}

export interface SigningServiceOptions {
  readonly backend: KeyBackend;
  readonly registry: RegistryClient;
  readonly webhookKeyIds?: readonly string[];
  /** Generic map of family name -> signing key ID (supports built-in & plugin families). */
  readonly familyKeyIds?: Readonly<Record<string, string>>;
  /** Convenience aliases for launch families (merged into `familyKeyIds`). */
  readonly evmKeyId?: string;
  readonly solanaKeyId?: string;
  readonly suiKeyId?: string;
  readonly dailyGasFeeCaps?: Readonly<Record<string, bigint>>;
  readonly gasCapTracker?: DailyGasCapTracker;
  readonly evacuateTo?: string;
  readonly nowSecondsFn?: () => number;
}

export class SigningService {
  private readonly backend: KeyBackend;
  private readonly registry: RegistryClient;
  private readonly webhookKeyIds: readonly string[];
  private readonly familyKeyIds: ReadonlyMap<string, string>;
  private readonly dailyGasFeeCaps: Readonly<Record<string, bigint>>;
  private readonly gasCapTracker: DailyGasCapTracker;
  private readonly evacuateTo: string | undefined;
  private readonly nowSecondsFn: () => number;

  constructor(options: SigningServiceOptions) {
    this.backend = options.backend;
    this.registry = options.registry;
    this.webhookKeyIds = options.webhookKeyIds ?? [];
    const keyMap = new Map<string, string>();
    if (options.evmKeyId !== undefined) keyMap.set(eip155SigningDriver.family, options.evmKeyId);
    if (options.solanaKeyId !== undefined) keyMap.set(solanaSigningDriver.family, options.solanaKeyId);
    if (options.suiKeyId !== undefined) keyMap.set(suiSigningDriver.family, options.suiKeyId);
    for (const [family, keyId] of Object.entries(options.familyKeyIds ?? {})) {
      keyMap.set(family, keyId);
    }
    this.familyKeyIds = keyMap;
    this.dailyGasFeeCaps = options.dailyGasFeeCaps ?? {};
    this.gasCapTracker = options.gasCapTracker ?? new DailyGasCapTracker();
    this.evacuateTo = options.evacuateTo;
    this.nowSecondsFn = options.nowSecondsFn ?? (() => Math.floor(Date.now() / 1000));
  }

  hasFamilyKey(family: string): boolean {
    return this.familyKeyIds.has(family);
  }

  async getFamilyAddress(family: string): Promise<string> {
    const driver = getSigningFamily(family);
    if (driver === undefined || driver.getAddress === undefined) {
      throw new SigningPolicyError(
        'unsupported_signing_family',
        `No address resolver registered for signing family "${family}"`,
      );
    }
    const keyId = this.familyKeyIds.get(family);
    if (keyId === undefined) {
      throw new SigningPolicyError(
        `no_${family}_key`,
        `No operator signing key configured for family "${family}"`,
      );
    }
    return driver.getAddress({ backend: this.backend, keyId });
  }

  async getEvmSignerAddress(): Promise<Address> {
    return (await this.getFamilyAddress(eip155SigningDriver.family)) as Address;
  }

  async getSolanaSignerAddress(): Promise<string> {
    return this.getFamilyAddress(solanaSigningDriver.family);
  }

  async getSuiSignerAddress(): Promise<string> {
    return this.getFamilyAddress(suiSigningDriver.family);
  }

  /**
   * Signs an EIP-712 webhook delivery across every active webhook key (`relay` only).
   * Validates `(id, timestamp, bodyHash)` and computes the EIP-712 digest internally —
   * never accepts a raw digest.
   */
  async signWebhook(fields: WebhookSignFields): Promise<SignedWebhookEntry[]> {
    if (this.webhookKeyIds.length === 0) {
      throw new SigningPolicyError('no_webhook_keys', 'No active webhook signing keys configured');
    }
    const digest32 = computeValidatedWebhookDigest(fields, this.nowSecondsFn());
    const entries: SignedWebhookEntry[] = [];
    for (const keyId of this.webhookKeyIds) {
      const res = await this.backend.signSecp256k1Digest(keyId, digest32);
      entries.push({
        signer: res.address,
        signature: formatEvmSignatureHex(res),
      });
    }
    return entries;
  }

  /**
   * Formats the `webhook-signature` header from `signWebhook` entries (`eip712v1,<addr>,<sig>`).
   */
  static formatWebhookSignatureHeader(entries: readonly SignedWebhookEntry[]): string {
    return entries.map((e) => `eip712v1,${e.signer},${e.signature}`).join(' ');
  }

  /**
   * Generic family sweep signing entrypoint: resolves the registered `SigningFamilyDriver`,
   * enforces the family's key & allowlist & daily gas-fee cap, and returns the signed payload.
   */
  async signSweep<TRes = unknown>(family: string, request: unknown): Promise<TRes> {
    const driver = getSigningFamily(family);
    if (driver === undefined) {
      throw new SigningPolicyError(
        'unsupported_signing_family',
        `No signing driver registered for family "${family}"`,
      );
    }
    const keyId = this.familyKeyIds.get(family);
    if (keyId === undefined) {
      throw new SigningPolicyError(
        `no_${family}_key`,
        `No operator signing key configured for family "${family}"`,
      );
    }
    const result = await driver.signSweep(
      {
        backend: this.backend,
        registry: this.registry,
        keyId,
        reserveGasCap: (network, estimatedFee) => {
          const dailyCap = this.dailyGasFeeCaps[network];
          if (dailyCap !== undefined) {
            this.gasCapTracker.checkAndReserve(network, keyId, estimatedFee, dailyCap);
          }
        },
      },
      request,
    );
    return result as TRes;
  }

  /** Typed convenience wrapper for `eip155/1` sweep signing. */
  async signEip155Sweep(request: UnsignedEip155SweepTxRequest): Promise<SignedEip155Tx> {
    return this.signSweep<SignedEip155Tx>(eip155SigningDriver.family, request);
  }

  /** Typed convenience wrapper for `solana/1` sweep & deposit-ATA-prefund signing. */
  async signSolanaSweep(request: SolanaSweepSignRequest): Promise<Ed25519SignatureResult> {
    return this.signSweep<Ed25519SignatureResult>(solanaSigningDriver.family, request);
  }

  async signSuiSweep(request: SuiSweepSignRequest): Promise<Secp256k1SignatureResult> {
    return this.signSweep<Secp256k1SignatureResult>(suiSigningDriver.family, request);
  }

  async signEvacuate(request: Eip155EvacuateTxRequest): Promise<SignedEip155Tx> {
    validateEvacuateRequest({
      to: request.to,
      data: new Uint8Array(),
      evacuateTo: this.evacuateTo,
    });
    const keyId = this.familyKeyIds.get(eip155SigningDriver.family);
    if (keyId === undefined) {
      throw new SigningPolicyError(
        `no_${eip155SigningDriver.family}_key`,
        `No operator signing key configured for family "${eip155SigningDriver.family}"`,
      );
    }
    return signEip155PlainTransfer(
      {
        backend: this.backend,
        keyId,
        reserveGasCap: (network, estimatedFee) => {
          const dailyCap = this.dailyGasFeeCaps[network];
          if (dailyCap !== undefined) {
            this.gasCapTracker.checkAndReserve(network, keyId, estimatedFee, dailyCap);
          }
        },
      },
      request,
    );
  }
}

export function createSweeperSigningServiceFromEnv(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nodeEnv: string;
  readonly signerBackend: 'kms' | 'local-dev';
  readonly registry: RegistryClient;
  readonly dailyGasFeeCaps?: Readonly<Record<string, bigint>>;
  readonly evacuateTo?: string;
}): SigningService | undefined {
  const drivers = listSigningFamilies();
  const familyKeyIds: Record<string, string> = {};
  const dailyGasFeeCaps: Readonly<Record<string, bigint>> = {
    ...parseDailyGasFeeCapsJson(params.env['SWEEPER_DAILY_GAS_FEE_CAPS_JSON']),
    ...(params.dailyGasFeeCaps ?? {}),
  };
  const rawEvacuate = params.evacuateTo ?? params.env['SIGNER_EVACUATE_TO'];
  const evacuateTo =
    rawEvacuate !== undefined && rawEvacuate.trim().length > 0 ? rawEvacuate.trim() : undefined;

  if (params.signerBackend === 'kms') {
    for (const driver of drivers) {
      const keyName = params.env[driver.keyEnv.kmsEnvVar];
      if (keyName !== undefined && keyName.length > 0) {
        familyKeyIds[driver.family] = keyName;
      }
    }
    if (Object.keys(familyKeyIds).length === 0) {
      return undefined;
    }
    return new SigningService({
      backend: new CloudKmsKeyBackend(),
      registry: params.registry,
      familyKeyIds,
      dailyGasFeeCaps,
      ...(evacuateTo !== undefined ? { evacuateTo } : {}),
    });
  }

  const secp256k1Keys: Record<string, Hex> = {};
  const ed25519Seeds: Record<string, Uint8Array> = {};

  for (const driver of drivers) {
    const raw = params.env[driver.keyEnv.localEnvVar];
    if (raw === undefined || raw.trim().length === 0) continue;

    if (driver.keyEnv.curve === 'secp256k1') {
      secp256k1Keys[driver.keyEnv.localKeyId] = (
        raw.startsWith('0x') ? raw : `0x${raw}`
      ) as Hex;
      familyKeyIds[driver.family] = driver.keyEnv.localKeyId;
    } else {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed) || (parsed.length !== 32 && parsed.length !== 64)) {
        throw new RangeError(
          `Invalid Ed25519 JSON keypair in ${driver.keyEnv.localEnvVar}: expected 32 or 64 byte array`,
        );
      }
      ed25519Seeds[driver.keyEnv.localKeyId] = Uint8Array.from(parsed as number[]);
      familyKeyIds[driver.family] = driver.keyEnv.localKeyId;
    }
  }

  if (Object.keys(familyKeyIds).length === 0) {
    return undefined;
  }

  return new SigningService({
    backend: new LocalDevKeyBackend({
      secp256k1Keys,
      ed25519Seeds,
      nodeEnv: params.nodeEnv,
    }),
    registry: params.registry,
    familyKeyIds,
    dailyGasFeeCaps,
    ...(evacuateTo !== undefined ? { evacuateTo } : {}),
  });
}
