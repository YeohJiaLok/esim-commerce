import {
  type ArgumentsHost,
  BadRequestException,
  Catch,
  type CanActivate,
  type ExceptionFilter,
  type ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  type PipeTransform,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ZodType } from 'zod';
import { AppConfig } from '../config/app-config.js';
import { DomainError } from './errors.js';

/** Validate a body/query with a Zod schema; 400 with the issues on failure. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(readonly schema: ZodType<T>) {}
  transform(value: unknown): T {
    const r = this.schema.safeParse(value);
    if (!r.success) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: 'Request validation failed',
        issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return r.data;
  }
}

export type ApiAudience = 'admin' | 'website';
export const AUDIENCE = 'api-audience';
/** Protect a controller/route with an API key (x-api-key header). */
export const RequireApiKey = (audience: ApiAudience) => SetMetadata(AUDIENCE, audience);

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: AppConfig,
  ) {}
  canActivate(ctx: ExecutionContext): boolean {
    const audience = this.reflector.getAllAndOverride<ApiAudience | undefined>(AUDIENCE, [ctx.getHandler(), ctx.getClass()]);
    if (!audience) return true;
    const key = ctx.switchToHttp().getRequest<Request>().header('x-api-key') ?? '';
    const expected = audience === 'admin' ? this.config.env.ADMIN_API_KEY : this.config.env.WEBSITE_API_KEY;
    // The admin key also works on website routes (support staff acting for a buyer).
    if (safeEqual(key, expected) || (audience === 'website' && safeEqual(key, this.config.env.ADMIN_API_KEY))) return true;
    throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Missing or invalid x-api-key' });
  }
}

/** Uniform error body: { code, message, details? }. */
@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');
  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json({ code: err.code, message: err.message, details: err.details });
      return;
    }
    if (err instanceof HttpException) {
      const body = err.getResponse();
      res.status(err.getStatus()).json(typeof body === 'string' ? { code: 'HTTP_ERROR', message: body } : body);
      return;
    }
    this.logger.error(err instanceof Error ? err.stack : String(err));
    res.status(500).json({ code: 'INTERNAL', message: 'Internal server error' });
  }
}
