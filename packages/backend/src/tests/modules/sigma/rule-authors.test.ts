import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { generateIncidentEmail, generateSigmaDetectionEmail } from '../../../lib/email-templates.js';
import { listDetections, summarizeIncident } from '../../../modules/siem/detections-query.js';
import { groupDetections } from '../../../modules/siem/grouping/group.js';
import { incidentRuleAuthors, ruleAuthors } from '../../../modules/sigma/rule-authors.js';
import { incidentsOf, quietConsole, record, setup, times } from '../siem/grouping/helpers.js';

describe('rule authors', () => {
  beforeEach(quietConsole);

  it('go with detections and incidents, only inside their organization', async () => {
    const s = await setup();
    const other = await setup();
    const signed = await s.rule('critical', 'Signed');
    const unsigned = await s.rule('critical', 'Unsigned');
    await db.updateTable('sigma_rules').set({ author: ' Florian\nRoth ' }).where('id', '=', signed.id).execute();
    const ids = await record(s, [...times(2, () => ({ rule: signed, ip: '81.2.69.160' })), { rule: unsigned, ip: '81.2.69.160' }]);
    await groupDetections(ids, s.orgId);
    const [incident] = await incidentsOf(s.orgId);

    const { detections } = await listDetections({ organizationId: s.orgId }, { limit: 10, offset: 0 });
    expect(detections.map((d) => d.ruleAuthor).sort()).toEqual(['Florian Roth', 'Florian Roth', undefined]);
    const summary = await summarizeIncident(s.orgId, incident.id);
    expect(summary.rules.map((r) => r.author)).toEqual(['Florian Roth', undefined]);
    expect(await incidentRuleAuthors(s.orgId, [incident.id])).toEqual(['Florian Roth']);

    expect(await incidentRuleAuthors(other.orgId, [incident.id])).toEqual([]);
    expect(await ruleAuthors(other.orgId, [signed.id])).toEqual(new Map());
  });

  it('are written in the emails as text, only when there is one', () => {
    const base = { organizationName: 'Acme', severity: 'high' as const };
    const incident = generateIncidentEmail({ ...base, incidentId: 'i', title: 't', ruleAuthors: ['<b>A</b>', 'B'] });
    expect(incident.html).toContain('Rule by &lt;b&gt;A&lt;/b&gt;, B');
    expect(incident.html).not.toContain('<b>A</b>');
    expect(incident.text).toContain('Rule by <b>A</b>, B');

    const sigma = { ...base, ruleTitle: 'r', service: 'api', detectionId: 'd' };
    expect(generateSigmaDetectionEmail({ ...sigma, ruleAuthor: 'A' }).text).toContain('Rule by A');
    expect(generateSigmaDetectionEmail(sigma).html).not.toContain('Rule by');
    expect(generateIncidentEmail({ ...base, incidentId: 'i', title: 't' }).text).not.toContain('Rule by');
  });
});
