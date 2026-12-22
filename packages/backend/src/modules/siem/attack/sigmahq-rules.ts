/** The SigmaHQ rules that name an ATT&CK technique, and which of them an organization has. */
import type { SigmaHQTechniqueRules } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { sigmahqClient } from '../../sigma/github-client.js';
import { techniquesOf } from '../../sigma/sources/sigmahq-index.js';
import { techniqueFilter } from './read.js';

/** Null when the catalog holds nothing at all: that is not "no rule covers this". */
export async function sigmahqRulesFor(organizationId: string, technique: string): Promise<SigmaHQTechniqueRules | null> {
  // The technique, its sub-techniques and their old identifiers.
  const wanted = new Set(techniqueFilter(technique.toUpperCase()));
  const catalog = await sigmahqClient.listAll();
  if (catalog.rules.length === 0) return null;
  const found = catalog.rules.filter((rule) => techniquesOf(rule.tags).some((id) => wanted.has(id)));
  const imported = found.length
    ? await db
        .selectFrom('sigma_rules')
        .select('sigmahq_path')
        .where('organization_id', '=', organizationId)
        .where('sigmahq_path', 'in', found.map((rule) => rule.path))
        .execute()
    : [];
  const have = new Set(imported.map((row) => row.sigmahq_path));
  return {
    release: catalog.release,
    importable: catalog.importable,
    rules: found
      .map(({ path, title, level }) => ({ path, title, level, imported: have.has(path) }))
      .sort((a, b) => a.title.localeCompare(b.title)),
  };
}
