import type { EngineType } from './types.js';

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
 * A query holds a regex this engine cannot run within its time limit, or one
 * it cannot compile. The message is meant for the user.
 */
export class RegexNotSupportedError extends Error {
  readonly statusCode = 400;

  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RegexNotSupportedError';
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

interface ErrorShape {
  code?: unknown;
  codeName?: unknown;
  type?: unknown;
  message?: unknown;
}

/** The time limit errors of each engine. Codes overlap (ClickHouse 50 is UNKNOWN_TYPE), so each is read in its driver's own form. */
const TIMEOUT_SHAPES: Record<EngineType, (e: ErrorShape) => boolean> = {
  /** The driver reports numbers: 50 is MaxTimeMSExpired. */
  mongodb: (e) => e.code === 50 || e.codeName === 'MaxTimeMSExpired',
  /** The client reports strings: 159 is TIMEOUT_EXCEEDED. Its own request timeout is a bare Error with this message. */
  clickhouse: (e) => e.code === '159' || e.type === 'TIMEOUT_EXCEEDED' || e.message === 'Timeout error.',
  /** SQLSTATE 57014 query_canceled (statement_timeout). */
  timescale: (e) => e.code === '57014',
};

/**
 * Maps an engine error to a QueryTimeoutError when it is a server-side time
 * limit (MongoDB code 50 / MaxTimeMSExpired, ClickHouse code 159 /
 * TIMEOUT_EXCEEDED, Postgres 57014) or the ClickHouse client's own request
 * timeout, following `cause` up to three levels.
 * With `engine` only that engine's errors count. Returns null for anything
 * else.
 */
export function asQueryTimeout(err: unknown, timeoutMs: number, engine?: EngineType): QueryTimeoutError | null {
  if (err instanceof QueryTimeoutError) return err;
  const shapes = engine ? [TIMEOUT_SHAPES[engine]] : Object.values(TIMEOUT_SHAPES);
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') return null;
    const shape: ErrorShape = current;
    if (shapes.some((matches) => matches(shape))) return new QueryTimeoutError(timeoutMs, err);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
