import type { RegistryClient } from '@zkpay/registry';
import {
  keccak256,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from 'viem';
import {
  DailyGasCapTracker,
  SigningPolicyError,
  computeValidatedWebhookDigest,
  validateEip155SweepTx,
  validateSolanaSweepInstructions,
  validateSuiSweepCalls,
  type Eip155SweepTxRequest,
  type SolanaSweepAllowlistRequest,
  type SuiMoveCallSummary,
  type WebhookSignFields,
} from './allowlist.js';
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

export interface SignedWebhookEntry {
  readonly signer: Address;
  readonly signature: Hex;
}

export interface SignedEip155Tx {
  readonly rawTxHex: Hex;
  readonly txHash: Hex;
  readonly signerAddress: Address;
  readonly unsignedHex: Hex;
}

export interface SigningServiceOptions {
  readonly backend: KeyBackend;
  readonly registry: RegistryClient;
  readonly webhookKeyIds?: readonly string[];
  readonly evmKeyId?: string;
  readonly solanaKeyId?: string;
  readonly suiKeyId?: string;
  readonly dailyGasFeeCaps?: Readonly<Record<string, bigint>>;
  readonly gasCapTracker?: DailyGasCapTracker;
  readonly nowSecondsFn?: () => number;
}

/**
 * Shared in-process signing library (`@app/signing`, `SWP-03`, `D-167`), imported ONLY by
 * `apps/sweeper` and `apps/relay` (enforced by ESLint boundary rules + GCP Cloud KMS IAM).
 */
export class SigningService {
  private readonly backend: KeyBackend;
  private readonly registry: RegistryClient;
  private readonly webhookKeyIds: readonly string[];
  private readonly evmKeyId: string | undefined;
  private readonly solanaKeyId: string | undefined;
  private readonly suiKeyId: string | undefined;
  private readonly dailyGasFeeCaps: Readonly<Record<string, bigint>>;
  private readonly gasCapTracker: DailyGasCapTracker;
  private readonly nowSecondsFn: () => number;

  constructor(options: SigningServiceOptions) {
    this.backend = options.backend;
    this.registry = options.registry;
    this.webhookKeyIds = options.webhookKeyIds ?? [];
    this.evmKeyId = options.evmKeyId;
    this.solanaKeyId = options.solanaKeyId;
    this.suiKeyId = options.suiKeyId;
    this.dailyGasFeeCaps = options.dailyGasFeeCaps ?? {};
    this.gasCapTracker = options.gasCapTracker ?? new DailyGasCapTracker();
    this.nowSecondsFn = options.nowSecondsFn ?? (() => Math.floor(Date.now() / 1000));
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
   * Validates, gas-cap checks, and signs an `eip155/1` EIP-1559 sweep or fee-bump replacement tx.
   */
  async signEip155Sweep(
    request: Omit<Eip155SweepTxRequest, 'signerAddress'>,
  ): Promise<SignedEip155Tx> {
    if (this.evmKeyId === undefined) {
      throw new SigningPolicyError('no_evm_key', 'No EVM operator signing key configured');
    }
    const signerAddress = await this.backend.getSecp256k1Address(this.evmKeyId);
    const { maxGasCostWei } = validateEip155SweepTx(
      { ...request, signerAddress },
      this.registry,
    );

    const dailyCap = this.dailyGasFeeCaps[request.network];
    if (dailyCap !== undefined) {
      this.gasCapTracker.checkAndReserve(request.network, this.evmKeyId, maxGasCostWei, dailyCap);
    }

    const tx: TransactionSerializableEIP1559 = {
      type: 'eip1559',
      chainId: request.chainId,
      nonce: Number(request.nonce),
      to: request.to,
      value: request.value,
      data: request.data,
      gas: request.gas,
      maxFeePerGas: request.maxFeePerGas,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas,
    };

    const unsignedHex = serializeTransaction(tx);
    const signingDigestHex = keccak256(unsignedHex);
    const signingDigest32 = Uint8Array.from(Buffer.from(signingDigestHex.slice(2), 'hex'));

    const sig = await this.backend.signSecp256k1Digest(this.evmKeyId, signingDigest32);
    const rawTxHex = serializeTransaction(tx, {
      r: `0x${Buffer.from(sig.r).toString('hex')}`,
      s: `0x${Buffer.from(sig.s).toString('hex')}`,
      yParity: sig.recovery,
    });
    const txHash = keccak256(rawTxHex);

    return { rawTxHex, txHash, signerAddress, unsignedHex };
  }

  /**
   * Validates, gas-cap checks, and signs a Solana sweep or deposit-ATA-prefund message.
   */
  async signSolanaSweep(
    request: SolanaSweepAllowlistRequest & { readonly serializedMessage: Uint8Array },
  ): Promise<Ed25519SignatureResult> {
    if (this.solanaKeyId === undefined) {
      throw new SigningPolicyError('no_solana_key', 'No Solana operator signing key configured');
    }
    validateSolanaSweepInstructions(request, this.registry);
    const dailyCap = this.dailyGasFeeCaps[request.network];
    if (dailyCap !== undefined) {
      this.gasCapTracker.checkAndReserve(
        request.network,
        this.solanaKeyId,
        request.estimatedFeeLamports,
        dailyCap,
      );
    }
    return this.backend.signEd25519Message(this.solanaKeyId, request.serializedMessage);
  }

  /**
   * Validates, gas-cap checks, and signs a Sui PTB intent digest using the Sui secp256k1 key.
   */
  async signSuiSweep(input: {
    readonly network: string;
    readonly calls: readonly SuiMoveCallSummary[];
    readonly intentDigest32: Uint8Array;
    readonly estimatedGasMist: bigint;
  }): Promise<Secp256k1SignatureResult> {
    if (this.suiKeyId === undefined) {
      throw new SigningPolicyError('no_sui_key', 'No Sui operator signing key configured');
    }
    validateSuiSweepCalls(input.network, input.calls, this.registry);
    const dailyCap = this.dailyGasFeeCaps[input.network];
    if (dailyCap !== undefined) {
      this.gasCapTracker.checkAndReserve(
        input.network,
        this.suiKeyId,
        input.estimatedGasMist,
        dailyCap,
      );
    }
    return this.backend.signSecp256k1Digest(this.suiKeyId, input.intentDigest32);
  }
}
