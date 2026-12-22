import { describe, it, expect } from 'vitest';
import { limitMessage } from './limit-message';

describe('limitMessage', () => {
  it('keeps a limit that has its own words', () => {
    const details = [{ code: 'too_big', maximum: 50, message: 'At most 50 recipients', path: ['config', 'recipients'] }];
    expect(limitMessage(details)).toBe('At most 50 recipients');
  });

  it('names the field and the number otherwise', () => {
    const issue = (path: unknown[], origin: string, maximum: number) => ({
      code: 'too_big',
      origin,
      maximum,
      path,
      message: 'Too big',
    });
    expect(limitMessage([issue(['description'], 'string', 5000)])).toBe('Description: at most 5,000 characters allowed');
    expect(limitMessage([issue(['panels', 0, 'config', 'emailRecipients'], 'array', 50)])).toBe(
      'Email recipients: at most 50 items allowed',
    );
    expect(limitMessage([issue(['limit'], 'number', 1000)])).toBe('Limit: at most 1,000 allowed');
  });

  it('says nothing about other errors', () => {
    expect(limitMessage([{ code: 'invalid_type', message: 'Invalid input', path: ['name'] }])).toBeNull();
    expect(limitMessage(undefined)).toBeNull();
  });
});
