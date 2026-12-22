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
  const cut = (text: string, ...names: string[]) => withoutNames(text, names);
  const X = '[name withheld]';

  it('takes whole names only', () => {
    const text = 'mongodb and db-1 behind api-gateway, webhook, my_web, administrator, superadmin';
    expect(cut(text, 'db', 'web', 'api', 'admin')).toBe(text);
    expect(cut('Login of admin on db, then web.', 'db', 'web', 'api', 'admin')).toBe(`Login of ${X} on ${X}, then ${X}.`);
    expect(cut('web-10 and my-web-1', 'web-1')).toBe('web-10 and my-web-1');
  });

  it('in any case', () => {
    expect(cut('Login on WEB-1 by Admin', 'web-1', 'ADMIN')).toBe(`Login on ${X} by ${X}`);
  });

  it('leaves no piece of a name with its domain, and no other name that holds it', () => {
    expect(cut('on web-1.example.com by admin@example.com.', 'web-1', 'admin')).toBe(`on ${X} by ${X}.`);
    expect(cut('see docs.api.example.com', 'api')).toBe('see docs.api.example.com');
    expect(cut('web-1.example.com', 'web-1', 'web-1.example.com')).toBe(X);
  });

  it('takes an address as an address', () => {
    const others = '10.0.0.12, 110.0.0.1, 10.0.0.1.5 and 5.10.0.0.1';
    expect(cut(others, '10.0.0.1')).toBe(others);
    expect(cut('from 10.0.0.1, 10.0.0.1:443 and 10.0.0.1-10.0.0.9.', '10.0.0.1')).toBe(`from ${X}, ${X}:443 and ${X}-10.0.0.9.`);
    const six = '2001:db8::12, 2001:db8::1:5 and 1:2001:db8::1';
    expect(cut(six, '2001:db8::1')).toBe(six);
    expect(cut('from 2001:DB8::1.', '2001:db8::1')).toBe(`from ${X}.`);
  });

  it('takes a name out of a link too', () => {
    const link = (value: string) => `see https://x.test/detail?${new URLSearchParams({ type: 'x', value, projectId: 'p' })}`;
    for (const name of ['web-1', '10.0.0.1', '2001:db8::1', 'CORP\\\\mario', 'mario rossi', 'mario@example.com', "o'neil (it)"]) {
      expect(cut(link(name), name), name).toBe(`see https://x.test/detail?type=x&value=${X}&projectId=p`);
    }
    expect(cut(link('admin@example.com'), 'admin')).toBe(`see https://x.test/detail?type=x&value=${X}&projectId=p`);
    expect(cut(link('2001:db8::12'), '2001:db8::1')).toBe(link('2001:db8::12'));
  });

  it('takes a name as it is written, and nothing for an empty one', () => {
    expect(cut('a (b) $1 c+', '(b)', 'c+')).toBe(`a ${X} $1 ${X}`);
    expect(cut('nothing here', '', 'x')).toBe('nothing here');
  });
});
