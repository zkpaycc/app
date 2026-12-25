import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@zkpay/sdk/solana';

const MINT_LENGTH = 82;
const ACCOUNT_TYPE_OFFSET = 165;
const MINT_ACCOUNT = 1;
const ENTRY_HEADER_LENGTH = 4;
const FROZEN = 2;
const NO_EXTENSION = 0;

const DEFAULT_ACCOUNT_STATE = 6;
const NON_TRANSFERABLE = 9;
const TRANSFER_HOOK = 14;
const PAUSABLE = 26;

export interface SolanaAccount {
  readonly owner: string;
  readonly data: Uint8Array;
}

/** The issuer of such a mint could hold up a sweep, or run code in it. */
export function findMintProblem(mint: SolanaAccount): string | null {
  if (mint.owner === TOKEN_PROGRAM_ID) return null;
  if (mint.owner !== TOKEN_2022_PROGRAM_ID) return 'No token program owns the mint';
  const extensions = readExtensions(Buffer.from(mint.data));
  if (extensions === null) return 'The extensions of the mint cannot be read';
  if (extensions.has(PAUSABLE)) return 'The issuer can pause the token';
  if (extensions.has(NON_TRANSFERABLE)) return 'The token cannot be transferred';
  if (extensions.get(DEFAULT_ACCOUNT_STATE)?.[0] === FROZEN) {
    return 'New accounts of the token are frozen';
  }
  const hookProgram = extensions.get(TRANSFER_HOOK)?.subarray(32, 64);
  return hookProgram?.some((byte) => byte !== 0) ? 'Transfers of the token run other code' : null;
}

function readExtensions(data: Buffer): ReadonlyMap<number, Buffer> | null {
  const extensions = new Map<number, Buffer>();
  if (data.length === MINT_LENGTH) return extensions;
  if (data[ACCOUNT_TYPE_OFFSET] !== MINT_ACCOUNT) return null;
  let offset = ACCOUNT_TYPE_OFFSET + 1;
  while (offset + ENTRY_HEADER_LENGTH <= data.length) {
    const type = data.readUInt16LE(offset);
    if (type === NO_EXTENSION) break;
    const start = offset + ENTRY_HEADER_LENGTH;
    const end = start + data.readUInt16LE(offset + 2);
    if (end > data.length) return null;
    extensions.set(type, data.subarray(start, end));
    offset = end;
  }
  return extensions;
}
