import type {
  SavedSearch,
  SavedSearchKind,
  SavedSearchState,
  SavedSearchVisibility,
  TraceViewState,
} from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { parseAttrFilters } from '../traces/attr-filters.js';
import { buildLogFilter, LogQueryError } from '../query/build-log-filter.js';
import { storedRegexProblem } from '../query/regex-probe.js';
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
  const refused = await storedRegexProblem(state.q);
  if (refused) throw new SavedSearchStateError(refused.message, refused.position);
  if (!(await savedSearchesService.projectsBelongToOrg(organizationId, state.projectIds))) {
    throw new SavedSearchStateError('Some projects do not belong to this organization');
  }
}

/** A trace view's `attr` parses like the `attr` param of the trace list. */
export function assertTraceViewState(state: TraceViewState): void {
  const attr = parseAttrFilters(state.attr, 'trace');
  if (!attr.ok) throw new SavedSearchStateError(attr.error, attr.position);
}

/** The kind specific state check; the state shape itself is validated by the caller. */
export async function assertSavedStateForKind(
  kind: SavedSearchKind,
  organizationId: string,
  state: SavedSearchState | TraceViewState,
): Promise<void> {
  if (kind === 'traces') {
    assertTraceViewState(state as TraceViewState);
    return;
  }
  await assertSavedSearchState(organizationId, state as SavedSearchState);
}

export interface CreateSavedSearchCommandInput {
  organizationId: string;
  userId: string;
  name: string;
  visibility: SavedSearchVisibility;
  /** Defaults to logs. */
  kind?: SavedSearchKind;
  state: SavedSearchState | TraceViewState;
}

/** State check, then the `saved_searches.max_per_org` limit under its lock, then the insert. */
export async function createSavedSearchChecked(input: CreateSavedSearchCommandInput): Promise<SavedSearch> {
  const kind = input.kind ?? 'logs';
  await assertSavedStateForKind(kind, input.organizationId, input.state);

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
      kind,
      state: input.state,
    });
  });
}
