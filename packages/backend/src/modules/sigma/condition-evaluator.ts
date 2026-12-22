import { SigmaFieldMatcher, type MatchIssues } from './field-matcher.js';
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
        return name !== null && this.evaluateSelection(block[name], context);
      }
      case 'not':
        return !this.evaluateNode(node.node, context);
      case 'and':
        return node.nodes.every((n) => this.evaluateNode(n, context));
      case 'or':
        return node.nodes.some((n) => this.evaluateNode(n, context));
      case 'of': {
        const matching = selectionsMatching(node.pattern, selectionNames(context.detectionBlock));
        if (matching.length === 0) return false;
        const hits = matching.filter((n) => this.evaluateSelection(context.detectionBlock[n], context)).length;
        return hits >= (node.count ?? matching.length);
      }
    }
  }

  private static evaluateSelection(selection: unknown, context: EvaluationContext): boolean {
    const { logData, caseSensitive = false, issues } = context;
    const map = (value: unknown) =>
      SigmaFieldMatcher.matchSelection(logData, value as Record<string, any>, caseSensitive, issues);

    if (Array.isArray(selection)) {
      const isMap = (item: unknown) => typeof item === 'object' && item !== null;
      if (selection.filter(isMap).some(map)) return true;
      const keywords = selection.filter((item) => !isMap(item));
      return (
        keywords.length > 0 &&
        SigmaFieldMatcher.matchKeywords(logData, keywords, parseFieldKey(''), caseSensitive, issues)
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
    issues?: MatchIssues
  ): boolean {
    const conditions: unknown[] = [].concat(detectionBlock.condition ?? []);
    const context = { logData, detectionBlock, caseSensitive, issues };
    return conditions.some(
      (condition) => typeof condition === 'string' && condition !== '' && this.evaluate(condition, context)
    );
  }
}
