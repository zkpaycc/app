import {
  listOwnerForwards,
  type ForwardFilter,
  type ForwardPlace,
  type OwnerScope,
  type Page,
  type PageRequest,
} from '@app/db';
import { Controller, Get, Inject, Query, type StreamableFile } from '@nestjs/common';
import { z } from 'zod';
import { ApiOperation, ApiTags } from '#openapi-decorators';
import { CurrentScope, Owner, Scopes } from '../auth/decorators.js';
import { csvFile, fileName, limitFiles, rangeOfFile, readPages } from '../common/files.js';
import { FORWARD_COLUMNS, showForward } from '../forwards/show-forward.js';
import { ForwardListResponseDto, type ForwardLedgerItemDto } from '../openapi/forwards.dto.js';
import { ApiFileResponse } from '../openapi/file-response.js';
import { toMoneyFilter } from '../payments/filter.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { forwardCursor, listForwardsQuery } from '../schemas/forwards.js';
import { DEFAULT_LIMIT } from '../schemas/lists.js';

@ApiTags('Forwards and exports')
@Controller('v2/forwards')
export class ForwardsController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get()
  @ApiOperation({ summary: 'List the forwards that reached your destinations, as JSON or CSV' })
  @ApiFileResponse({
    json: ForwardListResponseDto,
    csvColumns: FORWARD_COLUMNS,
    description:
      'One entry for each transaction, asset and wallet. JSON comes in pages, and a CSV file has all of them',
  })
  async listForwards(
    @CurrentScope() scope: OwnerScope,
    @Query({ schema: listForwardsQuery }) query: z.output<typeof listForwardsQuery>,
  ): Promise<ForwardListResponseDto | StreamableFile> {
    const filter = toMoneyFilter(query, scope, this.runtime);
    if (query.format === 'csv') {
      const range = rangeOfFile(query);
      const inRange = { ...filter, from: range.from, before: range.to };
      await limitFiles(scope, this.runtime);
      return csvFile(
        fileName('forwards', range, 'csv'),
        FORWARD_COLUMNS,
        readPages((page: PageRequest<ForwardPlace>) => this.readForwards(scope, inRange, page)),
      );
    }
    const { rows, next } = await this.readForwards(
      scope,
      { ...filter, from: query.from, before: query.to },
      { limit: query.limit ?? DEFAULT_LIMIT, after: query.cursor },
    );
    return { data: rows, next_cursor: next === null ? null : z.encode(forwardCursor, next) };
  }

  private async readForwards(
    scope: OwnerScope,
    filter: ForwardFilter,
    page: PageRequest<ForwardPlace>,
  ): Promise<Page<ForwardLedgerItemDto, ForwardPlace>> {
    const { manager } = this.runtime.dataSource;
    const { rows, next } = await listOwnerForwards(manager, scope, filter, page);
    return { rows: rows.map(showForward), next };
  }
}
