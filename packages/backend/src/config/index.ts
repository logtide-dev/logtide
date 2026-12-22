import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';
import { z } from 'zod';
import { applyDefaultOverrides } from '../capabilities/registry.js';
import { loadTestEnv } from './load-test-env.js';
import { parseTrustProxy } from './trust-proxy.js';
import { applyConnectionUrls } from './connection-urls.js';

// Load environment variables
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env.test first if NODE_ENV=test
if (process.env.NODE_ENV === 'test') {
  const envTestPath = path.resolve(__dirname, '../../.env.test');
  loadTestEnv(envTestPath);
} else {
  // Load .env from project root for development/production
  const envPath = path.resolve(__dirname, '../../../../.env');
  dotenv.config({ path: envPath, debug: false });
}

// DB_HOST/DB_USER/... and REDIS_HOST/... become DATABASE_URL/REDIS_URL when those are unset
applyConnectionUrls();

/** Boot-time validation of the two env vars. Returns an error message, or null. */
function validateUpgradeConfig(env: { LOGTIDE_UPGRADE_URL?: string; LOGTIDE_UPGRADE_SIGNING_SECRET?: string }): string | null {
  const url = env.LOGTIDE_UPGRADE_URL;
  const secret = env.LOGTIDE_UPGRADE_SIGNING_SECRET;
  if (!url && !secret) return null;
  if (!url || !secret) {
    return 'LOGTIDE_UPGRADE_URL and LOGTIDE_UPGRADE_SIGNING_SECRET must be set together (only one is set)';
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'LOGTIDE_UPGRADE_URL must be a valid absolute URL';
  }
  const localHttp =
    parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !localHttp) {
    return 'LOGTIDE_UPGRADE_URL must use https (http is allowed only for localhost or 127.0.0.1)';
  }
  if (secret.length < 32) {
    return 'LOGTIDE_UPGRADE_SIGNING_SECRET must be at least 32 characters';
  }
  return null;
}

type TermsEnv = { LOGTIDE_TERMS_URL?: string; LOGTIDE_PRIVACY_URL?: string; LOGTIDE_TERMS_VERSION?: string };
const TERMS_ENV_NAMES = ['LOGTIDE_TERMS_URL', 'LOGTIDE_PRIVACY_URL', 'LOGTIDE_TERMS_VERSION'] as const;

/** Boot-time validation of the three terms env vars. Returns [field, message] issues. */
function validateTermsConfig(env: TermsEnv): Array<[keyof TermsEnv, string]> {
  const missing = TERMS_ENV_NAMES.filter((name) => env[name] === undefined);
  if (missing.length === TERMS_ENV_NAMES.length) return [];
  if (missing.length > 0) {
    return [[
      missing[0],
      `LOGTIDE_TERMS_URL, LOGTIDE_PRIVACY_URL and LOGTIDE_TERMS_VERSION must be set together (missing: ${missing.join(', ')})`,
    ]];
  }
  const issues: Array<[keyof TermsEnv, string]> = [];
  for (const name of ['LOGTIDE_TERMS_URL', 'LOGTIDE_PRIVACY_URL'] as const) {
    let parsed: URL;
    try {
      parsed = new URL(env[name] as string);
    } catch {
      issues.push([name, `${name} must be a valid absolute URL`]);
      continue;
    }
    const localHttp =
      parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol !== 'https:' && !localHttp) {
      issues.push([name, `${name} must use https (http is allowed only for localhost or 127.0.0.1)`]);
    }
  }
  const version = env.LOGTIDE_TERMS_VERSION as string;
  if (version.trim() === '' || version.length > 64) {
    issues.push(['LOGTIDE_TERMS_VERSION', 'LOGTIDE_TERMS_VERSION must be a non-empty string of at most 64 characters']);
  }
  return issues;
}

const configSchema = z.object({
  // Server
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.string().default('8080').transform(Number),
  HOST: z.string().default('0.0.0.0'),
  // Which proxies may set X-Forwarded-For: false, true, a hop count or a
  // list of IPs/CIDRs (see trust-proxy.ts)
  TRUST_PROXY: z.string().default('false').transform((val, ctx) => {
    try {
      return parseTrustProxy(val);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
      return z.NEVER;
    }
  }),
  // Frontend URL for OIDC redirects (defaults to localhost:5173 in development)
  FRONTEND_URL: z.string().url().optional(),

  // OTLP over gRPC (see modules/otlp/grpc). The values are read when the server
  // starts, where a wrong one turns gRPC off instead of stopping the process.
  OTLP_GRPC_ENABLED: z.string().default('true').transform((val) => !['false', '0'].includes(val.trim().toLowerCase())),
  OTLP_GRPC_PORT: z.string().default('4317'),
  OTLP_GRPC_TLS_CERT: z.string().optional(),
  OTLP_GRPC_TLS_KEY: z.string().optional(),
  OTLP_GRPC_MAX_CONNECTIONS: z.string().optional(),
  OTLP_GRPC_MAX_CONCURRENT_REQUESTS: z.string().optional(),
  // Address clients use when it is not the API host with OTLP_GRPC_PORT.
  OTLP_GRPC_PUBLIC_URL: z.string().optional(),

  // Largest OTLP/HTTP export, on the wire and once decompressed. The default is
  // the limit the routes always declared, 2.5 times the one the OpenTelemetry
  // Collector's own HTTP receiver applies by default (20 MiB).
  OTLP_MAX_BODY_BYTES: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().default(50 * 1024 * 1024)
  ),

  // Database
  DATABASE_URL: z.string().url(),

  // Redis (optional - if not set, uses PostgreSQL-based job queue)
  REDIS_URL: z.string().url().optional(),

  // API
  API_KEY_SECRET: z.string().min(32),

  // Key for the secrets LogTide stores (32 bytes in base64, `openssl rand -base64 32`).
  // Unset or empty = new channels store their secrets like the older ones do
  // and integrations cannot be connected. Any other value = boot failure.
  LOGTIDE_ENCRYPTION_KEY: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .regex(/^[A-Za-z0-9+/]{43}=?$/, 'LOGTIDE_ENCRYPTION_KEY must be 32 bytes in base64 (openssl rand -base64 32)')
      .optional()
  ),

  // SMTP
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().default('587').transform(Number),
  SMTP_SECURE: z.string().default('false').transform((val) => val === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().email().default('noreply@logtide.local'),

  // Rate limiting
  RATE_LIMIT_MAX: z.string().default('1000').transform(Number),
  RATE_LIMIT_WINDOW: z.string().default('60000').transform(Number), // 1 minute in ms

  // Auth rate limiting (separate from general rate limiting for security)
  AUTH_RATE_LIMIT_REGISTER: z.string().default('10').transform(Number), // Registrations per window
  // Break-glass: turns email and password sign-in back on at startup when an
  // admin disabled it and the external provider is no longer usable.
  AUTH_FORCE_LOCAL_LOGIN: z.string().default('false').transform((val) => val === 'true'),
  AUTH_RATE_LIMIT_LOGIN: z.string().default('20').transform(Number), // Login attempts per window
  AUTH_RATE_LIMIT_WINDOW: z.string().default('900000').transform(Number), // 15 minutes in ms

  // Error notifications
  // Cooldown between alerts for the same error group, so a high-frequency
  // error doesn't spam one email per occurrence. Set to 0 to notify every time.
  ERROR_NOTIFICATION_COOLDOWN_MINUTES: z.string().default('15').transform(Number),

  // Caching
  CACHE_ENABLED: z.string().default('true').transform((val) => val === 'true'),
  CACHE_TTL: z.string().default('60').transform(Number), // Default TTL in seconds

  // Metering / resource usage tracking (#212)
  METERING_ENABLED: z.string().default('true').transform((val) => val === 'true'),
  METERING_FLUSH_INTERVAL_MS: z.string().default('5000').transform(Number),
  METERING_FLUSH_MAX_BUFFER: z.string().default('500').transform(Number),

  // Capability usage-quota evaluator (#214). Periodic job that flags over-quota orgs.
  QUOTA_EVALUATOR_ENABLED: z.string().default('true').transform((val) => val === 'true'),
  QUOTA_EVALUATOR_INTERVAL_MS: z.string().default('60000').transform(Number),

  // Hosting seam: JSON object overriding capability defaults, e.g. {"ingestion.max_bytes_monthly": 1048576}.
  // Unset = registry defaults (unlimited). Invalid value = boot failure. Entitlement rows still win.
  CAPABILITY_DEFAULTS_JSON: z.string().optional(),

  // Hosting seam: static bearer an external billing service uses on a small set
  // of admin routes (entitlements, retention). Unset/empty = feature inert.
  // Shorter than 32 characters = boot failure.
  LOGTIDE_ADMIN_SERVICE_TOKEN: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(32, 'LOGTIDE_ADMIN_SERVICE_TOKEN must be at least 32 characters').optional()
  ),

  // Hosting seam: signed upgrade handoff to an external billing portal. Active
  // only when BOTH are set; exactly one set, a non-https URL (localhost http is
  // allowed) or a secret under 32 characters = boot failure.
  LOGTIDE_UPGRADE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  LOGTIDE_UPGRADE_SIGNING_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),

  // Hosting seam: mandatory Terms of Service / Privacy Policy acceptance at
  // registration, and re-acceptance when the version changes. Active only when
  // ALL three are set; one or two set, a non-https URL (localhost http is
  // allowed) or an empty / longer than 64 characters version = boot failure.
  LOGTIDE_TERMS_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  LOGTIDE_PRIVACY_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  LOGTIDE_TERMS_VERSION: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),

  // Comma separated slugs that organizations may not use
  RESERVED_ORGANIZATION_SLUGS: z.string().optional(),

  // Hosting seam: retention new organizations start with, in days (1-365). Unset or
  // empty = the column default (90). Any other value = boot failure.
  DEFAULT_ORG_RETENTION_DAYS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce
      .number({ error: 'DEFAULT_ORG_RETENTION_DAYS must be an integer between 1 and 365' })
      .int('DEFAULT_ORG_RETENTION_DAYS must be an integer between 1 and 365')
      .min(1, 'DEFAULT_ORG_RETENTION_DAYS must be an integer between 1 and 365')
      .max(365, 'DEFAULT_ORG_RETENTION_DAYS must be an integer between 1 and 365')
      .optional()
  ),

  // Hosting seam: maximum organizations a single user may own. Positive integer;
  // unset or empty = unlimited. Any other value = boot failure.
  MAX_ORGANIZATIONS_PER_USER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce
      .number({ error: 'MAX_ORGANIZATIONS_PER_USER must be a positive integer' })
      .int('MAX_ORGANIZATIONS_PER_USER must be a positive integer')
      .positive('MAX_ORGANIZATIONS_PER_USER must be a positive integer')
      .optional()
  ),

  // Hosting seam: maximum organizations a single user may create per UTC calendar
  // month (counted from organization_creation_log, so deleting an organization
  // does not give the creation back). Positive integer; unset or empty =
  // unlimited. Any other value = boot failure.
  MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce
      .number({ error: 'MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH must be a positive integer' })
      .int('MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH must be a positive integer')
      .positive('MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH must be a positive integer')
      .optional()
  ),

  // Hosting seam: optional email verification. When true, newly registered
  // local users must confirm their email before creating projects or API keys.
  // Unset/false = no verification email, no gate (users count as verified).
  REQUIRE_EMAIL_VERIFICATION: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['true', 'false'], { error: 'REQUIRE_EMAIL_VERIFICATION must be true or false' })
      .default('false')
      .transform((v) => v === 'true')
  ),

  // Hosting seam: extra per-IP cap on POST /auth/register over a rolling hour,
  // on top of AUTH_RATE_LIMIT_REGISTER. Positive integer; unset or empty = off.
  REGISTRATION_RATE_LIMIT_PER_HOUR: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce
      .number({ error: 'REGISTRATION_RATE_LIMIT_PER_HOUR must be a positive integer' })
      .int('REGISTRATION_RATE_LIMIT_PER_HOUR must be a positive integer')
      .positive('REGISTRATION_RATE_LIMIT_PER_HOUR must be a positive integer')
      .optional()
  ),

  // SIEM IP reputation: the NetAPI honeypot attackers list (CC BY 4.0, https://netapi.com/compromised-ips/),
  // a second source next to IPsum, refreshed hourly. Set to false to turn it off: nothing is downloaded or looked up.
  NETAPI_REPUTATION_ENABLED: z.string().default('true').transform((val) => val === 'true'),

  // AI call cost: the daily download of model prices from https://models.dev. Nothing is sent.
  AI_PRICES_DOWNLOAD_ENABLED: z.string().default('true').transform((val) => val === 'true'),

  // Storage snapshot job (#212 follow-up). Periodic per-project stored-bytes estimate.
  STORAGE_SNAPSHOT_ENABLED: z.string().default('true').transform((val) => val === 'true'),
  STORAGE_SNAPSHOT_INTERVAL_MS: z.string().default('86400000').transform(Number),

  // Outbound SSRF guard. By default, HTTP/TCP monitors and webhook delivery
  // reject loopback/private/link-local/reserved targets. Self-hosted
  // deployments that legitimately monitor internal services can opt in.
  MONITOR_ALLOW_PRIVATE_TARGETS: z.string().default('false').transform((val) => val === 'true'),

  // Git repositories of detection rules on private networks. Off by default: whoever
  // administers an organization chooses the address the server connects to.
  SIGMA_REPOSITORIES_ALLOW_PRIVATE: z.string().default('false').transform((val) => val === 'true'),

  // Span alert rules evaluated at the same time by the worker. Never more than a
  // quarter of the database pool (see span-pass.ts).
  SPAN_ALERT_CONCURRENCY: z.string().default('3').transform(Number).pipe(z.number().int().min(1).max(16)),

  // Log and metric alert rules evaluated at the same time by the worker, one per
  // organization. Bounded by the database pool too (logAlertConcurrency in log-pass.ts).
  LOG_ALERT_CONCURRENCY: z.string().default('5').transform(Number).pipe(z.number().int().min(2).max(16)),

  // Outbound webhook dispatcher (#218).
  WEBHOOK_MAX_ATTEMPTS: z.string().default('5').transform(Number),
  WEBHOOK_PER_ORG_CONCURRENCY: z.string().default('5').transform(Number),
  WEBHOOK_GLOBAL_CONCURRENCY: z.string().default('50').transform(Number),
  WEBHOOK_DELIVERY_LOG_LIMIT: z.string().default('1000').transform(Number),
  WEBHOOK_REQUEST_TIMEOUT_MS: z.string().default('10000').transform(Number),
  // How long an in-flight delivery suppresses an identical re-enqueue. Bounded
  // on purpose: dedup must not outlive the event it deduplicates.
  WEBHOOK_DEDUP_WINDOW_MS: z.string().default('60000').transform(Number),

  // Lifecycle hooks (#216). Comma-separated paths to .js/.mjs modules loaded
  // at boot (server AND worker). Each default-exports (hooks) => void.
  // A missing or throwing module is FATAL at boot, by design.
  HOOKS_MODULES: z.string().optional(),

  // In-process extension modules. Comma-separated paths to .js/.mjs modules
  // loaded at boot (server AND worker). Empty or unset means no extensions.
  // A missing or invalid module is FATAL at boot, by design.
  LOGTIDE_EXTENSIONS: z.string().optional(),

  // Initial Admin (for first deployment - creates admin user if no users exist)
  INITIAL_ADMIN_EMAIL: z.string().email().optional(),
  INITIAL_ADMIN_PASSWORD: z.string().min(8).optional(),
  INITIAL_ADMIN_NAME: z.string().optional(),
}).superRefine((env, ctx) => {
  const message = validateUpgradeConfig(env);
  if (message) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [message.startsWith('LOGTIDE_UPGRADE_SIGNING_SECRET') ? 'LOGTIDE_UPGRADE_SIGNING_SECRET' : 'LOGTIDE_UPGRADE_URL'],
      message,
    });
  }
  for (const [field, termsMessage] of validateTermsConfig(env)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: termsMessage });
  }
  if (env.REQUIRE_EMAIL_VERIFICATION && !env.SMTP_HOST) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['REQUIRE_EMAIL_VERIFICATION'],
      message:
        'REQUIRE_EMAIL_VERIFICATION=true needs SMTP_HOST: without SMTP no verification email can be sent and new users could never verify',
    });
  }
});

export type Config = z.infer<typeof configSchema>;

// Exported for testing
export { configSchema };

/**
 * Format configuration errors with helpful hints for common issues.
 * Exported for testing.
 */
export function formatConfigError(error: z.ZodError): string {
  const lines: string[] = [
    '',
    '═══════════════════════════════════════════════════════════════',
    'CONFIGURATION ERROR - Backend cannot start',
    '═══════════════════════════════════════════════════════════════',
    '',
    'Please check your .env file for the following issues:',
    '',
  ];

  const errors = error.flatten().fieldErrors as Record<string, string[] | undefined>;
  for (const [field, messages] of Object.entries(errors)) {
    lines.push(`  • ${field}: ${messages?.join(', ')}`);

    // Provide helpful hints for common issues
    if (field === 'API_KEY_SECRET') {
      lines.push(`    → Must be at least 32 characters. Generate with: openssl rand -base64 32`);
    }
    if (field === 'DATABASE_URL') {
      lines.push(`    → Set DATABASE_URL, or DB_HOST, DB_USER, DB_PASSWORD and DB_NAME`);
    }
  }

  lines.push('');
  lines.push('═══════════════════════════════════════════════════════════════');

  return lines.join('\n');
}

function loadConfig(): Config {
  const result = configSchema.safeParse(process.env);

  if (!result.success) {
    console.error(formatConfigError(result.error));
    throw new Error('Invalid configuration - see error details above');
  }

  if (process.env.LOGTIDE_BILLING_API_URL || process.env.LOGTIDE_BILLING_API_TOKEN) {
    console.warn('LOGTIDE_BILLING_API_URL and LOGTIDE_BILLING_API_TOKEN were removed in 1.6.0 and are ignored');
  }

  try {
    applyDefaultOverrides(result.data.CAPABILITY_DEFAULTS_JSON);
  } catch (err) {
    console.error(`
Invalid configuration: ${(err as Error).message}
`);
    throw err;
  }

  return result.data;
}

export const config = loadConfig();

export function isDevelopment(): boolean {
  return config.NODE_ENV === 'development';
}

export function isProduction(): boolean {
  return config.NODE_ENV === 'production';
}

export function isTest(): boolean {
  return config.NODE_ENV === 'test';
}

export function isSmtpConfigured(): boolean {
  return !!config.SMTP_HOST;
}

export function isRedisConfigured(): boolean {
  return !!config.REDIS_URL;
}
