import {
  getOwnerMerchant,
  insertMerchantAction,
  listOwnerWallets,
  removeOwnerWallet,
  type LinkedWallet,
  type OwnerScope,
} from '@app/db';
import { formatAccountDisplay, formatUtcSeconds } from '@app/domain';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '#openapi-decorators';
import {
  ActionSignatureHeaders,
  CurrentScope,
  CurrentSession,
  Owner,
  OWNER_SIGNS,
  Session,
} from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import type { SessionAuth, ZkpayRequest } from '../common/http.types.js';
import { notFound } from '../common/refusals.js';
import {
  CreatedWalletInviteDto,
  ReceivedWalletInviteDto,
  TeamWalletDto,
  TeamWalletListDto,
} from '../openapi/account.dto.js';
import { INVITE, TEAM_WALLET } from '../openapi/examples.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { acceptInviteBody, inviteWalletBody } from '../schemas/team.js';
import { uuid } from '../schemas/text.js';
import { acceptInvite } from '../team/accept-invite.js';
import { createInvite, keepInvite, readInvite } from '../team/invites.js';
import { findRemovable, planWalletLink } from '../team/plan.js';

@ApiTags('Account')
@Controller('v2')
export class TeamController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Owner('owner', 'staff')
  @Get('merchants/me/wallets')
  @ApiOperation({
    summary: 'List team members',
    description: 'Returns the wallets that can sign in to your account: the owner and the staff.',
  })
  @ApiResponse({ status: 200, type: TeamWalletListDto })
  async listWallets(@CurrentScope() scope: OwnerScope): Promise<TeamWalletListDto> {
    const wallets = await listOwnerWallets(this.runtime.dataSource.manager, scope);
    return { data: wallets.map(toTeamWallet), next_cursor: null };
  }

  @Owner('owner')
  @Post('merchants/me/wallets')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Invite a team member',
    description:
      `Creates an invite for one staff wallet, with a link for the person who owns it. It works once, within 24 hours. Staff can work with payments but cannot change the account. ${OWNER_SIGNS}`,
  })
  @ApiResponse({ status: 201, type: CreatedWalletInviteDto })
  async inviteWallet(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @CurrentSession() owner: SessionAuth,
    @Body({ schema: inviteWalletBody }) request: z.output<typeof inviteWalletBody>,
  ): Promise<CreatedWalletInviteDto> {
    const { manager } = this.runtime.dataSource;
    const invited = await planWalletLink(request, this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'wallet.link', {
      ...invited,
    });
    const { id: addedActionId } = await insertMerchantAction(manager, signed);
    const merchant = await getOwnerMerchant(manager, scope);
    const invite = createInvite(invited, merchant, owner, addedActionId);
    await keepInvite(invite, this.runtime);
    return {
      invite: {
        id: invite.id,
        family: invite.family,
        address: formatAccountDisplay(invite.family, invite.address),
        role: invite.role,
        accept_url: `${invite.origin}/settings/team/accept?invite=${invite.id}`,
        expires_at: invite.expiresAt,
      },
    };
  }

  @Owner('owner')
  @Delete('merchants/me/wallets/:id')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove a team member',
    description: `Removes a staff wallet. It loses access to your account immediately. ${OWNER_SIGNS}`,
  })
  @ApiParam({
    name: 'id',
    description: 'The id of the wallet, from `GET /v2/merchants/me/wallets`.',
  })
  @ActionSignatureHeaders()
  @ApiResponse({ status: 204, description: 'The wallet is removed.' })
  async removeWallet(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Param('id', { schema: uuid.meta({ example: TEAM_WALLET.id }) }) id: string,
  ): Promise<void> {
    await findRemovable(scope, id, this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(req, 'wallet.remove', {
      wallet_id: id,
    });
    await this.runtime.dataSource.transaction(async (manager) => {
      const { id: removedActionId } = await insertMerchantAction(manager, signed);
      const isRemoved = await removeOwnerWallet(manager, scope, id, removedActionId);
      if (!isRemoved) throw notFound('Wallet');
    });
  }

  @Session()
  @Get('wallet-invites/:id')
  @ApiOperation({
    summary: 'Get an invite',
    description: 'Returns the invite with the text to sign. Only the invited wallet can read it.',
  })
  @ApiParam({
    name: 'id',
    description: 'The id of the invite.',
    schema: { type: 'string', example: INVITE.id },
  })
  @ApiResponse({ status: 200, type: ReceivedWalletInviteDto })
  async getWalletInvite(
    @CurrentSession() invited: SessionAuth,
    @Param('id') id: string,
  ): Promise<ReceivedWalletInviteDto> {
    const { merchant, role, text, expiresAt } = await readInvite(id, invited, this.runtime);
    return {
      id,
      merchant: { id: merchant.id, display_name: merchant.displayName },
      role,
      text,
      expires_at: expiresAt,
    };
  }

  @Session()
  @Post('wallet-invites/:id/accept')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Accept an invite',
    description:
      'Adds the wallet you signed in with to the account as staff. Sign the `text` of the invite with it first.',
  })
  @ApiParam({
    name: 'id',
    description: 'The id of the invite.',
    schema: { type: 'string', example: INVITE.id },
  })
  @ApiResponse({ status: 201, type: TeamWalletDto })
  async acceptWalletInvite(
    @CurrentSession() invited: SessionAuth,
    @Param('id') id: string,
    @Body({ schema: acceptInviteBody }) { signature }: z.output<typeof acceptInviteBody>,
  ): Promise<TeamWalletDto> {
    return toTeamWallet(await acceptInvite(id, invited, signature, this.runtime));
  }
}

function toTeamWallet(wallet: LinkedWallet): TeamWalletDto {
  return {
    id: wallet.id,
    family: wallet.family,
    address: formatAccountDisplay(wallet.family, wallet.address),
    verified_chain: wallet.verifiedChain,
    role: wallet.role,
    added_at: formatUtcSeconds(wallet.addedAt),
  };
}
