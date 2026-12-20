import { randomBytes } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  ActionSignatureEntity,
  ApiKeyEntity,
  DestinationChangeEntity,
  DestinationEntity,
  MerchantEntity,
  MerchantSettingsEntity,
  MerchantWalletEntity,
  getOwnerApiKey,
  getOwnerDestination,
  getOwnerWallet,
  listOwnerApiKeys,
  listOwnerDestinationChanges,
  listOwnerDestinations,
  listOwnerWallets,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
  formatAccountDisplay,
  formatUtcSeconds,
  generateEventId,
} from '@app/domain';
import { FAMILY_CODES } from '@zkpay/core';
import { generateSiweNonce } from 'viem/siwe';
import { AuthService, generateApiKeyToken } from '../auth/auth.service.js';
import { Owner, Session, requireOwnerScope } from '../auth/decorators.js';
import { verifyFamilyTextSignature } from '../auth/verifiers.js';
import type { ApiKeyScope, ZkpayRequest } from '../common/http.types.js';
import { CreateApiKeyRequestDto, CreateMerchantRequestDto } from '../openapi/dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const VALID_SCOPES = new Set<ApiKeyScope>(['payments:read', 'payments:write']);
const WALLET_INVITE_TTL_SECONDS = 86_400; // 24h (`AUTH-04`)

interface StoredWalletInvite {
  readonly id: string;
  readonly merchantId: string;
  readonly merchantDisplayName: string;
  readonly family: string;
  readonly address: string;
  readonly role: 'staff';
  readonly addedActionId: string;
  readonly text: string;
  readonly origin: string;
  readonly expiresAt: string;
}

function parseDestinationInput(
  family: string,
  destinationStr: string,
  runtime: ApiRuntimeService,
): { readonly rawBytes: Buffer; readonly caip10: string; readonly display: string } {
  const familyCode = (FAMILY_CODES as Readonly<Record<string, number>>)[family];
  const adapter =
    familyCode !== undefined ? runtime.registry.adapterSet.getByCode(familyCode) : undefined;
  if (adapter === undefined) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.unsupportedFamily,
      `Unsupported destination family "${family}".`,
      { param: 'family' },
    );
  }

  // Strip optional CAIP-10 prefix `<family>:<chain>:` if caller passed full CAIP-10
  let addrPart = destinationStr.trim();
  let explicitNetwork: string | undefined;
  const parts = addrPart.split(':');
  if (parts.length === 3 && parts[0] === family) {
    explicitNetwork = `${parts[0]}:${parts[1] ?? ''}`;
    addrPart = parts[2] ?? '';
  }

  let raw: Uint8Array;
  try {
    raw = adapter.parseAddress(addrPart);
  } catch (err) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.destinationInvalid,
      err instanceof Error ? err.message : 'Invalid destination address.',
      { param: 'destination' },
    );
  }

  const defaultNet = runtime.registry.client.listNetworks({ family })[0];
  const defaultNetwork = explicitNetwork ?? defaultNet?.caip2 ?? `${family}:mainnet`;
  const netRefHex = (defaultNet?.networkRef ?? '0x01').replace(/^0x/i, '');
  const netRefBytes = Uint8Array.from(Buffer.from(netRefHex, 'hex'));
  const display = adapter.formatAddress(raw, netRefBytes);
  const caip10 = `${defaultNetwork}:${display}`;
  return { rawBytes: Buffer.from(raw), caip10, display };
}

@ApiTags('Merchants & Auth Admin')
@Controller('v2')
export class MerchantsController {
  constructor(
    @Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService,
    private readonly authService: AuthService,
  ) {}

  @Session()
  @Post('merchants')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a merchant account for the signed-in operational owner wallet' })
  @ApiBody({ type: CreateMerchantRequestDto })
  @ApiResponse({ status: 201 })
  async createMerchant(
    @Req() req: ZkpayRequest,
    @Body() body: Record<string, unknown>,
  ) {
    if (req.auth.kind !== 'session') {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Session required.');
    }
    const auth = req.auth;
    const displayName = typeof body['display_name'] === 'string' ? body['display_name'].trim() : '';
    if (displayName.length === 0 || displayName.length > 120) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'display_name is required and must be 1 to 120 characters.',
        { param: 'display_name' },
      );
    }
    const alertEmail =
      typeof body['alert_email'] === 'string' && body['alert_email'].trim().length > 0
        ? body['alert_email'].trim()
        : null;
    if (alertEmail !== null && (alertEmail.length > 254 || !alertEmail.includes('@'))) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'alert_email must be a valid email address up to 254 characters.',
        { param: 'alert_email' },
      );
    }

    const parts = auth.account.split(':');
    const verifiedChain =
      auth.wallet === 'contract' && parts.length >= 2 ? `${parts[0] ?? ''}:${parts[1] ?? ''}` : null;

    try {
      const created = await this.runtime.dataSource.transaction(async (mgr) => {
        const merchant = await mgr.getRepository(MerchantEntity).save({
          displayName,
          alertEmail,
          status: 'active',
        });
        await mgr.getRepository(MerchantWalletEntity).save({
          merchantId: merchant.id,
          family: auth.family,
          address: auth.address,
          verifiedChain,
          role: 'owner',
          linkSignature: null,
        });
        await mgr.getRepository(MerchantSettingsEntity).save({
          merchantId: merchant.id,
          toleranceBps: 0,
          fiatCurrency: 'USD',
          priceHoldSeconds: 900,
        });
        return merchant;
      });

      return {
        id: created.id,
        display_name: created.displayName,
        alert_email: created.alertEmail,
        role: 'owner' as const,
        account: auth.account,
        owner_wallet: auth.account,
        created_at: formatUtcSeconds(created.createdAt),
      };
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: unknown }).code === '23505'
      ) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.walletAlreadyLinked,
          'This wallet is already linked to a merchant account.',
        );
      }
      throw err;
    }
  }

  @Owner('owner', 'staff')
  @Get('merchants/me')
  @ApiOperation({ summary: 'Read current merchant profile and operational wallet role' })
  async getMe(@Req() req: ZkpayRequest) {
    if (req.auth.kind !== 'session' || req.auth.merchantId === null || req.auth.role === null) {
      throw new ApiDomainError(403, API_ERROR_CODES.noMerchant, 'Merchant session required.');
    }
    const merchant = await this.runtime.dataSource
      .getRepository(MerchantEntity)
      .findOneBy({ id: req.auth.merchantId });
    if (merchant === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Merchant not found.');
    }
    const ownerWalletRow = await this.runtime.dataSource
      .getRepository(MerchantWalletEntity)
      .createQueryBuilder('w')
      .where('w.merchant_id = :mid', { mid: merchant.id })
      .andWhere('w.role = :role', { role: 'owner' })
      .andWhere('w.removed_at IS NULL')
      .getOne();
    const ownerWallet =
      ownerWalletRow !== null
        ? `${ownerWalletRow.family}:${formatAccountDisplay(ownerWalletRow.family, ownerWalletRow.address)}`
        : req.auth.account;
    return {
      id: merchant.id,
      display_name: merchant.displayName,
      alert_email: merchant.alertEmail,
      role: req.auth.role,
      account: req.auth.account,
      owner_wallet: ownerWallet,
      created_at: formatUtcSeconds(merchant.createdAt),
    };
  }

  @Owner('owner')
  @Patch('merchants/me')
  @ApiOperation({ summary: 'Update optional alert email (owner action signature required)' })
  async patchMe(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    if (req.auth.kind !== 'session' || req.auth.merchantId === null) {
      throw new ApiDomainError(403, API_ERROR_CODES.forbidden, 'Owner session required.');
    }
    const alertEmail =
      typeof body['alert_email'] === 'string' && body['alert_email'].trim().length > 0
        ? body['alert_email'].trim()
        : null;
    if (alertEmail !== null && (alertEmail.length > 254 || !alertEmail.includes('@'))) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'alert_email must be a valid email address up to 254 characters.',
        { param: 'alert_email' },
      );
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(
      req,
      'merchant.alert_email',
      { alert_email: alertEmail },
    );

    const merchantId = req.auth.merchantId;
    const updated = await this.runtime.dataSource.transaction(async (mgr) => {
      await this.authService.recordActionSignature(mgr, actionPayload);
      const merchant = await mgr.getRepository(MerchantEntity).findOneByOrFail({ id: merchantId });
      merchant.alertEmail = alertEmail;
      return mgr.getRepository(MerchantEntity).save(merchant);
    });

    return {
      id: updated.id,
      display_name: updated.displayName,
      alert_email: updated.alertEmail,
      role: req.auth.role,
      account: req.auth.account,
      created_at: formatUtcSeconds(updated.createdAt),
    };
  }

  @Owner('owner', 'staff')
  @Get('merchant/settings')
  @ApiOperation({ summary: 'Read merchant tolerance, fiat currency, and price-hold defaults' })
  async getSettings(@Req() req: ZkpayRequest) {
    const scope = requireOwnerScope(req);
    const row = await this.runtime.dataSource
      .getRepository(MerchantSettingsEntity)
      .findOneBy({ merchantId: scope.merchantId });
    return {
      tolerance_bps: row?.toleranceBps ?? 0,
      fiat_currency: row?.fiatCurrency.trim() ?? 'USD',
      price_hold_seconds: row?.priceHoldSeconds ?? 900,
    };
  }

  @Owner('owner')
  @Patch('merchant/settings')
  @ApiOperation({ summary: 'Update merchant tolerance, fiat currency, or price-hold defaults' })
  async patchSettings(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    const scope = requireOwnerScope(req);
    const repo = this.runtime.dataSource.getRepository(MerchantSettingsEntity);
    const existing =
      (await repo.findOneBy({ merchantId: scope.merchantId })) ??
      repo.create({
        merchantId: scope.merchantId,
        toleranceBps: 0,
        fiatCurrency: 'USD',
        priceHoldSeconds: 900,
      });

    if (body['tolerance_bps'] !== undefined) {
      const val = Number(body['tolerance_bps']);
      if (!Number.isInteger(val) || val < 0 || val > 1000) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'tolerance_bps must be an integer between 0 and 1000.',
          { param: 'tolerance_bps' },
        );
      }
      existing.toleranceBps = val;
    }
    if (body['fiat_currency'] !== undefined) {
      const val = typeof body['fiat_currency'] === 'string' ? body['fiat_currency'].trim() : '';
      if (!/^[A-Z]{3}$/.test(val)) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'fiat_currency must be a 3-letter uppercase ISO 4217 code.',
          { param: 'fiat_currency' },
        );
      }
      existing.fiatCurrency = val;
    }
    if (body['price_hold_seconds'] !== undefined) {
      const val = Number(body['price_hold_seconds']);
      if (!Number.isInteger(val) || val < 60 || val > 86_400) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'price_hold_seconds must be an integer between 60 and 86400.',
          { param: 'price_hold_seconds' },
        );
      }
      existing.priceHoldSeconds = val;
    }
    existing.updatedAt = new Date();
    const saved = await repo.save(existing);
    return {
      tolerance_bps: saved.toleranceBps,
      fiat_currency: saved.fiatCurrency.trim(),
      price_hold_seconds: saved.priceHoldSeconds,
    };
  }

  /**
   * Streamlined 2-step merchant onboarding (`D-172`, `D-175`):
   * atomically pins initial payout destinations across selected families AND optionally mints
   * starter `zk_test_` + `zk_live_` API keys in a single owner action signature (`onboarding.setup`).
   */
  @Owner('owner')
  @Post('merchants/me/onboarding')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Batch-pin initial payout destinations and optional starter test+live API keys in one signature',
  })
  async completeOnboarding(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    const scope = requireOwnerScope(req);
    if (!Array.isArray(body['destinations']) || body['destinations'].length === 0) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'destinations must be a non-empty array of { family, destination }.',
        { param: 'destinations' },
      );
    }

    const createStarterKeys = Boolean(body['create_starter_keys']);
    const rawDests = body['destinations'] as Array<{ family?: unknown; destination?: unknown }>;
    const parsedDests = rawDests.map((d) => {
      const family = typeof d.family === 'string' ? d.family.trim() : '';
      const destStr = typeof d.destination === 'string' ? d.destination.trim() : '';
      const parsed = parseDestinationInput(family, destStr, this.runtime);
      return { family, destinationInput: destStr, ...parsed };
    });

    const actionPayload = await this.authService.verifyAndConsumeAction(req, 'onboarding.setup', {
      destinations: parsedDests.map((d) => ({ family: d.family, destination: d.destinationInput })),
      create_starter_keys: createStarterKeys,
    });

    const result = await this.runtime.dataSource.transaction(async (mgr) => {
      const sigRow = await this.authService.recordActionSignature(mgr, actionPayload);
      const savedDestinations: Array<{
        readonly id: string;
        readonly family: string;
        readonly caip10: string;
        readonly status: string;
      }> = [];

      for (const d of parsedDests) {
        const destRow = await mgr.getRepository(DestinationEntity).save({
          merchantId: scope.merchantId,
          family: d.family,
          destination: d.rawBytes,
          caip10: d.caip10,
          status: 'active',
          ownerSignature: actionPayload.signature,
        });
        const changeRow = await mgr.getRepository(DestinationChangeEntity).save({
          merchantId: scope.merchantId,
          action: 'add',
          family: d.family,
          oldCaip10: null,
          newCaip10: d.caip10,
          signedBy: actionPayload.account,
          actionId: sigRow.id,
        });
        const eventId = generateEventId();
        await mgr.query(
          `
          INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
          VALUES ($1, 'destination.changed', NULL, $2, $3::jsonb, $4)
          ON CONFLICT (dedupe_key) DO NOTHING
          `,
          [
            eventId,
            scope.merchantId,
            JSON.stringify({
              merchant_id: scope.merchantId,
              change: {
                id: changeRow.id,
                action: 'add',
                family: d.family,
                old: null,
                new: d.caip10,
                signed_by: actionPayload.account,
                applied_at: formatUtcSeconds(changeRow.appliedAt),
              },
            }),
            `destination.changed:${changeRow.id}`,
          ],
        );
        savedDestinations.push({
          id: destRow.id,
          family: destRow.family,
          caip10: destRow.caip10,
          status: destRow.status,
        });
      }

      const starterKeys: Array<{
        readonly id: string;
        readonly name: string;
        readonly key: string;
        readonly prefix: string;
        readonly scopes: readonly string[];
        readonly test_mode: boolean;
      }> = [];

      if (createStarterKeys) {
        for (const testMode of [true, false]) {
          const tok = generateApiKeyToken(testMode);
          const keyRow = await mgr.getRepository(ApiKeyEntity).save({
            merchantId: scope.merchantId,
            name: testMode ? 'Starter test key' : 'Starter live key',
            prefix: tok.prefix,
            secretHash: tok.secretHash,
            scopes: ['payments:read', 'payments:write'],
            testMode,
            createdActionId: sigRow.id,
          });
          starterKeys.push({
            id: keyRow.id,
            name: keyRow.name,
            key: tok.fullKey,
            prefix: keyRow.prefix,
            scopes: keyRow.scopes,
            test_mode: keyRow.testMode,
          });
        }
      }

      await mgr.query(`NOTIFY zkpay_events`);
      return { destinations: savedDestinations, api_keys: starterKeys };
    });

    return result;
  }

  // ------------------------------------------------------------------
  // Operational wallets & invites (`AUTH-04`)
  // ------------------------------------------------------------------

  @Owner('owner', 'staff')
  @Get('merchants/me/wallets')
  @ApiOperation({ summary: 'List active operational wallets linked to this merchant' })
  async listWallets(@Req() req: ZkpayRequest) {
    const scope = requireOwnerScope(req);
    const rows = await listOwnerWallets(this.runtime.dataSource.manager, scope);
    return {
      data: rows.map((w) => ({
        id: w.id,
        family: w.family,
        address: formatAccountDisplay(w.family, w.address),
        verified_chain: w.verifiedChain,
        role: w.role,
        added_at: formatUtcSeconds(w.addedAt),
      })),
      next_cursor: null,
    };
  }

  @Owner('owner')
  @Post('merchants/me/wallets')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a 24h single-use invite to link a staff operational wallet' })
  async inviteWallet(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    const scope = requireOwnerScope(req);
    if (req.auth.kind !== 'session') {
      throw new ApiDomainError(403, API_ERROR_CODES.forbidden, 'Owner session required.');
    }
    const family = typeof body['family'] === 'string' ? body['family'] : '';
    if (family !== 'eip155' && family !== 'solana' && family !== 'sui') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unsupportedFamily,
        `Family "${family}" is not supported for wallet linking.`,
        { param: 'family' },
      );
    }
    const role = typeof body['role'] === 'string' ? body['role'] : 'staff';
    if (role !== 'staff') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.roleNotAllowed,
        'Only the "staff" role may be linked; owner wallet is immutable (D-127).',
        { param: 'role' },
      );
    }
    const rawAddress = typeof body['address'] === 'string' ? body['address'] : '';
    let canonicalAddr: string;
    try {
      canonicalAddr = canonicalAccountAddress(family, rawAddress);
    } catch {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, 'Invalid wallet address.', {
        param: 'address',
      });
    }

    const existing = await this.runtime.dataSource
      .getRepository(MerchantWalletEntity)
      .createQueryBuilder('w')
      .where('w.family = :family', { family })
      .andWhere('w.address = :address', { address: canonicalAddr })
      .andWhere('w.removed_at IS NULL')
      .getOne();
    if (existing !== null) {
      throw new ApiDomainError(
        409,
        API_ERROR_CODES.walletAlreadyLinked,
        'This wallet is already linked to a merchant account.',
      );
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(req, 'wallet.link', {
      family,
      address: canonicalAddr,
      role: 'staff',
    });

    const sigRow = await this.authService.recordActionSignature(
      this.runtime.dataSource.manager,
      actionPayload,
    );

    const merchant = await this.runtime.dataSource
      .getRepository(MerchantEntity)
      .findOneByOrFail({ id: scope.merchantId });

    const inviteId = randomBytes(16).toString('base64url');
    const linkNonce = generateSiweNonce();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + WALLET_INVITE_TTL_SECONDS * 1000);
    const displayAddr = formatAccountDisplay(family, canonicalAddr);
    const ownerDisplay = formatAccountDisplay(req.auth.family, req.auth.address);

    const text = [
      'zkpay: join merchant',
      '',
      `Merchant: ${merchant.displayName ?? 'Merchant'} (${merchant.id})`,
      `Origin: ${req.auth.origin}`,
      `Wallet: ${displayAddr} (${family})`,
      'Role: staff',
      `Invited by: ${ownerDisplay}`,
      `Nonce: ${linkNonce}`,
      `Issued At: ${formatUtcSeconds(now)}`,
    ].join('\n');

    const invite: StoredWalletInvite = {
      id: inviteId,
      merchantId: merchant.id,
      merchantDisplayName: merchant.displayName ?? 'Merchant',
      family,
      address: canonicalAddr,
      role: 'staff',
      addedActionId: sigRow.id,
      text,
      origin: req.auth.origin,
      expiresAt: formatUtcSeconds(expiresAt),
    };

    try {
      await this.runtime.redis.set(
        `wallet_invite:${inviteId}`,
        JSON.stringify(invite),
        'EX',
        WALLET_INVITE_TTL_SECONDS,
        'NX',
      );
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Invite store unavailable.',
        { retryAfterSeconds: 5 },
      );
    }

    return {
      invite: {
        id: inviteId,
        family,
        address: displayAddr,
        role: 'staff' as const,
        accept_url: `${req.auth.origin}/settings/team/accept?invite=${inviteId}`,
        expires_at: invite.expiresAt,
      },
    };
  }

  @Owner('owner')
  @Delete('merchants/me/wallets/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a staff wallet (action signature sent in headers)' })
  async removeWallet(@Req() req: ZkpayRequest, @Param('id') walletId: string): Promise<void> {
    const scope = requireOwnerScope(req);
    const wallet = await getOwnerWallet(this.runtime.dataSource.manager, scope, walletId);
    if (wallet === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Wallet not found.');
    }
    if (wallet.role === 'owner') {
      throw new ApiDomainError(
        409,
        API_ERROR_CODES.ownerNotRemovable,
        'The owner wallet cannot be removed (D-127).',
      );
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(req, 'wallet.remove', {
      wallet_id: walletId,
    });

    await this.runtime.dataSource.transaction(async (mgr) => {
      const sigRow = await this.authService.recordActionSignature(mgr, actionPayload);
      wallet.removedAt = new Date();
      wallet.removedActionId = sigRow.id;
      await mgr.getRepository(MerchantWalletEntity).save(wallet);
    });
  }

  @Session()
  @Get('wallet-invites/:id')
  @ApiOperation({ summary: 'Read a pending staff wallet invite for the signed-in wallet' })
  async getWalletInvite(@Req() req: ZkpayRequest, @Param('id') inviteId: string) {
    if (req.auth.kind !== 'session') {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Session required.');
    }
    const raw = await this.runtime.redis.get(`wallet_invite:${inviteId}`);
    if (raw === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Invite not found.');
    }
    const invite = JSON.parse(raw) as StoredWalletInvite;
    if (invite.family !== req.auth.family || invite.address !== req.auth.address) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Invite not found.');
    }
    return {
      id: invite.id,
      merchant: { id: invite.merchantId, display_name: invite.merchantDisplayName },
      role: invite.role,
      text: invite.text,
      expires_at: invite.expiresAt,
    };
  }

  @Session()
  @Post('wallet-invites/:id/accept')
  @HttpCode(201)
  @ApiOperation({ summary: 'Accept a pending staff wallet invite with a fresh wallet signature' })
  async acceptWalletInvite(
    @Req() req: ZkpayRequest,
    @Param('id') inviteId: string,
    @Body() body: Record<string, unknown>,
  ) {
    if (req.auth.kind !== 'session') {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Session required.');
    }
    const auth = req.auth;
    const signature = typeof body['signature'] === 'string' ? body['signature'] : '';
    if (signature.length === 0) {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, 'signature is required.', {
        param: 'signature',
      });
    }

    const raw = await this.runtime.redis.getdel(`wallet_invite:${inviteId}`);
    if (raw === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Invite not found.');
    }
    const invite = JSON.parse(raw) as StoredWalletInvite;
    if (invite.family !== auth.family || invite.address !== auth.address) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Invite not found.');
    }

    const ok = await verifyFamilyTextSignature({
      family: invite.family,
      address: invite.address,
      text: invite.text,
      signature,
    });
    if (!ok) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.actionSignatureInvalid,
        'Invite join signature verification failed.',
      );
    }

    const parts = auth.account.split(':');
    const verifiedChain =
      auth.wallet === 'contract' && parts.length >= 2 ? `${parts[0] ?? ''}:${parts[1] ?? ''}` : null;

    try {
      const saved = await this.runtime.dataSource.transaction(async (mgr) => {
        const joinSigRow = await this.authService.recordActionSignature(mgr, {
          merchantId: invite.merchantId,
          account: auth.account,
          action: 'wallet.join',
          params: { invite_id: invite.id, role: invite.role },
          paramsHash: Buffer.alloc(32, 0),
          origin: invite.origin,
          signedText: invite.text,
          signature,
        });
        return mgr.getRepository(MerchantWalletEntity).save({
          merchantId: invite.merchantId,
          family: invite.family,
          address: invite.address,
          verifiedChain,
          role: invite.role,
          linkSignature: signature,
          addedActionId: invite.addedActionId,
          joinedActionId: joinSigRow.id,
        });
      });

      return {
        id: saved.id,
        family: saved.family,
        address: formatAccountDisplay(saved.family, saved.address),
        verified_chain: saved.verifiedChain,
        role: saved.role,
        added_at: formatUtcSeconds(saved.addedAt),
      };
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: unknown }).code === '23505'
      ) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.walletAlreadyLinked,
          'This wallet is already linked to a merchant account.',
        );
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------
  // Scoped, hashed live/test API keys (`AUTH-04`, `D-175`)
  // ------------------------------------------------------------------

  @Owner('owner')
  @Post('api-keys')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a scoped zk_live_ or zk_test_ API key (shown once)' })
  @ApiBody({ type: CreateApiKeyRequestDto })
  async createApiKey(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    const scope = requireOwnerScope(req);
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    if (name.length === 0 || name.length > 64) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'name must be 1 to 64 characters.',
        { param: 'name' },
      );
    }
    if (!Array.isArray(body['scopes']) || body['scopes'].length === 0) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'scopes must be a non-empty array of valid API key scopes.',
        { param: 'scopes' },
      );
    }
    const scopes = [...new Set((body['scopes'] as unknown[]).map(String))].sort();
    for (const s of scopes) {
      if (!VALID_SCOPES.has(s as ApiKeyScope)) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          `Unknown API key scope "${s}".`,
          { param: 'scopes' },
        );
      }
    }
    if (typeof body['test_mode'] !== 'boolean') {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'test_mode must be a boolean.',
        { param: 'test_mode' },
      );
    }
    const testMode = body['test_mode'];

    const actionPayload = await this.authService.verifyAndConsumeAction(req, 'api_key.create', {
      name,
      scopes,
      test_mode: testMode,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tok = generateApiKeyToken(testMode);
      try {
        const saved = await this.runtime.dataSource.transaction(async (mgr) => {
          const sigRow = await this.authService.recordActionSignature(mgr, actionPayload);
          return mgr.getRepository(ApiKeyEntity).save({
            merchantId: scope.merchantId,
            name,
            prefix: tok.prefix,
            secretHash: tok.secretHash,
            scopes,
            testMode,
            createdActionId: sigRow.id,
          });
        });

        return {
          id: saved.id,
          name: saved.name,
          key: tok.fullKey,
          prefix: saved.prefix,
          scopes: saved.scopes,
          test_mode: saved.testMode,
          created_at: formatUtcSeconds(saved.createdAt),
        };
      } catch (err: unknown) {
        if (
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === '23505'
        ) {
          continue;
        }
        throw err;
      }
    }

    throw new ApiDomainError(500, API_ERROR_CODES.internalError, 'Failed to allocate API key prefix.');
  }

  @Owner('owner', 'staff')
  @Get('api-keys')
  @ApiOperation({ summary: 'List API keys (never returns secrets)' })
  async listApiKeys(@Req() req: ZkpayRequest) {
    const scope = requireOwnerScope(req);
    const rows = await listOwnerApiKeys(this.runtime.dataSource.manager, scope);
    return {
      data: rows.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        scopes: k.scopes,
        test_mode: k.testMode,
        created_at: formatUtcSeconds(k.createdAt),
        last_used_at: k.lastUsedAt !== null ? formatUtcSeconds(k.lastUsedAt) : null,
        revoked_at: k.revokedAt !== null ? formatUtcSeconds(k.revokedAt) : null,
      })),
      next_cursor: null,
    };
  }

  @Owner('owner')
  @Delete('api-keys/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke an API key immediately (idempotent)' })
  async revokeApiKey(@Req() req: ZkpayRequest, @Param('id') keyId: string): Promise<void> {
    const scope = requireOwnerScope(req);
    const key = await getOwnerApiKey(this.runtime.dataSource.manager, scope, keyId);
    if (key === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'API key not found.');
    }
    if (key.revokedAt === null) {
      key.revokedAt = new Date();
      await this.runtime.dataSource.getRepository(ApiKeyEntity).save(key);
    }
  }

  // ------------------------------------------------------------------
  // Payout destination control (`AUTH-06`, immediate apply per `D-171`)
  // ------------------------------------------------------------------

  @Owner('owner', 'staff')
  @Get('destinations')
  @ApiOperation({ summary: 'List pinned payout destinations for this merchant' })
  @ApiQuery({ name: 'status', required: false, enum: ['active', 'retired'] })
  async listDestinations(@Req() req: ZkpayRequest, @Query('status') status?: string) {
    const scope = requireOwnerScope(req);
    const mgr = this.runtime.dataSource.manager;
    const allRows = await listOwnerDestinations(mgr, scope);
    const rows =
      status === 'active' || status === 'retired'
        ? allRows.filter((r) => r.status === status)
        : allRows;

    const changes = await listOwnerDestinationChanges(mgr, scope);
    const actionIds = [
      ...new Set(
        changes
          .filter(
            (c): c is typeof c & { readonly actionId: string } =>
              (c.action === 'add' || c.action === 'change') &&
              c.newCaip10 !== null &&
              c.actionId !== null,
          )
          .map((c) => c.actionId),
      ),
    ];
    const sigById = new Map<string, ActionSignatureEntity>();
    if (actionIds.length > 0) {
      const sigRows = await mgr
        .getRepository(ActionSignatureEntity)
        .createQueryBuilder('s')
        .where('s.id = ANY(:ids::uuid[])', { ids: actionIds })
        .getMany();
      for (const s of sigRows) {
        sigById.set(s.id, s);
      }
    }

    return {
      data: rows.map((d) => {
        const matchChange = changes.find(
          (c) =>
            c.family === d.family &&
            (c.action === 'add' || c.action === 'change') &&
            c.newCaip10?.toLowerCase() === d.caip10.toLowerCase(),
        );
        const sigRow =
          matchChange?.actionId !== undefined && matchChange.actionId !== null
            ? sigById.get(matchChange.actionId)
            : undefined;
        return {
          id: d.id,
          family: d.family,
          destination: d.caip10,
          status: d.status,
          owner_signature: d.ownerSignature,
          signed_text: sigRow?.signedText ?? null,
          signed_by: sigRow?.account ?? matchChange?.signedBy ?? null,
          created_at: formatUtcSeconds(d.createdAt),
          updated_at: formatUtcSeconds(d.updatedAt),
        };
      }),
      next_cursor: null,
    };
  }

  @Owner('owner', 'staff')
  @Get('destinations/changes')
  @ApiOperation({ summary: 'List append-only destination change audit history' })
  async listDestinationChanges(@Req() req: ZkpayRequest) {
    const scope = requireOwnerScope(req);
    const rows = await listOwnerDestinationChanges(this.runtime.dataSource.manager, scope);
    return {
      data: rows.map((c) => ({
        id: c.id,
        action: c.action,
        family: c.family,
        old: c.oldCaip10,
        new: c.newCaip10,
        signed_by: c.signedBy,
        applied_at: formatUtcSeconds(c.appliedAt),
      })),
      next_cursor: null,
    };
  }

  @Owner('owner')
  @Post('destinations')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Add or immediately replace a pinned payout destination (owner action signature required, D-171)',
  })
  async setDestination(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    const scope = requireOwnerScope(req);
    const family = typeof body['family'] === 'string' ? body['family'].trim() : '';
    const destStr = typeof body['destination'] === 'string' ? body['destination'].trim() : '';
    const replaces =
      typeof body['replaces'] === 'string' && body['replaces'].trim().length > 0
        ? body['replaces'].trim()
        : null;

    const parsed = parseDestinationInput(family, destStr, this.runtime);

    const actionPayload = await this.authService.verifyAndConsumeAction(req, 'destination.set', {
      family,
      destination: destStr,
      replaces,
    });

    const saved = await this.runtime.dataSource.transaction(async (mgr) => {
      const sigRow = await this.authService.recordActionSignature(mgr, actionPayload);
      let oldCaip10: string | null = null;

      if (replaces !== null) {
        const activeRows = await listOwnerDestinations(mgr, scope);
        const match = activeRows.find(
          (r) =>
            r.family === family &&
            r.status === 'active' &&
            (r.caip10.toLowerCase() === replaces.toLowerCase() || r.id === replaces),
        );
        if (match !== undefined) {
          oldCaip10 = match.caip10;
          match.status = 'retired';
          match.updatedAt = new Date();
          await mgr.getRepository(DestinationEntity).save(match);
        } else {
          oldCaip10 = replaces;
        }
      }

      const destRow = await mgr.getRepository(DestinationEntity).save({
        merchantId: scope.merchantId,
        family,
        destination: parsed.rawBytes,
        caip10: parsed.caip10,
        status: 'active',
        ownerSignature: actionPayload.signature,
      });

      const changeAction = oldCaip10 === null ? 'add' : 'change';
      const changeRow = await mgr.getRepository(DestinationChangeEntity).save({
        merchantId: scope.merchantId,
        action: changeAction,
        family,
        oldCaip10,
        newCaip10: parsed.caip10,
        signedBy: actionPayload.account,
        actionId: sigRow.id,
      });

      const eventId = generateEventId();
      await mgr.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'destination.changed', NULL, $2, $3::jsonb, $4)
        ON CONFLICT (dedupe_key) DO NOTHING
        `,
        [
          eventId,
          scope.merchantId,
          JSON.stringify({
            merchant_id: scope.merchantId,
            change: {
              id: changeRow.id,
              action: changeAction,
              family,
              old: oldCaip10,
              new: parsed.caip10,
              signed_by: actionPayload.account,
              applied_at: formatUtcSeconds(changeRow.appliedAt),
            },
          }),
          `destination.changed:${changeRow.id}`,
        ],
      );
      await mgr.query(`NOTIFY zkpay_events`);
      return { destRow, changeRow };
    });

    void this.runtime.sendOwnerEmailBestEffort({
      merchantId: scope.merchantId,
      template: 'destination_changed',
      vars: { family, new_destination: saved.destRow.caip10 },
    });

    return {
      id: saved.destRow.id,
      family: saved.destRow.family,
      destination: saved.destRow.caip10,
      status: saved.destRow.status,
      change_id: saved.changeRow.id,
      created_at: formatUtcSeconds(saved.destRow.createdAt),
    };
  }

  @Owner('owner')
  @Post('destinations/:id/retire')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Retire a payout destination immediately and flag existing IDs with destination_retired_at',
  })
  async retireDestination(@Req() req: ZkpayRequest, @Param('id') destinationId: string) {
    const scope = requireOwnerScope(req);
    const existing = await getOwnerDestination(
      this.runtime.dataSource.manager,
      scope,
      destinationId,
    );
    if (existing === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Destination not found.');
    }

    const actionPayload = await this.authService.verifyAndConsumeAction(req, 'destination.retire', {
      destination_id: destinationId,
    });

    const retiredAt = new Date();
    const changeRow = await this.runtime.dataSource.transaction(async (mgr) => {
      const sigRow = await this.authService.recordActionSignature(mgr, actionPayload);
      existing.status = 'retired';
      existing.updatedAt = retiredAt;
      await mgr.getRepository(DestinationEntity).save(existing);

      // Flag all existing merchant payments bound to this destination (`D-147`)
      await mgr.query(
        `
        UPDATE payments
        SET destination_retired_at = COALESCE(destination_retired_at, $3), updated_at = $3
        WHERE merchant_id = $1 AND family = $2 AND destination = $4
        `,
        [scope.merchantId, existing.family, retiredAt, existing.destination],
      );

      const change = await mgr.getRepository(DestinationChangeEntity).save({
        merchantId: scope.merchantId,
        action: 'retire',
        family: existing.family,
        oldCaip10: existing.caip10,
        newCaip10: null,
        signedBy: actionPayload.account,
        actionId: sigRow.id,
        appliedAt: retiredAt,
      });

      const eventId = generateEventId();
      await mgr.query(
        `
        INSERT INTO events (id, type, digest, merchant_id, data, dedupe_key)
        VALUES ($1, 'destination.changed', NULL, $2, $3::jsonb, $4)
        ON CONFLICT (dedupe_key) DO NOTHING
        `,
        [
          eventId,
          scope.merchantId,
          JSON.stringify({
            merchant_id: scope.merchantId,
            change: {
              id: change.id,
              action: 'retire',
              family: existing.family,
              old: existing.caip10,
              new: null,
              signed_by: actionPayload.account,
              applied_at: formatUtcSeconds(retiredAt),
            },
          }),
          `destination.changed:${change.id}`,
        ],
      );
      await mgr.query(`NOTIFY zkpay_events`);
      return change;
    });

    void this.runtime.sendOwnerEmailBestEffort({
      merchantId: scope.merchantId,
      template: 'destination_changed',
      vars: { family: existing.family, action: 'retire', old_destination: existing.caip10 },
    });

    return {
      id: existing.id,
      family: existing.family,
      destination: existing.caip10,
      status: 'retired',
      retired_at: formatUtcSeconds(retiredAt),
      change_id: changeRow.id,
    };
  }
}
