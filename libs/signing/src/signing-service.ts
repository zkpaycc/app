import type { RegistryClient } from '@zkpay/registry';
import type { DailyGasCap } from './daily-gas-cap.js';
import type { FamilySigningContext, SigningFamilyDriver } from './families/contract.js';
import type { Kms } from './kms.js';
import { SigningPolicyError } from './policy-error.js';
import {
  computeWebhookDigest,
  formatWebhookSignatureHeader,
  signWebhookEntry,
  type SignedWebhookEntry,
  type WebhookSignFields,
} from './webhook.js';

export type { SignedWebhookEntry } from './webhook.js';

export interface SigningServiceOptions {
  readonly kms: Kms;
  readonly registry: RegistryClient;
  readonly webhookKeyIds?: readonly string[];
  readonly familyKeyIds?: Readonly<Record<string, string>>;
  readonly dailyGasCap?: DailyGasCap;
  readonly evacuateTo?: string | undefined;
  readonly evacuateToByFamily?: Readonly<Record<string, string>> | undefined;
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
    const { kms, webhookKeyIds = [] } = this.options;
    if (webhookKeyIds.length === 0) {
      throw new SigningPolicyError('no_webhook_keys', 'No active webhook signing keys configured');
    }
    const digest32 = computeWebhookDigest(fields);
    return Promise.all(webhookKeyIds.map((keyId) => signWebhookEntry(kms, keyId, digest32)));
  }

  static formatWebhookSignatureHeader(entries: readonly SignedWebhookEntry[]): string {
    return formatWebhookSignatureHeader(entries);
  }

  async signSweep<Request, Result>(
    driver: SigningFamilyDriver<Request, Result>,
    request: Request,
  ): Promise<Result> {
    return driver.signSweep(this.contextOf(driver.family), request);
  }

  async signCancel<CancelRequest, Result>(
    driver: SigningFamilyDriver<never, Result, string, CancelRequest>,
    request: CancelRequest,
  ): Promise<Result> {
    if (driver.signCancel === undefined) {
      throw new SigningPolicyError(
        'cancel_unsupported',
        `Family "${driver.family}" does not support cancel transactions`,
      );
    }
    return driver.signCancel(this.contextOf(driver.family), request);
  }

  async signEvacuate<EvacuateRequest, Result>(
    driver: SigningFamilyDriver<never, Result, string, never, EvacuateRequest>,
    request: EvacuateRequest,
  ): Promise<Result> {
    if (driver.signEvacuate === undefined) {
      throw new SigningPolicyError(
        'evacuate_unsupported',
        `Family "${driver.family}" does not support evacuation transfers`,
      );
    }
    const target = this.options.evacuateToByFamily?.[driver.family] ?? this.options.evacuateTo;
    return driver.signEvacuate(this.contextOf(driver.family), request, target);
  }

  private contextOf(family: string): FamilySigningContext {
    const { kms, registry, dailyGasCap } = this.options;
    const keyId = this.familyKeyIds.get(family);
    if (keyId === undefined) {
      throw new SigningPolicyError(
        `no_${family}_key`,
        `No operator signing key configured for family "${family}"`,
      );
    }
    return {
      kms,
      registry,
      keyId,
      takeFromDailyCap: async (network, wallet, cost) => {
        await dailyGasCap?.take(network, wallet, cost);
      },
    };
  }
}
