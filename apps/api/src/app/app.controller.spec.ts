import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AppService } from './app.service';

describe('AppController', () => {
  let app: TestingModule;

  beforeAll(async () => {
    app = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService],
    }).compile();
  });

  describe('getData', () => {
    it('returns expected data', () => {
      const appController = app.get<AppController>(AppController);
      expect(appController.getData()).toEqual({
        message: 'AKo2p6c9CYbfZemqTV0caqKRK1TGSr94AAAAAAAAAAE',
        chainId: 11155111,
        target: '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
        salt: '0x1',
      });
    });
  });
});
