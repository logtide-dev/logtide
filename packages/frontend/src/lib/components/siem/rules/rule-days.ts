import { detectionsAPI } from '$lib/api/detections';

export interface RuleDay {
  from: Date;
  count: number;
}

const DAY_MS = 86_400_000;

/** How often a rule fired in each of the last days, the last one ending now. */
export function ruleDays(organizationId: string, ruleId: string, test: boolean, days = 7, now = Date.now()): Promise<RuleDay[]> {
  return Promise.all(
    Array.from({ length: days }, async (_, i) => {
      const from = new Date(now - (days - i) * DAY_MS);
      const { total } = await detectionsAPI.list({
        organizationId,
        ruleIds: [ruleId],
        test,
        from: from.toISOString(),
        to: new Date(from.getTime() + DAY_MS).toISOString(),
        limit: 1,
        offset: 0,
      });
      return { from, count: total };
    })
  );
}
