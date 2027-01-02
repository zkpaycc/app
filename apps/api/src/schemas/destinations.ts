import { z } from 'zod';
import { pageCursor, placeTime } from '../common/page-cursor.js';
import { DESTINATION, DESTINATION_WALLET } from '../openapi/examples.dto.js';
import { signedBy } from './actions.js';
import { cursorMeta, pageLimit } from './lists.js';
import { oneLine, uuid } from './text.js';

const MAX_ADDRESS_LENGTH = 200;
const MAX_NETWORK_LENGTH = 64;
const MAX_NETWORKS_PER_SET = 20;

const toBoolean = (value: unknown): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export const networkInput = oneLine(MAX_NETWORK_LENGTH).meta({
  description: 'A network name (such as `base` or `base-sepolia`) or CAIP-2 id (such as `eip155:8453`).',
  example: DESTINATION.network,
});

const wallet = oneLine(MAX_ADDRESS_LENGTH).meta({
  description: 'The address of your wallet for the selected network or networks.',
  example: DESTINATION_WALLET,
});

export const destinationSet = z.strictObject({
  networks: z
    .array(networkInput)
    .min(1)
    .max(MAX_NETWORKS_PER_SET)
    .meta({
      description:
        'One or more distinct networks in the same family and mode (all mainnets or all testnets).',
      example: [DESTINATION.network],
    }),
  destination: wallet,
});

export const destinationRetire = z.strictObject({
  destination_id: uuid,
});

export const setDestinationBody = signedBy(destinationSet).meta({ id: 'SetDestinationRequestDto' });
export const retireDestinationBody = signedBy(z.strictObject({})).meta({
  id: 'RetireDestinationRequestDto',
});

const destinationStatus = z.enum(['active', 'replaced', 'retired']);

const destinationLivemode = z.preprocess(toBoolean, z.boolean()).optional().meta({
  description: '`true` for mainnet destinations only, `false` for testnet destinations only.',
  example: true,
});

export const listDestinationsQuery = z.strictObject({
  status: destinationStatus.optional().meta({
    description:
      'Only destinations with this status. New payments can go to an `active` one. Another wallet took the place of a `replaced` one, and you retired a `retired` one.',
    example: 'active',
  }),
  livemode: destinationLivemode,
  network: networkInput.optional().meta({
    description: 'Only destinations for this network (name or CAIP-2 id).',
    example: DESTINATION.network,
  }),
});

export const destinationChangeCursor = pageCursor(
  'destination_changes',
  z.strictObject({ time: placeTime, key: uuid }),
);

export const listDestinationChangesQuery = z.strictObject({
  livemode: destinationLivemode,
  limit: pageLimit,
  cursor: destinationChangeCursor.optional().meta({
    ...cursorMeta,
    example: z.encode(destinationChangeCursor, {
      time: `${String(Date.parse(DESTINATION.created_at))}000`,
      key: DESTINATION.change_id,
    }),
  }),
});
