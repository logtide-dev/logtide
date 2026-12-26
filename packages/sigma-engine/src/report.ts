import type { CheckReport } from './check.js';

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

export function summary(report: CheckReport): string {
  const parts = [count(report.rules, 'rule'), count(report.cases, 'case')];
  if (report.failed > 0) parts.push(`${report.failed} failed`);
  if (report.untested > 0) parts.push(`${report.untested} without cases`);
  if (report.problems.length > 0) parts.push(count(report.problems.length, 'problem'));
  if (report.failed === 0 && report.problems.length === 0) parts.push(report.cases > 0 ? 'all passed' : 'nothing tested');
  return parts.join(', ');
}

/** Only what needs attention, then one line with the totals. */
export function asText(report: CheckReport): string {
  const lines: string[] = [];
  for (const { path, rules } of report.files) {
    for (const rule of rules) {
      const failed = rule.cases.filter((c) => !c.ok);
      if (failed.length === 0) continue;
      lines.push(`FAIL ${path}  ${rule.title}`, ...failed.map((c) => `  ${c.name} ${c.reason}`), '');
    }
  }
  for (const p of report.problems) {
    lines.push(`${p.unsupported ? 'UNSUPPORTED' : 'ERROR'} ${p.path}${p.ruleTitle ? `  ${p.ruleTitle}` : ''}`, `  ${p.message}`, '');
  }
  return `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}${summary(report)}\n`;
}

export const asJson = (report: CheckReport): string => `${JSON.stringify(report, null, 2)}\n`;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
/** Without the control characters XML does not allow at all. */
const escaped = (text: string) =>
  text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '').replace(/[&<>"]/g, (c) => ENTITIES[c]);

export function asJunit(report: CheckReport, allowUnsupported = false): string {
  const problems = report.problems.filter((p) => !(p.unsupported && allowUnsupported));
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${report.cases + problems.length}" failures="${report.failed + problems.length}">`,
  ];
  for (const { path, rules } of report.files) {
    const cases = rules.flatMap((rule) => rule.cases.map((c) => ({ ...c, rule })));
    if (cases.length === 0) continue;
    lines.push(`  <testsuite name="${escaped(path)}" tests="${cases.length}" failures="${cases.filter((c) => !c.ok).length}">`);
    for (const { rule, name, ok, reason } of cases) {
      const open = `    <testcase classname="${escaped(rule.title)}" name="${escaped(name)}"`;
      lines.push(ok ? `${open}/>` : `${open}><failure message="${escaped(reason ?? '')}"/></testcase>`);
    }
    lines.push('  </testsuite>');
  }
  if (problems.length > 0) {
    lines.push(`  <testsuite name="problems" tests="${problems.length}" failures="${problems.length}">`);
    for (const p of problems) {
      lines.push(
        `    <testcase classname="${escaped(p.path)}" name="${escaped(p.ruleTitle ?? p.code)}"><failure message="${escaped(p.message)}"/></testcase>`
      );
    }
    lines.push('  </testsuite>');
  }
  return `${lines.join('\n')}\n</testsuites>\n`;
}
