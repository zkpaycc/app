import { Body, Controller, Post } from '@nestjs/common';
import { ChannelService } from './channel.service';
import { CreateChannelPayload } from './dto/create-channel.payload';
import { ConfigService } from '@nestjs/config';

@Controller({ path: 'public/channels' })
export class ChannelController {
  constructor(
    private readonly config: ConfigService,
    private readonly service: ChannelService
  ) {}

  @Post()
  async create(@Body() payload: CreateChannelPayload) {
    const id = await this.service.create(payload);
    const appUrl = this.config.getOrThrow('APP_URL');
    const url = appUrl + '/' + id;
    return { id, url };
  }
}
