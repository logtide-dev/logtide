import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { customDashboardsService } from './service.js';

/**
 * Run a dashboard-creating callback under the per-org limit lock, after
 * checking `dashboards.max_custom`. Every endpoint that adds a dashboard row
 * goes through this so the capability check cannot be forgotten. A
 * CapabilityError propagates to the global error handler.
 */
export async function createWithinLimit<T>(
  organizationId: string,
  create: () => Promise<T>,
  findExisting?: () => Promise<T | null>
): Promise<T> {
  return withLimitLock(organizationId, 'dashboards.max_custom', async () => {
    // Looked up under the lock, so two requests at once cannot both create.
    // Reusing a dashboard adds none, so it works at the limit too.
    const existing = await findExisting?.();
    if (existing) return existing;
    await context.runAsSystem('dashboards:create-limit-check', async () => {
      await context.with({ organizationId }, async () => {
        const count = await customDashboardsService.countForOrg(organizationId);
        await assertWithinLimit('dashboards.max_custom', count);
      });
    });
    return create();
  });
}
