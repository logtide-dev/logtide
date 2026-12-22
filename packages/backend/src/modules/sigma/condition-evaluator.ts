import { SigmaFieldMatcher, newBudget, type Budget, type MatchIssues } from './field-matcher.js';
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

const parsed = new Map<string, ConditionNode>();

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
        return !this.evaluateNode(node.node, context);
      case 'and':
        return node.nodes.every((n) => this.evaluateNode(n, context));
      case 'or':
        return node.nodes.some((n) => this.evaluateNode(n, context));
      case 'of': {
        const matching = namesFor(node.pattern, context.detectionBlock);
        if (matching.length === 0) return false;
        let missing = matching.length - (node.count ?? matching.length);
        if (missing < 0) return false;
        for (const name of matching) {
          if (!this.named(name, context) && missing-- === 0) return false;
        }
        return true;
      }
    }
  }

  private static named(name: string, context: EvaluationContext): boolean {
    const results = (context.results ??= new Map());
    let result = results.get(name);
    if (result === undefined) {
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
      if (selection.filter(isMap).some(map)) return true;
      const keywords = selection.filter((item) => !isMap(item));
      return (
        keywords.length > 0 &&
        SigmaFieldMatcher.matchKeywords(logData, keywords, parseFieldKey(''), caseSensitive, issues, budget)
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
    return conditions.some(
      (condition) => typeof condition === 'string' && condition !== '' && this.evaluate(condition, context)
    );
  }
}
