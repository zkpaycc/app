import { Body, Controller, Delete, Get, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '#openapi-decorators';
import { API_ERROR_CODES, ApiDomainError, BACKEND_FAMILIES } from '@app/domain';
import { AuthService } from '../auth/auth.service.js';
import { Owner, Public, Session } from '../auth/decorators.js';
import type { ZkpayRequest } from '../common/http.types.js';
import {
  CreateActionChallengeRequestDto,
  CreateSessionRequestDto,
} from '../openapi/dto.js';

@ApiTags('Sign-in')
@Controller('v2/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Get('nonce')
  @ApiOperation({ summary: 'Get a nonce for a wallet sign-in message (CAIP-122). It works once' })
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
    });
  }

  @Public()
  @Post('session')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sign in: send the signed CAIP-122 message and get a token' })
  @ApiBody({ type: CreateSessionRequestDto })
  @ApiResponse({ status: 200 })
  async createSession(@Body() body: Record<string, unknown>) {
    return this.authService.createSession(body);
  }

  @Session()
  @Delete('session')
  @HttpCode(204)
  @ApiOperation({ summary: 'Sign out. The token stops working' })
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
  @ApiOperation({ summary: 'Get the text that the owner wallet signs before a change such as a new destination. It works once' })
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
