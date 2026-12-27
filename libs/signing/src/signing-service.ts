import type { RegistryClient } from '@zkpay/registry';
import { bytesToHex, serializeSignature, type Address, type Hex } from 'viem';
import type { DailyGasCap } from './daily-gas-cap.js';
import {
  eip155SigningDriver,
  signEip155Cancel,
  signEip155Evacuation,
  type Eip155CancelRequest,
  type Eip155EvacuationRequest,
  type FamilySigningContext,
  type SignedEip155Tx,
  type SigningFamilyDriver,
} from './families/index.js';
import type { KeyBackend } from './kms.js';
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

  async getAddress<Wallet extends string>(
    driver: SigningFamilyDriver<never, unknown, Wallet>,
  ): Promise<Wallet> {
    return driver.getAddress(this.contextOf(driver.family));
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

  async signSweep<Request, Result>(
    driver: SigningFamilyDriver<Request, Result>,
    request: Request,
  ): Promise<Result> {
    return driver.signSweep(this.contextOf(driver.family), request);
  }

  async signCancel(request: Eip155CancelRequest): Promise<SignedEip155Tx> {
    const context = this.contextOf(eip155SigningDriver.family);
    return signEip155Cancel(context, request);
  }

  async signEvacuate(request: Eip155EvacuationRequest): Promise<SignedEip155Tx> {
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
