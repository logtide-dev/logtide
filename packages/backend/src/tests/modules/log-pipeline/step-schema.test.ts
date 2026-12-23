import { describe, it, expect } from 'vitest';
import { stepSchema } from '../../../modules/log-pipeline/step-schema.js';

describe('stepSchema', () => {
  it('rejects an unknown parser', () => {
    expect(stepSchema.safeParse({ type: 'parser', parser: 'nginxx' }).success).toBe(false);
  });
  it('accepts a valid parser step', () => {
    expect(stepSchema.safeParse({ type: 'parser', parser: 'nginx' }).success).toBe(true);
  });
});
