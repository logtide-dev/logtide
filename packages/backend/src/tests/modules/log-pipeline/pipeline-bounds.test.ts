// What one pipeline may cost. No database.
import { describe, it, expect } from 'vitest';
import { parsePipelineYaml } from '../../../modules/log-pipeline/yaml.js';
import { stepsSchema } from '../../../modules/log-pipeline/step-schema.js';
import { PipelineExecutor } from '../../../modules/log-pipeline/pipeline-executor.js';
import type { PipelineStep } from '../../../modules/log-pipeline/types.js';

const steps = (n: number): PipelineStep[] => Array.from({ length: n }, () => ({ type: 'parser', parser: 'logfmt' }));
const yamlOf = (n: number) => 'steps:\n' + '  - type: parser\n    parser: logfmt\n'.repeat(n);
const logs = (n: number) => Array.from({ length: n }, () => ({ id: '', time: new Date(), message: 'a=1 b=2', metadata: null }));

describe('the size of a pipeline', () => {
  it('takes 20 steps, and 50', () => {
    expect(stepsSchema.safeParse(steps(20)).success).toBe(true);
    expect(parsePipelineYaml(yamlOf(50)).steps).toHaveLength(50);
  });

  it('refuses more than 50 and says so', () => {
    const parsed = stepsSchema.safeParse(steps(51));
    expect(parsed.error!.issues).toEqual([expect.objectContaining({ message: 'A pipeline takes at most 50 steps' })]);
    expect(() => parsePipelineYaml(yamlOf(51))).toThrow('at most 50 steps');
  });

  it('does not read the steps of a list that is too long', () => {
    const parsed = stepsSchema.safeParse(Array.from({ length: 10_000 }, () => ({})));
    expect(parsed.error!.issues).toHaveLength(1);
  });

  it('bounds the strings of a step and of the file', () => {
    const long = 'x'.repeat(4097);
    expect(stepsSchema.safeParse([{ type: 'grok', pattern: long }]).success).toBe(false);
    expect(stepsSchema.safeParse([{ type: 'grok', pattern: 'x', source: 'y'.repeat(257) }]).success).toBe(false);
    expect(stepsSchema.safeParse([{ type: 'geoip', field: long, target: 'geo' }]).success).toBe(false);
    expect(() => parsePipelineYaml(`name: ${'n'.repeat(201)}\n${yamlOf(1)}`)).toThrow('200 characters');
    expect(() => parsePipelineYaml(`#${'x'.repeat(256 * 1024)}\n${yamlOf(1)}`)).toThrow('larger than');
  });

  it('refuses aliases that stand for far more than the file, and repeats no long value', () => {
    const nested = ['a0: &a0 [x,x,x,x,x,x,x,x,x,x]']
      .concat(Array.from({ length: 6 }, (_, i) => `a${i + 1}: &a${i + 1} [*a${i},*a${i},*a${i},*a${i},*a${i},*a${i},*a${i},*a${i},*a${i},*a${i}]`))
      .join('\n');
    for (const file of [`${nested}\nname: *a6\n${yamlOf(1)}`, `${nested}\nsteps:\n  - type: *a5\n`]) {
      const message = (() => {
        try {
          parsePipelineYaml(file);
          return '';
        } catch (error) {
          return (error as Error).message;
        }
      })();
      expect(message).not.toBe('');
      expect(message.length).toBeLessThan(500);
    }
    expect(() => parsePipelineYaml(`steps:\n  - type: ${'t'.repeat(5000)}\n`)).toThrow(/^.{1,400}$/s);
  });

  it('runs the first 50 steps of a longer pipeline and keeps every log', async () => {
    const result = await PipelineExecutor.executeBatch(logs(3), steps(60), { organizationId: 'org' });
    expect(result.logs).toHaveLength(3);
    expect(result.run.steps).toHaveLength(50);
    expect(Object.keys(result.logs[0].merged).sort()).toEqual(['a', 'b']);
    expect(result.failures).toEqual([]);
  });
});
