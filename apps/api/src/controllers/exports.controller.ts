import { listOwnerPayments, type OwnerScope } from '@app/db';
import { Controller, Get, Inject, Query, type StreamableFile } from '@nestjs/common';
import type { z } from 'zod';
import { ApiOperation, ApiTags } from '#openapi-decorators';
import { CurrentScope, Owner, Scopes } from '../auth/decorators.js';
import { csvFile, fileName, jsonFile, limitFiles, rangeOfFile, readPages } from '../common/files.js';
import { EXPORT_COLUMNS, toExported } from '../exports/exported-payment.js';
import { ExportedPaymentListDto } from '../openapi/exports.dto.js';
import { ApiFileResponse } from '../openapi/file-response.js';
import { toMoneyFilter } from '../payments/filter.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { exportQuery } from '../schemas/exports.js';

@ApiTags('Forwards and exports')
@Controller('v2/exports')
export class ExportsController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get()
  @ApiOperation({ summary: 'Export your payments as CSV or JSON' })
  @ApiFileResponse({
    json: ExportedPaymentListDto,
    csvColumns: EXPORT_COLUMNS,
    description:
      'Every payment that was created in this time. Of a payment with many transactions, the file names the newest 20 and adds up all of them',
  })
  async exportPayments(
    @CurrentScope() scope: OwnerScope,
    @Query({ schema: exportQuery }) query: z.output<typeof exportQuery>,
  ): Promise<StreamableFile> {
    const range = rangeOfFile(query);
    const filter = {
      ...toMoneyFilter(query, scope, this.runtime),
      createdFrom: range.from,
      createdBefore: range.to,
    };
    await limitFiles(scope, this.runtime);
    const pages = readPages(async (page) => {
      const { manager } = this.runtime.dataSource;
      const { rows, next } = await listOwnerPayments(manager, scope, filter, page);
      return { rows: await toExported(rows, this.runtime), next };
    });
    return query.format === 'json'
      ? jsonFile(fileName('payments', range, 'json'), pages)
      : csvFile(fileName('payments', range, 'csv'), EXPORT_COLUMNS, pages);
  }
}
