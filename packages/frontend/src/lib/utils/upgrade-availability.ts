import { authAPI } from '$lib/api/auth';
import { extensionUpgradeTarget } from '$lib/extensions/registry';

/**
 * Whether this instance offers an upgrade page (the backend advertises the
 * handoff, or an extension provides its own target). It is a property of the
 * instance, so it is read once and kept for the session. Until it is known it
 * answers false, which only ever hides an upgrade hint.
 */
let enabled = false;
let known = false;
let pending: Promise<void> | null = null;

type Config = Parameters<typeof extensionUpgradeTarget>[0];

export function rememberUpgradeAvailability(cfg: (NonNullable<Config> & { upgradeEnabled?: boolean }) | null): void {
  enabled = cfg?.upgradeEnabled === true || extensionUpgradeTarget(cfg) !== null;
  known = true;
}

export function loadUpgradeAvailability(): Promise<void> {
  if (known) return Promise.resolve();
  pending ??= authAPI
    .getAuthConfig()
    .then((cfg) => rememberUpgradeAvailability(cfg))
    .catch(() => {
      // Leave it unknown so a later call retries.
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Sync answer for error messages; starts the load when it was never made. */
export function instanceUpgradeEnabled(): boolean {
  if (!known) void loadUpgradeAvailability();
  return enabled;
}

/** For tests. */
export function resetUpgradeAvailability(): void {
  enabled = false;
  known = false;
  pending = null;
}
