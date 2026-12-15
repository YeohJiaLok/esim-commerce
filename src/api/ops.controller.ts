import { Controller, Get, Header, Headers, NotFoundException, Param, Res, SetMetadata, UnauthorizedException, type Type } from '@nestjs/common';
import type { Response } from 'express';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { safeEqual } from '../common/http.js';
import { AppConfig } from '../config/app-config.js';
import { MetricsService } from '../observability/metrics.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ApiDoc, buildOpenApi } from './openapi.js';

const hidden = () => SetMetadata('api:hidden', true);

@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiDoc('Liveness and database connectivity')
  async health() {
    await this.prisma.$queryRaw`SELECT 1`;
    return { status: 'ok' };
  }
}

@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    private readonly config: AppConfig,
  ) {}

  @Get()
  @ApiDoc('Prometheus metrics', { description: 'Queue depth and lag, job outcomes, provider purchase outcomes, order-to-eSIM latency, webhook signature failures, provider balance and circuit breaker, open reconciliation issues. Bearer METRICS_TOKEN when configured.' })
  async scrape(@Headers('authorization') authorization: string | undefined, @Res({ passthrough: true }) res: Response) {
    const token = this.config.env.METRICS_TOKEN;
    if (token && !safeEqual(authorization ?? '', `Bearer ${token}`)) throw new UnauthorizedException();
    res.setHeader('Content-Type', this.metrics.registry.contentType);
    return this.metrics.registry.metrics();
  }
}

/**
 * The back-office console (a static page that calls the admin API from the browser).
 * It is a local tool and never asks for a key: in development (NODE_ENV=development) the
 * server embeds the admin key so it connects on open. Elsewhere the key is never embedded.
 */
@Controller('console')
export class ConsoleController {
  private html: string | undefined;

  constructor(private readonly config: AppConfig) {}

  /** Development only: hand the page the admin key so nobody has to paste it locally. */
  render(template: string): string {
    const { NODE_ENV, ADMIN_API_KEY } = this.config.env;
    if (NODE_ENV !== 'development') return template;
    const escaped = ADMIN_API_KEY.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
    return template.replace('<head>', `<head>\n<meta name="dev-admin-key" content="${escaped}">`);
  }

  @Get()
  @hidden()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:")
  page() {
    this.html ??= this.render(readFileSync(join(process.cwd(), 'public/console.html'), 'utf8'));
    return this.html;
  }
}

const SWAGGER_DIR = dirname(createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'));
const SWAGGER_FILES: Record<string, string> = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'application/javascript; charset=utf-8',
};

/** Interactive API reference (Swagger UI, served locally) over the generated OpenAPI document. */
@Controller('docs')
export class DocsController {
  private static controllers: Type[] = [];
  private document: unknown;

  /** Set by AppModule: the controllers whose routes are documented. */
  static document(controllers: Type[]): void {
    DocsController.controllers = controllers;
  }

  @Get()
  @hidden()
  @Header('Content-Type', 'text/html; charset=utf-8')
  page() {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>eSIM Commerce API</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/docs/assets/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="/docs/assets/swagger-ui-bundle.js"></script>
<script>window.ui = SwaggerUIBundle({ url: '/docs/openapi.json', dom_id: '#ui', persistAuthorization: true, tryItOutEnabled: true, displayRequestDuration: true });</script>
</body></html>`;
  }

  @Get('openapi.json')
  @ApiDoc('This OpenAPI 3.1 document')
  openapi() {
    if (!this.document) {
      const version = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }).version;
      this.document = buildOpenApi(DocsController.controllers, { version }).document;
    }
    return this.document;
  }

  @Get('assets/:file')
  @hidden()
  asset(@Param('file') file: string, @Res() res: Response) {
    const type = SWAGGER_FILES[file];
    if (!type) throw new NotFoundException();
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(readFileSync(join(SWAGGER_DIR, file)));
  }
}
