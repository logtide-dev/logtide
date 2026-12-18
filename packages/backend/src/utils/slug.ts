import { config } from '../config/index.js';

/** Slug of the organization of the instance's own logs (utils/internal-logging-bootstrap.ts). */
export const INTERNAL_ORGANIZATION_SLUG = 'logtide-internal';

export const RESERVED_SLUGS: ReadonlySet<string> = new Set<string>([
  // Only the self-monitoring setup creates it: a user taking it first would
  // have their organization adopted as the internal one.
  INTERNAL_ORGANIZATION_SLUG,
  'api',
  'admin',
  'dashboard',
  'status',
  'auth',
  'login',
  'signup',
  'logout',
  '_app',
  'health',
]);

const SLUG_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Validates a slug. Returns an error message string if invalid, null if valid.
 */
export function validateSlug(slug: string): string | null {
  if (slug.length < 2 || slug.length > 50) {
    return 'Slug must be between 2 and 50 characters';
  }
  if (RESERVED_SLUGS.has(slug)) {
    return `"${slug}" is a reserved slug`;
  }
  if (!SLUG_REGEX.test(slug)) {
    return 'Slug must be lowercase letters, numbers, and hyphens';
  }
  return null;
}

/** True when the slug is listed in the comma separated RESERVED_ORGANIZATION_SLUGS config. */
export function isConfiguredReservedSlug(
  slug: string,
  extra: string | undefined = config.RESERVED_ORGANIZATION_SLUGS,
): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized || !extra) return false;
  return extra
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .some((entry) => entry !== '' && entry === normalized);
}

/**
 * True when an organization may not use this slug: either a built-in reserved
 * slug or one listed in the RESERVED_ORGANIZATION_SLUGS config.
 */
export function isReservedOrganizationSlug(
  slug: string,
  extra: string | undefined = config.RESERVED_ORGANIZATION_SLUGS,
): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return false;
  return RESERVED_SLUGS.has(normalized) || isConfiguredReservedSlug(normalized, extra);
}
