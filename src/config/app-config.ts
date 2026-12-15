import { z } from 'zod';

const decimalString = z.string().regex(/^\d+(\.\d+)?$/, 'must be a positive decimal');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),

  ADMIN_API_KEY: z.string().min(8),
  WEBSITE_API_KEY: z.string().min(8),

  DEFAULT_MARKUP: decimalString.default('1.5'),
  DEFAULT_USD_TO_MYR: decimalString.default('4.00'),
  /** Estimated channel fees (% of item revenue) until the real settlement arrives. */
  SHOPEE_ESTIMATED_FEE_PCT: decimalString.default('14.0'),
  LAZADA_ESTIMATED_FEE_PCT: decimalString.default('12.0'),
  /** Website payment gateway fee (% of amount paid). */
  WEBSITE_GATEWAY_FEE_PCT: decimalString.default('2.5'),

  INTEGRATION_MODE: z.enum(['mock', 'live']).default('mock'),

  PROVIDER_BASE_URL: z.string().url(),
  PROVIDER_ACCOUNT_ID: z.string().min(1),
  PROVIDER_SECRET: z.string().min(1),
  PROVIDER_WEBHOOK_SECRET: z.string().min(1),
  PROVIDER_SIGN_ARRAY_MODE: z.enum(['indexed', 'json']).default('indexed'),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /** Definitive provider failures before a unit is given up on. */
  PURCHASE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),

  SHOPEE_BASE_URL: z.string().url().default('https://partner.shopeemobile.com'),
  SHOPEE_PARTNER_ID: z.string().default('0'),
  SHOPEE_PARTNER_KEY: z.string().min(1),
  SHOPEE_SHOP_ID: z.string().default('0'),
  SHOPEE_PUSH_URL: z.string().url(),

  LAZADA_BASE_URL: z.string().url().default('https://api.lazada.com.my/rest'),
  LAZADA_APP_KEY: z.string().min(1),
  LAZADA_APP_SECRET: z.string().min(1),

  /** Pricing guardrail: refuse prices that keep less than this % after channel fees (0 = break-even). */
  MIN_MARGIN_PCT: decimalString.default('0'),
  /** Warn ops when the provider's prepaid balance drops below this (USD). */
  PROVIDER_LOW_BALANCE_USD: decimalString.default('200'),
  /** Paused purchasing resumes automatically once the balance is at least this (USD). */
  PROVIDER_RESUME_MIN_BALANCE_USD: decimalString.default('20'),
  /** How far back each scheduled provider reconciliation looks (overlapping runs). */
  RECONCILE_LOOKBACK_HOURS: z.coerce.number().int().positive().default(48),
  /** A refunded eSIM's provider credit still pending after this many days is flagged. */
  STALE_PROVIDER_CREDIT_DAYS: z.coerce.number().int().positive().default(14),
  /** Optional bearer token for GET /metrics (open when unset). */
  METRICS_TOKEN: z.string().min(8).optional(),

  JOB_WORKER_ENABLED: z.stringbool().default(true),
  JOB_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  MARKETPLACE_POLL_ENABLED: z.stringbool().default(true),
});

export type Env = z.infer<typeof envSchema>;

/** Typed, validated configuration. Fails fast at boot with every problem listed. */
export class AppConfig {
  readonly env: Env;
  constructor(source: NodeJS.ProcessEnv = process.env) {
    const parsed = envSchema.safeParse(source);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new Error(`Invalid configuration:\n${issues}`);
    }
    this.env = parsed.data;
  }
  get isMock(): boolean {
    return this.env.INTEGRATION_MODE === 'mock';
  }
}
