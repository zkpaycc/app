import { z } from 'zod';
import { networkName } from './payments.js';
import { oneLine } from './text.js';

export const findTransfersQuery = z.strictObject({
  network: networkName,
  tx_hash: oneLine(128).meta({ description: 'The hash of the transaction' }),
});
