import { sigmaAPI } from '$lib/api/sigma';
import { obstacleOf, type Obstacle, type Obstacles } from './report-model';

const PAGE = 100;
const AT_ONCE = 5;
/** A library of rules nobody has logs for can be huge: past this the check is given up and the report says so. */
const MAX_PAGES = 30;

/** The rules in production or test that would find nothing. Null when it cannot be told. */
export async function loadObstacles(organizationId: string, projectId?: string): Promise<Obstacles> {
  const ask = (page: number) =>
    sigmaAPI.listRules({
      organizationId,
      projectId,
      state: ['production', 'test'],
      readiness: ['missing_fields', 'no_logs', 'not_supported'],
      page,
      pageSize: PAGE,
    });
  try {
    const found = new Map<string, Obstacle>();
    const add = (result: Awaited<ReturnType<typeof ask>>) => {
      for (const rule of result.rules) {
        const obstacle = obstacleOf(rule);
        if (obstacle) found.set(rule.id, obstacle);
      }
    };
    const first = await ask(1);
    add(first);
    const pages = Math.ceil(first.total / PAGE);
    if (pages > MAX_PAGES) return null;
    for (let from = 2; from <= pages; from += AT_ONCE) {
      const batch = Array.from({ length: Math.min(AT_ONCE, pages - from + 1) }, (_, i) => ask(from + i));
      (await Promise.all(batch)).forEach(add);
    }
    return found;
  } catch {
    return null;
  }
}
