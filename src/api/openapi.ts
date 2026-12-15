import { RequestMethod, SetMetadata, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js';
import { z, type ZodType } from 'zod';
import { AUDIENCE, ZodPipe, type ApiAudience } from '../common/http.js';

/**
 * OpenAPI 3.1 document generated from the running code, not written by hand:
 *  - routes, methods and path parameters come from Nest's own route metadata,
 *  - request bodies and query strings come from the very Zod schemas the ZodPipe
 *    validates with (z.toJSONSchema), so the docs cannot drift from validation,
 *  - auth comes from @RequireApiKey,
 *  - only the human summary is added, with @ApiDoc.
 * A test asserts that every registered route appears in the document.
 */

export const API_DOC = 'api:doc';

export interface RouteDoc {
  summary: string;
  description?: string;
  /** Extra documented responses besides 200/201 and the standard errors. */
  responses?: Record<number, string>;
}

export const ApiDoc = (summary: string, extra: Omit<RouteDoc, 'summary'> = {}) => SetMetadata(API_DOC, { summary, ...extra } satisfies RouteDoc);

interface ArgMeta {
  index: number;
  data?: string;
  pipes?: unknown[];
}

const METHOD_NAMES: Partial<Record<RequestMethod, string>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

const TAGS: Record<string, string> = {
  website: 'Website (our storefront backend)',
  webhooks: 'Inbound webhooks',
  admin: 'Back office',
  health: 'Operations',
  metrics: 'Operations',
};

export interface OpenApiRoute {
  method: string;
  path: string;
}

export function buildOpenApi(controllers: Type[], info: { version: string }) {
  const paths: Record<string, Record<string, unknown>> = {};
  const routes: OpenApiRoute[] = [];

  for (const ctrl of controllers) {
    const base = normalise(Reflect.getMetadata(PATH_METADATA, ctrl) as string | string[] | undefined);
    const ctrlAudience = Reflect.getMetadata(AUDIENCE, ctrl) as ApiAudience | undefined;

    for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
      const handler = (ctrl.prototype as Record<string, unknown>)[name];
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const routePath = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (routePath === undefined || method === undefined) continue;
      if (Reflect.getMetadata('api:hidden', handler)) continue;

      const verb = METHOD_NAMES[method] ?? 'get';
      const full = ('/' + [base, normalise(routePath)].filter(Boolean).join('/')).replace(/\/+/g, '/');
      const openApiPath = full.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      routes.push({ method: verb.toUpperCase(), path: full });

      const doc = (Reflect.getMetadata(API_DOC, handler) ?? { summary: name }) as RouteDoc;
      const audience = (Reflect.getMetadata(AUDIENCE, handler) as ApiAudience | undefined) ?? ctrlAudience;
      // Nest stores parameter metadata on the controller class, keyed by method name.
      const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, ctrl, name) ?? {}) as Record<string, ArgMeta>;
      const parameters: unknown[] = [];
      let requestBody: unknown;

      for (const [key, arg] of Object.entries(args)) {
        const type = Number(key.split(':')[0]) as RouteParamtypes;
        const schema = zodOf(arg.pipes);
        if (type === RouteParamtypes.BODY && !arg.data) {
          requestBody = { required: true, content: { 'application/json': { schema: schema ? toJson(schema) : { type: 'object', additionalProperties: true } } } };
        } else if (type === RouteParamtypes.QUERY) {
          if (arg.data) {
            parameters.push({ name: arg.data, in: 'query', required: false, schema: schema ? toJson(schema) : { type: 'string' } });
          } else if (schema) {
            const json = toJson(schema) as { properties?: Record<string, unknown>; required?: string[] };
            for (const [prop, s] of Object.entries(json.properties ?? {})) {
              parameters.push({ name: prop, in: 'query', required: json.required?.includes(prop) ?? false, schema: s });
            }
          }
        } else if (type === RouteParamtypes.HEADERS && arg.data === 'x-actor') {
          parameters.push({ name: 'x-actor', in: 'header', required: false, description: 'Who is acting (written to the audit log)', schema: { type: 'string' } });
        }
      }
      for (const m of full.matchAll(/:([A-Za-z0-9_]+)/g)) {
        const p = Object.entries(args).find(([k, a]) => Number(k.split(':')[0]) === RouteParamtypes.PARAM && a.data === m[1])?.[1];
        const schema = zodOf(p?.pipes);
        parameters.push({ name: m[1], in: 'path', required: true, schema: schema ? toJson(schema) : { type: 'string', ...(m[1] === 'id' ? { format: 'uuid' } : {}) } });
      }

      const ok = verb === 'post' && !full.startsWith('/webhooks') ? '201' : '200';
      paths[openApiPath] ??= {};
      paths[openApiPath][verb] = {
        tags: [TAGS[base.split('/')[0] ?? ''] ?? base],
        summary: doc.summary,
        ...(doc.description ? { description: doc.description } : {}),
        operationId: `${ctrl.name.replace(/Controller$/, '')}_${name}`,
        ...(parameters.length ? { parameters } : {}),
        ...(requestBody ? { requestBody } : {}),
        ...(audience ? { security: [{ [audience === 'admin' ? 'adminKey' : 'websiteKey']: [] }] } : {}),
        responses: {
          [ok]: { description: 'OK' },
          ...Object.fromEntries(Object.entries(doc.responses ?? {}).map(([code, d]) => [code, { description: d }])),
          ...(audience ? { '401': { description: 'Missing or wrong x-api-key', content: errorContent } } : {}),
          ...(requestBody || parameters.length ? { '400': { description: 'Request validation failed', content: errorContent } } : {}),
          '422': { description: 'Business rule refused the request (details say why)', content: errorContent },
        },
      };
    }
  }

  const document = {
    openapi: '3.1.0',
    info: {
      title: 'eSIM Commerce API',
      version: info.version,
      description:
        'Listings, pricing, orders, refunds and profit for eSIMs sold on the website, Shopee MY and Lazada MY. ' +
        'Request schemas are generated from the same Zod schemas the server validates with.',
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        adminKey: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'ADMIN_API_KEY' },
        websiteKey: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'WEBSITE_API_KEY' },
      },
      schemas: { Error: errorSchema },
    },
    paths,
  };
  return { document, routes };
}

const errorSchema = {
  type: 'object',
  required: ['code', 'message'],
  properties: { code: { type: 'string', example: 'VALIDATION_FAILED' }, message: { type: 'string' }, details: {} },
};
const errorContent = { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } };

function zodOf(pipes: unknown[] | undefined): ZodType | undefined {
  const pipe = pipes?.find((p): p is ZodPipe<unknown> => p instanceof ZodPipe);
  return pipe?.schema;
}

function toJson(schema: ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete json.$schema; // embedded in an OpenAPI document, not a standalone JSON Schema
  return json;
}

function normalise(p: string | string[] | undefined): string {
  const s = Array.isArray(p) ? (p[0] ?? '') : (p ?? '');
  return s.replace(/^\/+|\/+$/g, '');
}
