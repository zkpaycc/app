import { findArrivals } from '@app/db';
import {
  canonicalTxHashForNetwork,
  formatDisplayIdentifierForNetwork,
  formatPaymentRefWithHyphen,
} from '@app/domain';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { Public } from '../auth/decorators.js';
import { findNetwork } from '../common/registry-names.js';
import { FoundTransferListDto } from '../openapi/transfers.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { findTransfersQuery } from '../schemas/transfers.js';

@ApiTags('Payments')
@Controller('v2/transfers')
export class TransfersController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Public()
  @Get()
  @ApiOperation({
    summary: 'Look up a transaction',
    description:
      'Returns the transfers that zkpay recorded for a transaction hash, for example when a customer says that they paid. A payment is named only by its `ref`, never by its id.',
  })
  @ApiResponse({ status: 200, type: FoundTransferListDto })
  async findTransfers(
    @Query({ schema: findTransfersQuery }) query: z.output<typeof findTransfersQuery>,
  ): Promise<FoundTransferListDto> {
    const { caip2: network } = findNetwork(query.network, this.runtime);
    const found = await findArrivals(
      this.runtime.dataSource.manager,
      network,
      canonicalTxHashForNetwork(network, query.tx_hash),
    );
    return {
      data: found.map((arrival) => ({
        network,
        tx_hash: arrival.txHash,
        source: arrival.source,
        asset: formatDisplayIdentifierForNetwork(network, arrival.asset),
        amount: arrival.amount,
        status: arrival.status,
        payment:
          arrival.paymentRef === null
            ? null
            : {
                ref: formatPaymentRefWithHyphen(arrival.paymentRef),
                status: arrival.paymentStatus ?? '',
                network: arrival.paymentNetwork ?? '',
              },
      })),
    };
  }
}
