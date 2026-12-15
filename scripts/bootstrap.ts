import 'reflect-metadata';
import { existsSync } from 'node:fs';
import type { INestApplicationContext } from '@nestjs/common';

/** Boot the Nest container without HTTP (scripts). The job worker is off unless asked. */
export async function createContext(opts: { worker?: boolean } = {}): Promise<INestApplicationContext> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  process.env.JOB_WORKER_ENABLED = opts.worker ? 'true' : 'false';
  process.env.MARKETPLACE_POLL_ENABLED = 'false';
  process.env.LOG_LEVEL ??= 'warn';
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../src/app.module.js');
  return NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
}
