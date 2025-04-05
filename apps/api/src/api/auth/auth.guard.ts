import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { authenticatedAddress } from './constants';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private jwtService: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const token = request.headers.authorization;
    if (!token) {
      throw new UnauthorizedException();
    }
    try {
      const payload = await this.jwtService.verifyAsync(token);

      request[authenticatedAddress] = payload.sub;
    } catch {
      throw new UnauthorizedException();
    }
    return true;
  }
}

@Injectable()
export class AuthGuardOptional implements CanActivate {
  constructor(private jwtService: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const token = request.headers.authorization;
    if (!token) return true;

    try {
      const payload = await this.jwtService.verifyAsync(token);

      request[authenticatedAddress] = payload.sub;
    } catch {
      throw new UnauthorizedException();
    }
    return true;
  }
}
