import { describe, it, expect } from 'vitest';
import {
  daysLeftLabel,
  domainStateLabel,
  summarizeMonitors,
  errorCodeLabel,
  monitorStateTone,
  MONITOR_TYPE_OPTIONS,
} from './monitor-meta';
import { stateTone } from '$lib/utils/severity';

// Mirrors the backend ErrorCode union in modules/monitoring/types.ts.
const BACKEND_ERROR_CODES = [
  'timeout',
  'dns_error',
  'connection_refused',
  'ssl_error',
  'http_error',
  'no_heartbeat',
  'blocked',
  'cert_expiring',
  'cert_expired',
  'dns_mismatch',
  'dns_no_records',
  'domain_expired',
  'unexpected',
];

describe('errorCodeLabel', () => {
  it('covers every backend ErrorCode with a readable label', () => {
    for (const code of BACKEND_ERROR_CODES) {
      const label = errorCodeLabel(code);
      expect(label).not.toBe(code);
      expect(label).not.toContain('_');
      expect(label).toMatch(/^[A-Z]/);
    }
    expect(errorCodeLabel('cert_expiring')).toBe('Certificate expires soon');
  });

  it('handles null and unknown codes', () => {
    expect(errorCodeLabel(null)).toBe('-');
    expect(errorCodeLabel('some_new_code')).toBe('Some new code');
  });
});

describe('monitorStateTone', () => {
  it('maps paused to disabled', () => {
    expect(monitorStateTone('up', false)).toEqual(stateTone('disabled'));
    expect(monitorStateTone('down', false)).toEqual(stateTone('disabled'));
  });

  it('maps up, down and unknown', () => {
    expect(monitorStateTone('up', true)).toEqual(stateTone('up'));
    expect(monitorStateTone('down', true)).toEqual(stateTone('down'));
    expect(monitorStateTone('unknown', true)).toEqual(stateTone('disabled'));
  });
});

describe('MONITOR_TYPE_OPTIONS', () => {
  it('offers the seven types with the agreed labels', () => {
    expect(MONITOR_TYPE_OPTIONS.map((o) => o.label)).toEqual([
      'HTTP(S)',
      'TCP port',
      'Heartbeat (push)',
      'Log heartbeat',
      'SSL certificate',
      'DNS record',
      'Domain expiry',
    ]);
  });
});

describe('formatDuration', () => {
  it('formats seconds, minutes, hours and days', async () => {
    const { formatDuration } = await import('./monitor-meta');
    expect(formatDuration(45)).toBe('45 s');
    expect(formatDuration(252)).toBe('4 min 12 s');
    expect(formatDuration(3600)).toBe('1 h');
    expect(formatDuration(7500)).toBe('2 h 5 min');
    expect(formatDuration(3 * 86400 + 4 * 3600)).toBe('3 d 4 h');
    expect(formatDuration(null)).toBe('-');
  });
});

describe('domain state', () => {
  const monitor = (status: 'up' | 'down' | 'unknown', phase: string | null, daysRemaining: number | null = 20) => ({
    enabled: true,
    status: { status, detail: { phase, daysRemaining } },
  });

  it('names the expiry phase, never up or down', () => {
    expect(domainStateLabel(monitor('up', 'ok') as never)).toBe('Valid');
    expect(domainStateLabel(monitor('up', 'warning') as never)).toBe('Expiring');
    expect(domainStateLabel(monitor('up', 'critical') as never)).toBe('Expiring');
    expect(domainStateLabel(monitor('up', 'expired') as never)).toBe('Expired');
    expect(domainStateLabel(monitor('unknown', 'critical') as never)).toBe('Unknown');
    expect(domainStateLabel({ ...monitor('up', 'ok'), enabled: false } as never)).toBe('Paused');
  });

  it('calls an expired domain expired, and counts it as down in the summary', () => {
    expect(domainStateLabel(monitor('down', 'expired') as never)).toBe('Expired');
    expect(summarizeMonitors([{ ...monitor('down', 'expired'), type: 'domain' } as never])).toMatchObject({
      up: 0,
      down: 1,
    });
    expect(errorCodeLabel('domain_expired')).toBe('Domain expired');
  });

  it('reads the days left in words', () => {
    expect(daysLeftLabel(20)).toBe('20 days left');
    expect(daysLeftLabel(1)).toBe('1 day left');
    expect(daysLeftLabel(0)).toBe('Less than a day left');
    expect(daysLeftLabel(-1)).toBe('Expired');
    expect(daysLeftLabel(null)).toBe('-');
  });
});
