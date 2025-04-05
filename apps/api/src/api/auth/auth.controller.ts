import { Controller, Post, Body, Version } from '@nestjs/common';
import { AuthService } from './auth.service';
import { CreateAuthPayload, CreateAuthResponse } from './dto';
import { ApiCreatedResponse, ApiOperation } from '@nestjs/swagger';

@Controller('auth')
export class AuthController {
  constructor(private readonly service: AuthService) {}

  @ApiOperation({
    summary: 'Obtain a JWT token proving ownership of an address (ERC-4361).',
  })
  @ApiCreatedResponse({
    type: CreateAuthResponse,
  })
  @Post()
  @Version('1')
  async create(@Body() body: CreateAuthPayload): Promise<CreateAuthResponse> {
    return this.service.verifySiweAndGenerateToken(
      body.message,
      body.signature
    );
  }
}
