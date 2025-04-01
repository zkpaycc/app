import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Sse,
  Version,
} from '@nestjs/common';
import { ChannelService } from './channel.service';
import { ChannelResponse, CreateChannelPayload } from './dto';
import { ConfigService } from '@nestjs/config';
import { CreateChannelResponse } from './dto/create-channel.response';
import { ApiCreatedResponse, ApiOkResponse } from '@nestjs/swagger';

@Controller({ path: 'public/channels' })
export class ChannelController {
  constructor(
    private readonly config: ConfigService,
    private readonly service: ChannelService
  ) {}

  @ApiCreatedResponse({
    type: CreateChannelResponse,
  })
  @Post()
  @Version('1')
  async create(@Body() payload: CreateChannelPayload) {
    const id = await this.service.create(payload);
    const appUrl = this.config.getOrThrow('APP_URL');
    const url = appUrl + '/payments/' + id;
    return { id, url };
  }

  @ApiOkResponse({
    type: ChannelResponse,
  })
  @Get('/:id')
  @Version('1')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Sse(':id/stream')
  @Version('1')
  streamEvents(@Param('id') id: string) {
    return this.service.streamChannelEvents(id);
  }
}
