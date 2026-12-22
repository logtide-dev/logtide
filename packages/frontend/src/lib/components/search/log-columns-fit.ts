// The message is what people read: before it gives up anything, the other columns of the
// results table narrow, then the three "where from" columns become one.

import type { BuiltinColumn } from './builtin-columns';

export type FittedColumn = BuiltinColumn | 'source';

export interface FittedColumns {
  columns: FittedColumn[];
  /** Widths in rem; the message takes whatever is left. */
  widths: Record<Exclude<FittedColumn, 'message'>, number>;
  /** Width under which the table scrolls instead of squeezing the message. */
  minRem: number;
  /** Which of project, service and host the `source` column stands for. */
  merged: BuiltinColumn[];
  /** Time without milliseconds, and without the date when it is today. */
  shortTime: boolean;
}

export const CUSTOM_WIDTH_REM = 8;
const META: BuiltinColumn[] = ['project', 'service', 'host'];

interface Step {
  time: number;
  project: number;
  service: number;
  host: number;
  level: number;
  /** Least width of the message: about 40 characters or more. */
  message: number;
  /** Width of the one column that replaces project, service and host; 0 keeps them apart. */
  source: number;
  shortTime: boolean;
}

/** From the roomiest to the tightest. */
const STEPS: Step[] = [
  { time: 13.5, project: 8, service: 9, host: 9, level: 6, message: 20, source: 0, shortTime: false },
  { time: 11, project: 6.5, service: 6.5, host: 6.5, level: 6, message: 20, source: 0, shortTime: false },
  { time: 11, project: 6.5, service: 6.5, host: 6.5, level: 6, message: 20, source: 9, shortTime: false },
  { time: 9, project: 6.5, service: 6.5, host: 6.5, level: 5.5, message: 18, source: 7, shortTime: true },
];

function apply(step: Step, visible: BuiltinColumn[], customCount: number): FittedColumns {
  const meta = visible.filter((c) => META.includes(c));
  const merged = step.source > 0 && meta.length > 1 ? meta : [];
  const columns: FittedColumn[] = [];
  for (const column of visible) {
    if (!merged.includes(column)) columns.push(column);
    else if (column === merged[0]) columns.push('source');
  }
  const widths = {
    time: step.time,
    project: step.project,
    service: step.service,
    host: step.host,
    level: step.level,
    source: step.source,
  };
  const minRem =
    columns.reduce((sum, c) => sum + (c === 'message' ? step.message : widths[c]), 0) + customCount * CUSTOM_WIDTH_REM;
  return { columns, widths, minRem, merged, shortTime: step.shortTime };
}

/** `availableRem` 0 means not measured yet: the roomy layout. */
export function fitColumns(visible: BuiltinColumn[], customCount: number, availableRem: number): FittedColumns {
  let fitted = apply(STEPS[0], visible, customCount);
  if (availableRem <= 0) return fitted;
  for (const step of STEPS.slice(1)) {
    if (fitted.minRem <= availableRem) break;
    fitted = apply(step, visible, customCount);
  }
  return fitted;
}
