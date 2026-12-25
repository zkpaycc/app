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
  signEip155PlainTransfer,
  solanaSigningDriver,
  suiSigningDriver,
  type Eip155EvacuateTxRequest,
  type FamilySigningContext,
  type SignedEip155Tx,
  type SigningFamilyDriver,
  type SolanaSweepRequest,
  type SuiSweepRequest,
  type UnsignedEip155SweepTxRequest,
} from './families/index.js';
import { formatEvmSignatureHex, type Ed25519SignatureResult, type KeyBackend } from './kms.js';

export interface SignedWebhookEntry {
  readonly signer: Address;
  readonly signature: Hex;
}

export interface SigningServiceOptions {
  readonly backend: KeyBackend;
  readonly registry: RegistryClient;
  readonly webhookKeyIds?: readonly string[];
  readonly familyKeyIds?: Readonly<Record<string, string>>;
  readonly evmKeyId?: string;
  readonly solanaKeyId?: string;
  readonly suiKeyId?: string;
  readonly dailyGasFeeCaps?: Readonly<Record<string, bigint>>;
  readonly gasCapTracker?: DailyGasCapTracker;
  readonly evacuateTo?: string | undefined;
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
    const driver = driverOf(family);
    if (driver.getAddress === undefined) {
      throw new SigningPolicyError(
        'unsupported_signing_family',
        `Signing family "${family}" has no address`,
      );
    }
    return driver.getAddress(this.contextOf(family));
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

  static formatWebhookSignatureHeader(entries: readonly SignedWebhookEntry[]): string {
    return entries.map((e) => `eip712v1,${e.signer},${e.signature}`).join(' ');
  }

  async signSweep<TRes = unknown>(family: string, request: unknown): Promise<TRes> {
    return (await driverOf(family).signSweep(this.contextOf(family), request)) as TRes;
  }

  private contextOf(family: string): FamilySigningContext {
    const { backend, registry } = this;
    const keyId = this.familyKeyIds.get(family);
    if (keyId === undefined) {
      throw new SigningPolicyError(
        `no_${family}_key`,
        `No operator signing key configured for family "${family}"`,
      );
    }
    return {
      backend,
      registry,
      keyId,
      reserveGasCap: (network, estimatedFee) => {
        const dailyCap = this.dailyGasFeeCaps[network];
        if (dailyCap !== undefined) {
          this.gasCapTracker.checkAndReserve(network, keyId, estimatedFee, dailyCap);
        }
      },
    };
  }

  async signEip155Sweep(request: UnsignedEip155SweepTxRequest): Promise<SignedEip155Tx> {
    return this.signSweep<SignedEip155Tx>(eip155SigningDriver.family, request);
  }

  async signSolanaSweep(request: SolanaSweepRequest): Promise<Ed25519SignatureResult> {
    return this.signSweep<Ed25519SignatureResult>(solanaSigningDriver.family, request);
  }

  /** Returns the signature in base64, the way nodes take it. */
  async signSuiSweep(request: SuiSweepRequest): Promise<string> {
    return this.signSweep<string>(suiSigningDriver.family, request);
  }

  async signEvacuate(request: Eip155EvacuateTxRequest): Promise<SignedEip155Tx> {
    validateEvacuateRequest({
      to: request.to,
      data: new Uint8Array(),
      evacuateTo: this.evacuateTo,
    });
    return signEip155PlainTransfer(this.contextOf(eip155SigningDriver.family), request);
  }
}

function driverOf(family: string): SigningFamilyDriver {
  const driver = getSigningFamily(family);
  if (driver === undefined) {
    throw new SigningPolicyError(
      'unsupported_signing_family',
      `No signing driver registered for family "${family}"`,
    );
  }
  return driver;
}
