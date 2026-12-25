import type { RegistryClient } from '@zkpay/registry';
import { bytesToHex, serializeSignature, type Address, type Hex } from 'viem';
import type { DailyGasCap } from './daily-gas-cap.js';
import {
  eip155SigningDriver,
  getSigningFamily,
  signEip155Evacuation,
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
import type { Ed25519SignatureResult, KeyBackend } from './kms.js';
import { SigningPolicyError } from './policy-error.js';
import { computeWebhookDigest, type WebhookSignFields } from './webhook.js';

export interface SignedWebhookEntry {
  readonly signer: Address;
  readonly signature: Hex;
}

export interface SigningServiceOptions {
  readonly backend: KeyBackend;
  readonly registry: RegistryClient;
  readonly webhookKeyIds?: readonly string[];
  readonly familyKeyIds?: Readonly<Record<string, string>>;
  readonly dailyGasCap?: DailyGasCap;
  readonly evacuateTo?: string | undefined;
}

export class SigningService {
  private readonly familyKeyIds: ReadonlyMap<string, string>;

  constructor(private readonly options: SigningServiceOptions) {
    this.familyKeyIds = new Map(Object.entries(options.familyKeyIds ?? {}));
  }

  get webhookKeyCount(): number {
    return this.options.webhookKeyIds?.length ?? 0;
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
    const { backend, webhookKeyIds = [] } = this.options;
    if (webhookKeyIds.length === 0) {
      throw new SigningPolicyError('no_webhook_keys', 'No active webhook signing keys configured');
    }
    const digest32 = computeWebhookDigest(fields);
    return Promise.all(
      webhookKeyIds.map(async (keyId) => {
        const { r, s, recovery, address } = await backend.signSecp256k1Digest(keyId, digest32);
        const signature = serializeSignature({
          r: bytesToHex(r),
          s: bytesToHex(s),
          yParity: recovery,
        });
        return { signer: address, signature };
      }),
    );
  }

  static formatWebhookSignatureHeader(entries: readonly SignedWebhookEntry[]): string {
    return entries.map((e) => `eip712v1,${e.signer},${e.signature}`).join(' ');
  }

  async signSweep<TRes = unknown>(family: string, request: unknown): Promise<TRes> {
    return (await driverOf(family).signSweep(this.contextOf(family), request)) as TRes;
  }

  async signEip155Sweep(request: UnsignedEip155SweepTxRequest): Promise<SignedEip155Tx> {
    return eip155SigningDriver.signSweep(this.contextOf(eip155SigningDriver.family), request);
  }

  async signSolanaSweep(request: SolanaSweepRequest): Promise<Ed25519SignatureResult> {
    return solanaSigningDriver.signSweep(this.contextOf(solanaSigningDriver.family), request);
  }

  /** Returns the signature in base64, the way nodes take it. */
  async signSuiSweep(request: SuiSweepRequest): Promise<string> {
    return suiSigningDriver.signSweep(this.contextOf(suiSigningDriver.family), request);
  }

  async signEvacuate(request: Eip155EvacuateTxRequest): Promise<SignedEip155Tx> {
    const context = this.contextOf(eip155SigningDriver.family);
    return signEip155Evacuation(context, request, this.options.evacuateTo);
  }

  private contextOf(family: string): FamilySigningContext {
    const { backend, registry, dailyGasCap } = this.options;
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
      takeFromDailyCap: async (network, wallet, cost) => {
        await dailyGasCap?.take(network, wallet, cost);
      },
    };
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
