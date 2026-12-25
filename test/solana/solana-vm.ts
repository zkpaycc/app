import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  decodeSolanaPubkeyRaw,
  deriveSolanaAta,
  deriveSolanaDepositPda,
  findProgramAddressSync,
  formatSolanaAddress,
  schemeConstants,
} from '@zkpay/sdk/solana';
import {
  AccountRole,
  addSignersToInstruction,
  address,
  appendTransactionMessageInstructions,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
  type AccountMeta,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from 'litesvm';

const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const MEMO_PROGRAM = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const LOOKUP_TABLE_PROGRAM = address('AddressLookupTab1e1111111111111111111111111');
const CPI_PROXY = address('CpiProxy11111111111111111111111111111111111');
const TRANSFER_HOOK = address('HookTest111111111111111111111111111111111111');

const LOOKUP_TABLE_HEADER_LENGTH = 56;
const TOKEN_ACCOUNT_LENGTH = 165;
const TRANSFER_FEE_CONFIG_EXTENSION = 1;
const TRANSFER_HOOK_EXTENSION = 14;
const MINT_DECIMALS = 6;

const base58 = getBase58Decoder();

export interface RpcCompiledInstruction {
  readonly programIdIndex: number;
  readonly accounts: readonly number[];
  readonly data: string;
  readonly stackHeight: number;
}

export interface RpcTokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner: string;
  readonly programId: string;
  readonly uiTokenAmount: { readonly amount: string; readonly decimals: number };
}

/** The fields the monitor reads from `getTransaction` with `encoding: 'json'`. */
export interface RpcTransaction {
  readonly transaction: {
    readonly signatures: readonly string[];
    readonly message: {
      readonly accountKeys: readonly string[];
      readonly instructions: readonly RpcCompiledInstruction[];
    };
  };
  readonly meta: {
    readonly err: unknown;
    readonly preBalances: readonly number[];
    readonly postBalances: readonly number[];
    readonly preTokenBalances: readonly RpcTokenBalance[];
    readonly postTokenBalances: readonly RpcTokenBalance[];
    readonly innerInstructions: readonly {
      readonly index: number;
      readonly instructions: readonly RpcCompiledInstruction[];
    }[];
    readonly loadedAddresses: {
      readonly writable: readonly string[];
      readonly readonly: readonly string[];
    };
    readonly logMessages: readonly string[];
  };
}

export interface ZkpayDeposit {
  readonly digest: Uint8Array;
  readonly destination: Address;
  readonly address: Address;
}

export interface Mint {
  readonly address: Address;
  readonly tokenProgram: Address;
}

function readProgram(file: string): Uint8Array {
  return readFileSync(fileURLToPath(new URL(`./programs/${file}`, import.meta.url)));
}

function u64(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}

function addressBytes(value: Address): Buffer {
  return Buffer.from(getAddressEncoder().encode(value));
}

function writable(account: Address): AccountMeta {
  return { address: account, role: AccountRole.WRITABLE };
}

function readonly(account: Address): AccountMeta {
  return { address: account, role: AccountRole.READONLY };
}

function signer(account: Address): AccountMeta {
  return { address: account, role: AccountRole.WRITABLE_SIGNER };
}

function encodeMint(authority: Address): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(1, 0);
  addressBytes(authority).copy(data, 4);
  data[44] = MINT_DECIMALS;
  data[45] = 1;
  data.writeUInt32LE(1, 46);
  addressBytes(authority).copy(data, 50);
  return data;
}

function encodeTokenAccount(owner: Address, mint: Mint): Buffer {
  const initializedStateOffset = 108;
  const data = Buffer.alloc(TOKEN_ACCOUNT_LENGTH);
  addressBytes(mint.address).copy(data, 0);
  addressBytes(owner).copy(data, 32);
  data[initializedStateOffset] = 1;
  return data;
}

function withMintExtension(base: Buffer, type: number, value: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(type, 0);
  header.writeUInt16LE(value.length, 2);
  return Buffer.concat([base, Buffer.alloc(TOKEN_ACCOUNT_LENGTH - base.length), Buffer.from([1]), header, value]);
}

function encodeTransferFeeConfig(basisPoints: number): Buffer {
  const olderFeeOffset = 72;
  const newerFeeOffset = 90;
  const config = Buffer.alloc(108);
  for (const offset of [olderFeeOffset, newerFeeOffset]) {
    config.writeBigUInt64LE(2n ** 64n - 1n, offset + 8);
    config.writeUInt16LE(basisPoints, offset + 16);
  }
  return config;
}

/**
 * Runs transactions against the zkpay program in LiteSVM and reports them the way
 * Solana's `getTransaction` does.
 */
export class SolanaVm {
  private constructor(
    readonly svm: LiteSVM,
    readonly programId: Address,
    private readonly payer: KeyPairSigner,
    readonly treasury: Address,
  ) {}

  static async create(programId: string): Promise<SolanaVm> {
    const svm = new LiteSVM();
    const payer = await generateKeyPairSigner();
    const treasury = address(schemeConstants().treasury);
    svm.addProgram(address(programId), readProgram('zkpay.so'));
    svm.addProgram(TRANSFER_HOOK, readProgram('zkpay_test_hook.so'));
    svm.addProgram(CPI_PROXY, readProgram('cpi_proxy.so'));
    svm.airdrop(payer.address, lamports(1_000_000_000_000n));
    svm.airdrop(treasury, lamports(1_000_000_000n));
    return new SolanaVm(svm, address(programId), payer, treasury);
  }

  get payerAddress(): Address {
    return this.payer.address;
  }

  /** The smallest balance the runtime lets an empty account keep. */
  get rentMinimum(): bigint {
    return this.svm.minimumBalanceForRentExemption(0n);
  }

  fundWallet(wallet: Address, amount = 1_000_000_000n): void {
    this.svm.airdrop(wallet, lamports(amount));
  }

  setLamports(wallet: Address, amount: bigint): void {
    this.svm.setAccount({
      address: wallet,
      programAddress: SYSTEM_PROGRAM,
      data: new Uint8Array(),
      executable: false,
      lamports: lamports(amount),
      space: 0n,
    });
  }

  tokenBalance(owner: Address, mint: Mint): bigint {
    const [balance] = this.tokenBalances([this.tokenAccount(owner, mint)]);
    return BigInt(balance?.uiTokenAmount.amount ?? 0);
  }

  deposit(destination: Address, digest: Uint8Array): ZkpayDeposit {
    const pda = deriveSolanaDepositPda(
      decodeSolanaPubkeyRaw(this.programId),
      decodeSolanaPubkeyRaw(destination),
      digest,
    );
    return { digest, destination, address: address(pda.address) };
  }

  tokenAccount(owner: Address, mint: Mint): Address {
    const ata = deriveSolanaAta(
      decodeSolanaPubkeyRaw(owner),
      decodeSolanaPubkeyRaw(mint.tokenProgram),
      decodeSolanaPubkeyRaw(mint.address),
    );
    return address(ata.address);
  }

  async createMint(tokenProgram: string = TOKEN_PROGRAM_ID): Promise<Mint> {
    return this.installMint(tokenProgram, encodeMint(this.payer.address));
  }

  /** Installs a mint of the token program at an address that is known already. */
  createMintAt(at: string): Mint {
    return this.installMintAt(address(at), TOKEN_PROGRAM_ID, encodeMint(this.payer.address));
  }

  /** Creates a token account that belongs to `owner` but is not its associated one. */
  async createOtherTokenAccount(owner: Address, mint: Mint): Promise<Address> {
    const account = (await generateKeyPairSigner()).address;
    this.installAccount(account, mint.tokenProgram, encodeTokenAccount(owner, mint));
    return account;
  }

  async createTransferFeeMint(basisPoints: number): Promise<Mint> {
    const at = (await generateKeyPairSigner()).address;
    return this.installExtendedMint(
      at,
      TRANSFER_FEE_CONFIG_EXTENSION,
      encodeTransferFeeConfig(basisPoints),
    );
  }

  installExtendedMint(at: Address, extension: number, value: Buffer): Mint {
    const data = withMintExtension(encodeMint(this.payer.address), extension, value);
    return this.installMintAt(at, TOKEN_2022_PROGRAM_ID, data);
  }

  /** Creates a mint whose transfers call the test hook, plus the hook accounts a sweep must pass. */
  async createHookMint(deposit: ZkpayDeposit): Promise<{ readonly mint: Mint; readonly extras: readonly AccountMeta[] }> {
    const hookConfig = Buffer.concat([Buffer.alloc(32), addressBytes(TRANSFER_HOOK)]);
    const mint = await this.installMint(
      TOKEN_2022_PROGRAM_ID,
      withMintExtension(encodeMint(this.payer.address), TRANSFER_HOOK_EXTENSION, hookConfig),
    );

    const hookPda = (...seeds: Uint8Array[]): Address =>
      address(formatSolanaAddress(findProgramAddressSync(seeds, decodeSolanaPubkeyRaw(TRANSFER_HOOK))[0]));
    const extraMetas = hookPda(Buffer.from('extra-account-metas'), addressBytes(mint.address));
    this.installAccount(extraMetas, TRANSFER_HOOK, encodeHookExtraMetas());

    const counters = [deposit.destination, this.treasury].map((owner) =>
      hookPda(Buffer.from('hook-dest'), addressBytes(this.tokenAccount(owner, mint))),
    );
    for (const counter of counters) this.installAccount(counter, TRANSFER_HOOK, Buffer.alloc(9));

    return {
      mint,
      extras: [readonly(TRANSFER_HOOK), readonly(extraMetas), ...counters.map(writable)],
    };
  }

  createLookupTable(at: Address, addresses: readonly Address[]): Record<Address, Address[]> {
    const header = Buffer.alloc(LOOKUP_TABLE_HEADER_LENGTH);
    header.writeUInt32LE(1, 0);
    header.writeBigUInt64LE(2n ** 64n - 1n, 4);
    this.installAccount(at, LOOKUP_TABLE_PROGRAM, Buffer.concat([header, ...addresses.map(addressBytes)]));
    return { [at]: [...addresses] };
  }

  transferSol(to: Address, amount: bigint): Instruction {
    const discriminator = Buffer.alloc(4);
    discriminator.writeUInt32LE(2);
    return {
      programAddress: SYSTEM_PROGRAM,
      accounts: [signer(this.payer.address), writable(to)],
      data: Buffer.concat([discriminator, u64(amount)]),
    };
  }

  createTokenAccount(owner: Address, mint: Mint): Instruction {
    return {
      programAddress: ATA_PROGRAM,
      accounts: [
        signer(this.payer.address),
        writable(this.tokenAccount(owner, mint)),
        readonly(owner),
        readonly(mint.address),
        readonly(SYSTEM_PROGRAM),
        readonly(mint.tokenProgram),
      ],
      data: Uint8Array.of(1),
    };
  }

  mintTo(owner: Address, mint: Mint, amount: bigint): Instruction {
    return this.mintToAccount(this.tokenAccount(owner, mint), mint, amount);
  }

  mintToAccount(account: Address, mint: Mint, amount: bigint): Instruction {
    return {
      programAddress: mint.tokenProgram,
      accounts: [
        writable(mint.address),
        writable(account),
        signer(this.payer.address),
      ],
      data: Buffer.concat([Buffer.from([7]), u64(amount)]),
    };
  }

  /** Creates the owner's token account when it is missing and mints `amount` into it. */
  payToken(owner: Address, mint: Mint, amount: bigint): Instruction[] {
    return [this.createTokenAccount(owner, mint), this.mintTo(owner, mint, amount)];
  }

  freeze(owner: Address, mint: Mint): Instruction {
    return this.freezeAccount(this.tokenAccount(owner, mint), mint);
  }

  freezeAccount(account: Address, mint: Mint): Instruction {
    return {
      programAddress: mint.tokenProgram,
      accounts: [
        writable(account),
        readonly(mint.address),
        signer(this.payer.address),
      ],
      data: Uint8Array.of(10),
    };
  }

  emptyMemo(): Instruction {
    return { programAddress: MEMO_PROGRAM, accounts: [], data: new Uint8Array() };
  }

  /** A harmless system instruction that lists `accounts` without using them. */
  mention(...accounts: Address[]): Instruction {
    const noop = this.transferSol(this.payer.address, 0n);
    return { ...noop, accounts: [...(noop.accounts ?? []), ...accounts.map(readonly)] };
  }

  sweepNative(deposit: ZkpayDeposit): Instruction {
    return {
      programAddress: this.programId,
      accounts: [
        writable(deposit.address),
        writable(deposit.destination),
        writable(this.treasury),
        readonly(SYSTEM_PROGRAM),
      ],
      data: Buffer.concat([Buffer.from([0]), deposit.digest]),
    };
  }

  /** Sweeps the associated token account of the deposit unless `account` names another one. */
  sweepToken(
    deposit: ZkpayDeposit,
    mint: Mint,
    {
      account = this.tokenAccount(deposit.address, mint),
      extras = [],
    }: { readonly account?: Address; readonly extras?: readonly AccountMeta[] } = {},
  ): Instruction {
    return {
      programAddress: this.programId,
      accounts: [
        signer(this.payer.address),
        readonly(deposit.address),
        writable(account),
        readonly(mint.address),
        readonly(deposit.destination),
        writable(this.tokenAccount(deposit.destination, mint)),
        writable(this.tokenAccount(this.treasury, mint)),
        readonly(mint.tokenProgram),
        readonly(ATA_PROGRAM),
        readonly(SYSTEM_PROGRAM),
        ...extras,
      ],
      data: Buffer.concat([Buffer.from([1]), deposit.digest]),
    };
  }

  /** Wraps an instruction so that another program makes the call. */
  viaCpi(instruction: Instruction): Instruction {
    return {
      programAddress: CPI_PROXY,
      accounts: [readonly(instruction.programAddress), ...(instruction.accounts ?? [])],
      ...(instruction.data !== undefined ? { data: instruction.data } : {}),
    };
  }

  /** A call of the system program from another program, with more data than a transaction can hold. */
  callWithLongData(length = 10_000): Instruction {
    const noop = this.viaCpi(this.transferSol(this.payer.address, 0n));
    return { ...noop, data: Uint8Array.from([...(noop.data ?? []), ...Buffer.alloc(length, 0xff)]) };
  }

  /** Runs a transaction that must succeed. */
  async run(
    instructions: readonly Instruction[],
    lookupTables: Record<Address, Address[]> = {},
  ): Promise<RpcTransaction> {
    const tx = await this.runAny(instructions, lookupTables);
    if (tx.meta.err !== null) throw new Error(`Transaction failed: ${tx.meta.logMessages.join('\n')}`);
    return tx;
  }

  async runAny(
    instructions: readonly Instruction[],
    lookupTables: Record<Address, Address[]> = {},
  ): Promise<RpcTransaction> {
    this.svm.expireBlockhash();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(this.payer, m),
      (m) => this.svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
      (m) =>
        appendTransactionMessageInstructions(
          instructions.map((ix) => addSignersToInstruction([this.payer], ix)),
          m,
        ),
      (m) => compressTransactionMessageUsingAddressLookupTables(m, lookupTables),
    );
    const signed = await signTransactionMessageWithSigners(message);
    const compiled = getCompiledTransactionMessageDecoder().decode(signed.messageBytes);
    if (compiled.version !== 0) throw new Error('Expected a version 0 message');

    const lookups = compiled.addressTableLookups ?? [];
    const loadedFrom = (table: Address, indexes: readonly number[]): Address[] =>
      indexes.map((i) => {
        const found = lookupTables[table]?.[i];
        if (found === undefined) throw new Error(`Lookup table ${table} has no entry ${String(i)}`);
        return found;
      });
    const loadedAddresses = {
      writable: lookups.flatMap((l) => loadedFrom(l.lookupTableAddress, l.writableIndexes)),
      readonly: lookups.flatMap((l) => loadedFrom(l.lookupTableAddress, l.readonlyIndexes)),
    };
    const keys = [
      ...compiled.staticAccounts,
      ...loadedAddresses.writable,
      ...loadedAddresses.readonly,
    ];

    const preBalances = this.lamportBalances(keys);
    const preTokenBalances = this.tokenBalances(keys);
    const outcome = this.svm.sendTransaction(signed);
    const failed = outcome instanceof FailedTransactionMetadata;
    const meta: TransactionMetadata = failed ? outcome.meta() : outcome;

    return {
      transaction: {
        signatures: [base58.decode(meta.signature())],
        message: {
          accountKeys: [...compiled.staticAccounts],
          instructions: compiled.instructions.map((ix) => ({
            programIdIndex: ix.programAddressIndex,
            accounts: [...(ix.accountIndices ?? [])],
            data: base58.decode(ix.data ?? new Uint8Array()),
            stackHeight: 1,
          })),
        },
      },
      meta: {
        err: failed ? { InstructionError: outcome.toString() } : null,
        preBalances,
        postBalances: this.lamportBalances(keys),
        preTokenBalances,
        postTokenBalances: this.tokenBalances(keys),
        innerInstructions: meta.innerInstructions().flatMap((inner, index) =>
          inner.length === 0
            ? []
            : [
                {
                  index,
                  instructions: inner.map((entry) => ({
                    programIdIndex: entry.instruction().programIdIndex(),
                    accounts: [...entry.instruction().accounts()],
                    data: base58.decode(entry.instruction().data()),
                    stackHeight: entry.stackHeight(),
                  })),
                },
              ],
        ),
        loadedAddresses,
        logMessages: meta.logs(),
      },
    };
  }

  private lamportBalances(keys: readonly Address[]): number[] {
    return keys.map((key) => Number(this.svm.getBalance(key) ?? 0n));
  }

  private tokenBalances(keys: readonly Address[]): RpcTokenBalance[] {
    return keys.flatMap((key, accountIndex) => {
      const account = this.svm.getAccount(key);
      if (!account.exists) return [];
      const isTokenAccount =
        (account.programAddress === TOKEN_PROGRAM_ID && account.data.length === TOKEN_ACCOUNT_LENGTH) ||
        (account.programAddress === TOKEN_2022_PROGRAM_ID &&
          account.data.length >= TOKEN_ACCOUNT_LENGTH &&
          (account.data.length === TOKEN_ACCOUNT_LENGTH || account.data[TOKEN_ACCOUNT_LENGTH] === 2));
      if (!isTokenAccount) return [];
      const data = Buffer.from(account.data);
      return [
        {
          accountIndex,
          mint: base58.decode(data.subarray(0, 32)),
          owner: base58.decode(data.subarray(32, 64)),
          programId: account.programAddress,
          uiTokenAmount: {
            amount: data.readBigUInt64LE(64).toString(10),
            decimals: MINT_DECIMALS,
          },
        },
      ];
    });
  }

  private async installMint(tokenProgram: string, data: Buffer): Promise<Mint> {
    return this.installMintAt((await generateKeyPairSigner()).address, tokenProgram, data);
  }

  private installMintAt(at: Address, tokenProgram: string, data: Buffer): Mint {
    const mint = { address: at, tokenProgram: address(tokenProgram) };
    this.installAccount(mint.address, mint.tokenProgram, data);
    return mint;
  }

  private installAccount(at: Address, owner: Address, data: Buffer): void {
    this.svm.setAccount({
      address: at,
      programAddress: owner,
      data: Uint8Array.from(data),
      executable: false,
      lamports: lamports(this.svm.minimumBalanceForRentExemption(BigInt(data.length))),
      space: BigInt(data.length),
    });
  }
}

/** One extra account per transfer: the PDA `["hook-dest", destination token account]`. */
function encodeHookExtraMetas(): Buffer {
  const executeDiscriminator = Buffer.from([105, 37, 101, 197, 75, 251, 102, 26]);
  const meta = Buffer.alloc(35);
  meta.set([1, 1, 9], 0);
  meta.write('hook-dest', 3);
  meta.set([3, 2], 12);
  meta.set([0, 1], 33);
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32LE(4 + meta.length, 0);
  lengths.writeUInt32LE(1, 4);
  return Buffer.concat([executeDiscriminator, lengths, meta]);
}
