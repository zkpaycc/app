import { Body, Controller, Delete, Get, HttpCode, Post, Query, Req } from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiResponse, ApiTags } from '#openapi-decorators';
import { CurrentSession, Owner, Public, Session } from '../auth/decorators.js';
import { OwnerActionsService } from '../auth/owner-actions.service.js';
import { SignInService } from '../auth/sign-in.service.js';
import type { SessionAuth, ZkpayRequest } from '../common/http.types.js';
import { ActionChallengeDto, SessionDto, SignInNonceDto } from '../openapi/auth.dto.js';
import { createActionChallengeBody, createSessionBody, nonceQuery } from '../schemas/auth.js';

@ApiTags('Sign-in')
@Controller('v2/auth')
export class AuthController {
  constructor(
    private readonly signIn: SignInService,
    private readonly ownerActions: OwnerActionsService,
  ) {}

  @Public()
  @Get('nonce')
  @ApiOperation({
    summary: 'Get a sign-in nonce',
    description:
      'Returns a nonce for a CAIP-122 sign-in message, which works once, within 5 minutes. For `eip155` you write the message yourself, in the EIP-4361 format. For `solana` and `sui` the answer holds what the wallet signs.',
  })
  @ApiResponse({ status: 200, type: SignInNonceDto })
  async getNonce(
    @Req() req: ZkpayRequest,
    @Query({ schema: nonceQuery }) { family, origin, address }: z.output<typeof nonceQuery>,
  ): Promise<SignInNonceDto> {
    return this.signIn.issueNonce({
      family,
      origin: req.header('origin') ?? origin,
      address,
      ipHash: req.clientIpHash,
    });
  }

  @Public()
  @Post('session')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in',
    description:
      'Signs you in with a wallet: checks the message it signed and returns a session token that works for at most 12 hours. The nonce is used up even if the sign-in fails.',
  })
  @ApiResponse({ status: 200, type: SessionDto })
  async createSession(
    @Body({ schema: createSessionBody }) body: z.output<typeof createSessionBody>,
  ): Promise<SessionDto> {
    return this.signIn.createSession(body);
  }

  @Session()
  @Delete('session')
  @HttpCode(204)
  @ApiOperation({ summary: 'Sign out', description: 'The token of this request stops working.' })
  @ApiResponse({ status: 204, description: 'The token no longer works.' })
  async deleteSession(@CurrentSession() session: SessionAuth): Promise<void> {
    await this.signIn.endSession(session);
  }

  @Owner('owner')
  @Post('actions')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Get a text to sign',
    description:
      'The owner wallet signs changes to destinations, API keys, webhook endpoints and the team. Send the change here, let the wallet sign the `text` you get, then send the change to its own route with `action_nonce` and `action_signature`. A `DELETE` takes them as headers. The nonce works once, within 5 minutes.',
  })
  @ApiResponse({ status: 200, type: ActionChallengeDto })
  async createActionChallenge(
    @Req() req: ZkpayRequest,
    @Body({ schema: createActionChallengeBody })
    { action, params }: z.output<typeof createActionChallengeBody>,
  ): Promise<ActionChallengeDto> {
    return this.ownerActions.issueChallenge(req, action, params);
  }
}
