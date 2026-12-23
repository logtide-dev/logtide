import type { MeteringEventType } from '../modules/metering/types.js';

/**
 * Capability registry: the single source of truth for feature gates (#214).
 * Adding a capability = add one entry here. No migration required because
 * storage (organization_entitlements) is key-value.
 *
 * Kinds:
 *  - boolean: on/off gate, compared as a flag.
 *  - limit:   static numeric cap compared to a caller-supplied COUNT(*). null = unlimited.
 *  - quota:   consumption cap compared to metered usage (#212). null = unlimited.
 *             `signal` is the #212 metering event type to aggregate, or `signals` for
 *             several types whose usage is SUMMED (combined quotas); `window` is how
 *             to read it. Readers go through quotaSignals(def), never `def.signal`.
 *             `signal(s)`/`window` live ONLY in the registry, never in the DB.
 */

export type QuotaWindow = 'calendar_month' | 'point_in_time';

export interface BooleanCapabilityDef {
  kind: 'boolean';
  defaultEnabled: boolean;
  description: string;
}

export interface LimitCapabilityDef {
  kind: 'limit';
  defaultLimit: number | null;
  description: string;
}

interface QuotaCapabilityBase {
  kind: 'quota';
  defaultLimit: number | null;
  window: QuotaWindow;
  description: string;
}

/** A quota reads one metering signal, or the SUM of several (combined quotas). */
export type QuotaCapabilityDef = QuotaCapabilityBase &
  (
    | { signal: MeteringEventType; signals?: never }
    | { signals: readonly MeteringEventType[]; signal?: never }
  );

/** The metering signals a quota sums (exactly one for single-signal quotas). */
export function quotaSignals(def: QuotaCapabilityDef): readonly MeteringEventType[] {
  return def.signals ?? [def.signal as MeteringEventType];
}

export type CapabilityDef =
  | BooleanCapabilityDef
  | LimitCapabilityDef
  | QuotaCapabilityDef;

export const CAPABILITIES = {
  // Boolean gates (OSS-permissive: enabled).
  'auth.sso': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Single sign-on / external auth provider selection',
  },
  'detection.advanced': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Advanced Sigma / detection packs availability',
  },
  'audit.enabled': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Whether audit-log recording is active for the org',
  },
  'isolation.dedicated': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Dedicated storage/reservoir routing eligibility',
  },
  'errors.enabled': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Whether error tracking is available to the org',
  },
  'sessions.enabled': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Whether session tracking is available to the org',
  },
  'web_vitals.enabled': {
    kind: 'boolean',
    defaultEnabled: true,
    description: 'Whether web vitals collection is available to the org',
  },
  'organization.active': {
    kind: 'boolean',
    defaultEnabled: true,
    description:
      'Whether the organization is active (when off, ingestion is rejected and uptime checks are skipped)',
  },

  // Static numeric caps (OSS-permissive: null = unlimited).
  'alerts.max_rules': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of alert rules',
  },
  'notifications.max_channels': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of notification destinations',
  },
  'apikeys.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of API keys',
  },
  'projects.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of active projects',
  },
  'audit.retention_days': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Audit-log retention cap in days',
  },
  'sigma.max_active_rules': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum Sigma rules in test or production per organization',
  },
  'sigma.exceptions.max_per_rule': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum exceptions per detection rule',
  },
  'sigma.repositories.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum git repositories of detection rules per organization',
  },
  'dashboards.max_custom': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum custom dashboards per organization',
  },
  'receivers.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum inbound webhook receivers per organization',
  },
  'digests.max_recipients': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum digest email recipients per organization',
  },
  'status_page.subscribers.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum status page email subscribers per organization (confirmed plus pending)',
  },
  'saved_searches.max_per_org': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum saved log searches per organization',
  },
  'access_tokens.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum organization access tokens',
  },
  'hardware.max_hosts': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum hardware hosts per organization (hosts beyond it are not registered, ingestion is unaffected)',
  },
  'monitors.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of uptime monitors per organization',
  },
  'monitors.min_interval_seconds': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Minimum monitor check interval in seconds (a floor, not a count: intervals below it are rejected)',
  },
  'status_pages.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of public status pages per organization',
  },
  'members.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum organization members plus pending invitations',
  },
  'sourcemaps.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum uploaded source map files per organization',
  },
  'pipelines.max': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum number of log pipelines per organization',
  },
  'pii.max_custom_rules': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum custom PII masking rules per organization',
  },
  'correlation.max_custom_patterns': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Maximum custom correlation patterns per organization',
  },
  'quota.grace_percent': {
    kind: 'limit',
    defaultLimit: null,
    description: 'Percent of overage allowed above every quota before hard-blocking (null = 0, no grace). Applies to all quotas of the org.',
  },

  // Consumption quotas (OSS-permissive: null = unlimited). signal maps to #212 metering types.
  'ingestion.max_bytes_monthly': {
    kind: 'quota',
    defaultLimit: null,
    signal: 'logs.ingested.bytes',
    window: 'calendar_month',
    description: 'Month-to-date ingested bytes cap (hard-block ingestion)',
  },
  'ingestion.max_events_monthly': {
    kind: 'quota',
    defaultLimit: null,
    signal: 'logs.ingested.events',
    window: 'calendar_month',
    description: 'Month-to-date ingested events cap (hard-block ingestion)',
  },
  'storage.max_bytes': {
    kind: 'quota',
    defaultLimit: null,
    signal: 'storage.snapshot',
    window: 'point_in_time',
    description: 'Current stored bytes cap (hard-block ingestion). Read from the latest storage.snapshot (daily estimate: logical bytes within retention).',
  },
  'tracing.max_spans_monthly': {
    kind: 'quota',
    defaultLimit: null,
    signal: 'spans.ingested',
    window: 'calendar_month',
    description: 'Month-to-date ingested spans cap (hard-block span ingestion)',
  },
  'metrics.max_datapoints_monthly': {
    kind: 'quota',
    defaultLimit: null,
    signal: 'metrics.ingested.datapoints',
    window: 'calendar_month',
    description: 'Month-to-date ingested metric datapoints cap (hard-block metrics ingestion)',
  },
  // Combined byte quota for hosted plans: usage is the SUM of the three byte
  // signals, each measured as the JSON size of the accepted records.
  'telemetry.max_bytes_monthly': {
    kind: 'quota',
    defaultLimit: null,
    signals: ['logs.ingested.bytes', 'spans.ingested.bytes', 'metrics.ingested.bytes'],
    window: 'calendar_month',
    description: 'Monthly ingested bytes across logs, traces and metrics combined',
  },
} as const satisfies Record<string, CapabilityDef>;

export type CapabilityName = keyof typeof CAPABILITIES;

export const CAPABILITY_NAMES = Object.keys(CAPABILITIES) as CapabilityName[];

/** Narrowing helpers used by the resolver and admin validation. */
export function isBooleanCapability(name: CapabilityName): boolean {
  return CAPABILITIES[name].kind === 'boolean';
}

export function isLimitOrQuotaCapability(name: CapabilityName): boolean {
  const kind = CAPABILITIES[name].kind;
  return kind === 'limit' || kind === 'quota';
}

export function isQuotaCapability(name: CapabilityName): boolean {
  return CAPABILITIES[name].kind === 'quota';
}

export function isKnownCapability(name: string): name is CapabilityName {
  return Object.prototype.hasOwnProperty.call(CAPABILITIES, name);
}

/**
 * Hosting seam: CAPABILITY_DEFAULTS_JSON overrides registry defaults at boot.
 * Contract: a JSON object `{ "<capability>": boolean | number | null }`.
 *  - boolean capabilities take a boolean only;
 *  - limit/quota capabilities take an integer >= 0, or null for unlimited.
 * Validation is driven by the registry at call time (no hardcoded key list), so
 * capabilities added later work automatically. The document is validated in full
 * before anything is mutated, and any problem throws (boot must fail loudly).
 * Resolution order is unchanged: entitlement row > default.
 */
const ORIGINAL_DEFAULTS: Record<string, boolean | number | null> = {};
for (const name of CAPABILITY_NAMES) {
  const def = CAPABILITIES[name];
  ORIGINAL_DEFAULTS[name] = def.kind === 'boolean' ? def.defaultEnabled : def.defaultLimit;
}

const ENV_NAME = 'CAPABILITY_DEFAULTS_JSON';

export function applyDefaultOverrides(json: string | undefined | null): void {
  if (json === undefined || json === null || json.trim() === '') return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`${ENV_NAME} is not valid JSON: ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${ENV_NAME} must be a JSON object mapping capability names to values`);
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  for (const [name, value] of entries) {
    if (!isKnownCapability(name)) {
      throw new Error(
        `${ENV_NAME} contains unknown capability "${name}". Known capabilities: ${CAPABILITY_NAMES.join(', ')}`
      );
    }
    if (CAPABILITIES[name].kind === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new Error(`${ENV_NAME}: "${name}" is a boolean capability and must be true or false`);
      }
    } else if (value !== null && !(typeof value === 'number' && Number.isInteger(value) && value >= 0)) {
      throw new Error(
        `${ENV_NAME}: "${name}" must be an integer >= 0 or null (unlimited)`
      );
    }
  }

  for (const [name, value] of entries) {
    const def = CAPABILITIES[name as CapabilityName] as unknown as Record<string, unknown>;
    if (def.kind === 'boolean') def.defaultEnabled = value as boolean;
    else def.defaultLimit = value as number | null;
  }
}

/** Restore registry defaults (test helper). */
export function resetDefaultOverrides(): void {
  for (const name of CAPABILITY_NAMES) {
    const def = CAPABILITIES[name] as unknown as Record<string, unknown>;
    if (def.kind === 'boolean') def.defaultEnabled = ORIGINAL_DEFAULTS[name];
    else def.defaultLimit = ORIGINAL_DEFAULTS[name];
  }
}
