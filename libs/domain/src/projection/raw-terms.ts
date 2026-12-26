const FORMAT_LENGTH = 1;
const SCHEME_LENGTH = 1;
/** The network reference, the anchor and the destination. */
const LENGTH_PREFIXED_FIELDS = 3;
const NONCE_LENGTH = 16;
/** Says that the number follows in two bytes. */
const ESCAPE = 0xff;

export function extractRawTermsBytes(payload: Uint8Array): Uint8Array {
  const bytes = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const family = readNumber(bytes, FORMAT_LENGTH);
  let offset = family.end + SCHEME_LENGTH;
  for (let field = 0; field < LENGTH_PREFIXED_FIELDS; field += 1) {
    const length = readNumber(bytes, offset);
    offset = length.end + length.value;
  }
  offset += NONCE_LENGTH;
  if (offset > payload.length) throw new RangeError('The payload ends inside the nonce');
  return payload.subarray(offset);
}

function readNumber(bytes: Buffer, offset: number): { readonly value: number; readonly end: number } {
  const first = bytes.readUInt8(offset);
  return first === ESCAPE
    ? { value: bytes.readUInt16BE(offset + 1), end: offset + 3 }
    : { value: first, end: offset + 1 };
}
