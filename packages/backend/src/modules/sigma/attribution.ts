/**
 * Who wrote a stored rule, where it comes from and under which licence. The
 * Detection Rule License of SigmaHQ asks that the author stays visible.
 */

export interface RuleAttribution {
  author: string | null;
  sourceUrl: string | null;
  license: { name: string; url: string | null } | null;
}

export interface AttributedRuleRow {
  author?: string | null;
  sigmahq_path?: string | null;
  sigmahq_commit?: string | null;
  raw_yaml?: string | null;
}

const DRL = {
  name: 'Detection Rule License 1.1',
  url: 'https://github.com/SigmaHQ/Detection-Rule-License',
};

/** A top level scalar of the rule text, without its quotes. */
function yamlValue(text: string | null | undefined, key: 'author' | 'license'): string | null {
  const found = text?.match(new RegExp(`^${key}:[ \\t]*(.+)$`, 'm'))?.[1].trim();
  return found ? found.replace(/^(['"])(.*)\1$/, '$2').slice(0, 500) : null;
}

export function ruleAttribution(row: AttributedRuleRow): RuleAttribution {
  const fromSigmaHQ = !!row.sigmahq_path;
  const stated = yamlValue(row.raw_yaml, 'license');
  return {
    author: row.author || yamlValue(row.raw_yaml, 'author'),
    sourceUrl: row.sigmahq_path
      ? `https://github.com/SigmaHQ/sigma/blob/${encodeURIComponent(row.sigmahq_commit || 'master')}/${row.sigmahq_path
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`
      : null,
    license: fromSigmaHQ ? DRL : stated ? { name: stated, url: null } : null,
  };
}
