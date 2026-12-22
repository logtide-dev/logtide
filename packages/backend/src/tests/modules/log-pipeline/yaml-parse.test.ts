import { describe, expect, it, vi } from 'vitest';

// Reading a YAML file must not touch the database.
vi.mock('../../../database/index.js', () => ({ db: {} }));

import { parsePipelineYaml } from '../../../modules/log-pipeline/yaml.js';

describe('parsePipelineYaml', () => {
  it('gives the steps, and the name and description when present', () => {
    expect(parsePipelineYaml('name: n\ndescription: d\nsteps:\n  - type: parser\n    parser: nginx')).toEqual({
      name: 'n',
      description: 'd',
      steps: [{ type: 'parser', parser: 'nginx' }],
    });
    expect(parsePipelineYaml('steps: []')).toEqual({ steps: [] });
  });

  it.each([
    ['steps:\n  - type: parser\n    parser: nginx\n  - type: grok', 'Step 2: pattern is required'],
    ['steps:\n  - type: grok\n    pattern:', 'Step 1: pattern is required'],
    ['steps:\n  - type: geoip\n    field: ip\n    target: ""', 'Step 1: target is required'],
    ['steps:\n  - type: parser\n    parser: nope', 'Step 1: parser "nope" is not known. Use one of: nginx,'],
    ['steps:\n  - type: nonsense', 'Step 1: type "nonsense" is not known. Use one of: parser, grok, geoip.'],
  ])('names the step that is wrong: %s', (text, message) => {
    expect(() => parsePipelineYaml(text)).toThrow(message);
  });

  it('refuses what is not a pipeline', () => {
    expect(() => parsePipelineYaml('a: [b')).toThrow('Invalid YAML');
    expect(() => parsePipelineYaml('text')).toThrow('mapping');
    expect(() => parsePipelineYaml('name: n')).toThrow('"steps" array');
  });
});
