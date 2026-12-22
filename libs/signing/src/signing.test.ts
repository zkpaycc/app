import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeId } from '@zkpay/core';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/family-evm/sweep';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  deriveSolanaDepositPda,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import { createRegistryClient, getSnapshot, type Snapshot } from '@zkpay/registry';
import { encodeFunctionData, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  DailyGasCapTracker,
  LocalDevKeyBackend,
  SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
  SigningPolicyError,
  SigningService,
  createSweeperSigningServiceFromEnv,
  decodeDerSecp256k1,
  validateEvacuateRequest,
  validateSolanaSweepInstructions,
  validateSuiSweepCalls,
} from './index.js';

// Foundry Anvil account #0 — public test vector from docs/05-backend/webhooks.md
const ANVIL_0_PRIV: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_0_ADDR: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const GOLDEN_BODY_HASH: Hex =
  '0xf2da176c42c24cd1d26c3265b7da22a331136aa18c577c777d426c681b27a650';
const GOLDEN_SIGNATURE: Hex =
  '0xff084378cc2d07e8546aadadd3a55604809054352a64e35f778be0ecbfe59b06734fe2b129833e86bf85f2a3034fc46311c2ca23f8146d31c04146a19a4bc3de1c';

const TEST_EVM_FACTORY: Address = '0xA1A1a1a1A1A1A1A1A1a1a1a1a1a1A1A1a1A1a1a1';
const TEST_SOL_PROGRAM = '11111111111111111111111111111112';
const TEST_SUI_REGISTRY =
  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TEST_SUI_PACKAGE =
  '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeTestRegistry() {
  const base = getSnapshot();
  const custom: Snapshot = {
    ...base,
    schemeDeployments: [
      ...base.schemeDeployments.filter(
        (d) =>
          !(d.caip2 === 'eip155:8453' && d.scheme === 'eip155/1') &&
          !(d.caip2 === 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' && d.scheme === 'solana/1') &&
          !(d.caip2 === 'sui:mainnet' && d.scheme === 'sui/1'),
      ),
      {
        caip2: 'eip155:8453',
        scheme: 'eip155/1',
        status: 'active',
        anchor: TEST_EVM_FACTORY,
        deployTx: '0x' + '0'.repeat(64),
        deployBlock: 1,
        treasury: '0x9999999999999999999999999999999999999999',
      },
      {
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        scheme: 'solana/1',
        status: 'active',
        anchor: TEST_SOL_PROGRAM,
        deployTx: '11111111111111111111111111111111',
        deployBlock: 1,
        treasury: '11111111111111111111111111111111',
      },
      {
        caip2: 'sui:mainnet',
        scheme: 'sui/1',
        status: 'active',
        anchor: TEST_SUI_REGISTRY,
        packageId: TEST_SUI_PACKAGE,
        deployTx: '11111111111111111111111111111111',
        deployBlock: 1,
        treasury: '0x' + '9'.repeat(64),
      },
    ],
  };
  return createRegistryClient(custom);
}

describe('@app/signing (SWP-03, WH-03)', () => {
  it('signs the golden EIP-712 webhook vector identically to docs/05-backend/webhooks.md', async () => {
    const backend = new LocalDevKeyBackend({
      nodeEnv: 'test',
      secp256k1Keys: { webhook: ANVIL_0_PRIV },
    });
    const service = new SigningService({
      backend,
      registry: makeTestRegistry(),
      webhookKeyIds: ['webhook'],
      nowSecondsFn: () => 1767176551,
    });

    const entries = await service.signWebhook({
      id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
      timestamp: 1767176551n,
      bodyHash: GOLDEN_BODY_HASH,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.signer).toBe(ANVIL_0_ADDR);
    expect(entries[0]?.signature).toBe(GOLDEN_SIGNATURE);
    expect(SigningService.formatWebhookSignatureHeader(entries)).toBe(
      `eip712v1,${ANVIL_0_ADDR},${GOLDEN_SIGNATURE}`,
    );
  });

  it('refuses invalid webhook id, clock skew >60s, and LocalDevKeyBackend in production', async () => {
    expect(
      () => new LocalDevKeyBackend({ nodeEnv: 'production', secp256k1Keys: { k: ANVIL_0_PRIV } }),
    ).toThrow(/forbidden/);

    const backend = new LocalDevKeyBackend({
      nodeEnv: 'test',
      secp256k1Keys: { webhook: ANVIL_0_PRIV },
    });
    const service = new SigningService({
      backend,
      registry: makeTestRegistry(),
      webhookKeyIds: ['webhook'],
      nowSecondsFn: () => 1767176551,
    });

    await expect(
      service.signWebhook({
        id: 'not_an_evt_id',
        timestamp: 1767176551n,
        bodyHash: GOLDEN_BODY_HASH,
      }),
    ).rejects.toBeInstanceOf(SigningPolicyError);

    await expect(
      service.signWebhook({
        id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
        timestamp: 1767176700n, // +149s skew
        bodyHash: GOLDEN_BODY_HASH,
      }),
    ).rejects.toMatchObject({ code: 'webhook_timestamp_skew' });
  });

  it('decodes ASN.1 DER signatures and normalizes high-s values to low-s', () => {
    // Craft a valid DER SEQUENCE with r = 1 and high s = n - 1
    const rBytes = Buffer.from([0x01]);
    const highS = Buffer.from(
      'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140',
      'hex',
    );
    // High bit set -> DER prefixes 0x00
    const sDer = Buffer.concat([Buffer.from([0x00]), highS]);
    const body = Buffer.concat([
      Buffer.from([0x02, rBytes.length]),
      rBytes,
      Buffer.from([0x02, sDer.length]),
      sDer,
    ]);
    const der = Buffer.concat([Buffer.from([0x30, body.length]), body]);

    const decoded = decodeDerSecp256k1(der);
    expect(decoded.r).toBe(1n);
    expect(decoded.s).toBe(1n); // n - (n - 1) = 1
    expect(decoded.normalizedFromHighS).toBe(true);
  });

  it('enforces EVM sweep allow-list, replacement bump >=12.5%, and daily gas fee cap', async () => {
    const backend = new LocalDevKeyBackend({
      nodeEnv: 'test',
      secp256k1Keys: { evm: ANVIL_0_PRIV },
    });
    const tracker = new DailyGasCapTracker(() => new Date('2026-12-20T00:00:00Z'));
    const service = new SigningService({
      backend,
      registry: makeTestRegistry(),
      evmKeyId: 'evm',
      dailyGasFeeCaps: { 'eip155:8453': 50_000_000_000_000_000n }, // 0.05 ETH
      gasCapTracker: tracker,
    });

    const sampleId =
      'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c';
    const sampleDigest: Hex =
      '0x3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437';
    const sampleDest: Address = '0x1111111111111111111111111111111111111111';

    const validData = encodeFunctionData({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      functionName: 'sweep',
      args: [sampleDest, sampleDigest, ['0x0000000000000000000000000000000000000000']],
    });

    const signed = await service.signEip155Sweep({
      network: 'eip155:8453',
      chainId: 8453,
      to: TEST_EVM_FACTORY,
      value: 0n,
      data: validData,
      nonce: 7n,
      gas: 200_000n,
      maxFeePerGas: 100_000_000_000n, // 0.02 ETH total max cost
      maxPriorityFeePerGas: 1_000_000_000n,
      paymentIds: [sampleId],
      maxFeePerGasCapWei: 200_000_000_000n,
    });
    expect(signed.signerAddress).toBe(ANVIL_0_ADDR);
    expect(signed.rawTxHex.startsWith('0x02')).toBe(true);
    expect(signed.txHash).toHaveLength(66);

    // Non-factory target refused
    await expect(
      service.signEip155Sweep({
        network: 'eip155:8453',
        chainId: 8453,
        to: '0x2222222222222222222222222222222222222222',
        value: 0n,
        data: validData,
        nonce: 8n,
        gas: 200_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        paymentIds: [sampleId],
        maxFeePerGasCapWei: 200_000_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'target_not_factory' });

    // Nonzero value refused
    await expect(
      service.signEip155Sweep({
        network: 'eip155:8453',
        chainId: 8453,
        to: TEST_EVM_FACTORY,
        value: 1n,
        data: validData,
        nonce: 8n,
        gas: 200_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        paymentIds: [sampleId],
        maxFeePerGasCapWei: 200_000_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'nonzero_value' });

    // Replacement bump <12.5% refused
    await expect(
      service.signEip155Sweep({
        network: 'eip155:8453',
        chainId: 8453,
        to: TEST_EVM_FACTORY,
        value: 0n,
        data: validData,
        nonce: 7n,
        gas: 200_000n,
        maxFeePerGas: 105_000_000_000n, // only +5%
        maxPriorityFeePerGas: 1_050_000_000n,
        paymentIds: [sampleId],
        maxFeePerGasCapWei: 200_000_000_000n,
        replaces: {
          network: 'eip155:8453',
          signerAddress: ANVIL_0_ADDR,
          status: 'broadcast',
          nonce: 7n,
          maxFeePerGas: 100_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        },
      }),
    ).rejects.toMatchObject({ code: 'replace_bump_too_small' });

    // Exceeding daily gas fee cap refused (already spent 0.02 ETH, requesting 0.04 ETH > 0.05 ETH)
    await expect(
      service.signEip155Sweep({
        network: 'eip155:8453',
        chainId: 8453,
        to: TEST_EVM_FACTORY,
        value: 0n,
        data: validData,
        nonce: 8n,
        gas: 200_000n,
        maxFeePerGas: 200_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        paymentIds: [sampleId],
        maxFeePerGasCapWei: 200_000_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'daily_gas_cap_exceeded' });
  });

  it('validates Solana, Sui, and Evacuate allow-lists strictly', () => {
    const registry = makeTestRegistry();
    const programBytes = parseSolanaAddress(TEST_SOL_PROGRAM);
    const mintBytes = Uint8Array.from(Buffer.alloc(32, 0x22));
    const destBytes = Uint8Array.from(Buffer.alloc(32, 0x33));
    const solId = encodeId({
      family: 3,
      scheme: 1,
      networkRef: Uint8Array.from(
        Buffer.from('45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0', 'hex'),
      ),
      anchor: programBytes,
      destination: destBytes,
      nonce: Uint8Array.from(Buffer.alloc(16, 0x44)),
      terms: [{ tag: 1, value: Uint8Array.from([0, ...mintBytes]) }],
    });
    const payloadDigest = keccak_256(
      Uint8Array.from([
        2, 3, 1, 32,
        ...Buffer.from('45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0', 'hex'),
        32, ...programBytes,
        32, ...destBytes,
        ...Buffer.alloc(16, 0x44),
        1, 33, 0, ...mintBytes,
      ]),
    );
    const depositPda = deriveSolanaDepositPda(programBytes, destBytes, payloadDigest).addressBytes;
    const depositAta = deriveSolanaAta(
      depositPda,
      parseSolanaAddress('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
      mintBytes,
    ).address;
    // Also confirm swapped (mint, tokenProgram) does NOT pass the allowlist!
    const swappedBogusAta = deriveSolanaAta(
      depositPda,
      mintBytes,
      parseSolanaAddress('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    ).address;
    expect(swappedBogusAta).not.toBe(depositAta);

    expect(() => { validateSolanaSweepInstructions(
        {
          network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          paymentIds: [solId],
          estimatedFeeLamports: 10_000n,
          instructions: [
            { programId: SOLANA_COMPUTE_BUDGET_PROGRAM_ID, data: Uint8Array.from([2]), accountAddresses: [] },
            {
              programId: ASSOCIATED_TOKEN_PROGRAM_ID,
              data: Uint8Array.from([1]),
              accountAddresses: ['payer', depositAta],
            },
            { programId: TEST_SOL_PROGRAM, data: Uint8Array.from([1]), accountAddresses: [] },
          ],
        },
        registry,
      ); },
    ).not.toThrow();

    expect(() => { validateSolanaSweepInstructions(
        {
          network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          paymentIds: [solId],
          estimatedFeeLamports: 10_000n,
          instructions: [
            { programId: '11111111111111111111111111111111', data: Uint8Array.from([2]), accountAddresses: [] },
          ],
        },
        registry,
      ); },
    ).toThrow(SigningPolicyError);

    expect(() => { validateSuiSweepCalls(
        'sui:mainnet',
        [{ packageId: TEST_SUI_PACKAGE, module: 'deposit', functionName: 'sweep_coins' }],
        registry,
      ); },
    ).not.toThrow();

    // Must reject calling the Registry object ID (`anchor`) as a Move packageId!
    expect(() => { validateSuiSweepCalls(
        'sui:mainnet',
        [{ packageId: TEST_SUI_REGISTRY, module: 'deposit', functionName: 'sweep_coins' }],
        registry,
      ); },
    ).toThrow(SigningPolicyError);

    expect(() => { validateSolanaSweepInstructions(
        {
          network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          paymentIds: [solId],
          estimatedFeeLamports: 10_000n,
          instructions: [
            {
              programId: ASSOCIATED_TOKEN_PROGRAM_ID,
              data: Uint8Array.from([1]),
              accountAddresses: ['payer', swappedBogusAta],
            },
          ],
        },
        registry,
      ); },
    ).toThrow(SigningPolicyError);

    expect(() => { validateSuiSweepCalls(
        'sui:mainnet',
        [{ packageId: TEST_SUI_PACKAGE, module: 'deposit', functionName: 'drain_all' }],
        registry,
      ); },
    ).toThrow(SigningPolicyError);

    expect(() => { validateEvacuateRequest({ to: ANVIL_0_ADDR, data: new Uint8Array(), evacuateTo: undefined }); },
    ).toThrow(/evacuate_disabled/);

    expect(() => { validateEvacuateRequest({
        to: ANVIL_0_ADDR,
        data: new Uint8Array([0x01]),
        evacuateTo: ANVIL_0_ADDR,
      }); },
    ).toThrow(/evacuate_nonempty_data/);

    expect(() => { validateEvacuateRequest({
        to: ANVIL_0_ADDR,
        data: new Uint8Array(),
        evacuateTo: ANVIL_0_ADDR,
      }); },
    ).not.toThrow();
  });

  it('SWP-03: exposes family signer addresses without dummy signing, wires dailyGasFeeCaps from env, and enforces signEvacuate()', async () => {
    const evmEvacTarget: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const edSeed = Array.from(new Uint8Array(32).fill(7));

    const svcWithoutEvac = createSweeperSigningServiceFromEnv({
      env: {
        LOCAL_EVM_PRIVATE_KEY: ANVIL_0_PRIV,
        LOCAL_SOLANA_KEYPAIR_JSON: JSON.stringify(edSeed),
        LOCAL_SUI_PRIVATE_KEY: ANVIL_0_PRIV,
        SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ 'eip155:8453': '1000000000000000' }),
      },
      nodeEnv: 'test',
      signerBackend: 'local-dev',
      registry: makeTestRegistry(),
    });
    expect(svcWithoutEvac).toBeDefined();

    // Address getters resolve cleanly without signing any tx or consuming gas cap
    expect(await svcWithoutEvac?.getEvmSignerAddress()).toBe(ANVIL_0_ADDR);
    const solAddr = await svcWithoutEvac?.getSolanaSignerAddress();
    expect(solAddr).toBeTruthy();
    const suiAddr = await svcWithoutEvac?.getSuiSignerAddress();
    expect(suiAddr).toMatch(/^0x[0-9a-f]{64}$/);

    // Evacuate refused while SIGNER_EVACUATE_TO is unset
    await expect(
      svcWithoutEvac?.signEvacuate({
        network: 'eip155:8453',
        chainId: 8453,
        to: evmEvacTarget,
        value: 10_000_000_000_000_000n,
        nonce: 0n,
        gas: 21_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        maxFeePerGasCapWei: 50_000_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'evacuate_disabled' });

    // With SIGNER_EVACUATE_TO set: mismatched target refused, cap exceeded refused, valid transfer signed
    const svcWithEvac = createSweeperSigningServiceFromEnv({
      env: {
        LOCAL_EVM_PRIVATE_KEY: ANVIL_0_PRIV,
        SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ 'eip155:8453': '500000000000000' }),
        SIGNER_EVACUATE_TO: evmEvacTarget,
      },
      nodeEnv: 'test',
      signerBackend: 'local-dev',
      registry: makeTestRegistry(),
    });

    await expect(
      svcWithEvac?.signEvacuate({
        network: 'eip155:8453',
        chainId: 8453,
        to: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
        value: 1_000_000n,
        nonce: 0n,
        gas: 21_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        maxFeePerGasCapWei: 50_000_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'evacuate_target_mismatch' });

    const evacSigned = await svcWithEvac?.signEvacuate({
      network: 'eip155:8453',
      chainId: 8453,
      to: evmEvacTarget,
      value: 100_000_000_000_000_000n,
      nonce: 2n,
      gas: 21_000n,
      maxFeePerGas: 10_000_000_000n, // 0.00021 ETH <= 0.0005 ETH daily cap
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGasCapWei: 50_000_000_000n,
    });
    expect(evacSigned?.signerAddress).toBe(ANVIL_0_ADDR);
    expect(evacSigned?.rawTxHex.startsWith('0x02')).toBe(true);

    // Second evacuate breaches the wired env daily gas cap
    await expect(
      svcWithEvac?.signEvacuate({
        network: 'eip155:8453',
        chainId: 8453,
        to: evmEvacTarget,
        value: 100_000_000_000_000_000n,
        nonce: 3n,
        gas: 21_000n,
        maxFeePerGas: 20_000_000_000n, // +0.00042 ETH -> 0.00063 ETH > 0.0005 ETH
        maxPriorityFeePerGas: 1_000_000_000n,
        maxFeePerGasCapWei: 50_000_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'daily_gas_cap_exceeded' });
  });

  it('SWP-09: signs Sui transaction bytes using sha256(blake2b(intent || txBytes)) verified by Secp256k1PublicKey.verifyTransaction', async () => {
    const backend = new LocalDevKeyBackend({
      nodeEnv: 'test',
      secp256k1Keys: { sui: ANVIL_0_PRIV },
    });
    const service = new SigningService({
      backend,
      registry: makeTestRegistry(),
      suiKeyId: 'sui',
    });

    const txBytes = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
    const signed = await service.signSuiSweep({
      network: 'sui:mainnet',
      calls: [{ packageId: TEST_SUI_PACKAGE, module: 'deposit', functionName: 'sweep_coins' }],
      txBytes,
      estimatedGasMist: 5_000_000n,
    });

    const pub = new Secp256k1PublicKey(signed.compressedPublicKey);
    expect(signed.suiAddress).toBe(pub.toSuiAddress());
    expect(await pub.verifyTransaction(txBytes, signed.serializedSignature)).toBe(true);
    expect(
      await pub.verifyTransaction(Uint8Array.from([0x00, 0x01]), signed.serializedSignature),
    ).toBe(false);

    await expect(
      service.signSuiSweep({
        network: 'sui:mainnet',
        calls: [{ packageId: TEST_SUI_PACKAGE, module: 'deposit', functionName: 'sweep_coins' }],
        txBytes,
        intentDigest32: new Uint8Array(32).fill(1),
        estimatedGasMist: 5_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'sui_digest_mismatch' });

    await expect(
      service.signSuiSweep({
        network: 'sui:mainnet',
        calls: [{ packageId: TEST_SUI_PACKAGE, module: 'deposit', functionName: 'sweep_coins' }],
        estimatedGasMist: 5_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'missing_sui_payload' });
  });
});
