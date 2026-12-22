/**
 * The SigmaHQ catalog: what the import dialog browses and imports. It reads the
 * release package this server holds (sources/sigmahq-releases.ts); without one,
 * on a server that cannot reach GitHub, the index shipped with LogTide still
 * lists the rules.
 */

import { SourceError } from './sources/errors.js';
import { sigmahqIndex } from './sources/sigmahq-index.js';
import { currentRelease, openPackage, releaseToBrowse } from './sources/sigmahq-releases.js';

const RULES_ROOT = 'rules';
const RAW_PREFIX = /^https:\/\/raw\.githubusercontent\.com\/SigmaHQ\/sigma\/[^/]+\//;
const MAX_RESULTS = 100;

export interface SigmaRuleFile {
  path: string;
  name: string;
  category: string; // e.g., "windows/process_creation", "linux/auditd"
  downloadUrl: string;
  sha: string;
}

export interface SigmaCategory {
  name: string;
  path: string;
  ruleCount: number;
  subcategories?: string[];
}

export interface SigmaRuleMetadata extends SigmaRuleFile {
  title?: string;
  level?: string;
  description?: string;
  tags?: string[];
}

export interface CategoryTreeNode {
  name: string;
  path: string;
  type: 'category';
  ruleCount: number;
  children?: CategoryTreeNode[];
}

interface Catalog {
  release: string;
  rules: (SigmaRuleMetadata & { yaml: string | null })[];
}

const describe = (path: string, release: string, sha: string): SigmaRuleFile => {
  const parts = path.split('/');
  const folder = parts.slice(0, -1).join('/');
  return {
    path,
    name: parts[parts.length - 1],
    category: folder.startsWith(`${RULES_ROOT}/`) ? folder.slice(RULES_ROOT.length + 1) : folder,
    downloadUrl: `https://raw.githubusercontent.com/SigmaHQ/sigma/${release}/${path}`,
    sha,
  };
};

const fileOnly = ({ path, name, category, downloadUrl, sha }: SigmaRuleFile): SigmaRuleFile => ({
  path, name, category, downloadUrl, sha,
});

export class SigmaHQClient {
  private last: Catalog | null = null;

  private async catalog(): Promise<Catalog> {
    try {
      const pack = await openPackage(await releaseToBrowse());
      if (this.last?.release !== pack.tag || this.last.rules[0]?.yaml === null) {
        this.last = {
          release: pack.tag,
          rules: pack.content.rules.map((rule) => ({
            ...describe(rule.path, pack.tag, rule.hash),
            title: rule.title,
            level: rule.level ?? undefined,
            description: rule.description ?? undefined,
            tags: rule.tags,
            yaml: rule.yaml,
          })),
        };
      }
      return this.last;
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      const { release, rules } = sigmahqIndex();
      return {
        release,
        rules: rules.map((rule) => ({
          ...describe(rule.path, release, ''),
          title: rule.title,
          level: rule.level ?? undefined,
          tags: rule.techniques.map((technique) => `attack.${technique.toLowerCase()}`),
          yaml: null,
        })),
      };
    }
  }

  /**
   * Every rule with its tags, from the package of this server or, without one,
   * from the index shipped with LogTide: then nothing can be imported.
   */
  async listAll(): Promise<{ release: string; importable: boolean; rules: { path: string; title: string; level: string | null; tags: string[] }[] }> {
    const { release, rules } = await this.catalog();
    return {
      release,
      importable: rules.length > 0 && rules[0].yaml !== null,
      rules: rules.map(({ path, title, level, tags }) => ({ path, title: title ?? path, level: level ?? null, tags: tags ?? [] })),
    };
  }

  /** The release the rules come from. */
  async getLatestCommit(): Promise<string> {
    return (await currentRelease()).tag;
  }

  /** The first level of folders, with how many rules each holds. */
  async getCategories(): Promise<SigmaCategory[]> {
    const { rules } = await this.catalog();
    const categories = new Map<string, SigmaCategory & { subcategories: string[] }>();
    for (const { path } of rules) {
      const [root, first, second, ...rest] = path.split('/');
      // The rules on emerging threats are a folder of their own, by year.
      const main = root === RULES_ROOT;
      const key = main ? `${root}/${first}` : root;
      let category = categories.get(key);
      if (!category) {
        category = { name: main ? first : root.replace(/^rules-/, ''), path: key, ruleCount: 0, subcategories: [] };
        categories.set(key, category);
      }
      category.ruleCount++;
      const inside = main ? (rest.length > 0 ? second : null) : first;
      if (inside && !category.subcategories.includes(inside)) category.subcategories.push(inside);
    }
    return [...categories.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async buildCategoryTree(): Promise<CategoryTreeNode[]> {
    const categories = await this.getCategories();
    return categories.map(({ name, path, ruleCount }) => ({ name, path, type: 'category', ruleCount, children: [] }));
  }

  private async inCategory(category: string): Promise<Catalog['rules']> {
    const { rules } = await this.catalog();
    const folder = category.startsWith(RULES_ROOT) ? category : `${RULES_ROOT}/${category}`;
    return rules.filter((rule) => rule.path === folder || rule.path.startsWith(`${folder}/`));
  }

  /** Every rule of a folder and of the folders in it. */
  async fetchRulesByCategory(category: string): Promise<SigmaRuleFile[]> {
    return (await this.inCategory(category)).map(fileOnly);
  }

  async fetchAllRules(): Promise<SigmaRuleFile[]> {
    return (await this.catalog()).rules.map(fileOnly);
  }

  async getRulesForCategory(category: string, includeMetadata: boolean = false): Promise<SigmaRuleMetadata[]> {
    const rules = await this.inCategory(category);
    return rules.map(({ yaml: _yaml, ...rule }) => (includeMetadata ? rule : fileOnly(rule)));
  }

  /** The text of a rule, by its path or by the download URL this client gave. */
  async fetchRule(path: string): Promise<string> {
    const relative = path.replace(RAW_PREFIX, '');
    // Asked first: with no package the reason is that, not a wrong path.
    const pack = await openPackage(await currentRelease());
    const rule = pack.byPath.get(relative);
    if (!rule) throw new Error('The rule is not in this SigmaHQ release');
    return rule.yaml;
  }

  /** Rules whose title, file name or tags hold every word. */
  async searchRules(query: string, categoryFilter?: string): Promise<SigmaRuleMetadata[]> {
    const rules = categoryFilter ? await this.inCategory(categoryFilter) : (await this.catalog()).rules;
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found: SigmaRuleMetadata[] = [];
    for (const { yaml: _yaml, ...rule } of rules) {
      const text = `${rule.title} ${rule.name} ${(rule.tags ?? []).join(' ')}`.toLowerCase();
      if (words.every((word) => text.includes(word))) found.push(rule);
      if (found.length >= MAX_RESULTS) break;
    }
    return found;
  }
}

// Export singleton instance
export const sigmahqClient = new SigmaHQClient();
