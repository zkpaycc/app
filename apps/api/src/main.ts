import { loadSecretsJSONIfPresent } from './loadSecrets';
// make sure loadSecretsJSONIfPresent called before anything else
loadSecretsJSONIfPresent();

import { ConsoleLogger, Logger, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { validationPipe } from './utils/pipes';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new ConsoleLogger({
      json: true,
    }),
  });
  app.useGlobalPipes(validationPipe);
  app.enableVersioning({
    type: VersioningType.URI,
  });
  app.enableCors({ origin: '*' });

  const config = new DocumentBuilder()
    .setTitle('zkpay API document')
    .setVersion('1.0')
    .build();
  const documentFactory = () => SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, documentFactory, {
    jsonDocumentUrl: 'docs-json',
  });

  const port = process.env.PORT || 3990;
  await app.listen(port);
  Logger.log(`🚀 Application is running on: http://localhost:${port}`);
}

bootstrap();
