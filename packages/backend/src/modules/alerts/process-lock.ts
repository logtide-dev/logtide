import type { PoolClient } from 'pg';
import { pool } from '../../database/connection.js';

/**
 * An advisory lock one worker process holds at a time, for as long as any of its
 * overlapping runs needs it. It belongs to a transaction on a connection of its own,
 * so it goes away with the process or the connection.
 */
export class ProcessLock {
  private users = 0;
  private client: PoolClient | null = null;
  private broken: Error | undefined;
  /** Taking and giving back go one after the other. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly name: string) {}

  private readonly onError = (err: Error) => {
    this.broken = err;
  };

  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const result = this.turn.then(step);
    this.turn = result.catch(() => undefined);
    return result;
  }

  /** `fn` while this process holds the lock, or null when another one has it. */
  async run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (!(await this.inTurn(() => this.acquire()))) return null;
    try {
      return await fn();
    } finally {
      await this.inTurn(() => this.release());
    }
  }

  private async acquire(): Promise<boolean> {
    // The connection was lost under a run that is still going: take the lock again.
    if (this.client && this.broken) await this.close();
    if (!this.client) {
      const client = await pool.connect();
      // A checked out client reports a lost connection here; without a listener it would end the process.
      client.on('error', this.onError);
      this.broken = undefined;
      this.client = client;
      try {
        await client.query('BEGIN');
        const lock = await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [this.name]);
        if (!lock.rows[0].acquired) {
          await this.close();
          return false;
        }
      } catch (err) {
        await this.close();
        throw err;
      }
    }
    this.users++;
    return true;
  }

  private async release(): Promise<void> {
    if (--this.users === 0) await this.close();
  }

  private async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    if (!this.broken) await client.query('ROLLBACK').catch(this.onError);
    client.off('error', this.onError);
    client.release(this.broken);
    this.broken = undefined;
  }
}
