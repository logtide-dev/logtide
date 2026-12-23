import { describe, it, expect, vi } from 'vitest';

const mode = vi.hoisted(() => ({ value: 'standard' }));
vi.mock('../../../modules/settings/service.js', () => ({
  settingsService: { getAuthMode: async () => mode.value },
}));

const { takeStreamSlot, MAX_STREAMS_PER_READER } = await import('../../../modules/streaming/stream-slots.js');

describe('live streams of one reader', () => {
  it('has a most, gives places back once, and counts each reader alone', async () => {
    const taken = [];
    for (let i = 0; i < MAX_STREAMS_PER_READER; i++) taken.push(await takeStreamSlot('anna'));
    expect(taken.every(Boolean)).toBe(true);
    expect(await takeStreamSlot('anna')).toBeNull();
    expect(await takeStreamSlot('bruno')).not.toBeNull();

    taken[0]!();
    taken[0]!();
    expect(await takeStreamSlot('anna')).not.toBeNull();
    expect(await takeStreamSlot('anna')).toBeNull();
  });

  it('counts nothing without accounts', async () => {
    mode.value = 'none';
    for (let i = 0; i < MAX_STREAMS_PER_READER + 5; i++) expect(await takeStreamSlot('default')).not.toBeNull();
  });
});
