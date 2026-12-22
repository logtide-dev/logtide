/**
 * What is worth doing next for the coverage, from facts the API gives. Pure.
 * The effect of a step is the number of techniques not covered yet that its
 * rules name: never a promise that they will be covered.
 */

import { ATTACK_TECHNIQUES, canonicalTechniqueId, techniqueIdsFromTags } from '@logtide/shared';
import type { CoverageResponse, CoverageRuleInfo, DetectionPackWithStatus, TechniqueCoverage } from '@logtide/shared';
import type { LogsourceTarget, MappingSuggestion } from '$lib/api/sigma-tuning';
import { describeLogsource } from '../shared/plain-logsource';

export interface SigmaHQFolder {
  folder: string;
  /** In words, after "rules for". */
  what: string;
}

export interface CatalogRule {
  path: string;
  title?: string;
  level?: string;
  tags?: string[];
}

export interface StepFacts {
  packs: DetectionPackWithStatus[];
  /** What each rule that waits for logs reads. */
  logsources: Map<string, LogsourceTarget>;
  /** Kinds of logs seen in the last days: rules that read them found them there. */
  arriving: LogsourceTarget[];
  suggestions: MappingSuggestion[];
  /** Rules SigmaHQ has for the logs that arrive. */
  sigmahq: Array<SigmaHQFolder & { rules: CatalogRule[] }>;
}

/** A rule to choose in the dialog of a step. */
export interface StepRule {
  /** Its id, or its path in SigmaHQ. */
  key: string;
  title: string;
  level: string | null;
}

interface Base {
  id: string;
  title: string;
  text: string;
  action: string;
  /** Techniques of the matrix not covered yet that it reaches. */
  techniques: string[];
}

export type CoverageStep = Base &
  (
    | { kind: 'promote'; ruleIds: string[] }
    | { kind: 'turn_on'; rules: StepRule[] }
    | { kind: 'pack'; pack: DetectionPackWithStatus }
    | { kind: 'sigmahq'; rules: StepRule[] }
    | { kind: 'source'; suggestion: MappingSuggestion }
    | { kind: 'send'; href: string }
  );

/** With the same effect, the least work first. */
const ORDER: CoverageStep['kind'][] = ['promote', 'turn_on', 'source', 'pack', 'sigmahq', 'send'];
const PER_TECHNIQUE = 2;
const LEVELS = ['critical', 'high', 'medium', 'low', 'informational'];

const FOLDERS: Array<SigmaHQFolder & { target: LogsourceTarget }> = [
  { target: { category: 'webserver' }, folder: 'rules/web/webserver_generic', what: 'web servers' },
  { target: { service: 'nginx' }, folder: 'rules/web/product/nginx', what: 'nginx' },
  { target: { service: 'apache' }, folder: 'rules/web/product/apache', what: 'Apache' },
  { target: { category: 'proxy' }, folder: 'rules/web/proxy_generic', what: 'proxies' },
  { target: { category: 'dns' }, folder: 'rules/network/dns', what: 'DNS' },
  { target: { category: 'database' }, folder: 'rules/category/database', what: 'databases' },
  { target: { category: 'antivirus' }, folder: 'rules/category/antivirus', what: 'antivirus software' },
  { target: { product: 'linux', service: 'sshd' }, folder: 'rules/linux/builtin/sshd', what: 'SSH servers' },
  { target: { product: 'linux', service: 'auditd' }, folder: 'rules/linux/auditd', what: 'Linux audit' },
  { target: { product: 'linux', category: 'process_creation' }, folder: 'rules/linux/process_creation', what: 'programs started on Linux' },
  { target: { product: 'macos', category: 'process_creation' }, folder: 'rules/macos/process_creation', what: 'programs started on macOS' },
  { target: { product: 'windows', category: 'process_creation' }, folder: 'rules/windows/process_creation', what: 'programs started on Windows' },
  { target: { product: 'aws', service: 'cloudtrail' }, folder: 'rules/cloud/aws/cloudtrail', what: 'AWS CloudTrail' },
];

const PARTS = ['product', 'category', 'service'] as const;
const part = (value: unknown) => (typeof value === 'string' && value.toLowerCase() !== 'any' ? value.toLowerCase() : '');

/** Whether a rule that reads `wanted` finds its logs in a source known as `source`. */
export const fits = (wanted: LogsourceTarget, source: LogsourceTarget): boolean =>
  PARTS.every((p) => !part(wanted[p]) || part(wanted[p]) === part(source[p]));

export const arrivingFolders = (arriving: LogsourceTarget[]): SigmaHQFolder[] =>
  FOLDERS.filter((f) => arriving.some((source) => fits(f.target, source))).map(({ folder, what }) => ({ folder, what }));

const n = (value: number) => value.toLocaleString('en-US');
const rules = (value: number) => `${n(value)} ${value === 1 ? 'rule' : 'rules'}`;

/** Techniques no rule names at all: the only ones where a SigmaHQ rule is surely new. */
export const gaps = (techniques: TechniqueCoverage[]): TechniqueCoverage[] =>
  techniques.filter((t) => t.state === 'not_covered' && t.ruleCount === 0);

/** The rows of the matrix that these identifiers belong to, among `rows`. */
function rowsNamed(ids: string[], rows: Map<string, TechniqueCoverage>): string[] {
  const found = new Set<string>();
  for (const raw of ids) {
    const id = canonicalTechniqueId(raw);
    if (!id) continue;
    const row = rows.get(ATTACK_TECHNIQUES.get(id)?.parentId ?? id);
    // A sub-technique that is covered already gains nothing.
    if (row && !row.subtechniques.some((s) => s.id === id && s.state === 'covered')) found.add(row.id);
  }
  return [...found];
}

const byId = (techniques: TechniqueCoverage[]) => new Map(techniques.map((t) => [t.id, t]));

export function coverageSteps(coverage: CoverageResponse, facts: StepFacts): CoverageStep[] {
  const open = coverage.techniques.filter((t) => t.state !== 'covered');
  const openRows = byId(open);
  /** The rules that name one of `among`, and the techniques they name there. */
  const reach = (wanted: (r: CoverageRuleInfo) => boolean, among = open) => {
    const ids = new Set(coverage.rules.filter((r) => r.supported && wanted(r)).map((r) => r.id));
    const techniques = among.filter((t) => t.ruleIds.some((id) => ids.has(id)));
    const named = new Set(techniques.flatMap((t) => t.ruleIds));
    return { techniques: techniques.map((t) => t.id), rules: coverage.rules.filter((r) => ids.has(r.id) && named.has(r.id)) };
  };
  const steps: CoverageStep[] = [];

  const tested = reach((r) => r.state === 'test' && r.readiness === 'can_match' && !r.muted);
  if (tested.rules.length) {
    const one = tested.rules.length === 1;
    steps.push({
      id: 'promote',
      kind: 'promote',
      title: `Move ${rules(tested.rules.length)} from test to production`,
      text: `${one ? 'It' : 'They'} can match your logs. In test ${one ? 'it opens' : 'they open'} no incident and ${one ? 'notifies' : 'notify'} nobody.`,
      action: 'Review and move',
      techniques: tested.techniques,
      ruleIds: tested.rules.map((r) => r.id),
    });
  }

  const inPacks = new Set<string>();
  for (const pack of facts.packs) {
    // Coverage counts only the rules of security packs.
    if (pack.enabled || pack.category !== 'security') continue;
    const useful = pack.rules.filter((r) => [{}, ...facts.arriving].some((source) => fits(r.logsource, source)));
    const helping = useful.filter((r) => rowsNamed(techniqueIdsFromTags(r.tags), openRows).length > 0);
    if (helping.length === 0) continue;
    const techniques = rowsNamed(helping.flatMap((r) => techniqueIdsFromTags(r.tags)), openRows);
    techniques.forEach((id) => inPacks.add(id));
    steps.push({
      id: `pack:${pack.id}`,
      kind: 'pack',
      title: `Switch on the ${/\bpack$/i.test(pack.name) ? pack.name : `${pack.name} pack`}`,
      text: `${helping.length === pack.rules.length ? `Its ${rules(helping.length)}` : `${n(helping.length)} of its ${rules(pack.rules.length)}`} ${helping.length === 1 ? 'looks' : 'look'} for these techniques in the logs you send.`,
      action: 'Review and switch on',
      techniques,
      pack,
    });
  }

  const off = reach(
    (r) => r.state === 'off' && r.readiness === 'can_match',
    open.filter((t) => t.state === 'available' && !inPacks.has(t.id)),
  );
  if (off.rules.length) {
    steps.push({
      id: 'turn_on',
      kind: 'turn_on',
      title: `Switch on ${rules(off.rules.length)} you already have`,
      text: `${off.rules.length === 1 ? 'It is off, but it' : 'They are off, but they'} can match your logs. Start in test, where nobody is notified.`,
      action: 'Choose rules',
      techniques: off.techniques,
      rules: off.rules.map((r) => ({ key: r.id, title: r.title, level: r.level })),
    });
  }

  const waiting = coverage.rules.filter(
    (r) => r.readiness === 'no_logs' && (r.state === 'production' || r.state === 'test') && facts.logsources.has(r.id),
  );
  const served = new Set<string>();
  for (const suggestion of facts.suggestions) {
    const woken = new Set(
      waiting.filter((r) => suggestion.targets.some((t) => fits(facts.logsources.get(r.id)!, t))).map((r) => r.id),
    );
    const found = reach((r) => woken.has(r.id));
    if (found.rules.length === 0) continue;
    woken.forEach((id) => served.add(id));
    steps.push({
      id: `source:${suggestion.service}`,
      kind: 'source',
      title: `Confirm what ${suggestion.service} sends`,
      text: `It looks like ${suggestion.targets.map(describeLogsource).join(' and ')}. ${n(found.rules.length)} of your rules ${found.rules.length === 1 ? 'waits' : 'wait'} for that.`,
      action: 'Review and confirm',
      techniques: found.techniques,
      suggestion,
    });
  }

  const kinds = new Map<string, Set<string>>();
  for (const r of waiting) {
    if (served.has(r.id)) continue;
    const kind = describeLogsource(facts.logsources.get(r.id)!);
    kinds.set(kind, (kinds.get(kind) ?? new Set()).add(r.id));
  }
  for (const [kind, ids] of kinds) {
    const found = reach((r) => ids.has(r.id));
    if (found.rules.length === 0) continue;
    steps.push({
      id: `send:${kind}`,
      kind: 'send',
      title: `Send a new kind of log: ${kind}`,
      text: `${n(found.rules.length)} of your rules ${found.rules.length === 1 ? 'waits' : 'wait'} for it, and no service sends it yet.`,
      action: 'See the rules',
      techniques: found.techniques,
      href: '/dashboard/security/rules?readiness=no_logs&state=production,test',
    });
  }

  const gapRows = byId(gaps(coverage.techniques));
  for (const { folder, what, rules: catalog } of facts.sigmahq) {
    const level = (r: CatalogRule) => (LEVELS.indexOf(r.level ?? '') + LEVELS.length + 1) % (LEVELS.length + 1);
    const taken = new Map<string, number>();
    const chosen: StepRule[] = [];
    for (const r of [...catalog].sort((a, b) => level(a) - level(b))) {
      const wanted = rowsNamed(techniqueIdsFromTags(r.tags), gapRows).filter((id) => (taken.get(id) ?? 0) < PER_TECHNIQUE);
      if (wanted.length === 0) continue;
      wanted.forEach((id) => taken.set(id, (taken.get(id) ?? 0) + 1));
      chosen.push({ key: r.path, title: r.title ?? r.path, level: r.level ?? null });
    }
    if (chosen.length === 0) continue;
    steps.push({
      id: `sigmahq:${folder}`,
      kind: 'sigmahq',
      title: `Add ${n(chosen.length)} SigmaHQ ${chosen.length === 1 ? 'rule' : 'rules'} for ${what}`,
      text: 'Public rules for logs you already send. They start in test, where nobody is notified.',
      action: 'Choose rules',
      techniques: [...taken.keys()],
      rules: chosen,
    });
  }

  return steps.sort(
    (a, b) => b.techniques.length - a.techniques.length || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.id.localeCompare(b.id),
  );
}

/** Techniques a step reaches with logs that arrive already. */
export const readyTechniques = (steps: CoverageStep[]): Set<string> =>
  new Set(steps.filter((s) => s.kind !== 'send' && s.kind !== 'source').flatMap((s) => s.techniques));
