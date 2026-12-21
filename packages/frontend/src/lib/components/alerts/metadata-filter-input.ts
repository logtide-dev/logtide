import { isNumericFilterOp, parseDecimalNumber, type MetadataFilterInput } from '@logtide/shared';

export const NUMBER_FILTER_ERROR = 'Enter a plain number, like 500 or 1.5';

/** Why a numeric comparison filter cannot be saved, or null (other operators are checked by the server). */
export function metadataFilterValueError(filter: Pick<MetadataFilterInput, 'op' | 'value'>): string | null {
  if (!isNumericFilterOp(filter.op)) return null;
  return parseDecimalNumber(filter.value ?? '') === null ? NUMBER_FILTER_ERROR : null;
}
