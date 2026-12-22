import { describe, it, expect } from 'vitest';
import { outgoingView, RESTRICTED_TITLE, withoutNames } from './outgoing.js';
import { stricterTlp, suggestedPriority, TLP_LEVELS } from '../types/incident.js';

const incident = {
  id: 'abc',
  title: 'canary-title 203.0.113.9',
  description: 'canary-description',
  severity: 'critical' as const,
  status: 'open' as const,
  priority: 'P1' as const,
  caseReference: 'canary-ref',
  affectedServices: ['canary-service'],
};

describe('outgoingView', () => {
  it('lets nothing of a RED incident out but the label and the link', () => {
    const view = outgoingView({ ...incident, tlp: 'RED' }, 'external');
    expect(view).toMatchObject({ restricted: true, title: RESTRICTED_TITLE, link: '/dashboard/incidents/abc' });
    expect(JSON.stringify(view)).not.toMatch(/canary|203\.0\.113|critical|P1|open/);
  });

  it('shows a RED incident, label included, to an MCP client that has access', () => {
    expect(outgoingView({ ...incident, tlp: 'RED' }, 'mcp')).toMatchObject({ tlp: 'RED', title: incident.title });
  });

  it('keeps every other label in full', () => {
    for (const tlp of [null, ...TLP_LEVELS.filter((t) => t !== 'RED')]) {
      expect(outgoingView({ ...incident, tlp }, 'external')).toMatchObject({ restricted: false, title: incident.title });
    }
  });

  it('proposes a priority and picks the stricter label', () => {
    expect(['critical', 'high', 'medium', 'low', 'informational'].map((s) => suggestedPriority(s as never))).toEqual(
      ['P1', 'P2', 'P3', 'P4', 'P4']
    );
    expect(stricterTlp(null, 'GREEN')).toBe('GREEN');
    expect(stricterTlp('AMBER', 'RED')).toBe('RED');
  });
});

describe('withoutNames', () => {
  it('leaves out whole names, in any case, and only those', () => {
    const cut = (text: string, ...names: string[]) => withoutNames(text, names);
    expect(cut('Login on WEB-1 from 10.0.0.1.', 'web-1', '10.0.0.1')).toBe('Login on [name withheld] from [name withheld].');
    expect(cut('web-10, my-web-1, 10.0.0.12 and 110.0.0.1', 'web-1', '10.0.0.1')).toBe('web-10, my-web-1, 10.0.0.12 and 110.0.0.1');
    expect(cut('web-1.example.com', 'web-1', 'web-1.example.com')).toBe('[name withheld]');
    expect(cut('a (b) $1 c+', '(b)', 'c+')).toBe('a [name withheld] $1 [name withheld]');
    expect(cut('nothing here', '', 'x')).toBe('nothing here');
  });
});
