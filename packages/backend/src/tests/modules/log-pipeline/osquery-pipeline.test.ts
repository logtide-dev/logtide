import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { parsePipelineYaml } from '../../../modules/log-pipeline/yaml.js';
import { runBuiltinParser } from '../../../modules/log-pipeline/parsers/index.js';

const yaml = readFileSync(new URL('../../../../../../integrations/osquery/pipeline.yaml', import.meta.url), 'utf8');

describe('the osquery pipeline users copy', () => {
  it('loads and reads the fields of a result line', () => {
    const { steps } = parsePipelineYaml(yaml);
    expect(steps).toEqual([{ type: 'parser', parser: 'json' }]);
    // the shape osquery documents for a differential result, not a captured one
    const line = JSON.stringify({
      name: 'listening_ports',
      hostIdentifier: 'web-01',
      unixTime: 1797900000,
      columns: { port: '22', name: 'sshd' },
      action: 'added',
    });
    expect(runBuiltinParser(steps[0] as never, line)).toMatchObject({
      name: 'listening_ports',
      action: 'added',
      columns: { port: '22' },
    });
  });
});
