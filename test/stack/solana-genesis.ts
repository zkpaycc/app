import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  address,
  getAddressEncoder,
  getBase64Decoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from '@solana/kit';
import { TOKEN_PROGRAM_ADDRESS, getMintEncoder } from '@solana-program/token';
import { BPF_LOADER_UPGRADEABLE_ID } from '@zkpay/sdk/solana';
import { USDC } from './solana-bank.js';

const LOADER = address(BPF_LOADER_UPGRADEABLE_ID);
const PROGRAM_CODE = new URL('../solana/programs/zkpay.so', import.meta.url);
const KIND_PROGRAM = 2;
const KIND_PROGRAM_DATA = 3;
/** The kind, then the slot of the deploy, then no upgrade authority. */
const PROGRAM_DATA_HEADER_BYTES = 4 + 8 + 33;

interface GenesisAccount {
  readonly address: Address;
  readonly owner: Address;
  readonly data: ReadonlyUint8Array;
  readonly executable?: boolean;
}

/**
 * The validator's own `--bpf-program` leaves an upgrade authority in the account, and the service
 * refuses such a program.
 */
export async function writeGenesis(
  folder: string,
  { bank, programId }: { readonly bank: Address; readonly programId: Address },
): Promise<void> {
  await mkdir(folder);
  const accounts = [describeUsdc(bank), ...(await describeProgram(programId))];
  await Promise.all(
    accounts.map((account) =>
      writeFile(join(folder, `${account.address}.json`), JSON.stringify(toSolanaCliFormat(account))),
    ),
  );
}

function describeUsdc(mintAuthority: Address): GenesisAccount {
  return {
    address: USDC,
    owner: TOKEN_PROGRAM_ADDRESS,
    data: getMintEncoder().encode({
      mintAuthority,
      supply: 0n,
      decimals: 6,
      isInitialized: true,
      freezeAuthority: null,
    }),
  };
}

async function describeProgram(programId: Address): Promise<GenesisAccount[]> {
  const seed = getAddressEncoder().encode(programId);
  const [codeAddress] = await getProgramDerivedAddress({ programAddress: LOADER, seeds: [seed] });
  const program = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from(getAddressEncoder().encode(codeAddress)),
  ]);
  program.writeUInt32LE(KIND_PROGRAM);
  const code = Buffer.concat([Buffer.alloc(PROGRAM_DATA_HEADER_BYTES), await readFile(PROGRAM_CODE)]);
  code.writeUInt32LE(KIND_PROGRAM_DATA);
  return [
    { address: programId, owner: LOADER, data: program, executable: true },
    { address: codeAddress, owner: LOADER, data: code },
  ];
}

function toSolanaCliFormat({ address: pubkey, owner, data, executable = false }: GenesisAccount): object {
  return {
    pubkey,
    account: {
      lamports: 1_000_000_000,
      data: [getBase64Decoder().decode(data), 'base64'],
      owner,
      executable,
      rentEpoch: 0,
      space: data.length,
    },
  };
}
