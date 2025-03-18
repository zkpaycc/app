import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ChannelService } from './channel.service';
import { CreateChannelPayload } from './dto';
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
    const url = appUrl + '/payments/' + id;
    return { id, url };
  }

  @Get('/:id')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }
}
