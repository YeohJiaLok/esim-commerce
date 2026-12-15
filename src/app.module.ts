import { Injectable, Logger, Module, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { AdminController } from './api/admin.controller.js';
import { ConsoleController, DocsController, HealthController, MetricsController } from './api/ops.controller.js';
import { WebhooksController } from './api/webhooks.controller.js';
import { WebsiteController } from './api/website.controller.js';
import { CatalogueService } from './catalogue/catalogue.service.js';
import { ListingService } from './catalogue/listing.service.js';
import { ChannelSyncService } from './channels/channel-sync.service.js';
import { MARKETPLACE_ADAPTERS, type MarketplaceAdapters } from './channels/channel.types.js';
import { FakeLazadaApi } from './channels/lazada/fake-lazada.api.js';
import { LazadaAdapter } from './channels/lazada/lazada.adapter.js';
import { LazadaHttpApi } from './channels/lazada/lazada.api.js';
import { FakeShopeeApi } from './channels/shopee/fake-shopee.api.js';
import { ShopeeAdapter } from './channels/shopee/shopee.adapter.js';
import { ShopeeHttpApi } from './channels/shopee/shopee.api.js';
import { ApiKeyGuard, DomainExceptionFilter } from './common/http.js';
import { AppConfig } from './config/app-config.js';
import { JobQueue } from './jobs/job-queue.service.js';
import { LedgerService } from './ledger/ledger.service.js';
import { MetricsService } from './observability/metrics.service.js';
import { DeliveryService } from './orders/delivery.service.js';
import { FulfilmentService } from './orders/fulfilment.service.js';
import { EmailNotifier } from './orders/notifier.js';
import { OrderIngestionService } from './orders/order-ingestion.service.js';
import { OrdersQueryService } from './orders/orders-query.service.js';
import { PricingService } from './pricing/pricing.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { HttpProviderClient } from './provider/http-provider.client.js';
import { MockProvider } from './provider/mock-provider.js';
import { ProviderEventsService } from './provider/provider-events.service.js';
import { ESIM_PROVIDER } from './provider/provider.types.js';
import { RefundService } from './refunds/refund.service.js';
import { ReportsService } from './reports/reports.service.js';
import { OpsAlerts } from './safeguards/ops-alerts.js';
import { ProviderAccountService } from './safeguards/provider-account.service.js';
import { ReconciliationService } from './safeguards/reconciliation.service.js';

/**
 * In mock mode the simulated provider posts its webhooks straight into our intake, and in
 * local development it gets back the order history a real provider would have kept.
 */
@Injectable()
class MockProviderWiring implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger('MockProvider');
  constructor(
    private readonly config: AppConfig,
    private readonly mock: MockProvider,
    private readonly events: ProviderEventsService,
    private readonly prisma: PrismaService,
  ) {}
  onModuleInit(): void {
    if (this.config.isMock) this.mock.setWebhookSink(async (body) => void (await this.events.receive(body)));
  }
  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.isMock || this.config.env.NODE_ENV !== 'development') return;
    const n = await this.mock.restoreIssued(this.prisma);
    if (n) this.logger.log(`restored ${n} previously issued provider orders (mock provider history)`);
  }
}

const config = new AppConfig();
const controllers = [HealthController, MetricsController, DocsController, ConsoleController, WebsiteController, WebhooksController, AdminController];
DocsController.document(controllers);

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: config.env.LOG_LEVEL,
        redact: ['req.headers.authorization', 'req.headers["x-api-key"]'],
        ...(config.env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty', options: { singleLine: true } } } : {}),
      },
    }),
  ],
  controllers,
  providers: [
    { provide: AppConfig, useValue: config },
    { provide: APP_GUARD, useClass: ApiKeyGuard },
    { provide: APP_FILTER, useClass: DomainExceptionFilter },
    PrismaService,
    MetricsService,
    JobQueue,
    LedgerService,
    PricingService,
    CatalogueService,
    ListingService,
    OrderIngestionService,
    FulfilmentService,
    DeliveryService,
    EmailNotifier,
    OrdersQueryService,
    RefundService,
    ChannelSyncService,
    ReportsService,
    ProviderEventsService,
    OpsAlerts,
    ProviderAccountService,
    ReconciliationService,
    MockProvider,
    HttpProviderClient,
    MockProviderWiring,
    {
      provide: ESIM_PROVIDER,
      inject: [AppConfig, MockProvider, HttpProviderClient],
      useFactory: (c: AppConfig, mock: MockProvider, http: HttpProviderClient) => (c.isMock ? mock : http),
    },
    { provide: FakeShopeeApi, inject: [AppConfig], useFactory: (c: AppConfig) => new FakeShopeeApi(c) },
    { provide: FakeLazadaApi, inject: [AppConfig], useFactory: (c: AppConfig) => new FakeLazadaApi(c) },
    ShopeeHttpApi,
    LazadaHttpApi,
    {
      provide: MARKETPLACE_ADAPTERS,
      inject: [AppConfig, FakeShopeeApi, FakeLazadaApi, ShopeeHttpApi, LazadaHttpApi],
      useFactory: (c: AppConfig, fs: FakeShopeeApi, fl: FakeLazadaApi, hs: ShopeeHttpApi, hl: LazadaHttpApi): MarketplaceAdapters => ({
        SHOPEE: new ShopeeAdapter(c.isMock ? fs : hs, c),
        LAZADA: new LazadaAdapter(c.isMock ? fl : hl, c),
      }),
    },
  ],
})
export class AppModule {}
