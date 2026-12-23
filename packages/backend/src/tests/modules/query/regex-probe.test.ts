import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { reservoir } from '../../../database/reservoir.js';
import { createSavedSearchChecked } from '../../../modules/saved-searches/commands.js';
import { createAlertRuleChecked, updateAlertRuleChecked } from '../../../modules/alerts/rule-commands.js';
import { createTestContext } from '../../helpers/index.js';

// The storage server is asked about a regex before a query is stored.

const REFUSAL = 'This regex is too expensive for ClickHouse';
const Q = 'level:error ~("boom [0-9]+")';

describe('a stored query with a regex the server refuses', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>;

  beforeEach(async () => {
    ctx = await createTestContext();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const search = (q: string) =>
    createSavedSearchChecked({
      organizationId: ctx.organization.id,
      userId: ctx.user.id,
      name: `s ${Math.random()}`,
      visibility: 'private',
      state: { q, projectIds: [ctx.project.id] } as never,
    });

  const rule = (query: string) =>
    createAlertRuleChecked({
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: `r ${Math.random()}`,
      enabled: true,
      level: ['error'],
      threshold: 1,
      timeWindow: 5,
      channelIds: [],
      query,
    } as never);

  it('is not saved, with the message of the server check', async () => {
    vi.spyOn(reservoir, 'regexProblem').mockResolvedValue(REFUSAL);
    await expect(search(Q)).rejects.toMatchObject({ message: REFUSAL, position: 12 });
    await expect(rule(Q)).rejects.toMatchObject({ name: 'AlertRuleInputError', message: REFUSAL, position: 12 });
  });

  it('is saved as before when the server cannot be asked', async () => {
    vi.spyOn(reservoir, 'regexProblem').mockRejectedValue(new Error('unreachable'));
    await expect(search(Q)).resolves.toMatchObject({ state: { q: Q } });
    await expect(rule(Q)).resolves.toMatchObject({ query: Q });
  });

  it('asks nothing about a query without a regex, and leaves a stored rule editable', async () => {
    const asked = vi.spyOn(reservoir, 'regexProblem').mockResolvedValue(null);
    await search('level:error boom');
    expect(asked).not.toHaveBeenCalled();

    const stored = await rule(Q);
    asked.mockResolvedValue(REFUSAL);
    await expect(updateAlertRuleChecked(stored.id, ctx.organization.id, { enabled: false })).resolves.toMatchObject({
      enabled: false,
    });
    await expect(updateAlertRuleChecked(stored.id, ctx.organization.id, { query: Q })).rejects.toThrow(REFUSAL);
  });
});
