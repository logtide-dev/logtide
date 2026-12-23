import { describe, it, expect } from 'vitest';
import incidents from './siem/incidents/IncidentsTable.svelte?raw';
import alerts from './alerts/AlertRulesTable.svelte?raw';
import monitors from './monitoring/MonitorList.svelte?raw';
import channels from './notification-channels/ChannelsList.svelte?raw';

// A list is never wider than its card: one column takes the room that is left,
// and others say how soon they leave when there is none.
describe('columns of the main lists', () => {
  it.each([
    ['incidents', incidents],
    ['alerts', alerts],
    ['monitors', monitors],
    ['destinations', channels],
  ])('%s has one main column and columns that can leave', (_name, source) => {
    expect(source.match(/main: true/g)).toHaveLength(1);
    expect(source).toMatch(/priority: \d/);
  });
});
