/**
 * Thrown (as a rejection) by StorageEngine methods an engine has not
 * implemented yet. `method` names the contract method.
 */
export class NotImplementedError extends Error {
  readonly method: string;

  constructor(method: string, implementer: string) {
    super(`${method} is not implemented by ${implementer}`);
    this.name = 'NotImplementedError';
    this.method = method;
  }
}

/**
 * Thrown (as a rejection) when the engine stopped a read at its server-side
 * time limit. `timeoutMs` is the limit that applied.
 */
export class QueryTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, cause?: unknown) {
    super(`query exceeded the ${timeoutMs} ms time limit`, cause === undefined ? undefined : { cause });
    this.name = 'QueryTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** How many `cause` links asQueryTimeout follows below the error itself. */
const MAX_CAUSE_DEPTH = 3;

function isTimeoutShape(err: object): boolean {
  const e = err as { code?: unknown; codeName?: unknown; type?: unknown };
  const code = e.code == null ? '' : String(e.code);
  // MongoDB: code 50 MaxTimeMSExpired. ClickHouse: code 159 TIMEOUT_EXCEEDED.
  // Postgres: SQLSTATE 57014 query_canceled (statement_timeout).
  return (
    code === '50' ||
    code === '159' ||
    code === '57014' ||
    e.codeName === 'MaxTimeMSExpired' ||
    e.type === 'TIMEOUT_EXCEEDED'
  );
}

/**
 * Maps an engine error to a QueryTimeoutError when it is a server-side time
 * limit (MongoDB code 50 / MaxTimeMSExpired, ClickHouse code 159 /
 * TIMEOUT_EXCEEDED, Postgres 57014), following `cause` up to three levels.
 * Returns null for anything else.
 */
export function asQueryTimeout(err: unknown, timeoutMs: number): QueryTimeoutError | null {
  if (err instanceof QueryTimeoutError) return err;
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') return null;
    if (isTimeoutShape(current)) return new QueryTimeoutError(timeoutMs, err);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
