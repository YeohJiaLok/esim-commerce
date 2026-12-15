import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { AppConfig } from '../config/app-config.js';

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(config: AppConfig) {
    // Pin the session time zone: raw SQL compares timestamptz columns with now() and
    // with Date parameters, which must not depend on the database server's local zone.
    super({ adapter: new PrismaPg({ connectionString: config.env.DATABASE_URL, options: '-c TimeZone=UTC' }) });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /** Lock rows for the rest of the transaction (SELECT ... FOR UPDATE). */
  async lockRow(tx: Tx, table: 'EsimUnit' | 'Order' | 'Refund' | 'RefundLine', id: string): Promise<void> {
    await tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "id" = $1::uuid FOR UPDATE`, id);
  }
}

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}
