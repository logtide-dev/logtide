import { describe, it, expect } from 'vitest';
import { parsePipelineYaml } from '../../../modules/log-pipeline/yaml.js';

describe('YAML of a pipeline', () => {
  it('has the same limit on what it stands for', () => {
    const text = `steps:\n  - &s {type: parser, parser: json, source: ${'x'.repeat(2000)}}\n${'  - *s\n'.repeat(2000)}`;
    expect(() => parsePipelineYaml(text)).toThrow('more than 1 MB');
  });
});
