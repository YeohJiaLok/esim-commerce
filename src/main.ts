import 'reflect-metadata';
import { existsSync } from 'node:fs';
if (existsSync('.env')) process.loadEnvFile('.env');

const { NestFactory } = await import('@nestjs/core');
const { Logger } = await import('nestjs-pino');
const { AppModule } = await import('./app.module.js');
const { AppConfig } = await import('./config/app-config.js');

// rawBody: marketplace webhook signatures are computed over the exact bytes received.
const app = await NestFactory.create(AppModule, { rawBody: true, bufferLogs: true });
app.useLogger(app.get(Logger));
app.enableShutdownHooks();
const { env } = app.get(AppConfig);
await app.listen(env.PORT);
app.get(Logger).log(`eSIM commerce API on :${env.PORT} (integrations: ${env.INTEGRATION_MODE})`);
