/**
 * How many panels are read at once. Every panel is at least one query and the
 * database pool is shared by everyone.
 */
import { mapWithConcurrency } from '../../utils/concurrency.js';
import { Slots } from '../../utils/slots.js';

export const PANELS_AT_ONCE_PER_REQUEST = 5;
export const PANELS_AT_ONCE_PER_ORGANIZATION = 8;
/** All organizations together, so the pool keeps connections for everything else. */
export const PANELS_AT_ONCE = 12;

const instance = new Slots(PANELS_AT_ONCE);

const organizations = new Map<string, { slots: Slots; users: number }>();

/** `read` over the panels of one request; each settles on its own, in the order given. */
export async function settlePanels<T, R>(
  organizationId: string,
  panels: T[],
  read: (panel: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const share = organizations.get(organizationId) ?? {
    slots: new Slots(PANELS_AT_ONCE_PER_ORGANIZATION),
    users: 0,
  };
  organizations.set(organizationId, share);
  share.users++;
  try {
    return await mapWithConcurrency(panels, PANELS_AT_ONCE_PER_REQUEST, (panel) =>
      share.slots.run(() => instance.run(() => read(panel))).then(
        (value): PromiseSettledResult<R> => ({ status: 'fulfilled', value }),
        (reason): PromiseSettledResult<R> => ({ status: 'rejected', reason }),
      ),
    );
  } finally {
    if (--share.users === 0) organizations.delete(organizationId);
  }
}
