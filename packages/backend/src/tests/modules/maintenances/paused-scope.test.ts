import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import { buildPausedScope } from '../../../modules/maintenances/service.js';

describe('buildPausedScope', () => {
  it('pauses the whole project when the maintenance has no affected components', () => {
    const scope = buildPausedScope([{ projectId: 'p1', monitorId: null }]);
    expect([...scope.projectIds]).toEqual(['p1']);
    expect(scope.monitorIds.size).toBe(0);
  });

  it('pauses only the selected monitors when components are selected', () => {
    const scope = buildPausedScope([
      { projectId: 'p1', monitorId: 'm1' },
      { projectId: 'p1', monitorId: 'm2' },
    ]);
    expect(scope.projectIds.size).toBe(0);
    expect([...scope.monitorIds].sort()).toEqual(['m1', 'm2']);
  });

  it('combines a project-wide and a component maintenance', () => {
    const scope = buildPausedScope([
      { projectId: 'p1', monitorId: 'm1' },
      { projectId: 'p2', monitorId: null },
    ]);
    expect(scope.projectIds.has('p2')).toBe(true);
    expect(scope.monitorIds.has('m1')).toBe(true);
  });

  it('is empty without running maintenances', () => {
    const scope = buildPausedScope([]);
    expect(scope.projectIds.size + scope.monitorIds.size).toBe(0);
  });
});
