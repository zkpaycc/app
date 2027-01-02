import {
  listChannelPaymentsTo,
  listOwnerDestinationChanges,
  listOwnerDestinations,
  type OwnerScope,
} from '@app/db';
import {
  familyFromNetwork,
  formatAccountCaip10Display,
  formatPaymentRefWithHyphen,
  formatUtcSeconds,
} from '@app/domain';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { encodeId } from '@zkpay/core';
import { z } from 'zod';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '#openapi-decorators';
import { CurrentScope, Owner, OWNER_SIGNS } from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import type { ZkpayRequest } from '../common/http.types.js';
import { findNetwork } from '../common/registry-names.js';
import { applyDestinationRetire, applyDestinationSet } from '../destinations/apply.js';
import { findRetirable, planDestinationSet } from '../destinations/plan.js';
import {
  DestinationChangeListDto,
  DestinationListDto,
  PinnedDestinationListDto,
  RetiredDestinationDto,
} from '../openapi/destinations.dto.js';
import { DESTINATION } from '../openapi/examples.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import {
  destinationChangeCursor,
  listDestinationChangesQuery,
  listDestinationsQuery,
  retireDestinationBody,
  setDestinationBody,
} from '../schemas/destinations.js';
import { uuid } from '../schemas/text.js';

const LISTED_CHANNEL_PAYMENTS = 100;

@ApiTags('Account')
@Controller('v2/destinations')
export class DestinationsController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Owner('owner', 'staff')
  @Get()
  @ApiOperation({
    summary: 'List destinations',
    description:
      'Returns every wallet you signed for, with the text and the signature, so that you can check them yourself. Filter by `livemode`, `network` or `status`.',
  })
  @ApiResponse({ status: 200, type: DestinationListDto })
  async listDestinations(
    @CurrentScope() scope: OwnerScope,
    @Query({ schema: listDestinationsQuery })
    { status, livemode, network }: z.output<typeof listDestinationsQuery>,
  ): Promise<DestinationListDto> {
    const resolvedNetwork =
      network === undefined ? undefined : findNetwork(network, this.runtime).caip2;
    const destinations = await listOwnerDestinations(this.runtime.dataSource.manager, scope, {
      status,
      livemode,
      network: resolvedNetwork,
    });
    return {
      data: destinations.map((destination) => ({
        id: destination.id,
        family: familyFromNetwork(destination.network),
        network: destination.network,
        livemode: destination.livemode,
        destination: destination.caip10,
        status: destination.status,
        owner_signature: destination.ownerSignature,
        signed_text: destination.signedText,
        signed_by: formatAccountCaip10Display(destination.signedBy),
        created_at: formatUtcSeconds(destination.createdAt),
        updated_at: formatUtcSeconds(destination.updatedAt),
      })),
      next_cursor: null,
    };
  }

  @Owner('owner', 'staff')
  @Get('changes')
  @ApiOperation({
    summary: 'List destination changes',
    description:
      'Returns every change to your destinations: the wallet that was added, replaced or retired, who signed it and when.',
  })
  @ApiResponse({ status: 200, type: DestinationChangeListDto })
  async listDestinationChanges(
    @CurrentScope() scope: OwnerScope,
    @Query({ schema: listDestinationChangesQuery })
    { livemode, limit, cursor }: z.output<typeof listDestinationChangesQuery>,
  ): Promise<DestinationChangeListDto> {
    const { rows: actions, next } = await listOwnerDestinationChanges(
      this.runtime.dataSource.manager,
      scope,
      livemode,
      { limit, after: cursor },
    );
    return {
      data: actions.map(({ id, change, account, createdAt }) => ({
        id,
        action: change.action,
        family: change.family,
        network: change.network,
        livemode: change.livemode,
        old: change.old,
        new: change.new,
        signed_by: formatAccountCaip10Display(account),
        applied_at: formatUtcSeconds(createdAt),
      })),
      next_cursor: next === null ? null : z.encode(destinationChangeCursor, next),
    };
  }

  @Owner('owner')
  @Post()
  @HttpCode(201)
  @ApiOperation({
    summary: 'Set destinations',
    description:
      `Sets your wallet for one or more networks in the same family and mode (all mainnets or all testnets), replacing any active wallet on those networks. It takes effect immediately for new payments. Payments you already created keep paying the wallet they were created with. ${OWNER_SIGNS}`,
  })
  @ApiResponse({ status: 201, type: PinnedDestinationListDto })
  async setDestination(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Body({ schema: setDestinationBody }) change: z.output<typeof setDestinationBody>,
  ): Promise<PinnedDestinationListDto> {
    const plan = await planDestinationSet(change, scope, this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(
      req,
      'destination.set',
      plan.params,
    );
    const pinned = await this.runtime.dataSource.transaction((manager) =>
      applyDestinationSet(manager, scope, plan, signed),
    );
    return {
      data: pinned.map((item) => ({
        id: item.id,
        family: item.wallet.family,
        network: item.wallet.network,
        livemode: item.wallet.livemode,
        destination: item.wallet.caip10,
        status: 'active',
        change_id: item.changeId,
        created_at: formatUtcSeconds(item.createdAt),
      })),
    };
  }

  @Owner('owner')
  @Post(':id/retire')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Retire a destination',
    description:
      `New payments on this network can no longer go to this wallet, and the checkout page of existing ones on this network shows a warning. Those still pay it, because a payment id cannot change, so the answer lists the payment channels to replace. ${OWNER_SIGNS}`,
  })
  @ApiParam({ name: 'id', description: 'The id of the destination.' })
  @ApiResponse({ status: 200, type: RetiredDestinationDto })
  async retireDestination(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid.meta({ example: DESTINATION.id }) }) id: string,
    @Body({ schema: retireDestinationBody }) _signature: z.output<typeof retireDestinationBody>,
  ): Promise<RetiredDestinationDto> {
    const { dataSource } = this.runtime;
    const destination = await findRetirable(scope, id, this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'destination.retire', {
      destination_id: id,
    });
    const { retiredAt, changeId } = await dataSource.transaction((manager) =>
      applyDestinationRetire(manager, scope, destination, signed),
    );
    const { total, newest } = await listChannelPaymentsTo(
      dataSource.manager,
      scope,
      destination,
      LISTED_CHANNEL_PAYMENTS,
    );
    return {
      id,
      family: familyFromNetwork(destination.network),
      network: destination.network,
      livemode: destination.livemode,
      destination: destination.caip10,
      status: 'retired',
      retired_at: formatUtcSeconds(retiredAt),
      change_id: changeId,
      channel_payments: {
        total,
        data: newest.map((payment) => ({
          id: encodeId(payment.idBytes),
          ref: formatPaymentRefWithHyphen(payment.ref),
          kind: payment.kind,
          reference_id: payment.referenceId,
          created_at: formatUtcSeconds(payment.createdAt),
        })),
      },
    };
  }
}
