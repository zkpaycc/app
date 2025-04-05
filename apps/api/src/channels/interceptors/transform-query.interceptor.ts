import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { GetChannelQuery } from '../dto';
import { authenticatedAddress } from '../../api/auth';

@Injectable()
export class TransformQueryInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest();
    const address = request[authenticatedAddress];

    if (request.query && address) {
      const newQuery: GetChannelQuery = {
        ...request.query, // Spread original decoded data
        creatorAddress: address,
      };

      // This bypasses the read-only restriction:
      Object.defineProperty(request, 'query', {
        value: newQuery,
        writable: true, // Allow future modifications if needed
        enumerable: true,
      });
    }

    return next.handle();
  }
}
