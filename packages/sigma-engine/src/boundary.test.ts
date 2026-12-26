import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = new URL('./', import.meta.url);
const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
  (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')
);
const importedModules = files.flatMap((f) =>
  [...readFileSync(new URL(f.replaceAll('\\', '/'), src), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
);

describe('package boundary', () => {
  it('imports nothing from the product', () => {
    expect(importedModules).toContain('js-yaml'); // the search finds imports
    expect(importedModules.filter((m) => /^@logtide\/|^kysely$|^pg$|^\.\.\//.test(m))).toEqual([]);
  });
});
