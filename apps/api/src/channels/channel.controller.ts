import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Sse,
  UseInterceptors,
  Version,
} from '@nestjs/common';
import { ChannelService } from './channel.service';
import {
  ChannelResponse,
  CreateChannelPayload,
  SignedCreateChannelPayload,
} from './dto';
import { ConfigService } from '@nestjs/config';
import {
  ApiBody,
  ApiExcludeEndpoint,
  ApiExtraModels,
  ApiOkResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import { TransformPayloadInterceptor } from './interceptors';

@Controller({ path: 'public/channels' })
export class ChannelController {
  constructor(
    private readonly config: ConfigService,
    private readonly service: ChannelService
  ) {}

  @ApiExtraModels(CreateChannelPayload, SignedCreateChannelPayload)
  @ApiBody({
    description:
      'Accepts either CreateChannelPayload OR SignedCreateChannelPayload',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(CreateChannelPayload) },
        { $ref: getSchemaPath(SignedCreateChannelPayload) },
      ],
    },
  })
  @Post()
  @Version('1')
  @UseInterceptors(TransformPayloadInterceptor)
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

  @ApiExcludeEndpoint()
  @Sse(':id/stream')
  @Version('1')
  streamEvents(@Param('id') id: string) {
    return this.service.streamChannelEvents(id);
  }
}
