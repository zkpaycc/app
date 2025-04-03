import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  BadRequestException,
} from '@nestjs/common';
import { verifyMessage } from 'ethers';
import { CreateChannelPayload } from '../dto';

@Injectable()
export class TransformPayloadInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest();
    const { body, headers } = request;

    if (body?.payload && headers?.signature) {
      try {
        const decoded = Buffer.from(body.payload, 'base64').toString('utf8');
        const requester = verifyMessage(body.payload, headers?.signature);
        const data = JSON.parse(decoded);
        if (
          !data.expiredAt ||
          new Date(data.expiredAt).getTime() < Date.now()
        ) {
          throw new Error(`Request is expired!`);
        }

        const payload = data.payload as CreateChannelPayload;
        payload.requester = requester;
        request.body = payload;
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
