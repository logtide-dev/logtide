import { describe, it, expect } from 'vitest';
import type { DashboardVariable } from '@logtide/shared';
import { validateVariables } from './variables-editor';

const host: DashboardVariable = { name: 'host', label: 'Host', attr: { scope: 'resource', key: 'host.name' }, metricName: null, default: null };
const project = (name = 'project'): DashboardVariable => ({ kind: 'project', name, label: 'Project', default: null });

describe('validateVariables', () => {
  it('accepts a project variable without an attribute key', () => {
    expect(validateVariables([project(), host])).toEqual([null, null]);
  });

  it('allows only one project variable', () => {
    expect(validateVariables([project('a'), project('b')])).toEqual([null, 'A dashboard has only one project variable.']);
  });

  it('still asks an attribute variable for its key', () => {
    expect(validateVariables([{ ...host, attr: { scope: 'resource', key: ' ' } }])).toEqual(['Pick an attribute key.']);
  });
});
