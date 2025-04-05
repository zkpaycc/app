import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Sse,
  UseGuards,
  UseInterceptors,
  Version,
} from '@nestjs/common';
import { ChannelService } from './channel.service';
import {
  ChannelResponse,
  CreateChannelPayload,
  GetChannelQuery,
  ChannelListResponse,
  CreateChannelResponse,
} from './dto';
import { ConfigService } from '@nestjs/config';
import {
  ApiCreatedResponse,
  ApiExcludeEndpoint,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { GetChannelService } from './get-channel.service';
import { AuthGuard, AuthGuardOptional } from '../api/auth';
import {
  TransformPayloadInterceptor,
  TransformQueryInterceptor,
} from './interceptors';

@Controller({ path: 'public/channels' })
export class ChannelController {
  constructor(
    private readonly config: ConfigService,
    private readonly service: ChannelService,
    private readonly getChannelService: GetChannelService
  ) {}

  @ApiOperation({
    summary: 'Create a new payment channel.',
  })
  @ApiHeader({
    name: 'authorization',
    description: 'Optional — enables future queries tied to your wallet address.',
    required: false,
  })
  @ApiCreatedResponse({
    type: CreateChannelResponse,
  })
  @UseGuards(AuthGuardOptional)
  @Post()
  @Version('1')
  @UseInterceptors(TransformPayloadInterceptor)
  async create(@Body() payload: CreateChannelPayload) {
    const id = await this.service.create(payload);
    const appUrl = this.config.getOrThrow('APP_URL');
    const url = appUrl + '/payments/' + id;
    return { id, url };
  }

  @ApiOperation({
    summary:
      '[Address Authorization Required] Query payment channels created by your address.',
  })
  @ApiHeader({
    name: 'authorization',
    required: true,
  })
  @ApiOkResponse({
    type: ChannelListResponse,
  })
  @UseGuards(AuthGuard)
  @Get()
  @Version('1')
  @UseInterceptors(TransformQueryInterceptor)
  index(@Query() query: GetChannelQuery) {
    return this.getChannelService.find(query);
  }

  @ApiOperation({
    summary:
      'Fetch payment channel details — accessible to anyone with the ID.',
  })
  @ApiOkResponse({
    type: ChannelResponse,
  })
  @Get('/:id')
  @Version('1')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @ApiExcludeEndpoint()
  @Sse(':id/stream')
  @Version('1')
  streamEvents(@Param('id') id: string) {
    return this.service.streamChannelEvents(id);
  }
}
