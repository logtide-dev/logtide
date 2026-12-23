import type {
  Incident,
  IncidentBulkAction,
  IncidentPriority,
  Tlp,
  IncidentSortKey,
  IncidentSource,
  IncidentStatus,
  Severity,
} from '@logtide/shared';

/** The shared camelCase incident; the name is the spec 6.5 contract. */
export type IncidentRow = Incident;

export interface IncidentListFilters {
  organizationId: string;
  projectIds?: string[];
  status?: IncidentStatus[];
  source?: IncidentSource[];
  severity?: Severity[];
  /** null = unassigned, undefined = anyone. */
  assigneeId?: string | null;
  service?: string;
  technique?: string;
  /** Id of a rule, detector or external rule: a detection of it is linked to the incident. */
  ruleId?: string;
  /** With `ruleId`: incidents whose rules the reader may not ask about. */
  hidden?: string[];
  priority?: IncidentPriority[];
  /** 'none' = no label. */
  tlp?: (Tlp | 'none')[];
  /** Part of the title, taken literally. */
  search?: string;
  createdFrom?: Date;
  createdTo?: Date;
  sort?: IncidentSortKey;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

/** Incident sources with a lifecycle driven by an external object (rule, monitor, hardware host). */
export type IncidentSourceKind = 'alert' | 'monitor' | 'hardware';

/** Input of `incidentsService.openOrUpdateFromSource` (spec 6.5). */
export interface OpenOrUpdateFromSourceInput {
  organizationId: string;
  projectId: string | null;
  source: IncidentSourceKind;
  /** Alert rule id for source alert, monitor id for source monitor, hardware host id for source hardware. */
  sourceId: string;
  title: string;
  description?: string;
  severity: Severity;
  occurredAt: Date;
  /** Stored as `data` of the history row (shown as the alert trigger or monitor check detail). */
  metadata?: Record<string, unknown>;
}

/** Input of `incidentsService.resolveFromSource` (spec 6.5). */
export interface ResolveFromSourceInput {
  organizationId: string;
  source: IncidentSourceKind;
  sourceId: string;
  resolvedAt: Date;
  /**
   * `recovered`: the source is healthy again; `no_data`: a metric alert
   * closed after its data stayed missing past the no-data bound; `manual`: a
   * user disabled or deleted the rule, monitor or host.
   */
  reason: 'recovered' | 'no_data' | 'manual';
}

/** Input of `incidentsService.setSeverityFromSource`. */
export interface SetSeverityFromSourceInput {
  organizationId: string;
  source: IncidentSourceKind;
  sourceId: string;
  severity: Severity;
  /** Also replace the title (e.g. `Hardware critical: srv-1` after an escalation). */
  title?: string;
}

/** Input of `incidentsService.bulk`. */
export interface IncidentBulkInput {
  organizationId: string;
  ids: string[];
  action: IncidentBulkAction;
  /** Required for `assign`; null unassigns. */
  assigneeId?: string | null;
  /** Required for `severity`. */
  severity?: Severity;
  /** The user acting; recorded on every history row. */
  actorId: string;
}

/** Input of `incidentsService.addComment`. */
export interface IncidentCommentInput {
  incidentId: string;
  organizationId: string;
  userId: string;
  comment: string;
}

export type IncidentErrorCode =
  | 'invalid_transition'
  | 'invalid_assignee'
  | 'source_not_found'
  /** The incident was merged; `details.mergedIntoIncidentId` is where it went. */
  | 'merged'
  /** A newer active incident has the same key; `details.conflictingIncident` is the one to merge with. */
  | 'key_in_use'
  | 'merge_not_allowed'
  /** It would tell a member which detections made the score of a person. */
  | 'admins_only'
  | 'invalid_source'
  /** `details.incidents` are the open ones the detections are in. */
  | 'already_in_incident'
  | 'detections_not_found'
  | 'too_many_detections';

const STATUS_BY_CODE: Record<IncidentErrorCode, 400 | 403 | 404 | 409> = {
  invalid_assignee: 400,
  source_not_found: 404,
  invalid_transition: 409,
  merged: 409,
  key_in_use: 409,
  merge_not_allowed: 409,
  admins_only: 403,
  invalid_source: 409,
  already_in_incident: 409,
  detections_not_found: 404,
  too_many_detections: 400,
};

/** Typed error of the incidents service; routes answer `statusCode` with `{ error: message, code, ...details }`. */
export class IncidentError extends Error {
  readonly statusCode: 400 | 403 | 404 | 409;
  readonly code: IncidentErrorCode;

  constructor(
    code: IncidentErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'IncidentError';
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
  }
}
