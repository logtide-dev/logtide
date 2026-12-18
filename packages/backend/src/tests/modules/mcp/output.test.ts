import { describe, it, expect } from 'vitest';
import { truncateLog, toolResult, asToolError, MAX_MESSAGE_CHARS, MAX_METADATA_JSON_CHARS } from '../../../modules/mcp/output.js';
import { McpToolError } from '../../../modules/mcp/access-context.js';
import { QueryTimeoutError } from '@logtide/reservoir';

const log = (over: Record<string, unknown> = {}) => ({ id: 'l1', message: 'hi', metadata: undefined as unknown, ...over });

describe('truncateLog', () => {
  it('leaves a message of exactly 2000 chars untouched', () => {
    const message = 'a'.repeat(MAX_MESSAGE_CHARS);
    expect(truncateLog(log({ message })).message).toBe(message);
  });

  it('truncates a 2001 char message with a marker naming the remainder', () => {
    const out = truncateLog(log({ message: 'a'.repeat(MAX_MESSAGE_CHARS + 1) }));
    expect(out.message).toBe(
      `${'a'.repeat(MAX_MESSAGE_CHARS)} ...[truncated, 1 more chars; call get_log for the full record]`,
    );
  });

  it('keeps small metadata and replaces oversized metadata with its keys', () => {
    const small = { a: 1 };
    expect(truncateLog(log({ metadata: small })).metadata).toEqual(small);
    const big = { first: 'x'.repeat(MAX_METADATA_JSON_CHARS), second: 1 };
    expect(truncateLog(log({ metadata: big })).metadata).toEqual({ _truncated: true, keys: ['first', 'second'] });
  });

  it('does not mutate its input', () => {
    const input = log({ message: 'a'.repeat(3000) });
    truncateLog(input);
    expect(input.message).toHaveLength(3000);
  });
});

describe('toolResult', () => {
  it('returns one text item holding the JSON', () => {
    expect(toolResult({ a: 1 })).toEqual({ content: [{ type: 'text', text: '{"a":1}' }] });
  });
});

describe('asToolError span query errors', () => {
  it('maps a RangeError to a tool error with its message', async () => {
    await expect(asToolError(async () => { throw new RangeError('The time range can be at most 31 days'); })).rejects.toThrow(
      new McpToolError('The time range can be at most 31 days'),
    );
    await expect(asToolError(async () => { throw new RangeError('x'); })).rejects.toBeInstanceOf(McpToolError);
  });

  it('maps a QueryTimeoutError to the fixed message', async () => {
    const err = await asToolError(async () => { throw new QueryTimeoutError(30_000); }).catch((e) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect(err.message).toBe('This query took too long. Narrow the time range or remove the group-by.');
  });

  it('leaves other errors alone', async () => {
    const boom = new Error('boom');
    await expect(asToolError(async () => { throw boom; })).rejects.toBe(boom);
  });
});
