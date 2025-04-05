import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  BadRequestException,
} from '@nestjs/common';
import { CreateChannelPayload } from '../dto';
import { authenticatedAddress } from '../../api/auth';

@Injectable()
export class TransformPayloadInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest();
    const address = request[authenticatedAddress];

    if (request.body && address) {
      const payload = request.body as CreateChannelPayload;
      payload.requester = address;
      request.body = payload;
    } else if (request.body?.requester) {
      // requester can only be set manually from valid signature not within raw payload
      throw new BadRequestException(`"requester" is not allowed!`);
    }

    return next.handle();
  }
}
