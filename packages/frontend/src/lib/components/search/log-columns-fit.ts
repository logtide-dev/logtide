// The message is what people read: it never gets less than 20rem (about 320px). With less room the
// other columns narrow, the three "where from" columns become one, that one goes under the message
// as a quiet line, and last the level becomes its dot. Under that the table gives way to phone rows.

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
  /** The date, when there is one, goes above the time. */
  stackedTime: boolean;
  /** The `merged` columns have no column: they are a second line under the message. */
  under: boolean;
  /** The level is its dot alone. */
  levelDot: boolean;
}

export const CUSTOM_WIDTH_REM = 8;
const META: BuiltinColumn[] = ['project', 'service', 'host'];

interface Step {
  time: number;
  project: number;
  service: number;
  host: number;
  level: number;
  /** Width of the one column that replaces project, service and host; 0 keeps them apart. */
  source: number;
  shortTime: boolean;
  stackedTime?: boolean;
  under?: boolean;
  levelDot?: boolean;
}

export const MESSAGE_REM = 20;

/** From the roomiest to the tightest. */
const STEPS: Step[] = [
  { time: 11, project: 8, service: 9, host: 9, level: 6, source: 0, shortTime: false },
  { time: 11, project: 6.5, service: 6.5, host: 6.5, level: 6, source: 0, shortTime: false },
  { time: 11, project: 6.5, service: 6.5, host: 6.5, level: 6, source: 9, shortTime: false },
  { time: 9, project: 6.5, service: 6.5, host: 6.5, level: 5.5, source: 7, shortTime: true },
  { time: 9, project: 6.5, service: 6.5, host: 6.5, level: 5.5, source: 0, shortTime: true, under: true },
  { time: 5.5, project: 6.5, service: 6.5, host: 6.5, level: 5.5, source: 0, shortTime: true, stackedTime: true, under: true },
  { time: 5.5, project: 6.5, service: 6.5, host: 6.5, level: 2.25, source: 0, shortTime: true, stackedTime: true, under: true, levelDot: true },
];

/** A host column with no host in it needs no more than its heading. */
const EMPTY_HOST_REM = 4;

function apply(step: Step, visible: BuiltinColumn[], customCount: number, emptyHost: boolean): FittedColumns {
  const meta = visible.filter((c) => META.includes(c));
  const under = step.under === true && meta.length > 0;
  const merged = under || (step.source > 0 && meta.length > 1) ? meta : [];
  const columns: FittedColumn[] = [];
  for (const column of visible) {
    if (!merged.includes(column)) columns.push(column);
    else if (!under && column === merged[0]) columns.push('source');
  }
  const widths = {
    time: step.time,
    project: step.project,
    service: step.service,
    host: emptyHost ? EMPTY_HOST_REM : step.host,
    level: step.level,
    source: step.source,
  };
  const minRem =
    columns.reduce((sum, c) => sum + (c === 'message' ? MESSAGE_REM : widths[c]), 0) + customCount * CUSTOM_WIDTH_REM;
  const stackedTime = step.stackedTime === true;
  const levelDot = step.levelDot === true;
  return { columns, widths, minRem, merged, shortTime: step.shortTime, stackedTime, under, levelDot };
}

/** `availableRem` 0 means not measured yet: the roomy layout. */
export function fitColumns(
  visible: BuiltinColumn[],
  customCount: number,
  availableRem: number,
  emptyHost = false,
): FittedColumns {
  let fitted = apply(STEPS[0], visible, customCount, emptyHost);
  if (availableRem <= 0) return fitted;
  for (const step of STEPS.slice(1)) {
    if (fitted.minRem <= availableRem) break;
    fitted = apply(step, visible, customCount, emptyHost);
  }
  return widen(fitted, availableRem, emptyHost);
}

/** Room beyond what every column needs goes to project, service and host before the message. */
const WIDEST_META_REM = 11;

function widen(fitted: FittedColumns, availableRem: number, emptyHost: boolean): FittedColumns {
  const shown = fitted.columns.filter(
    (c) => c === 'source' || (META.includes(c as BuiltinColumn) && !(emptyHost && c === 'host')),
  ) as Array<
    'project' | 'service' | 'host' | 'source'
  >;
  const spare = availableRem - fitted.minRem;
  if (spare <= 0 || shown.length === 0) return fitted;
  const widths = { ...fitted.widths };
  for (const c of shown) widths[c] = Math.min(widths[c] + spare / shown.length, WIDEST_META_REM);
  const added = shown.reduce((sum, c) => sum + widths[c] - fitted.widths[c], 0);
  return { ...fitted, widths, minRem: fitted.minRem + added };
}
