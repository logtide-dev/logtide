/** The filtered rules as CSV, with author and source as the rule pages show them. */

import { db } from '../../database/connection.js';
import { ruleAttribution } from './attribution.js';
import { MAX_BULK_RULES, ruleManagementService, type SigmaRuleListOptions } from './rule-management-service.js';
import { csvCell } from './sync-results.js';

const PAGE = 100;

const HEADER = [
  'title', 'severity', 'state', 'enabled', 'can_match', 'ignores_count', 'missing_fields', 'source', 'tactics', 'tags',
  'hits_7d', 'last_fired', 'quiet_until', 'author', 'source_url', 'licence',
];

export async function rulesCsv(query: SigmaRuleListOptions): Promise<string> {
  const lines = [HEADER.join(',')];
  for (let offset = 0; offset < MAX_BULK_RULES; offset += PAGE) {
    // The list is read in pages, so that no step holds every rule with its text.
    const { rules } = await ruleManagementService.list({ ...query, page: 1, pageSize: PAGE, offset });
    if (rules.length === 0) break;
    const sources = await db
      .selectFrom('sigma_rules')
      .select(['id', 'author', 'sigmahq_path', 'sigmahq_commit', 'raw_yaml'])
      .where('organization_id', '=', query.organizationId)
      .where('id', 'in', rules.map((r) => r.id))
      .execute();
    const byId = new Map(sources.map((r) => [r.id, ruleAttribution(r)]));
    for (const rule of rules) {
      const from = byId.get(rule.id);
      lines.push(
        [
          rule.title,
          rule.level,
          rule.state,
          rule.enabled ? 'yes' : 'no',
          rule.supported || rule.ignoresCount ? (rule.readiness?.state ?? '') : 'not_supported',
          rule.ignoresCount ? 'yes' : 'no',
          rule.readiness?.missing.join(' '),
          rule.source,
          rule.mitreTactics?.join(' '),
          rule.tags?.join(' '),
          String(rule.hits7d),
          rule.lastFiredAt,
          rule.quietUntil,
          from?.author,
          from?.sourceUrl,
          from?.license?.name,
        ]
          .map(csvCell)
          .join(',')
      );
    }
    if (rules.length < PAGE) break;
  }
  return lines.join('\r\n') + '\r\n';
}
