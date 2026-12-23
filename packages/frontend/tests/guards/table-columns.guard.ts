// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { listSourceFiles } from './helpers';

vi.setConfig({ testTimeout: 60_000 });

/** Lines that define a DataTable column (`{ key: ..., cell: ... }`) with a breakpoint in it. */
export function badColumns(source: string): string[] {
  if (!source.includes('DataTableColumn')) return [];
  return source
    .split('\n')
    .filter((line) => /\bkey:/.test(line) && /\bheader:/.test(line) && /\bcell\b/.test(line))
    .filter((line) => /table-cell/.test(line));
}

describe('table columns', () => {
  it('spots a column hidden by a breakpoint', () => {
    expect(badColumns("DataTableColumn\n{ key: 'a', header: 'A', class: 'hidden md:table-cell', cell: x },")).toHaveLength(1);
    expect(badColumns("DataTableColumn\n{ key: 'a', header: 'A', priority: 2, cell: x },")).toHaveLength(0);
  });

  it('leave by priority, never by a breakpoint: the table measures its card, a breakpoint does not', () => {
    const root = path.resolve(__dirname, '../..');
    const offenders = listSourceFiles(['.svelte']).filter((f) => badColumns(readFileSync(path.join(root, f), 'utf8')).length > 0);
    expect(offenders).toEqual([]);
  });
});
