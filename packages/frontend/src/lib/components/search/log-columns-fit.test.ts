import { describe, it, expect } from 'vitest';
import { fitColumns } from './log-columns-fit';
import { BUILTIN_COLUMNS, type BuiltinColumn } from './builtin-columns';

const all = [...BUILTIN_COLUMNS] as BuiltinColumn[];
/** Widths of the results box in rem, as measured beside the sidebar. */
const AT = { wide: 67, noFacets1280: 57, facets1440: 50, facets1280: 40 };

/** What is left for the message. */
function message(visible: BuiltinColumn[], available: number): number {
  const fit = fitColumns(visible, 0, available);
  return available - fit.columns.reduce((sum, c) => sum + (c === 'message' ? 0 : fit.widths[c]), 0);
}

describe('fitColumns', () => {
  it('keeps every column as it was when there is room, or before measuring', () => {
    expect(fitColumns(all, 0, AT.wide).columns).toEqual(all);
    expect(fitColumns(all, 0, 0).widths.time).toBe(11);
  });

  it('narrows first, then merges project, service and host', () => {
    expect(fitColumns(all, 0, AT.noFacets1280).columns).toEqual(all);
    const tight = fitColumns(all, 0, AT.facets1440);
    expect(tight.columns).toEqual(['time', 'source', 'level', 'message']);
    expect(tight.merged).toEqual(['project', 'service', 'host']);
  });

  it('always leaves the message about 40 characters at 1280 and 1440', () => {
    for (const available of Object.values(AT)) {
      expect(message(all, available)).toBeGreaterThanOrEqual(18);
      expect(fitColumns(all, 0, available).minRem).toBeLessThanOrEqual(available);
    }
  });

  it('gives spare room to project and service, so their names are not cut beside an empty message', () => {
    const fit = fitColumns(all, 0, 68);
    expect(fit.widths.project).toBeGreaterThanOrEqual(9.5);
    expect(fit.widths.service).toBeGreaterThan(9);
    expect(fit.minRem).toBeLessThanOrEqual(68);
  });

  it('takes an empty host column back and gives the room to the names and the message', () => {
    const fit = fitColumns(all, 0, 67, true);
    expect(fit.widths.host).toBe(4);
    expect(fit.widths.project).toBe(11);
    expect(message(all, 67)).toBeLessThan(67 - (fit.widths.time + fit.widths.project + fit.widths.service + 4 + fit.widths.level));
  });

  it('fits the default columns beside the facets from a 900px window up', () => {
    // 26rem is the box at 1024, with the sidebar and the facets beside it.
    for (const available of [26, 29, 40]) {
      expect(fitColumns(all, 0, available).minRem).toBeLessThanOrEqual(available);
    }
    expect(fitColumns(all, 0, 29).stackedTime).toBe(true);
    expect(fitColumns(all, 0, AT.facets1280).stackedTime).toBe(false);
  });

  it('does not merge a single column', () => {
    expect(fitColumns(['time', 'service', 'message'], 0, 20).columns).toEqual(['time', 'service', 'message']);
  });

  it('scrolls rather than squeeze the message when custom columns do not fit', () => {
    expect(fitColumns(all, 4, AT.facets1280).minRem).toBeGreaterThan(AT.facets1280);
  });
});
