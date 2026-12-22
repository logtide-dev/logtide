// Public surface of the log query grammar (spec 6.3).
export * from './types.js';
export { tokenizeWords, metadataValueText } from './tokenize.js';
export { isValidFieldKey, resolveFieldKey } from './keys.js';
export { parseLogQuery, legacySubstringQuery, type ParseLogQueryOptions } from './parser.js';
export { parseDurationMs, splitNumberUnit, DURATION_UNITS } from './duration.js';
export { matchesLogSearch, logQueryRegexes, regexSubject, REGEX_NUMBER_RANGE, type LogRegexCondition } from './matcher.js';
export {
  parseLogRegex,
  LOG_REGEX_LIMITS,
  type LogRegex,
  type ParseLogRegexResult,
  type RegexClassItem,
  type RegexNode,
} from './regex.js';
export { describeLogQuery } from './describe.js';
export { addFieldClause, removeFieldClause, quoteFieldValue } from './edit.js';
