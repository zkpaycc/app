import { Controller, Get } from '@nestjs/common';

@Controller()
export class AppController {
  @Get()
  root() {
    const main = '0.1.0';
    const suffix = process.env.CODE_VERSION
      ? `-${process.env.CODE_VERSION}`
      : '';
    const version = main + suffix;
    return {
      version,
    };
  }
}
