import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // A wallet mutation is a few hundred bytes of JSON. The default Express body
  // limit is 100 kB; this is smaller and still generous for a GraphQL document
  // with several aliases and inline fragments. Without a bound, an
  // unauthenticated caller can make the process buffer an arbitrary request
  // before any GraphQL validation runs.
  app.use(json({ limit: '64kb' }));
  app.use(urlencoded({ extended: false, limit: '64kb' }));

  // Lets Nest run onModuleDestroy/onApplicationShutdown before the process
  // exits: PrismaService closes its connection pool there, so `docker compose
  // stop` drains connections instead of dropping them.
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');

  Logger.log(`Listening on http://0.0.0.0:${port}`, 'Bootstrap');
}

await bootstrap();
