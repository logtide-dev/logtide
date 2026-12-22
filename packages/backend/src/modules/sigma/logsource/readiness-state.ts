/**
 * "Can it match", from what was seen of each service of one project. Pure.
 */

import type { SigmaReadinessState } from '@logtide/shared';
import { matchesLogsource, viewOf, type LogsourceContext, type LogsourceResolver } from './resolver.js';
import { requiredBranches } from './requirements.js';

/** `unknown`: a service the rule may apply to has not been read yet, or could not be. */
export type ReadinessState = SigmaReadinessState;

/** What the recent logs of one service showed. */
export interface ServiceFacts {
  service: string;
  /** Metadata keys, nested ones dotted. */
  keys: string[];
  /** Values of metadata.product and metadata.category. */
  products: string[];
  categories: string[];
}

export interface ReadinessRule {
  supported: boolean;
  logsource: Record<string, unknown> | undefined;
  detection: Record<string, unknown>;
}

/** Fields every stored log has. */
const RECORD_FIELDS = ['service', 'level', 'message', 'time', 'id'];

/** A log shaped like the ones of a service: every field it was seen with. */
function shapeOf(facts: ServiceFacts): Record<string, any> {
  const flat: Record<string, any> = {};
  for (const field of RECORD_FIELDS) flat[field] = true;
  for (const key of facts.keys) {
    // Both the literal key and the path through nested objects must resolve.
    for (const path of [key, `metadata.${key}`]) {
      flat[path] = true;
      const parts = path.split('.');
      for (let i = 1; i < parts.length; i++) flat[parts.slice(0, i).join('.')] ??= true;
    }
  }
  return flat;
}

/** The nested object the keys describe, for wrappers and paths. */
function nest(flat: Record<string, any>): Record<string, any> {
  const tree: Record<string, any> = {};
  for (const path of Object.keys(flat).sort()) {
    const parts = path.split('.');
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      if (typeof node[part] !== 'object') node[part] = {};
      node = node[part];
    }
    node[parts[parts.length - 1]] ??= true;
  }
  return { ...flat, ...tree };
}

export interface PreparedService {
  facts: ServiceFacts;
  context: LogsourceContext | undefined;
  has: (field: string) => boolean;
}

export function prepareService(facts: ServiceFacts, resolver: LogsourceResolver): PreparedService {
  const context = resolver(facts.service)?.full;
  const shape = nest(shapeOf(facts));
  const view = context ? viewOf(context, shape) : shape;
  return {
    facts,
    context,
    has: (field) => {
      if (Object.prototype.hasOwnProperty.call(view, field)) return true;
      let node: any = view;
      for (const part of field.split('.')) {
        if (!node || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, part)) return false;
        node = node[part];
      }
      return true;
    },
  };
}

function logsourceApplies(logsource: Record<string, unknown> | undefined, { facts, context }: PreparedService): boolean {
  for (const product of [undefined, ...facts.products]) {
    for (const category of [undefined, ...facts.categories]) {
      const log = { service: facts.service, metadata: { product, category } };
      if (matchesLogsource(logsource, log, context?.mappings)) return true;
    }
  }
  return false;
}

/** What is not known of the services of a project. */
export interface Gaps {
  /** Services whose logs were never read. */
  unread: { service: string; context: LogsourceContext | undefined }[];
  /** Services may exist that were not even listed. */
  unlisted: boolean;
}

const NO_GAPS: Gaps = { unread: [], unlisted: false };

/** Whether an unread service could send what the rule reads: what its logs say of themselves is not known. */
function mayApply(logsource: Record<string, unknown> | undefined, gaps: Gaps): boolean {
  return (
    gaps.unlisted ||
    gaps.unread.some(({ service, context }) =>
      matchesLogsource(logsource, { service, metadata: { product: 'unknown', category: 'unknown' } }, context?.mappings)
    )
  );
}

export function evaluatePrepared(
  rule: ReadinessRule,
  services: PreparedService[],
  branches: () => string[][] = () => requiredBranches(rule.detection),
  gaps: Gaps = NO_GAPS
): { state: ReadinessState; missing: string[] } {
  if (!rule.supported) return { state: 'not_supported', missing: [] };
  let missing: string[] | null = null;
  for (const service of services) {
    if (!logsourceApplies(rule.logsource, service)) continue;
    for (const branch of branches()) {
      const absent = branch.filter((field) => !service.has(field));
      if (absent.length === 0) return { state: 'can_match', missing: [] };
      if (!missing || absent.length < missing.length) missing = absent;
    }
  }
  if (missing) return { state: 'missing_fields', missing: missing.sort() };
  return { state: mayApply(rule.logsource, gaps) ? 'unknown' : 'no_logs', missing: [] };
}

export function evaluateRule(rule: ReadinessRule, facts: ServiceFacts[], resolver: LogsourceResolver) {
  return evaluatePrepared(rule, facts.map((f) => prepareService(f, resolver)));
}
