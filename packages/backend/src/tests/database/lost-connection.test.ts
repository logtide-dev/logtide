/**
 * A connection in use when the database goes away reports it on itself. With
 * nobody listening, Node ends the process for every tenant.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { pool } from '../../database/connection.js';

describe('a database connection that is lost', () => {
  it('does not end the process', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new EventEmitter();
    pool.emit('connect', client as never);
    expect(() => client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    vi.restoreAllMocks();
  });
});
