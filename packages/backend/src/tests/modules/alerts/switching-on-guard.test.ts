import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'tests' || entry.name === 'node_modules' ? [] : sources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** Writes to alert_rules, up to the end of their statement. */
const WRITES = /(?:updateTable\(\s*'alert_rules'\s*\)|UPDATE\s+alert_rules\b)[\s\S]*?(?:;|execute)/g;

describe('every path that switches an alert rule on', () => {
  it('goes through the alerts module', () => {
    const elsewhere = sources(SRC)
      .filter((file) => !file.includes(`${path.sep}modules${path.sep}alerts${path.sep}`))
      .flatMap((file) =>
        (readFileSync(file, 'utf8').match(WRITES) ?? []).map((write) => `${path.relative(SRC, file).replaceAll('\\', '/')}: ${write}`)
      );
    // Only the end of an organization, which switches them off.
    expect(elsewhere).toHaveLength(1);
    expect(elsewhere[0]).toMatch(/^modules\/organizations\/service\.ts: /);
    expect(elsewhere[0]).toContain('enabled: false, last_evaluated_at: null');
  });

  it('and starts the rule from now there', () => {
    const on = readFileSync(path.join(SRC, 'modules/alerts/service.ts'), 'utf8').split('\n').filter((line) => /enabled: true\b(?!,? *\/\/)/.test(line) && line.includes('.set('));
    expect(on.length).toBeGreaterThan(0);
    for (const line of on) expect(line).toContain('last_evaluated_at: NOT_EVALUATED_WHILE_OFF');
  });
});
