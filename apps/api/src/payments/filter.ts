import type { OwnerScope, PaymentFilter } from '@app/db';
import type { z } from 'zod';
import { findAssetIds, findNetwork } from '../common/registry-names.js';
import { assertOwnMode } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { listPaymentsQuery } from '../schemas/payments.js';
import { parseSearch } from './search.js';

export function toPaymentFilter(
  query: z.output<typeof listPaymentsQuery>,
  scope: OwnerScope,
  runtime: ApiRuntimeService,
): PaymentFilter {
  return {
    ...toMoneyFilter(query, scope, runtime),
    status: query.status,
    kind: query.kind,
    exception: query.exception,
    referenceId: query.reference_id,
    createdFrom: query.created_from,
    createdBefore: query.created_to,
    search: query.q === undefined ? undefined : parseSearch(query.q, runtime),
  };
}

export function toMoneyFilter(
  asked: {
    readonly network?: string | undefined;
    readonly asset?: string | undefined;
    readonly livemode?: boolean | undefined;
  },
  scope: OwnerScope,
  runtime: ApiRuntimeService,
): Pick<PaymentFilter, 'network' | 'assets' | 'livemode'> {
  assertOwnMode(scope, asked.livemode);
  const network = asked.network === undefined ? undefined : findNetwork(asked.network, runtime).caip2;
  return {
    network,
    assets: asked.asset === undefined ? undefined : findAssetIds(asked.asset, network, runtime),
    livemode: asked.livemode,
  };
}
