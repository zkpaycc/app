import { Injectable } from '@nestjs/common';
import { core } from '@zkpay/core';

@Injectable()
export class AppService {
  getData(): { message: string } {
    return { message: `Hello API ${core()}` };
  }
}
