import {
  createMerchant,
  getOwnerMerchant,
  getOwnerWalletOf,
  linkWallet,
  updateOwnerMerchant,
  type MerchantEntity,
  type OwnerScope,
} from '@app/db';
import { formatAccountCaip10Display, formatAccountDisplay, formatUtcSeconds } from '@app/domain';
import { Body, Controller, Get, HttpCode, Inject, Patch, Post, Req } from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { CurrentScope, CurrentSession, Owner, OWNER_SIGNS, Session } from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import { verifiedChainOf } from '../auth/wallet-member.js';
import type { SessionAuth, ZkpayRequest } from '../common/http.types.js';
import { onboardingParams, planFirstDestinations } from '../destinations/plan.js';
import { applyOnboarding } from '../merchants/onboarding.js';
import { MerchantDto, MerchantSettingsDto, OnboardingDto } from '../openapi/account.dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import {
  createMerchantBody,
  onboardingBody,
  renameMerchantBody,
  settingsBody,
} from '../schemas/merchants.js';
import { alreadyLinked } from '../team/plan.js';

@ApiTags('Account')
@Controller('v2')
export class MerchantsController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Session()
  @Post('merchants')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Create an account',
    description:
      'Creates an account for the wallet you signed in with. That wallet becomes the owner for good, and it can belong to one account only.',
  })
  @ApiResponse({ status: 201, type: MerchantDto })
  async createMerchant(
    @CurrentSession() owner: SessionAuth,
    @Body({ schema: createMerchantBody })
    { display_name: displayName }: z.output<typeof createMerchantBody>,
  ): Promise<MerchantDto> {
    const merchant = await this.runtime.dataSource.transaction(async (manager) => {
      const created = await createMerchant(manager, displayName);
      const linked = await linkWallet(manager, {
        merchantId: created.id,
        family: owner.family,
        address: owner.address,
        verifiedChain: verifiedChainOf(owner),
        role: 'owner',
        addedActionId: null,
        joinedActionId: null,
      });
      if (linked === null) throw alreadyLinked();
      return created;
    });
    return toMerchantDto(merchant, { ...owner, role: 'owner' }, owner);
  }

  @Owner('owner', 'staff')
  @Get('merchants/me')
  @ApiOperation({
    summary: 'Get the account',
    description:
      'Returns your account, and whether the wallet you signed in with is the owner or staff.',
  })
  @ApiResponse({ status: 200, type: MerchantDto })
  async getMe(
    @CurrentScope() scope: OwnerScope,
    @CurrentSession() session: SessionAuth,
  ): Promise<MerchantDto> {
    const { manager } = this.runtime.dataSource;
    const [merchant, owner] = await Promise.all([
      getOwnerMerchant(manager, scope),
      getOwnerWalletOf(manager, scope),
    ]);
    return toMerchantDto(merchant, session, owner);
  }

  @Owner('owner')
  @Patch('merchants/me')
  @ApiOperation({
    summary: 'Rename the account',
    description: 'Changes the name of your business, which wallets show when they sign a change.',
  })
  @ApiResponse({ status: 200, type: MerchantDto })
  async renameMerchant(
    @CurrentScope() scope: OwnerScope,
    @CurrentSession() session: SessionAuth,
    @Body({ schema: renameMerchantBody })
    { display_name: displayName }: z.output<typeof renameMerchantBody>,
  ): Promise<MerchantDto> {
    await updateOwnerMerchant(this.runtime.dataSource.manager, scope, { displayName });
    return this.getMe(scope, session);
  }

  @Owner('owner', 'staff')
  @Get('merchants/me/settings')
  @ApiOperation({
    summary: 'Get payment settings',
    description:
      'Returns what new payments start with: the tolerance, the return links and when the checkout page lets a payer return.',
  })
  @ApiResponse({ status: 200, type: MerchantSettingsDto })
  async getSettings(@CurrentScope() scope: OwnerScope): Promise<MerchantSettingsDto> {
    return toSettingsDto(await getOwnerMerchant(this.runtime.dataSource.manager, scope));
  }

  @Owner('owner')
  @Patch('merchants/me/settings')
  @ApiOperation({
    summary: 'Update payment settings',
    description:
      'Changes the settings you send and keeps the others. They apply to payments you create from now on.',
  })
  @ApiResponse({ status: 200, type: MerchantSettingsDto })
  async patchSettings(
    @CurrentScope() scope: OwnerScope,
    @Body({ schema: settingsBody }) body: z.output<typeof settingsBody>,
  ): Promise<MerchantSettingsDto> {
    const patch: Parameters<typeof updateOwnerMerchant>[2] = {
      ...(body.tolerance_bps === undefined ? {} : { toleranceBps: body.tolerance_bps }),
      ...(body.fast_return_mode === undefined ? {} : { fastReturnMode: body.fast_return_mode }),
      ...(body.fast_return_max_usd_cents === undefined
        ? {}
        : { fastReturnMaxUsdCents: body.fast_return_max_usd_cents }),
      ...(body.auto_redirect_seconds === undefined
        ? {}
        : { autoRedirectSeconds: body.auto_redirect_seconds }),
      ...(body.default_redirect_url === undefined
        ? {}
        : { defaultRedirectUrl: body.default_redirect_url }),
      ...(body.default_cancel_url === undefined ? {} : { defaultCancelUrl: body.default_cancel_url }),
    };
    await updateOwnerMerchant(this.runtime.dataSource.manager, scope, patch);
    return this.getSettings(scope);
  }

  @Owner('owner')
  @Post('merchants/me/onboarding')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Set up the account',
    description:
      `Adds your first per-network destinations and, if you ask for them, a test key and a live key, all with one signature. It fails with \`destination_already_active\` for a network that has a destination already. ${OWNER_SIGNS}`,
  })
  @ApiResponse({ status: 201, type: OnboardingDto })
  async completeOnboarding(
    @Req() req: ZkpayRequest,
    @CurrentScope() scope: OwnerScope,
    @Body({ schema: onboardingBody })
    { destinations, create_starter_keys: createStarterKeys }: z.output<typeof onboardingBody>,
  ): Promise<OnboardingDto> {
    const wallets = await planFirstDestinations(destinations, scope, this.runtime);
    const signed = await this.ownerActions.verifyAndConsumeAction(
      req,
      'onboarding.setup',
      onboardingParams(wallets, createStarterKeys),
    );
    return this.runtime.dataSource.transaction((manager) =>
      applyOnboarding(manager, scope, { wallets, createStarterKeys }, signed),
    );
  }
}

function toSettingsDto(merchant: MerchantEntity): MerchantSettingsDto {
  return {
    tolerance_bps: merchant.toleranceBps,
    fast_return_mode: merchant.fastReturnMode,
    fast_return_max_usd_cents: merchant.fastReturnMaxUsdCents,
    auto_redirect_seconds: merchant.autoRedirectSeconds,
    default_redirect_url: merchant.defaultRedirectUrl,
    default_cancel_url: merchant.defaultCancelUrl,
  };
}

function toMerchantDto(
  { id, displayName, createdAt }: MerchantEntity,
  { account, role }: Pick<SessionAuth, 'account' | 'role'>,
  owner: { readonly family: string; readonly address: string },
): MerchantDto {
  return {
    id,
    display_name: displayName,
    role: role ?? 'staff',
    account: formatAccountCaip10Display(account),
    owner_wallet: `${owner.family}:${formatAccountDisplay(owner.family, owner.address)}`,
    created_at: formatUtcSeconds(createdAt),
  };
}
