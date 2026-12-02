import type { SavedSearch, SavedSearchState, SavedSearchVisibility } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { buildLogFilter, LogQueryError } from '../query/build-log-filter.js';
import { savedSearchesService } from './service.js';

// Shared by the REST routes and the MCP write tools. Callers authorize the
// organization (membership or token reach) first and record the audit row.

/** The state does not parse or names a project of another organization (REST 400). */
export class SavedSearchStateError extends Error {
  constructor(message: string, readonly position?: number) {
    super(message);
    this.name = 'SavedSearchStateError';
  }
}

/** `state.q` parses like `q` on /api/v1/logs and `state.projectIds` belong to the organization. */
export async function assertSavedSearchState(organizationId: string, state: SavedSearchState): Promise<void> {
  try {
    buildLogFilter({ q: state.q });
  } catch (err) {
    if (err instanceof LogQueryError) throw new SavedSearchStateError(err.message, err.position);
    throw err;
  }
  if (!(await savedSearchesService.projectsBelongToOrg(organizationId, state.projectIds))) {
    throw new SavedSearchStateError('Some projects do not belong to this organization');
  }
}

export interface CreateSavedSearchCommandInput {
  organizationId: string;
  userId: string;
  name: string;
  visibility: SavedSearchVisibility;
  state: SavedSearchState;
}

/** State check, then the `saved_searches.max_per_org` limit under its lock, then the insert. */
export async function createSavedSearchChecked(input: CreateSavedSearchCommandInput): Promise<SavedSearch> {
  await assertSavedSearchState(input.organizationId, input.state);

  const orgId = input.organizationId;
  return withLimitLock(orgId, 'saved_searches.max_per_org', async () => {
    await context.runAsSystem('saved-searches:create-limit-check', () =>
      context.with({ organizationId: orgId }, async () => {
        await assertWithinLimit('saved_searches.max_per_org', await savedSearchesService.countForOrg(orgId));
      }),
    );
    return savedSearchesService.create({
      organizationId: orgId,
      userId: input.userId,
      name: input.name,
      visibility: input.visibility,
      state: input.state,
    });
  });
}
