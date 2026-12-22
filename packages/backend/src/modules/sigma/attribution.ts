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
function yamlValue(text: string | null | undefined, key: 'author' | 'license' | 'source'): string | null {
  const found = text?.match(new RegExp(`^${key}:[ \\t]*(.+)$`, 'm'))?.[1].trim();
  return found ? found.replace(/^(['"])(.*)\1$/, '$2').slice(0, 500) : null;
}

/** Only links into the SigmaHQ repository are taken from a rule's text. */
const SIGMAHQ_FILE = /^https:\/\/github\.com\/SigmaHQ\/sigma\/blob\/\S+$/;

function sigmahqUrl(path: string, commit: string | null | undefined): string {
  const file = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/SigmaHQ/sigma/blob/${encodeURIComponent(commit || 'master')}/${file}`;
}

export function ruleAttribution(row: AttributedRuleRow): RuleAttribution {
  const fromSigmaHQ = !!row.sigmahq_path;
  const stated = yamlValue(row.raw_yaml, 'license');
  // A custom copy of a SigmaHQ rule says where it comes from in its own text.
  const written = yamlValue(row.raw_yaml, 'source');
  return {
    author: row.author || yamlValue(row.raw_yaml, 'author'),
    sourceUrl: row.sigmahq_path
      ? sigmahqUrl(row.sigmahq_path, row.sigmahq_commit)
      : written && SIGMAHQ_FILE.test(written)
        ? written
        : null,
    license: fromSigmaHQ || stated === DRL.name ? DRL : stated ? { name: stated, url: null } : null,
  };
}

/**
 * The text of a copy of a rule, with the source link and the licence of the
 * original written into it: the copy is no longer tied to the SigmaHQ file,
 * and the licence asks that both stay with it.
 */
export function keepAttribution(text: string, original: AttributedRuleRow): string {
  const { sourceUrl, license } = ruleAttribution(original);
  const lines: string[] = [];
  if (sourceUrl && !yamlValue(text, 'source')) lines.push(`source: ${sourceUrl}`);
  if (license && !yamlValue(text, 'license')) lines.push(`license: ${license.name}`);
  return lines.length > 0 ? `${lines.join('\n')}\n${text}` : text;
}
