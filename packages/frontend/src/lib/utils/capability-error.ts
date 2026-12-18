/**
 * Turns a capability denial from the backend (HTTP 403 with
 * `code: "capability.<key>.<reason>"`) into a sentence the user can act on.
 */

import { canShowUpgradeCta } from './upgrade-cta';

const LABELS: Record<string, string> = {
  'monitors.max': 'uptime monitors',
  'alerts.max_rules': 'alert rules',
  'status_pages.max': 'status pages',
  'members.max': 'members',
  'sourcemaps.max': 'source map files',
  'pipelines.max': 'log pipelines',
  'pii.max_custom_rules': 'custom PII masking rules',
  'correlation.max_custom_patterns': 'custom correlation patterns',
  'errors.enabled': 'error tracking',
  'sessions.enabled': 'sessions',
  'web_vitals.enabled': 'web vitals',
};

const CODE = /^capability\.(.+)\.(limit_reached|denied|below_minimum)$/;

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Null unless the body carries a capability denial code. `upgradeEnabled` says
 * whether the instance has an upgrade page; the hint to upgrade is only given
 * to owners and admins of an instance that has one.
 */
export function capabilityErrorMessage(
  body: { code?: string } | null | undefined,
  canManage: boolean,
  upgradeEnabled: boolean,
): string | null {
  const match = typeof body?.code === 'string' ? CODE.exec(body.code) : null;
  if (!match) return null;
  const [, key, reason] = match;
  const withUpgrade = canShowUpgradeCta(upgradeEnabled, canManage ? 'admin' : null);
  const ask = ' Ask an owner or admin of the organization.';

  if (reason === 'limit_reached') {
    const sentence = `This organization has reached its limit for ${LABELS[key] ?? 'this resource'}.`;
    if (!canManage) return sentence + ask;
    return sentence + (withUpgrade ? ' Upgrade the plan or remove one to continue.' : ' Remove one or raise the limit to continue.');
  }
  if (reason === 'denied') {
    const sentence = `${upperFirst(LABELS[key] ?? 'this feature')} is not included in this organization's plan.`;
    if (!canManage) return sentence + ask;
    return sentence + (withUpgrade ? ' Upgrade the plan to use it.' : ' Ask the administrator of this LogTide instance to enable it.');
  }
  const sentence = "This check interval is shorter than this organization's plan allows.";
  return sentence + (withUpgrade ? ' Choose a longer interval or upgrade the plan.' : ' Choose a longer interval.');
}

export type CodedError = Error & { code?: string; status?: number };

/** An Error that keeps the backend `code` (and status when known) so callers can explain a denial. */
export function apiErrorWithCode(
  body: { error?: unknown; code?: unknown } | null | undefined,
  fallback: string,
  status?: number,
): CodedError {
  const message = typeof body?.error === 'string' && body.error ? body.error : fallback;
  const err: CodedError = new Error(message);
  if (typeof body?.code === 'string') err.code = body.code;
  if (status !== undefined) err.status = status;
  return err;
}

/** What to show for a caught error: the capability sentence when it is a denial, else its message. */
export function describeApiError(
  err: unknown,
  canManage: boolean,
  upgradeEnabled: boolean,
  fallback: string,
): string {
  if (!(err instanceof Error)) return fallback;
  return capabilityErrorMessage(err as CodedError, canManage, upgradeEnabled) ?? err.message;
}
