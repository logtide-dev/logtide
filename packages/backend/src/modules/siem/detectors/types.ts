/** What every kind of detector shares. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Severity } from '@logtide/shared';

export type DetectorType = 'impossible_travel' | 'log_volume';
export type DetectorState = 'draft' | 'test' | 'production' | 'off';

export interface DetectorView {
  id: string;
  type: DetectorType;
  name: string;
  projectId: string | null;
  state: DetectorState;
  severity: Severity;
  config: Record<string, unknown>;
  opensIncident: boolean;
  channelIds: string[];
  emailRecipients: string[];
  lastFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A row of the list: the detector and what its kind has to say about it. */
export interface DetectorListItem extends DetectorView {
  summary: Record<string, unknown> | null;
}

/** A request that cannot be done; the message is for the user. */
export class DetectorError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = 'DetectorError';
  }
}

export interface ConfigContext {
  organizationId: string;
  projectId: string | null;
}

/** What the routes of a kind get, to check the caller and write the audit log the same way. */
export interface DetectorRouteTools {
  /** Sends the refusal and returns false when the caller is not allowed. Writing is for owners and admins. */
  allow(request: FastifyRequest, reply: FastifyReply, organizationId: string, write?: boolean): Promise<boolean>;
  audit(
    request: FastifyRequest,
    organizationId: string,
    action: AuditActionName,
    detectorId: string,
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  /** Turns a DetectorError into its answer. */
  answer<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | FastifyReply>;
}

export type AuditActionName = import('../../audit-log/actions.js').AuditAction;

/** One kind of detector. Registered in kinds.ts. */
export interface DetectorKind {
  type: DetectorType;
  defaults: { severity: Severity; opensIncident: boolean };
  /** False when detections of this kind never open incidents. */
  canOpenIncidents: boolean;
  /** Whether it sends to email addresses of its own, besides channels. */
  takesEmailRecipients: boolean;
  /**
   * The configuration as it is stored, with defaults filled. Throws a ZodError
   * or a DetectorError for one that cannot be used.
   */
  parseConfig(config: unknown, context: ConfigContext): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** What the configuration would have raised lately. Stores nothing. */
  preview(context: ConfigContext, config: Record<string, unknown>): Promise<unknown>;
  /** It starts looking: the state became test or production from draft or off. */
  onActivate?(detector: DetectorView, organizationId: string): Promise<void>;
  /** It went from test to production. */
  onPromote?(detector: DetectorView, organizationId: string): Promise<void>;
  /** Before the row goes; rows that reference it cascade by themselves. */
  onDelete?(detector: DetectorView, organizationId: string): Promise<void>;
  /** After any create, change or delete, for caches. */
  onChange?(): void;
  /** For the list, by detector id. */
  summarize?(organizationId: string, ids: string[]): Promise<Map<string, Record<string, unknown>>>;
  /** Routes of its own, under /api/v1/siem/detectors. */
  routes?(fastify: FastifyInstance, tools: DetectorRouteTools): void;
}
