import { toJs, toPostgres } from '@logtide/reservoir';
import type { LogRegex } from '@logtide/shared';
import { pool as database } from '../../database/connection.js';
import { Slots } from '../../utils/slots.js';
import { GrokPool } from '../log-pipeline/grok-pool.js';
import { BATCH_BUDGET_MS } from '../log-pipeline/limits.js';

/**
 * Regexes of live tail (and of wait_for_logs) on the text of new logs.
 *
 * They run on worker threads first. V8 backtracks, so a regex every engine accepts, such
 * as ^(\w+\s?)*$, can be endless there on one value. The values the threads did not finish
 * are matched by Postgres, which does not backtrack on these regexes, as plain
 * parameters: no table is read and the statement has a time limit of its own.
 */

/**
 * Threads of live tail alone, so that a slow regex of a reader never delays the pipelines
 * of ingestion. Two, started at the first regex. Memory is bounded by the size of a batch
 * (MAX_CHARS) and by what may wait.
 */
export const liveTailPool = new GrokPool({
  size: 2,
  queueWaitMs: 2_000,
  // Postgres answers meanwhile. It only saves the threads from the same regex over and over.
  suspendMs: 60_000,
  maxWaitingChars: 16_000_000,
});

/** The statement on the values the threads did not finish. */
const STATEMENT_LIMIT_MS = 2_000;
/** Most characters in one batch, for the threads and for Postgres. Longer values get no answer. */
const MAX_CHARS = 4_000_000;
/** Batches of one organization that may wait for their turn. */
const MAX_WAITING = 20;

/** Connections of this process on such statements, one per organization at most. */
const statements = new Slots(2);
const turns = new Map<string, { slot: Slots; users: number }>();

async function inPostgres(source: string, values: string[]): Promise<boolean[]> {
  const client = await database.connect();
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_LIMIT_MS}`);
    const result = await client.query<{ found: boolean }>(
      'SELECT value ~ $1 AS found FROM unnest($2::text[]) WITH ORDINALITY AS given(value, position) ORDER BY position',
      // Text in Postgres cannot hold a NUL. No regex can name one, and to all of them it is as good as
      // another control character.
      [source, values.map((value) => value.replaceAll('\0', '\u0001'))]
    );
    return result.rows.map((row) => row.found);
  } finally {
    await client.query('ROLLBACK').catch(onError);
    client.off('error', onError);
    client.release(broken);
  }
}

/** Matches `values` in Postgres, one batch of an organization at a time; null when it cannot answer now. */
export async function matchInPostgres(organizationId: string, regex: LogRegex, values: string[]): Promise<boolean[] | null> {
  let turn = turns.get(organizationId);
  if (!turn) turns.set(organizationId, (turn = { slot: new Slots(1), users: 0 }));
  if (turn.users > MAX_WAITING) return null;
  turn.users++;
  try {
    return await turn.slot.run(() => statements.run(() => inPostgres(toPostgres(regex), values)));
  } catch (err) {
    console.error('[LiveTail] A regex could not be matched:', err instanceof Error ? err.message : err);
    return null;
  } finally {
    if (--turn.users === 0) turns.delete(organizationId);
  }
}

/** Indexes of `values` in batches of at most MAX_CHARS characters, without the values longer than that. */
function batches(values: string[]): number[][] {
  const out: number[][] = [];
  let room = 0;
  values.forEach((value, index) => {
    if (value.length > MAX_CHARS) return;
    if (out.length === 0 || value.length > room) {
      out.push([]);
      room = MAX_CHARS;
    }
    out[out.length - 1].push(index);
    room -= value.length;
  });
  return out;
}

/** Whether each value matches; undefined for one that neither the threads nor Postgres got to. */
export async function matchLiveValues(
  organizationId: string,
  regex: LogRegex,
  values: string[],
  pool: Pick<GrokPool, 'run'>,
  fallback: typeof matchInPostgres
): Promise<Array<boolean | undefined>> {
  const found = new Array<boolean | undefined>(values.length).fill(undefined);
  for (const batch of batches(values)) {
    const answers = await matchBatch(organizationId, regex, batch.map((index) => values[index]), pool, fallback);
    batch.forEach((index, k) => (found[index] = answers[k]));
  }
  return found;
}

async function matchBatch(
  organizationId: string,
  regex: LogRegex,
  values: string[],
  pool: Pick<GrokPool, 'run'>,
  fallback: typeof matchInPostgres
): Promise<Array<boolean | undefined>> {
  const run = await pool.run({
    organizationId,
    source: toJs(regex),
    values,
    budgetMs: BATCH_BUDGET_MS,
    scope: 'live-tail',
  });
  const found = run.groups.map((groups) => (groups === undefined ? undefined : groups !== null));
  const left = found.flatMap((match, index) => (match === undefined ? [index] : []));
  if (left.length === 0) return found;
  const answers = await fallback(organizationId, regex, left.map((index) => values[index]));
  if (answers) left.forEach((index, k) => (found[index] = answers[k]));
  return found;
}
