import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  BadRequestException,
} from '@nestjs/common';
import { verifyMessage } from 'ethers';

@Injectable()
export class TransformPayloadInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest();
    const body = request.body;

    if (body.payload && body.signature) {
      try {
        const decoded = Buffer.from(body.payload, 'base64').toString('utf8');
        const requester = verifyMessage(body.payload, body.signature);
        const data = JSON.parse(decoded);
        if (
          !data.expiredAt ||
          new Date(data.expiredAt).getTime() < Date.now()
        ) {
          throw new Error(`Request is expired!`);
        }

        delete data.expiredAt;
        data.requester = requester;
        request.body = data;
      } catch (e) {
        const message = (e as Error)?.message || 'unknown';
        throw new BadRequestException(`Invalid payload: ${message}`);
      }
    } else if (body.requester) {
      // requester can only be set manually from valid signature not within raw payload
      throw new BadRequestException(`"requester" is not allowed!`);
    }

    return next.handle();
  }
}
