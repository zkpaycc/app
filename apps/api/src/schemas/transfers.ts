import { z } from 'zod';
import { TRANSFER } from '../openapi/examples.dto.js';
import { networkName } from './payments.js';
import { oneLine } from './text.js';

export const findTransfersQuery = z.strictObject({
  network: networkName,
  tx_hash: oneLine(128).meta({
    description: 'The hash of the transaction. On Solana it is the signature, on Sui the digest.',
    example: TRANSFER.tx_hash,
  }),
});
