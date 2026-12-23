/** Issue trackers LogTide can create issues in. */

export type Provider = 'github' | 'linear' | 'jira';

export type Credentials =
  | { provider: 'github'; token: string }
  | { provider: 'linear'; apiKey: string }
  | {
      provider: 'jira';
      /** Host only, `<name>.atlassian.net`. */
      site: string;
      email: string;
      token: string;
      /** How the token is used: found on save. Scoped tokens go through the gateway. */
      auth?: 'site' | 'gateway';
      cloudId?: string;
    };

export interface Destination {
  /** `owner/repo` for GitHub, team id for Linear, project key for Jira. */
  id: string;
  name: string;
  /** Jira only. */
  issueTypeId?: string;
}

export interface DestinationOption {
  id: string;
  name: string;
  /** null when the tracker has no notion of a public destination. */
  isPublic: boolean | null;
}

export interface IssueRef {
  /** What people call the issue: `#12`, `ENG-4`, `OPS-9`. */
  key: string;
  url: string;
  /** Repository, team key or project key the issue belongs to. */
  scope: string;
  /** Linear only: stays when the issue moves to another team and its key changes. */
  id?: string;
}

export type VerifyResult =
  | { ok: true; account: string; auth?: 'site' | 'gateway'; cloudId?: string }
  | { ok: false; reason: 'unauthorized' | 'missing_permission' | 'unreachable'; detail: string };

export type CreateResult =
  | { ok: true; ref: IssueRef }
  /** `rejected`: certainly not created. `unknown`: it may have been, never retry by itself. */
  | { ok: false; kind: 'rejected' | 'unknown'; detail: string; unauthorized?: boolean; retryAfterMs?: number };

export type PrepareResult =
  | { ok: true; labelIds: string[] }
  | { ok: false; detail: string; unauthorized?: boolean; retryAfterMs?: number };

export interface CreateOptions {
  /** Aborted when the time for the whole attempt is over. */
  signal?: AbortSignal;
  /** What `prepare` found. */
  labelIds?: string[];
}

export type TrackerErrorKind = 'unauthorized' | 'missing_permission' | 'unreachable' | 'rate_limited';

/** A read that failed. The message never contains a credential. */
export class TrackerError extends Error {
  constructor(
    readonly kind: TrackerErrorKind,
    message: string,
    /** For `rate_limited`: how long the service asked to be left alone. */
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'TrackerError';
  }
}

export interface IssueTracker<C extends Credentials = Credentials> {
  verify(c: C): Promise<VerifyResult>;
  listDestinations(c: C, search: string): Promise<DestinationOption[]>;
  /** One destination as it is now, or null when it cannot be seen. */
  getDestination(c: C, id: string): Promise<DestinationOption | null>;
  /** Whether issues can be created there, asked without creating one. Linear has no way to ask. */
  canCreate?(c: C, destinationId: string): Promise<boolean>;
  /** Jira only: the kinds of issue a project accepts. */
  listIssueTypes?(c: C, destinationId: string): Promise<{ id: string; name: string }[]>;
  /** Look up what creating needs, before the error is taken. Creates nothing. */
  prepare?(c: C, d: Destination, labels: string[], options?: CreateOptions): Promise<PrepareResult>;
  /** Makes one request that creates, never more. */
  createIssue(
    c: C,
    d: Destination,
    i: { title: string; body: string; labels: string[] },
    options?: CreateOptions
  ): Promise<CreateResult>;
  /** null when the issue does not exist or cannot be seen. */
  /** `ref` comes back when the tracker can say where the issue is now. */
  getIssue(c: C, ref: IssueRef): Promise<{ state: 'open' | 'closed'; title: string; ref?: IssueRef } | null>;
  /** Links only. For Jira the caller also checks the host against the connected site. */
  parseUrl(url: string): IssueRef | null;
}
