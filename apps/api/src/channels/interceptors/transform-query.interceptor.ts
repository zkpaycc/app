import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  BadRequestException,
} from '@nestjs/common';
import { verifyMessage } from 'ethers';
import { GetChannelQuery } from '../dto';

@Injectable()
export class TransformQueryInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest();
    const { query, headers } = request;

    if (query?.query && headers?.signature) {
      try {
        // 1. Parse and verify
        const decoded = Buffer.from(query.query, 'base64').toString('utf8');
        const requester = verifyMessage(query.query, headers.signature);
        const data = JSON.parse(decoded);

        // 2. Validate expiration
        if (
          !data.expiredAt ||
          new Date(data.expiredAt).getTime() < Date.now()
        ) {
          throw new Error('Request expired!');
        }

        // 3. Create new query object
        const newQuery: GetChannelQuery = {
          ...data.query, // Spread original decoded data
          creatorAddress: requester,
        };

        // This bypasses the read-only restriction:
        Object.defineProperty(request, 'query', {
          value: newQuery,
          writable: true, // Allow future modifications if needed
          enumerable: true,
        });
      } catch (e) {
        throw new BadRequestException(`Invalid query: ${(e as Error).message}`);
      }
    } else {
      throw new BadRequestException('Signed query and signature required!');
    }

    return next.handle();
  }
}
