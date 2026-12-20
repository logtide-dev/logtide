import { describe, it, expect } from 'vitest';
import { pipelinesSupportedOnEngine } from '../../../modules/log-pipeline/engine-support.js';
import { stepSchema } from '../../../modules/log-pipeline/step-schema.js';

describe('pipelinesSupportedOnEngine', () => {
  it('is true only for timescale', () => {
    expect(pipelinesSupportedOnEngine('timescale')).toBe(true);
    expect(pipelinesSupportedOnEngine('clickhouse')).toBe(false);
    expect(pipelinesSupportedOnEngine('mongodb')).toBe(false);
  });
});

describe('stepSchema', () => {
  it('rejects an unknown parser', () => {
    expect(stepSchema.safeParse({ type: 'parser', parser: 'nginxx' }).success).toBe(false);
  });
  it('accepts a valid parser step', () => {
    expect(stepSchema.safeParse({ type: 'parser', parser: 'nginx' }).success).toBe(true);
  });
});
