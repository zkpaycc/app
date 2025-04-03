import {
  Body,
  Controller,
  createParamDecorator,
  ExecutionContext,
  Get,
  Param,
  Post,
  Query,
  Sse,
  UseInterceptors,
  Version,
} from '@nestjs/common';
import { ChannelService } from './channel.service';
import {
  ChannelResponse,
  CreateChannelPayload,
  SignedCreateChannelPayload,
  GetChannelQuery,
  ChannelListResponse,
} from './dto';
import { ConfigService } from '@nestjs/config';
import {
  ApiBody,
  ApiExcludeEndpoint,
  ApiExtraModels,
  ApiHeader,
  ApiOkResponse,
  ApiQuery,
  getSchemaPath,
} from '@nestjs/swagger';
import {
  TransformQueryInterceptor,
  TransformPayloadInterceptor,
} from './interceptors';
import { GetChannelService } from './get-channel.service';

export const InternalQuery = createParamDecorator(
  (data: unknown, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    return request.query;
  }
);

@Controller({ path: 'public/channels' })
export class ChannelController {
  constructor(
    private readonly config: ConfigService,
    private readonly service: ChannelService,
    private readonly getChannelService: GetChannelService
  ) {}

  @ApiExtraModels(CreateChannelPayload, SignedCreateChannelPayload)
  @ApiHeader({
    name: 'signature',
    description:
      'Required for SignedCreateChannelPayload where signature = ethers.signMessage(base64({ payload: CreateChannelPayload, expiredAt: timestamp })).',
    required: false,
  })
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

  @ApiExtraModels(GetChannelQuery)
  @ApiQuery({
    name: 'query',
    description: 'base64({ query: GetChannelQuery, expiredAt: timestamp })',
    type: String,
    required: true,
  })
  @ApiHeader({
    name: 'signature',
    description:
      'Signature of the query where signature = ethers.signMessage(base64({ query: GetChannelQuery, expiredAt: timestamp })).',
    required: true,
  })
  @ApiOkResponse({
    type: ChannelListResponse,
  })
  @Get()
  @Version('1')
  @UseInterceptors(TransformQueryInterceptor)
  index(@Query() _query: never, @InternalQuery() query: GetChannelQuery) {
    return this.getChannelService.find(query);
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
