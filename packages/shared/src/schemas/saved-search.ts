import { z } from 'zod';
import { TIME_RANGE_PRESETS } from '../types/time-range.js';

// Saved log searches: the explorer state a user can name and reopen.
// Shared by the backend (validation, persistence) and the frontend (dialogs).

export const SAVED_SEARCH_VISIBILITIES = ['private', 'organization'] as const;
export type SavedSearchVisibility = (typeof SAVED_SEARCH_VISIBILITIES)[number];

export const SAVED_SEARCH_Q_MAX_LENGTH = 2000;
export const SAVED_SEARCH_NAME_MAX_LENGTH = 200;
export const SAVED_SEARCH_MAX_PROJECTS = 100;
export const SAVED_SEARCH_MAX_COLUMNS = 20;

export const savedSearchVisibilitySchema = z.enum(SAVED_SEARCH_VISIBILITIES);

export const SAVED_SEARCH_KINDS = ['logs', 'traces'] as const;
export type SavedSearchKind = (typeof SAVED_SEARCH_KINDS)[number];
export const savedSearchKindSchema = z.enum(SAVED_SEARCH_KINDS);

export const TRACE_VIEW_TABS = ['traces', 'operations', 'map'] as const;
export const SAVED_TRACE_VIEW_ATTR_MAX_LENGTH = 4096;
export const SAVED_TRACE_VIEW_TEXT_MAX_LENGTH = 500;
export const SAVED_TRACE_VIEW_MAX_SERVICES = 20;

/** range XOR from + to, from before to. Shared by the logs and the trace view state. */
function refineTimeWindow(
  state: { range?: unknown; from?: string; to?: string },
  ctx: z.RefinementCtx,
): void {
  const hasFrom = state.from !== undefined;
  const hasTo = state.to !== undefined;
  if (state.range !== undefined && (hasFrom || hasTo)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['range'],
      message: 'Use either range or from and to, not both',
    });
  }
  if (hasFrom !== hasTo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasFrom ? 'to' : 'from'],
      message: 'from and to must be set together',
    });
  }
  if (hasFrom && hasTo && new Date(state.from as string).getTime() >= new Date(state.to as string).getTime()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['to'],
      message: '"to" must be after "from"',
    });
  }
}

export const savedSearchStateSchema = z
  .object({
    q: z.string().max(SAVED_SEARCH_Q_MAX_LENGTH),
    projectIds: z.array(z.string().guid()).max(SAVED_SEARCH_MAX_PROJECTS),
    range: z.enum(TIME_RANGE_PRESETS).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    view: z.enum(['table', 'terminal', 'patterns']).optional(),
    columns: z.array(z.string().min(1).max(200)).max(SAVED_SEARCH_MAX_COLUMNS).optional(),
  })
  .strict()
  .superRefine(refineTimeWindow);

const traceViewText = z.string().min(1).max(SAVED_TRACE_VIEW_TEXT_MAX_LENGTH);

/** The trace list filters, sort and tab a saved trace view reopens. */
export const traceViewStateSchema = z
  .object({
    /** Root services the list is filtered to. An empty list means no filter. */
    services: z.array(traceViewText).max(SAVED_TRACE_VIEW_MAX_SERVICES).optional(),
    /** Services the traces pass through, whatever their root. An empty list means no filter. */
    touches: z.array(traceViewText).max(SAVED_TRACE_VIEW_MAX_SERVICES).optional(),
    operation: traceViewText.optional(),
    rootOperation: traceViewText.optional(),
    status: z.enum(['errors', 'ok']).optional(),
    minDuration: z.number().min(0).optional(),
    maxDuration: z.number().min(0).optional(),
    attr: z.string().max(SAVED_TRACE_VIEW_ATTR_MAX_LENGTH).optional(),
    sortBy: z.enum(['start_time', 'duration']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    tab: z.enum(TRACE_VIEW_TABS).optional(),
    range: z.enum(TIME_RANGE_PRESETS).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((state, ctx) => {
    refineTimeWindow(state, ctx);
    if (state.minDuration !== undefined && state.maxDuration !== undefined && state.maxDuration < state.minDuration) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxDuration'],
        message: 'maxDuration must not be below minDuration',
      });
    }
  });

export type TraceViewState = z.infer<typeof traceViewStateSchema>;

export type SavedSearchState = z.infer<typeof savedSearchStateSchema>;

const savedSearchNameSchema = z.string().trim().min(1).max(SAVED_SEARCH_NAME_MAX_LENGTH);

const savedSearchCreateBase = {
  organizationId: z.string().guid(),
  name: savedSearchNameSchema,
  visibility: savedSearchVisibilitySchema.default('private'),
};

/** `kind` is optional and defaults to 'logs'; the state is validated by kind. */
export const savedSearchCreateSchema = z.preprocess(
  (value) =>
    typeof value === 'object' && value !== null && !Array.isArray(value) && (value as { kind?: unknown }).kind === undefined
      ? { ...value, kind: 'logs' }
      : value,
  z.discriminatedUnion('kind', [
    z.object({ ...savedSearchCreateBase, kind: z.literal('logs'), state: savedSearchStateSchema }),
    z.object({ ...savedSearchCreateBase, kind: z.literal('traces'), state: traceViewStateSchema }),
  ]),
);

/** Throws a ZodError when the state does not fit the kind. */
export function parseSavedStateForKind(kind: SavedSearchKind, state: unknown): SavedSearchState | TraceViewState {
  return kind === 'traces' ? traceViewStateSchema.parse(state) : savedSearchStateSchema.parse(state);
}

/** The state is only shape-checked here; the route validates it against the kind stored on the row. */
export const savedSearchUpdateSchema = z
  .object({
    name: savedSearchNameSchema.optional(),
    visibility: savedSearchVisibilitySchema.optional(),
    state: z.union([savedSearchStateSchema, traceViewStateSchema]).optional(),
  })
  .refine((patch) => patch.name !== undefined || patch.visibility !== undefined || patch.state !== undefined, {
    message: 'Provide at least one of name, visibility or state',
  });

export type SavedSearchCreateInput = z.infer<typeof savedSearchCreateSchema>;
export type SavedSearchUpdateInput = z.infer<typeof savedSearchUpdateSchema>;

export interface SavedSearch {
  id: string;
  organizationId: string;
  /** null once the creator is deleted */
  createdBy: string | null;
  /** null once the creator is deleted */
  createdByName: string | null;
  name: string;
  visibility: SavedSearchVisibility;
  /** Rows from before kinds existed are 'logs'. */
  kind: SavedSearchKind;
  state: SavedSearchState;
  canEdit: boolean;
  /** ISO 8601 UTC */
  createdAt: string;
  /** ISO 8601 UTC */
  updatedAt: string;
}

/** A saved trace view: the trace list state under the same saved searches storage. */
export interface SavedTraceView extends Omit<SavedSearch, 'state' | 'kind'> {
  kind: 'traces';
  state: TraceViewState;
}
