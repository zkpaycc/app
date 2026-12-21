import { Body, Controller, Delete, Get, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { API_ERROR_CODES, ApiDomainError, BACKEND_FAMILIES } from '@app/domain';
import { AuthService } from '../auth/auth.service.js';
import { Owner, Public, Session } from '../auth/decorators.js';
import type { ZkpayRequest } from '../common/http.types.js';
import {
  CreateActionChallengeRequestDto,
  CreateSessionRequestDto,
} from '../openapi/dto.js';

@ApiTags('Auth')
@Controller('v2/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Get('nonce')
  @ApiOperation({ summary: 'Issue a single-use CAIP-122 sign-in nonce (eip155, solana, sui)' })
  @ApiQuery({ name: 'family', required: false, example: 'eip155' })
  @ApiQuery({ name: 'origin', required: false })
  @ApiQuery({ name: 'address', required: false })
  @ApiResponse({ status: 200 })
  async getNonce(
    @Req() req: ZkpayRequest,
    @Query('family') family?: string,
    @Query('origin') originQuery?: string,
    @Query('address') address?: string,
  ) {
    const originHeader = req.header('origin');
    return this.authService.issueNonce({
      family: family ?? BACKEND_FAMILIES[0],
      ...(originHeader !== undefined ? { originHeader } : {}),
      ...(originQuery !== undefined ? { originQuery } : {}),
      ...(address !== undefined ? { address } : {}),
      clientIpHash: req.clientIpHash,
    });
  }

  @Public()
  @Post('session')
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify CAIP-122 signature and issue v2 Bearer JWT session' })
  @ApiBody({ type: CreateSessionRequestDto })
  @ApiResponse({ status: 200 })
  async createSession(@Body() body: Record<string, unknown>) {
    return this.authService.createSession(body);
  }

  @Session()
  @Delete('session')
  @HttpCode(204)
  @ApiOperation({ summary: 'Log out and add session jti to Redis denylist' })
  @ApiResponse({ status: 204 })
  async deleteSession(@Req() req: ZkpayRequest): Promise<void> {
    if (req.auth.kind !== 'session') {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Session required.');
    }
    await this.authService.logoutSession(req.auth.jti, req.auth.exp);
  }

  @Owner('owner')
  @Post('actions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Issue a fresh single-use challenge for an owner-signed sensitive action' })
  @ApiBody({ type: CreateActionChallengeRequestDto })
  @ApiResponse({ status: 200 })
  async createActionChallenge(
    @Req() req: ZkpayRequest,
    @Body() body: Record<string, unknown>,
  ) {
    if (req.auth.kind !== 'session') {
      throw new ApiDomainError(403, API_ERROR_CODES.forbidden, 'Owner session required.');
    }
    if (typeof body['action'] !== 'string' || typeof body['params'] !== 'object' || body['params'] === null || Array.isArray(body['params'])) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Fields "action" (string) and "params" (object) are required.',
      );
    }
    return this.authService.issueActionChallenge(
      req.auth,
      body['action'],
      body['params'] as Record<string, unknown>,
    );
  }
}
