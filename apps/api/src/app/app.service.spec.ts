import { Test } from '@nestjs/testing';
import { AppService } from './app.service';

describe('AppService', () => {
  let service: AppService;

  beforeAll(async () => {
    const app = await Test.createTestingModule({
      providers: [AppService],
    }).compile();

    service = app.get<AppService>(AppService);
  });

  describe('getData', () => {
    it('returns expected data', () => {
      expect(service.getData()).toEqual({
        message: 'AKo2p6c9CYbfZemqTV0caqKRK1TGSr94AAAAAAAAAAE',
        chainId: 11155111,
        target: '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
        salt: '0x1',
      });
    });
  });
});
