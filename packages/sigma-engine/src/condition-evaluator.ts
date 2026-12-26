import {
  SigmaFieldMatcher,
  ComparisonBudgetError,
  GRACE_WORK,
  newBudget,
  type Budget,
  type MatchIssues,
} from './field-matcher.js';
import {
  parseCondition,
  resolveSelectionName,
  selectionNames,
  selectionsMatching,
  type ConditionNode,
} from './condition-parser.js';
import { parseFieldKey } from './modifiers.js';

/**
 * SigmaConditionEvaluator - Evaluate a detection block against flattened log data.
 *
 * The condition language is in condition-parser.ts. A selection is a map (all
 * fields must match), a list of maps (any of them) or a list of keywords. A
 * list of conditions matches when any of them does.
 */

interface EvaluationContext {
  logData: Record<string, any>;
  detectionBlock: Record<string, any>;
  caseSensitive?: boolean;
  issues?: MatchIssues;
  /** Comparisons left to this rule on this log. */
  budget?: Budget;
  /** Each selection is evaluated once per log, however often the condition names it. */
  results?: Map<string, boolean>;
}

/** The selections each "of" pattern stands for, per detection block. */
const matchingNames = new WeakMap<object, Map<string, string[]>>();

function namesFor(pattern: string, block: Record<string, unknown>): string[] {
  let patterns = matchingNames.get(block);
  if (!patterns) matchingNames.set(block, (patterns = new Map()));
  let names = patterns.get(pattern);
  if (!names) patterns.set(pattern, (names = selectionsMatching(pattern, selectionNames(block))));
  return names;
}

export const UNCHECKED_FILTER_NOTE =
  'A "not" filter could not be checked in time on this log, so the detection was kept';

const parsed = new Map<string, ConditionNode>();

/**
 * "or" over things of which some may be impossible to evaluate: one that holds
 * answers it; otherwise the failure is told, never taken for "no".
 */
function anyOf<T>(items: T[], holds: (item: T) => boolean): boolean {
  let failed: ComparisonBudgetError | undefined;
  for (const item of items) {
    try {
      if (holds(item)) return true;
    } catch (error) {
      if (!(error instanceof ComparisonBudgetError)) throw error;
      failed = error;
    }
  }
  if (failed) throw failed;
  return false;
}

/** At least `count` of the items: stops as soon as that is settled either way. */
function atLeast<T>(items: T[], count: number, holds: (item: T) => boolean): boolean {
  let hits = 0;
  let misses = 0;
  let failed: ComparisonBudgetError | undefined;
  for (const item of items) {
    try {
      if (holds(item)) {
        if (++hits >= count) return true;
      } else if (++misses > items.length - count) {
        return false;
      }
    } catch (error) {
      if (!(error instanceof ComparisonBudgetError)) throw error;
      failed = error;
    }
  }
  if (failed) throw failed;
  return hits >= count;
}

function cachedCondition(condition: string): ConditionNode {
  let node = parsed.get(condition);
  if (!node) {
    node = parseCondition(condition);
    if (parsed.size >= 5000) parsed.clear();
    parsed.set(condition, node);
  }
  return node;
}

export class SigmaConditionEvaluator {
  /**
   * Evaluate a Sigma condition string. Throws SigmaConditionError when the
   * condition cannot be read.
   */
  static evaluate(condition: string, context: EvaluationContext): boolean {
    return this.evaluateNode(cachedCondition(condition), context);
  }

  private static evaluateNode(node: ConditionNode, context: EvaluationContext): boolean {
    switch (node.type) {
      case 'selection': {
        const block = context.detectionBlock;
        const name = Object.prototype.hasOwnProperty.call(block, node.name)
          ? node.name
          : resolveSelectionName(node.name, selectionNames(block));
        return name !== null && this.named(name, context);
      }
      case 'not':
        try {
          return !this.evaluateNode(node.node, context);
        } catch (error) {
          if (!(error instanceof ComparisonBudgetError)) throw error;
          // A filter that cannot be checked must not hide what it filters.
          context.budget!.unchecked = true;
          context.issues?.push(UNCHECKED_FILTER_NOTE);
          return true;
        }
      case 'and':
        return atLeast(node.nodes, node.nodes.length, (n) => this.evaluateNode(n, context));
      case 'or':
        return anyOf(node.nodes, (n) => this.evaluateNode(n, context));
      case 'of': {
        const matching = namesFor(node.pattern, context.detectionBlock);
        const needed = node.count ?? matching.length;
        if (matching.length === 0 || needed > matching.length) return false;
        return atLeast(matching, needed, (name) => this.named(name, context));
      }
    }
  }

  private static named(name: string, context: EvaluationContext): boolean {
    const results = (context.results ??= new Map());
    let result = results.get(name);
    if (result === undefined) {
      if (context.budget?.exhausted) context.budget.grace = GRACE_WORK;
      result = this.evaluateSelection(context.detectionBlock[name], context);
      results.set(name, result);
    }
    return result;
  }

  private static evaluateSelection(selection: unknown, context: EvaluationContext): boolean {
    const { logData, caseSensitive = false, issues } = context;
    const budget = (context.budget ??= newBudget());
    const map = (value: unknown) =>
      SigmaFieldMatcher.matchSelection(logData, value as Record<string, any>, caseSensitive, issues, budget);

    if (Array.isArray(selection)) {
      const isMap = (item: unknown) => typeof item === 'object' && item !== null;
      // The list itself when it is all keywords, so that it is read once per rule.
      const keywords = selection.some(isMap) ? selection.filter((item) => !isMap(item)) : selection;
      return anyOf([...selection.filter(isMap), ...(keywords.length > 0 ? [keywords] : [])], (item) =>
        item === keywords
          ? SigmaFieldMatcher.matchKeywords(logData, keywords, parseFieldKey(''), caseSensitive, issues, budget)
          : map(item)
      );
    }

    return typeof selection === 'object' && selection !== null && map(selection);
  }

  /**
   * Evaluate a detection block against log data
   */
  static evaluateDetection(
    detectionBlock: Record<string, any>,
    logData: Record<string, any>,
    caseSensitive: boolean = false,
    issues?: MatchIssues,
    budget: Budget = newBudget()
  ): boolean {
    const conditions: unknown[] = [].concat(detectionBlock.condition ?? []);
    const context: EvaluationContext = {
      logData,
      detectionBlock,
      caseSensitive,
      issues,
      budget,
      results: new Map(),
    };
    return anyOf(
      conditions,
      (condition) => typeof condition === 'string' && condition !== '' && this.evaluate(condition, context)
    );
  }
}
