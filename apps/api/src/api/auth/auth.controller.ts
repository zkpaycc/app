import { Controller, Post, Body, Version } from '@nestjs/common';
import { AuthService } from './auth.service';
import { CreateAuthPayload, CreateAuthResponse } from './dto';
import { ApiCreatedResponse } from '@nestjs/swagger';

@Controller('auth')
export class AuthController {
  constructor(private readonly service: AuthService) {}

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
