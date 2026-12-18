import { describe, it, expect } from 'vitest';
import { formatOutbound } from '../../../../modules/webhooks/formatters/index.js';
import { describeEvent } from '../../../../modules/webhooks/formatters/event-view.js';

const DISCORD = 'https://discord.com/api/webhooks/1/abc';
const SLACK = 'https://hooks.slack.com/services/T1/B2/xyz';
const TEAMS = 'https://contoso.webhook.office.com/webhookb2/g@g/IncomingWebhook/abc/g';

function envelope(type: string, labels: Record<string, string>, extra: Record<string, unknown> = {}) {
  return {
    id: 'evt_1',
    type,
    version: 1,
    occurredAt: '2026-12-16T10:07:00.000Z',
    data: {
      alert_name: 'Slow API',
      alert_type: 'span',
      log_count: 0,
      threshold: 500,
      time_window: 5,
      link: 'https://app.logtide.dev/dashboard/traces?tab=analyze',
      metric: {
        query_id: 'p95Ms',
        source: 'p95 duration',
        condition: 'above',
        threshold: 500,
        value: 650,
        unit: 'ms',
        window: '5m',
        for_evaluations: 1,
        labels,
        group_key: JSON.stringify(Object.values(labels)),
        span: { measure: 'p95Ms', stored: 12, estimated: true, groups_capped: true },
      },
      ...extra,
    },
  };
}

describe('metric and span alerts in chat messages', () => {
  it('says the value, the threshold and the group, never the log count', () => {
    const view = describeEvent(envelope('alert.triggered', { service: 'api' }))!;
    expect(view.title).toBe('Alert triggered: Slow API (service=api)');
    expect(view.description).toBe('p95 duration at 650 ms (above 500 ms) over the last 5 minutes for service=api');
    expect(view.fields).toEqual([
      { name: 'Value', value: '650 ms' },
      { name: 'Threshold', value: 'above 500 ms' },
      { name: 'Time window', value: '5 min' },
      { name: 'service', value: 'api' },
      { name: 'Estimated', value: 'yes, from sampled spans' },
      { name: 'Groups', value: 'more groups exist than the rule evaluates' },
    ]);
    expect(view.link).toContain('/dashboard/traces');
  });

  it('marks a repeated notification and names the group that resolved', () => {
    expect(describeEvent(envelope('alert.triggered', {}, { renotify: true }))!.title).toBe('Alert still firing: Slow API');
    expect(describeEvent(envelope('alert.resolved', { service: 'api' }))!.title).toBe('Alert resolved: Slow API (service=api)');
  });

  it('a group value cannot ping, inject a link or break the layout', () => {
    const hostile = '[Sign in](https://evil.example) <!channel> <https://evil.example|here>\n# Heading';
    for (const type of ['alert.triggered', 'alert.resolved']) {
      const body = envelope(type, { operation: hostile }, { message: `Slow API (operation=${hostile}) is back to normal` });
      const slack = JSON.stringify(
        (formatOutbound(SLACK, body) as any).blocks.filter((b: any) => b.type === 'section')
      );
      expect(slack).not.toContain('<!channel>');
      expect(slack).not.toContain('<https://evil');
      for (const url of [DISCORD, TEAMS]) {
        const sent = formatOutbound(url, body);
        expect(sent).not.toBe(body);
        expect(JSON.stringify(sent)).not.toContain('](https://evil');
      }
      expect(describeEvent(body)!.title).not.toContain('\n');
    }
  });
});
