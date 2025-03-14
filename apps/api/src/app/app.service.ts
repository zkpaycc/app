import { Injectable } from '@nestjs/common';
import { decode, encode } from '@zkpay/core';

@Injectable()
export class AppService {
  getData(): { message: string } {
    return {
      message: encode({
        chainId: 11155111,
        target: '0xa73D0986df65E9Aa4d5D1c6Aa2912b54C64ABf78',
        salt: '0x1',
      }),
      ...decode('AKo2p6c9CYbfZemqTV0caqKRK1TGSr94AAAAAAAAAAE'),
    };
  }
}
