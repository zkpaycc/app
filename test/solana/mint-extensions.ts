const ACCOUNT_TYPE_OFFSET = 165;
const MINT_ACCOUNT = 1;

export type MintExtension = readonly [type: number, value: Uint8Array];

export const PAUSABLE: MintExtension = [26, new Uint8Array(33)];
export const HOOK_WITHOUT_PROGRAM = transferHook(new Uint8Array(32));

export function transferFee(basisPoints: number): MintExtension {
  const olderFeeOffset = 72;
  const newerFeeOffset = 90;
  const config = Buffer.alloc(108);
  for (const offset of [olderFeeOffset, newerFeeOffset]) {
    config.writeBigUInt64LE(2n ** 64n - 1n, offset + 8);
    config.writeUInt16LE(basisPoints, offset + 16);
  }
  return [1, config];
}

export function transferHook(program: Uint8Array): MintExtension {
  const authority = new Uint8Array(32);
  return [14, Buffer.concat([authority, program])];
}

/** Lays the mint out as the Token-2022 program does. */
export function extendMint(mint: Buffer, ...extensions: readonly MintExtension[]): Buffer {
  const entries = extensions.map(([type, value]) => {
    const header = Buffer.alloc(4);
    header.writeUInt16LE(type, 0);
    header.writeUInt16LE(value.length, 2);
    return Buffer.concat([header, value]);
  });
  const padding = Buffer.alloc(ACCOUNT_TYPE_OFFSET - mint.length);
  return Buffer.concat([mint, padding, Buffer.of(MINT_ACCOUNT), ...entries]);
}
